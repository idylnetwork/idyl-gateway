// Tests of the IDYL verify tool, offline: a release list signed with a key made here, the compose_hash from a given
// digest (against release-entry.mjs itself), and a local HTTPS gateway serving a FAKE attestation. The CLI must refuse
// the fake quote; only a test-injected fake quote verifier lets the other checks run, to prove they catch tampering.
//   node --test tools/verify/test/        (from the repository root)
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { run } from '../idyl-verify-cli.mjs';
import { findRepo, loadRepo } from '../lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '../idyl-verify-cli.mjs');
const ROOT = process.env.IDYL_REPO ?? findRepo(HERE);
const R = await loadRepo(ROOT);
const P = R.P;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'idyl-verify-test-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const write = (name, v) => { const f = path.join(TMP, name); fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v)); return f; };

const DIGEST = `sha256:${'ab'.repeat(32)}`;
const CODE = 'c0'.repeat(32); // the gateway image's code hash (label idyl.code_sha256)
const OS = R.osm['dstack-0.6.7/tdx.small'];
const KMS = Object.values(R.osm.kms)[0];
const APP_ID = 'c0ffee'.padEnd(40, '1');
const KEY = P.hybridKeygen(crypto.createHash('sha512').update('idyl verify cli test release key').digest());
const OTHER = P.hybridKeygen(crypto.createHash('sha512').update('another key').digest());
const NOW = Date.now();
const H = 3600_000;

const APP_COMPOSE = R.gw.canonicalJson(R.gw.canonicalAppCompose({ imageDigest: DIGEST, codeSha256: CODE, keyProviderId: KMS.key_provider_id }));
const ENTRY = { role: 'gateway', name: 'idyl-gateway-tee-test', mrtd: OS.mrtd, rtmr0: OS.rtmr0, rtmr1: OS.rtmr1, rtmr2: OS.rtmr2, compose_hash: R.gw.composeHash(APP_COMPOSE), app_id: APP_ID, kms_id: KMS.kms_id };
const body = (o = {}) => ({ type: 'idyl.release-list', v: 1, version: 3, issued_at: NOW - H, expires_at: NOW + 48 * H, entries: [ENTRY], tcb_policy: P.DEFAULT_TCB_POLICY, ...o });
const LIST = P.signList(body(), KEY);
const LIST_F = write('list.json', LIST);
const KEY_F = write('key.json', KEY.publicKey);

/** Run the CLI in-process, capturing its lines. */
async function cli(args, deps = {}) {
  const lines = [];
  const code = await run([...args, '--repo', ROOT], { out: (s) => lines.push(s), ...deps });
  return { code, lines, text: lines.join('\n') };
}

test('list: a list signed by the given key verifies and its entries are printed', async () => {
  const r = await cli(['list', '--file', LIST_F, '--keys', KEY_F]);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /^OK release list: signature valid, version 3/m);
  assert.match(r.text, new RegExp(`compose_hash ${ENTRY.compose_hash}`));
  assert.match(r.text, /OS image dstack-0\.6\.7\/tdx\.small/);
  assert.match(r.text, new RegExp(`release hash ${P.releaseHash(ENTRY)}`));
});

test('list: the real CLI process exits 0 / 1 (child process)', () => {
  assert.equal(execFileSync(process.execPath, [CLI, 'list', '--file', LIST_F, '--keys', KEY_F, '--repo', ROOT]).toString().split('\n')[1].slice(0, 15), 'OK release list');
  assert.throws(() => execFileSync(process.execPath, [CLI, 'list', '--file', LIST_F, '--keys', write('other.json', OTHER.publicKey), '--repo', ROOT], { stdio: 'pipe' }), (e) => e.status === 1 && /FAIL release list: not signed/.test(e.stdout));
});

