// IDYL verify tool, the checks. Everything cryptographic comes from the repository's own code (loaded by path from
// the repository root, so this tool checks with exactly the code it ships next to):
//   packages/idyl-protocol (attestation, event log, lists, TCB policy), packages/idyl-verify (G0, DCAP quote
//   verifier, hybrid-only TLS transport), deploy/*/release-entry.mjs (the canonical app-compose and its hash),
//   services/anchor (the anchor's attested channel binding).
// Every check prints one line: "OK <item>: <reason>", "FAIL <item>: <reason>", or "SKIP <item>: <reason>" for what
// was not checked. Exit code: 0 = every check passed, 1 = at least one FAIL, 3 = no FAIL but something was skipped.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const CODE_RE = /^(?!0{64}$)[0-9a-f]{64}$/; // a gateway image's code hash, never the all-zero placeholder
const ZERO_APP_ID = '0'.repeat(40);
const MAX_BODY = 8 << 20;
const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const iso = (ms) => new Date(ms).toISOString();
const short = (s, n = 16) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}...` : s);

/** The repository root: the first parent of `start` that holds packages/idyl-protocol. */
export function findRepo(start) {
  for (let d = path.resolve(start); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, 'packages/idyl-protocol/src/index.js'))) return d;
    if (path.dirname(d) === d) throw new Error(`no IDYL repository above ${start} (use --repo <dir>)`);
  }
}

/** Load the repository's own modules. The anchor modules are loaded only when an anchor is checked. */
export async function loadRepo(root) {
  const imp = (rel) => import(pathToFileURL(path.join(root, rel)).href);
  const [P, g0, transport, qv, dcap, gw, an, env] = await Promise.all([
    imp('packages/idyl-protocol/src/index.js'), imp('packages/idyl-verify/src/g0.js'),
    imp('packages/idyl-verify/src/transport.js'), imp('packages/idyl-verify/src/quote-verifier.js'),
    imp('packages/idyl-verify/src/quote/dcap.js'), imp('deploy/gateway-tee/release-entry.mjs'),
    imp('deploy/anchor-tee/release-entry.mjs'), imp('services/gateway-tee/src/env.js'),
  ]);
  const osm = JSON.parse(fs.readFileSync(path.join(root, 'deploy/gateway-tee/os-measurements.json'), 'utf8'));
  return { root, imp, P, g0, transport, qv, dcap, gw, an, env, osm };
}

/** Collects check lines and computes the exit code. */
export function reporter(out = (s) => process.stdout.write(`${s}\n`)) {
  const r = {
    lines: [], fails: 0, skips: 0,
    emit(s) { r.lines.push(s); out(s); },
    ok(item, why) { r.emit(`OK ${item}: ${why}`); },
    fail(item, why) { r.fails += 1; r.emit(`FAIL ${item}: ${why}`); },
    skip(item, why) { r.skips += 1; r.emit(`SKIP ${item}: ${why}`); },
    info(s) { r.emit(`   ${s}`); },
    code() { return r.fails ? 1 : r.skips ? 3 : 0; },
  };
  return r;
}

// ---- release keys and the signed release list --------------------------------------------------------------------

/** Release public keys: comma-separated JSON files (a key, an array, or a config with release_keys), else the keys
 *  the measured gateway config pins (deploy/gateway-tee/config/gateway.json). */
export function loadKeys(R, spec, threshold) {
  let keys = [];
  let from = spec;
  let t = threshold;
  const files = spec ? spec.split(',') : [path.join(R.root, 'deploy/gateway-tee/config/gateway.json')];
  if (!spec) from = 'deploy/gateway-tee/config/gateway.json (the keys the gateway itself pins)';
  for (const f of files) {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    keys.push(...(Array.isArray(j) ? j : Array.isArray(j?.release_keys) ? j.release_keys : [j]));
    if (t == null && Number.isSafeInteger(j?.release_threshold)) t = j.release_threshold;
  }
  const fingerprints = keys.map((k) => { try { return R.P.fingerprint(typeof k?.pem === 'string' ? R.P.fromReleaseKeyJson(k) : k); } catch { return 'malformed key'; } });
  return { keys, threshold: t ?? 1, from, fingerprints };
}

const LIST_WHY = {
  args: 'not enough release keys for the threshold (no key given, or the config has none yet)',
  malformed: 'not a well-formed signed release list',
  signature: 'not signed by enough of the given release keys',
  expired: 'expired, not yet valid, or valid for longer than the 7-day maximum',
};

/** Check a signed release list; prints its entries. → verified body, or null. */
export function checkList(R, rep, doc, keys, { now = Date.now() } = {}) {
  const vl = R.P.verifyList(doc, keys.keys, { type: 'idyl.release-list', highestSeen: 0, threshold: keys.threshold, now });
  rep.info(`release keys from ${keys.from}: ${keys.fingerprints.join(', ') || 'none'} (threshold ${keys.threshold})`);
  if (!vl.ok) { rep.fail('release list', `${LIST_WHY[vl.reason] ?? vl.reason} (${vl.reason})`); return null; }
  const b = vl.body;
  rep.ok('release list', `signature valid, version ${b.version}, issued ${iso(b.issued_at)}, expires ${iso(b.expires_at)}`);
  rep.info(`TCB policy v${b.tcb_policy.version}: accepted status ${b.tcb_policy.accept_status.join(', ')}`);
  b.entries.forEach((e, i) => {
    rep.info(`entry ${i}: ${e.role} ${e.name}`);
    rep.info(`  compose_hash ${e.compose_hash}`);
    rep.info(`  app_id ${e.app_id}${e.app_id === ZERO_APP_ID ? ' (PLACEHOLDER: no deployed app yet)' : ''}`);
    rep.info(`  kms_id ${short(e.kms_id, 40)}, OS image ${osImageOf(R, e) ?? 'not in os-measurements.json'}`);
    rep.info(`  release hash ${R.P.releaseHash(e)}`);
  });
  return b;
}

const osImageOf = (R, m) => Object.entries(R.osm).find(([k, v]) => k !== 'kms' && !k.startsWith('_') && v.mrtd === m.mrtd && v.rtmr0 === m.rtmr0 && v.rtmr1 === m.rtmr1 && v.rtmr2 === m.rtmr2)?.[0] ?? null;

// ---- what the source code says the CVM must run --------------------------------------------------------------------

/** Rebuild the image reproducibly from git HEAD (deploy/gateway-tee/build-image.mjs) → its JSON summary. Needs the
 *  network (pinned base image manifest, npm packages checked against the lockfiles). */
export function rebuildImage(R, { role = 'gateway', dockerfile } = {}) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'idyl-rebuild-'));
  try {
    const df = path.resolve(R.root, dockerfile ?? (role === 'anchor' ? 'deploy/anchor-tee/Dockerfile' : 'deploy/gateway-tee/Dockerfile'));
    const stdout = execFileSync(process.execPath, [path.join(R.root, 'deploy/gateway-tee/build-image.mjs'), '--out', out, '--dockerfile', df], { cwd: R.root, stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 26 });
    return JSON.parse(stdout.toString('utf8'));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

/** The canonical app-compose for an image digest, per known KMS (release-entry.mjs) → [{ kms, kms_id, key_provider_id,
 *  app_compose, compose_hash }]. The gateway's compose also names the image's code hash (label idyl.code_sha256,
 *  build-image.mjs code_sha256), so a gateway needs codeSha256; the anchor's compose has no such label. */
export function expectedCompose(R, role, digest, codeSha256) {
  if (!DIGEST_RE.test(digest ?? '') || /^sha256:0{64}$/.test(digest)) throw new Error('image digest must be sha256:<64 hex> (not the placeholder)');
  if (role !== 'anchor' && !CODE_RE.test(codeSha256 ?? '')) throw new Error('gateway code hash must be <64 lowercase hex> (not the placeholder)');
  return Object.entries(R.osm.kms ?? {}).map(([kms, k]) => {
    const obj = role === 'anchor' ? R.an.canonicalAnchorAppCompose({ imageDigest: digest, keyProviderId: k.key_provider_id }) : R.gw.canonicalAppCompose({ imageDigest: digest, codeSha256, keyProviderId: k.key_provider_id });
    const app_compose = R.gw.canonicalJson(obj);
    return { kms, kms_id: k.kms_id, key_provider_id: k.key_provider_id, app_compose, compose_hash: R.gw.composeHash(app_compose) };
  });
}

/** Resolve the expected image digest (and, for the gateway, its code hash): --image-digest [--code-sha256], or a
 *  rebuild. → { digest, code_sha256, how } | null (prints the result). */
export function sourceDigest(R, rep, role, { imageDigest, codeSha256, rebuild, dockerfile, build = rebuildImage } = {}) {
  const item = `${role} image`;
  const gw = role !== 'anchor';
  if (!gw && codeSha256) rep.info('--code-sha256 is not used for the anchor (its compose names no code hash)');
  if (imageDigest) {
    if (!DIGEST_RE.test(imageDigest)) { rep.fail(item, 'given digest is not sha256:<64 hex>'); return null; }
    if (gw && !CODE_RE.test(codeSha256 ?? '')) { rep.fail(item, 'a gateway digest needs its code hash: --code-sha256 <64 lowercase hex, not all zero> (build-image.mjs code_sha256, published with the release)'); return null; }
    rep.ok(item, `using the given digest ${imageDigest}${gw ? ` and code hash ${codeSha256}` : ''} (not rebuilt here: this trusts whoever published it)`);
    return { digest: imageDigest, code_sha256: gw ? codeSha256 : null, how: 'given' };
  }
  if (!rebuild) { rep.skip(item, 'not rebuilt (use --rebuild, or --image-digest for a published digest)'); return null; }
  try {
    const b = build(R, { role, dockerfile });
    if (!b.complete) { rep.fail(item, `rebuild incomplete (skipped: ${b.skipped.join(', ')})`); return null; }
    if (gw && !CODE_RE.test(b.code_sha256 ?? '')) { rep.fail(item, 'rebuild gave no code hash (code_sha256)'); return null; }
    if (gw && codeSha256 && codeSha256 !== b.code_sha256) { rep.fail(item, `rebuild's code hash ${b.code_sha256} differs from the given --code-sha256 ${codeSha256}`); return null; }
    rep.ok(item, `rebuilt from git HEAD: ${b.manifest_digest}${gw ? `, code hash ${b.code_sha256}${codeSha256 ? ' (equals the given --code-sha256)' : ''}` : ''}`);
    rep.info(`base image ${b.base.image}, app layer ${b.app_layer_diff_id} (${b.app_layer_files} files)`);
    return { digest: b.manifest_digest, code_sha256: gw ? b.code_sha256 : null, how: 'rebuilt' };
  } catch (e) {
    rep.fail(item, `rebuild failed: ${e.message.split('\n')[0]}`);
    return null;
  }
}