test('list: tampered, wrongly signed, expired lists and a missing key all FAIL', async () => {
  const tampered = structuredClone(LIST);
  tampered.body.entries[0].compose_hash = 'ff'.repeat(32);
  let r = await cli(['list', '--file', write('t.json', tampered), '--keys', KEY_F]);
  assert.equal(r.code, 1);
  assert.match(r.text, /^FAIL release list: not signed by enough/m);
  r = await cli(['list', '--file', LIST_F, '--keys', write('o.json', OTHER.publicKey)]);
  assert.match(r.text, /^FAIL release list: not signed/m);
  r = await cli(['list', '--file', write('e.json', P.signList(body({ issued_at: NOW - 100 * H, expires_at: NOW - H }), KEY)), '--keys', KEY_F]);
  assert.match(r.text, /^FAIL release list: expired/m);
  r = await cli(['list', '--file', LIST_F, '--keys', KEY_F, '--threshold', '2']);
  assert.match(r.text, /^FAIL release list: not enough release keys/m);
  // Two keys, threshold 2: co-signed list passes.
  const both = P.signList(body(), [KEY, OTHER]);
  r = await cli(['list', '--file', write('b.json', both), '--keys', `${KEY_F},${write('o2.json', [OTHER.publicKey])}`, '--threshold', '2']);
  assert.equal(r.code, 0, r.text);
});

test('rebuild --image-digest --code-sha256: compose_hash equals release-entry.mjs output for the same digest and code', async () => {
  const r = await cli(['rebuild', '--image-digest', DIGEST, '--code-sha256', CODE, '--write-app-compose', path.join(TMP, 'ac.json')]);
  assert.equal(r.code, 0, r.text);
  const re = JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'deploy/gateway-tee/release-entry.mjs'), '--image-digest', DIGEST, '--code-sha256', CODE]).toString());
  assert.match(r.text, new RegExp(`^OK compose_hash \\(gateway, kms [\\w-]+\\): ${re.entry.compose_hash}$`, 'm'));
  assert.equal(fs.readFileSync(path.join(TMP, 'ac.json'), 'utf8'), APP_COMPOSE);
  const an = await cli(['rebuild', '--role', 'anchor', '--image-digest', DIGEST]);
  const are = JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'deploy/anchor-tee/release-entry.mjs'), '--image-digest', DIGEST]).toString());
  assert.match(an.text, new RegExp(`compose_hash \\(anchor, kms [\\w-]+\\): ${are.entry.compose_hash}`));
  assert.equal((await cli(['rebuild', '--image-digest', 'sha256:zz'])).code, 1);
  // A gateway digest without its code hash (or with the all-zero placeholder) cannot give the measured compose.
  for (const extra of [[], ['--code-sha256', '0'.repeat(64)], ['--code-sha256', 'C0'.repeat(32)]]) {
    const x = await cli(['rebuild', '--image-digest', DIGEST, ...extra]);
    assert.equal(x.code, 1, x.text);
    assert.match(x.text, /^FAIL gateway image: a gateway digest needs its code hash/m);
  }
});

test('rebuild: uses build-image.mjs output (injected builder) and refuses an incomplete build', async () => {
  const build = () => ({ complete: true, manifest_digest: DIGEST, base: { image: 'node@sha256:x' }, app_layer_diff_id: 'sha256:y', code_sha256: CODE, app_layer_files: 1, skipped: [] });
  let r = await cli(['rebuild'], { build });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, new RegExp(`^OK gateway image: rebuilt from git HEAD: ${DIGEST}`, 'm'));
  assert.match(r.text, new RegExp(`code hash ${CODE}`));
  r = await cli(['rebuild', '--code-sha256', 'c1'.repeat(32)], { build });
  assert.equal(r.code, 1);
  assert.match(r.text, /^FAIL gateway image: rebuild's code hash .* differs from the given --code-sha256/m);
  r = await cli(['rebuild'], { build: () => ({ ...build(), complete: false, skipped: ['x'] }) });
  assert.equal(r.code, 1);
  r = await cli(['rebuild'], { build: () => ({ ...build(), code_sha256: undefined }) });
  assert.equal(r.code, 1);
  assert.match(r.text, /^FAIL gateway image: rebuild gave no code hash/m);
});

// ---- a local HTTPS gateway serving a FAKE attestation ------------------------------------------------------------