// ---- quotes --------------------------------------------------------------------------------------------------------

/** The production quote verifier: Intel DCAP (packages/idyl-verify quote-verifier.js). FAKE test quotes are named
 *  and refused. Collateral: what the CVM bundled (Intel-signed, so it can be stale but not forged), else a PCCS;
 *  with `pccs` always fetched fresh from that PCCS. */
export function realQuoteVerifier(R, { pccs } = {}) {
  return async (quoteHex, collateral) => {
    let fake = false;
    try { R.P.parseFakeQuote(quoteHex); fake = true; } catch { /* not a fake quote */ }
    if (fake) throw new Error('FAKE test quote (a development gateway): it proves nothing and is always refused');
    const fallbackCollateralSource = (q) => R.dcap.pccsCollateralSource(pccs)(q);
    return R.qv.dcapQuoteVerifier({ now: Date.now, fallbackCollateralSource })(quoteHex, { collateral: pccs ? null : collateral ?? null });
  };
}

/**
 * The checks every IDYL CVM shares (gateway and anchor): quote, TCB policy, event log replay, compose_hash, key
 * binding (report_data), OS image, KMS, canonical app-compose, then the signed list entry and the source.
 *   ev: { role, quote, event_log, app_compose, collateral, reportData (the hex the quote must carry), bindWhat }
 * → { quote, identity, digest, entry } (fields null when not reached)
 */
export async function checkCvm(R, rep, ev, { quoteVerifier, list, expected, now = Date.now() }) {
  const r = { quote: null, identity: null, digest: null, entry: null };
  const role = ev.role;
  try {
    r.quote = await quoteVerifier(ev.quote, ev.collateral);
    rep.ok('quote', `genuine Intel TDX quote, not a debug VM (${ev.collateral && !ev.pccs ? 'collateral bundled by the CVM, Intel-signed' : 'collateral fetched from a PCCS'})`);
  } catch (e) {
    rep.fail('quote', e.message);
    return r;
  }
  const q = r.quote;
  const tcb = R.P.evalTcb(list?.tcb_policy ?? R.P.DEFAULT_TCB_POLICY, q.tcb, now);
  (tcb.ok ? rep.ok : rep.fail)('tcb', `status ${q.tcb.status}${q.tcb.advisory_ids?.length ? `, advisories ${q.tcb.advisory_ids.join(',')}` : ''}: ${tcb.ok ? 'accepted' : `refused (${tcb.reason})`} by ${list ? 'the signed list\'s TCB policy' : 'the default TCB policy (no list given)'}`);
  if (R.P.replayRtmr(ev.event_log, 3) !== q.rtmr3) { rep.fail('event log', 'does not replay to the quote\'s RTMR3'); return r; }
  let id;
  try { id = R.P.identityFromEventLog(ev.event_log); } catch (e) { rep.fail('event log', e.message); return r; }
  rep.ok('event log', `replays to RTMR3: compose_hash ${id.compose_hash}`);
  rep.info(`app_id ${id.app_id}, kms_id ${short(id.kms_id, 40)}`);
  r.identity = { mrtd: q.mrtd, rtmr0: q.rtmr0, rtmr1: q.rtmr1, rtmr2: q.rtmr2, ...id };
  if (typeof ev.app_compose === 'string' && sha256hex(Buffer.from(ev.app_compose, 'utf8')) === id.compose_hash) rep.ok('app-compose', 'served app-compose hashes to the measured compose_hash');
  else rep.fail('app-compose', 'served app-compose does not hash to the measured compose_hash');
  (q.report_data === ev.reportData ? rep.ok : rep.fail)('key binding', q.report_data === ev.reportData ? `quote's report_data binds ${ev.bindWhat}` : `quote's report_data does not bind ${ev.bindWhat}`);
  const osName = osImageOf(R, q);
  (osName ? rep.ok : rep.fail)('os image', osName ? `MRTD and RTMR0-2 are ${osName} (os-measurements.json)` : 'MRTD/RTMR0-2 match no OS image in os-measurements.json');
  const kms = Object.entries(R.osm.kms ?? {}).find(([, k]) => k.kms_id === id.kms_id)?.[0];
  (kms ? rep.ok : rep.fail)('kms', kms ? `key provider is the known KMS "${kms}"` : 'key provider is not a KMS listed in os-measurements.json');
  let obj = null;
  try { obj = JSON.parse(ev.app_compose); } catch { /* reported below */ }
  const problems = !obj ? ['not JSON'] : role === 'anchor' ? R.an.checkAnchorAppCompose(obj) : R.gw.checkAppCompose(obj);
  if (obj && R.gw.canonicalJson(obj) !== ev.app_compose) problems.push('not in canonical JSON form');
  r.digest = obj ? (role === 'anchor' ? R.an.anchorComposeDigest(obj.docker_compose_file) : R.env.composeDigest(obj.docker_compose_file)) : null;
  (problems.length ? rep.fail : rep.ok)('canonical compose', problems.length ? problems.join('; ') : `the release step's own app-compose for image ${r.digest}`);
  if (id.app_id === ZERO_APP_ID) rep.fail('app id', 'is the all-zero placeholder');
  if (list) {
    r.entry = R.P.matchRelease(list, r.identity, role);
    (r.entry ? rep.ok : rep.fail)('release entry', r.entry ? `identity is list entry "${r.entry.name}" (release hash ${R.P.releaseHash(r.entry)})` : `no ${role} entry of the signed list has this exact identity (MRTD, RTMR0-2, compose_hash, app_id, kms_id)`);
  } else rep.skip('release entry', 'no signed release list checked (--list); app_id can only be checked against the list');
  if (expected) {
    const want = expectedCompose(R, role, expected.digest, expected.code_sha256).find((x) => x.kms_id === id.kms_id);
    const okSrc = want && want.compose_hash === id.compose_hash;
    (okSrc ? rep.ok : rep.fail)('source', okSrc ? `compose_hash equals the one computed from the ${expected.how} image ${expected.digest}${expected.code_sha256 ? ` (code ${expected.code_sha256})` : ''}` : `compose_hash differs from the one computed from the ${expected.how} image ${expected.digest} (CVM runs ${r.digest})`);
  }
  return r;
}