const { newTlsIdentity } = await import(new URL(`file://${path.join(ROOT, 'services/anchor/src/cert.js')}`).href);
const { reportDataV2 } = await import(new URL(`file://${path.join(ROOT, 'services/gateway-tee/src/protocol.js')}`).href);
const TLS_ID = newTlsIdentity('localhost');
const CA_F = write('ca.pem', TLS_ID.cert);
const TLS_SPKI = crypto.createHash('sha256').update(new crypto.X509Certificate(TLS_ID.cert).publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
const HPKE = Buffer.from(P.xwingKeygen(crypto.createHash('sha256').update('hpke').digest()).publicKey);
const SIG = P.hybridKeygen(crypto.createHash('sha512').update('evidence').digest()).publicKey;
const BOOT = crypto.createHash('sha256').update('boot').digest('hex').slice(0, 32);

// withCode (?code=1): the gateway reports the code it runs (CODE, the label of every compose here) and report_data v2
// binds it, as the real gateway does; a client's G0 asks for it.
function fakeAttestation(nonce, { appCompose = APP_COMPOSE, appId = APP_ID, os = OS, spki = TLS_SPKI, withCode = false, code = CODE, bound = code } = {}) {
  const events = [
    P.runtimeEvent('app-id', Buffer.from(appId, 'hex')),
    P.runtimeEvent('compose-hash', crypto.createHash('sha256').update(appCompose).digest()),
    P.runtimeEvent('key-provider', Buffer.from(JSON.stringify({ name: 'kms', id: KMS.key_provider_id }))),
  ];
  const att = { v: 1, event_log: events, app_compose: appCompose, hpke_pub: HPKE.toString('base64'), tls_spki: spki, sig_pub: SIG, boot_id: BOOT, key_id: P.keyIdOf(HPKE), nonce, collateral: null };
  const fields = { hpke_pub: att.hpke_pub, tls_spki: spki, sig_pub: SIG, boot_id: BOOT, nonce };
  if (withCode && code !== null) att.code_sha256 = code;
  const rd = (withCode && code !== null ? reportDataV2(fields, bound) : P.reportDataFor(fields)).toString('hex');
  att.quote = P.makeFakeQuote({ mrtd: os.mrtd, rtmr0: os.rtmr0, rtmr1: os.rtmr1, rtmr2: os.rtmr2, rtmr3: P.replayRtmr(events, 3), report_data: rd, status: 'UpToDate', advisory_ids: [] });
  return att;
}

let mode = {};
const server = https.createServer({ key: TLS_ID.key, cert: TLS_ID.cert, ecdhCurve: P.HYBRID_TLS_GROUPS.join(':'), minVersion: 'TLSv1.3' }, (req, res) => {
  const u = new URL(req.url, 'https://localhost');
  const send = (v) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
  if (u.pathname === P.HTTP.ATTESTATION) return send(fakeAttestation(mode.nonce ?? u.searchParams.get('nonce'), { ...mode, withCode: u.searchParams.get('code') === '1' }));
  if (u.pathname === P.HTTP.RELEASE_LIST) return send(LIST);
  res.writeHead(404).end();
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
server.unref();
const GW = `https://localhost:${server.address().port}`;
const fakeQuoteVerifier = async (q) => P.parseFakeQuote(q); // TEST ONLY: the CLI itself never accepts a fake quote

test('attest: the production quote check refuses the FAKE quote (exit 1)', async () => {
  mode = {};
  const r = await cli(['verify', '--gateway', GW, '--list', LIST_F, '--keys', KEY_F, '--ca', CA_F, '--image-digest', DIGEST, '--code-sha256', CODE]);
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, /^OK tls: group X25519MLKEM768/m);
  assert.match(r.text, /^FAIL quote: FAKE test quote/m);
  assert.doesNotMatch(r.text, /^OK G0/m);
});

test('verify (injected fake quote verifier): every other check passes, G0 included', async () => {
  mode = {};
  const r = await cli(['verify', '--gateway', GW, '--list', LIST_F, '--keys', KEY_F, '--ca', CA_F, '--image-digest', DIGEST, '--code-sha256', CODE], { quoteVerifier: fakeQuoteVerifier });
  assert.equal(r.code, 0, r.text);
  for (const item of ['release list', 'gateway reachable', 'attestation format', 'tls', 'quote', 'tcb', 'event log', 'app-compose', 'key binding', 'os image', 'kms', 'canonical compose', 'release entry', 'source', 'code hash', 'G0']) {
    assert.match(r.text, new RegExp(`^OK ${item}:`, 'm'), item);
  }
  // Without --list, verify fetches the list from the gateway; it still must verify under the given key.
  const f = await cli(['verify', '--gateway', GW, '--keys', KEY_F, '--ca', CA_F, '--image-digest', DIGEST, '--code-sha256', CODE], { quoteVerifier: fakeQuoteVerifier });
  assert.equal(f.code, 0, f.text);
  // attest without a list: no FAIL, but SKIPs → exit 3.
  const a = await cli(['attest', '--gateway', GW, '--ca', CA_F, '--keys', KEY_F], { quoteVerifier: fakeQuoteVerifier });
  assert.equal(a.code, 3, a.text);
  assert.match(a.text, /^SKIP release entry/m);
});

test('verify: tampering is caught (other image, other app id, other OS, replayed nonce, other TLS key)', async () => {
  const go = async (m, extra = []) => { mode = m; const r = await cli(['verify', '--gateway', GW, '--list', LIST_F, '--keys', KEY_F, '--ca', CA_F, ...extra], { quoteVerifier: fakeQuoteVerifier }); mode = {}; return r; };
  let r = await go({}, ['--image-digest', `sha256:${'cd'.repeat(32)}`, '--code-sha256', CODE]);
  assert.match(r.text, /^FAIL source: compose_hash differs/m);
  // Same image digest, other code hash: the measured compose names other code, so the source check fails too.
  r = await go({}, ['--image-digest', DIGEST, '--code-sha256', 'c1'.repeat(32)]);
  assert.match(r.text, /^FAIL source: compose_hash differs/m);
  const other = R.gw.canonicalJson(R.gw.canonicalAppCompose({ imageDigest: `sha256:${'cd'.repeat(32)}`, codeSha256: CODE, keyProviderId: KMS.key_provider_id }));
  r = await go({ appCompose: other }, ['--image-digest', DIGEST, '--code-sha256', CODE]);
  assert.match(r.text, /^FAIL release entry/m);
  assert.match(r.text, /^FAIL G0: .*g0_release/m);
  r = await go({ appId: 'ee'.repeat(20) }, ['--image-digest', DIGEST, '--code-sha256', CODE]);
  assert.match(r.text, /^FAIL release entry/m);
  r = await go({ appCompose: `${APP_COMPOSE} ` }, ['--image-digest', DIGEST, '--code-sha256', CODE]);
  assert.match(r.text, /^FAIL canonical compose/m);
  r = await go({ os: { ...OS, rtmr1: 'aa'.repeat(48) } }, ['--image-digest', DIGEST, '--code-sha256', CODE]);
  assert.match(r.text, /^FAIL os image/m);
  r = await go({ nonce: 'aa'.repeat(32) });
  assert.match(r.text, /^FAIL attestation format: does not echo our nonce/m);
  r = await go({ spki: 'bb'.repeat(32) }, ['--image-digest', DIGEST, '--code-sha256', CODE]);
  assert.match(r.text, /^FAIL tls: /m);
  assert.match(r.text, /^FAIL G0: .*g0_tls_spki/m);
  for (const x of [r]) assert.equal(x.code, 1);
  // Code hash: other code under the attested compose (a stale container), a hash report_data does not bind, a
  // gateway that ignores ?code=1 although its compose names code.
  r = await go({ code: 'dd'.repeat(32) }, ['--image-digest', DIGEST, '--code-sha256', CODE]);
  assert.match(r.text, /^FAIL code hash: the gateway reports code d{64}, the measured compose names c0/m);
  assert.match(r.text, /^FAIL G0: .*g0_code/m);
  r = await go({ bound: 'dd'.repeat(32) }, ['--image-digest', DIGEST, '--code-sha256', CODE]);
  assert.match(r.text, /^OK code hash/m);
  assert.match(r.text, /^FAIL key binding/m);
  r = await go({ code: '0'.repeat(64) }, ['--image-digest', DIGEST, '--code-sha256', CODE]);
  assert.match(r.text, /^FAIL code hash: the gateway reports code 0{64}/m);
  r = await go({ code: null }, ['--image-digest', DIGEST, '--code-sha256', CODE]);
  assert.match(r.text, /^FAIL code hash: the compose names code (c0){32} but the gateway did not report/m);
  assert.match(r.text, /^FAIL G0: .*g0_code/m);
});

test('verify: no rebuild and no digest is reported as not checked, never as passed', async () => {
  mode = {};
  const r = await cli(['verify', '--gateway', GW, '--list', LIST_F, '--keys', KEY_F, '--ca', CA_F], { quoteVerifier: fakeQuoteVerifier });
  assert.equal(r.code, 3, r.text);
  assert.match(r.text, /^SKIP gateway image: not rebuilt/m);
  assert.doesNotMatch(r.text, /^OK source/m);
});

test('attest --anchor: the anchor\'s attested-channel evidence is checked the same way', async () => {
  const A = await R.imp('services/anchor/src/attested.js');
  const ac = R.gw.canonicalJson(R.an.canonicalAnchorAppCompose({ imageDigest: DIGEST, keyProviderId: KMS.key_provider_id }));
  const events = [
    P.runtimeEvent('app-id', Buffer.from(APP_ID, 'hex')),
    P.runtimeEvent('compose-hash', crypto.createHash('sha256').update(ac).digest()),
    P.runtimeEvent('key-provider', Buffer.from(JSON.stringify({ name: 'kms', id: KMS.key_provider_id }))),
  ];
  const quoter = {
    async getQuote(rd) { return { quote: P.makeFakeQuote({ mrtd: OS.mrtd, rtmr0: OS.rtmr0, rtmr1: OS.rtmr1, rtmr2: OS.rtmr2, rtmr3: P.replayRtmr(events, 3), report_data: rd.toString('hex'), status: 'UpToDate', advisory_ids: [] }), event_log: events }; },
    async info() { return { app_compose: ac }; },
  };
  let sawClientCert = false;
  const anchor = https.createServer({ key: TLS_ID.key, cert: TLS_ID.cert, requestCert: true, rejectUnauthorized: false, ecdhCurve: P.HYBRID_TLS_GROUPS.join(':'), minVersion: 'TLSv1.3' }, async (req, res) => {
    sawClientCert = !!req.socket.getPeerX509Certificate();
    const nonce = new URL(req.url, 'https://x').searchParams.get('nonce');
    const evidence = await A.makeEvidence({ quoter, role: 'anchor', tls_spki: TLS_SPKI, nonce });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ evidence, challenge: 'x' }));
  });
  await new Promise((ok) => anchor.listen(0, '127.0.0.1', ok));
  try {
    const anchorEntry = { ...ENTRY, role: 'anchor', name: 'idyl-anchor-tee-test', compose_hash: R.gw.composeHash(ac) };
    const lf = write('al.json', P.signList(body({ entries: [ENTRY, anchorEntry] }), KEY));
    const url = `https://localhost:${anchor.address().port}`;
    let r = await cli(['attest', '--anchor', url, '--list', lf, '--keys', KEY_F, '--anchor-image-digest', DIGEST], { quoteVerifier: fakeQuoteVerifier });
    assert.equal(r.code, 0, r.text);
    assert.ok(sawClientCert, 'a throwaway client certificate was presented');
    for (const item of ['anchor reachable', 'anchor tls', 'quote', 'event log', 'key binding', 'canonical compose', 'release entry', 'source']) assert.match(r.text, new RegExp(`^OK ${item}:`, 'm'), item);
    r = await cli(['attest', '--anchor', url, '--list', lf, '--keys', KEY_F]);
    assert.match(r.text, /^FAIL quote: FAKE test quote/m);
    assert.equal(r.code, 1);
  } finally {
    anchor.close();
  }
});