// ---- fetching ------------------------------------------------------------------------------------------------------

async function readBody(stream) {
  const chunks = [];
  let n = 0;
  for await (const c of stream) { n += c.length; if (n > MAX_BODY) throw new Error('response too large'); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}

/** GET a gateway path over the client's own transport (TLS 1.3, hybrid post-quantum group only). */
export async function gatewayGet(R, base, p, { ca } = {}) {
  const t = R.transport.createNodeTransport({ tlsOptions: ca ? { ca } : {} });
  const u = new URL(p, base);
  const res = await t.request({ method: 'GET', url: u.href, headers: { accept: 'application/json' }, expectTls: u.protocol === 'https:' ? { groups: [...R.P.HYBRID_TLS_GROUPS] } : undefined });
  const text = await readBody(res.body);
  if (res.status !== 200) throw new Error(`HTTP ${res.status} from ${u.pathname}`);
  return { json: JSON.parse(text), tls: res.tls };
}

/** The gateway: G0's inputs fetched as the client fetches them, then every check, then G0 itself when a list is given. */
export async function checkGateway(R, rep, url, { listDoc, list, keys, expected, quoteVerifier, ca, pccs, now = Date.now() }) {
  const nonce = crypto.randomBytes(32).toString('hex');
  let att;
  let tls;
  try {
    ({ json: att, tls } = await gatewayGet(R, url, `${R.P.HTTP.ATTESTATION}?nonce=${nonce}&code=1`, { ca }));
  } catch (e) {
    rep.fail('gateway reachable', `${e.code ? `${e.code}: ` : ''}${e.message}`);
    return null;
  }
  rep.ok('gateway reachable', `${new URL(url).host} answered ${R.P.HTTP.ATTESTATION} with a fresh nonce`);
  try {
    R.P.parseAttestation(att);
    if (att.nonce !== nonce) throw new Error('does not echo our nonce (a replayed answer?)');
    rep.ok('attestation format', `key_id ${att.key_id}, boot_id ${att.boot_id}`);
  } catch (e) {
    rep.fail('attestation format', e.message);
    return null;
  }
  if (!tls) rep.fail('tls', 'plain http: no TLS key to check (use https)');
  else {
    try { R.g0.checkTls(tls, att.tls_spki); rep.ok('tls', `group ${tls.group} (hybrid post-quantum only), server key = the attested tls_spki`); } catch (e) { rep.fail('tls', e.message); }
  }
  const { hpke_pub, tls_spki, sig_pub, boot_id } = att;
  // Code hash (?code=1): the gateway reports the code it runs; the measured compose names it (label idyl.code_sha256)
  // and report_data v2 binds it. A compose without the label (a release from before the code hash) gets v1.
  let label = null;
  try { label = R.env.composeCodeSha256(JSON.parse(att.app_compose).docker_compose_file); } catch { /* the app-compose check below reports it */ }
  const code = att.code_sha256;
  if (code === undefined && !label) rep.info('code hash: the compose names none (a release from before it), report_data v1');
  else if (code === undefined) rep.fail('code hash', `the compose names code ${label} but the gateway did not report the code it runs`);
  else if (!/^[0-9a-f]{64}$/.test(code ?? '') || code !== label || /^0{64}$/.test(code)) rep.fail('code hash', `the gateway reports code ${String(code).slice(0, 64)}, the measured compose names ${label ?? 'none'}`);
  else rep.ok('code hash', `the gateway runs the code its measured compose names (${code}), bound in report_data v2`);
  const withCode = typeof code === 'string' && /^[0-9a-f]{64}$/.test(code);
  const fields = { hpke_pub, tls_spki, sig_pub, boot_id, nonce };
  const reportData = (withCode ? R.P.reportDataV2For({ ...fields, code_sha256: code }) : R.P.reportDataFor(fields)).toString('hex');
  const r = await checkCvm(R, rep, { role: 'gateway', quote: att.quote, event_log: att.event_log, app_compose: att.app_compose, collateral: att.collateral, pccs, reportData, bindWhat: `the request key (hpke_pub), TLS key, evidence key, boot id${withCode ? ', code hash' : ''} and our nonce` }, { quoteVerifier, list, expected, now });
  if (listDoc && r.quote) {
    try {
      const rec = R.g0.verifyGatewayEvidence({ list: listDoc, highestSeen: 0, attestation: att, nonce, quoteReport: r.quote, tls, releaseKeys: keys.keys, threshold: keys.threshold, now });
      rep.ok('G0', `the client's own gateway check passed (release hash ${rec.release_hash})`);
    } catch (e) {
      rep.fail('G0', `the client's own gateway check refused: ${e.code ?? ''} ${e.message}`);
    }
  } else if (!listDoc) rep.skip('G0', 'the client\'s full check needs the signed release list');
  return r;
}

/** The anchor: its attested-channel evidence (GET /attest/evidence?nonce=, any throwaway client certificate). */
export async function checkAnchor(R, rep, url, { list, expected, quoteVerifier, pccs, now = Date.now() }) {
  const [A, C] = await Promise.all([R.imp('services/anchor/src/attested.js'), R.imp('services/anchor/src/cert.js')]);
  const me = C.newTlsIdentity('idyl-verify');
  const nonce = crypto.randomBytes(32).toString('hex');
  let res;
  try {
    res = await A.pinnedRequest(url, { path: `/attest/evidence?nonce=${nonce}`, key: me.key, cert: me.cert });
    if (res.status !== 200 || !res.json?.evidence) throw new Error(`HTTP ${res.status}${res.json?.code ? ` ${res.json.code}` : ''}`);
  } catch (e) {
    rep.fail('anchor reachable', e.code ?? e.message);
    return null;
  }
  const ev = res.json.evidence;
  rep.ok('anchor reachable', `${new URL(url).host} answered with evidence (TLS 1.3, hybrid post-quantum group only)`);
  if (ev?.v !== 1 || ev.role !== 'anchor' || ev.nonce !== nonce) { rep.fail('anchor evidence', 'wrong version, role or nonce'); return null; }
  (res.served === ev.tls_spki ? rep.ok : rep.fail)('anchor tls', res.served === ev.tls_spki ? 'server key = the attested tls_spki' : 'server key is not the attested tls_spki');
  let reportData;
  try { reportData = A.channelReportData({ role: 'anchor', tls_spki: ev.tls_spki, nonce }); } catch (e) { rep.fail('anchor evidence', e.message); return null; }
  return checkCvm(R, rep, { role: 'anchor', quote: ev.quote, event_log: ev.event_log, app_compose: ev.app_compose, collateral: ev.collateral, pccs, reportData, bindWhat: 'the anchor\'s TLS key and our nonce' }, { quoteVerifier, list, expected, now });
}
