import { PHALA_RULE_KIND, phalaRuleOf } from './phala-rule.js';
// Signed lists (R-G1, R-P3, R-G6, R-G7). A signed document is { body, sigs: [sig...] }: each sig a hybrid signature
// of canonical(body) under the document type's domain. The verifier is given the accepted release keys and a
// threshold (pilot: one key, threshold 1; R-G7: multi-signer before real money, and during a key rotation both keys
// are accepted). The client keeps the highest release-list version it has seen. Documents are verified after
// JSON.parse and re-canonicalisation: duplicate JSON keys resolve as in JS (last wins) on every IDYL side.
//
// Release list body:
//   { type: 'idyl.release-list', v: 1, version, issued_at, expires_at,
//     entries: [{ role: 'gateway'|'anchor', name, mrtd, rtmr0, rtmr1, rtmr2, compose_hash, app_id, kms_id }],
//     tcb_policy }
//   mrtd and rtmr0-2: 48-byte hex (OS image); compose_hash: 32-byte hex (sha256 of app-compose.json); app_id: hex
//   (dstack app id, 20 bytes); kms_id: '<name>:<hex id>' (dstack's key-provider event, attestation.js). Times in ms.
// AcceptedList body:
//   { type: 'idyl.accepted-list', v: 1, version, issued_at, expires_at,
//     entries: [{ provider, kind, measurement }], tcb_policy }
//   provider and kind are provider-tee's (e.g. kind 'tinfoil-config-digest'); measurement is an opaque string
//   compared exactly.
//   v0.4: also { provider: 'tinfoil', kind: 'project', route, value } (the pinned Tinfoil project of a route).
//   v0.7: also { provider: 'tinfoil', kind: 'release-rule', admits, project, <signing identity> } (R-P3 release rule).
//   v0.30: also { provider: 'near', kind: 'near-build-rule', measurement: <canonical JSON of the rule> } (R-P3 build rule, build-rule.js).
import { canonicalBytes } from './canonical.js';
import { DOMAIN, LIMITS } from './constants.js';
import { hybridSign, hybridVerify, fingerprint, fromReleaseKeyJson } from './hybrid-sig.js';
import { sha256, hex } from './bytes.js';
import { T, check } from './schema.js';
import { ProtocolError } from './errors.js';
import { TcbPolicy } from './tcb.js';
import { lintBuildRules } from './build-rule.js';

const H48 = T.hex(48);
export const ReleaseEntry = T.obj({
  role: T.oneOf('gateway', 'anchor'),
  name: T.nonEmpty(128),
  mrtd: H48, rtmr0: H48, rtmr1: H48, rtmr2: H48,
  compose_hash: T.hex(32),
  app_id: T.hex(20),
  kms_id: (v, p) => (typeof v === 'string' && /^[a-z0-9-]{1,32}:(?:[0-9a-f]{2}){0,1024}$/.test(v) ? v : T.lit('<name>:<hex id>')(v, p)),   // '<name>:<hex id>' from dstack's key-provider event (attestation.js)
});
const listBody = (type, entry) => T.obj({
  type: T.lit(type), v: T.lit(1),
  version: T.int(1), issued_at: T.int(0), expires_at: T.int(0),
  entries: T.arr(entry, 1024),
  tcb_policy: TcbPolicy,
});
export const ReleaseListBody = listBody('idyl.release-list', ReleaseEntry);
const MeasurementEntry = T.obj({ provider: T.nonEmpty(64), kind: T.nonEmpty(64), measurement: T.nonEmpty(4096) });
/**
 * v0.4 (not shipped yet): the Tinfoil project pinned per route, signed, so a client can re-check Tinfoil evidence
 * (provider-tee's routeProjects) without the gateway's config: { provider: 'tinfoil', kind: 'project', route, value }.
 * Not a measurement: matchers of measurements skip it. At most one per route.
 */
export const ProjectEntry = T.obj({ provider: T.lit('tinfoil'), kind: T.lit('project'), route: (v, p) => (typeof v === 'string' && /^tinfoil:[\x21-\x7e]{1,248}$/.test(v) ? v : T.lit('tinfoil:<route> (D\'s route id, as in the evidence)')(Symbol(), p)), value: T.nonEmpty(256) });
/**
 * v0.4 (2026-12-15, R-P6 H2): a NEAR model machine's workload pinned per model, as a measurement entry
 * { provider: 'near', kind: 'near-model-workload', measurement: '<upstream model>|<workload>' }. The workload string is
 * the provider module's (runningWorkload: the compose files running, from the quote-bound compose-manager log) and
 * compared by it as a whole. Readers treat it as an ordinary measurement entry (a malformed pin simply never matches:
 * the provider module fails closed);
 * the key ceremony refuses to sign one (lintAcceptedList): model and workload non-empty printable ASCII without
 * spaces, one '|', provider near.
 */
export const NEAR_WORKLOAD_KIND = 'near-model-workload';
export function parseNearWorkload(m) {
  if (typeof m !== 'string' || !/^[\x21-\x7b\x7d\x7e]{1,256}\|[\x21-\x7b\x7d\x7e]+$/.test(m)) return null;
  const bar = m.indexOf('|');
  return { model: m.slice(0, bar), workload: m.slice(bar + 1) };
}
/**
 * v0.7 (2026-12-20, R-P3 "Release rule"): a value of one measurement kind is accepted without being listed when it is
 * the one named in a release of `project`, signed by exactly this identity and present in the public transparency log
 * (idyl-provider-verify src/release-rule.js proves and matches it). Tinfoil only: any other provider, an unknown field
 * or a malformed one makes the whole list malformed. Every field is compared whole: no wildcard, prefix or default.
 *   admits 'tinfoil-config-digest': project 'tinfoil-inference/<model>'; signer = the registry scope URI in the signing
 *     certificate; signer_root = sha256 (hex) of the registry root's public key (SPKI DER) that issued it
 *   admits 'tinfoil-code-digest': project = the GitHub repository; project_id and owner_id = its numeric ids; issuer =
 *     the OIDC issuer; workflow = the workflow file; ref 'tag' = the workflow ran on refs/tags/<tag>, where <tag> is
 *     exactly the release tag the signed config names, without its build suffix (v0.15.9+gpu: v0.15.9)
 */
export const RELEASE_RULE_KIND = 'release-rule';
const matching = (re, what) => (v, p) => (typeof v === 'string' && v.length <= 256 && re.test(v) ? v : T.lit(what)(Symbol(), p));
const GithubId = matching(/^[1-9][0-9]{0,19}$/, 'decimal GitHub id');
export const ReleaseRuleEntry = (v, p) => (v?.admits === 'tinfoil-code-digest' ? CodeRule : ConfigRule)(v, p);
const ConfigRule = T.obj({
  provider: T.lit('tinfoil'), kind: T.lit(RELEASE_RULE_KIND), admits: T.lit('tinfoil-config-digest'),
  project: matching(/^tinfoil-inference\/[a-z0-9][a-z0-9.-]{0,99}$/, 'tinfoil-inference/<model>'),
  signer: matching(/^https:\/\/[a-z0-9.-]+(?:\/[A-Za-z0-9._-]+)+$/, 'https://<registry>/<scope>'),
  signer_root: T.hex(32),
});
const CodeRule = T.obj({
  provider: T.lit('tinfoil'), kind: T.lit(RELEASE_RULE_KIND), admits: T.lit('tinfoil-code-digest'),
  project: matching(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, '<owner>/<repository>'),
  project_id: GithubId, owner_id: GithubId,
  issuer: matching(/^https:\/\/[a-z0-9.-]+(?:\/[A-Za-z0-9._-]+)*$/, 'https://<OIDC issuer>'),
  workflow: matching(/^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/, '.github/workflows/<file>'),
  ref: T.lit('tag'),
});
/** The only signing identities a rule is signed for today (lintAcceptedList): Tinfoil's, as its releases show them. */
export const TINFOIL_RELEASE_IDENTITY = Object.freeze({
  'tinfoil-config-digest': Object.freeze({ signer: 'https://registry.tinfoil.sh/scopes/public', signer_root: '278fddc22c6778ebd43c4122cc5dd619c4622cea50bf393929df1384008b2bad' }),
  'tinfoil-code-digest': Object.freeze({ project: 'tinfoilsh/cvmimage', project_id: '902195777', owner_id: '168487856', issuer: 'https://token.actions.githubusercontent.com', workflow: '.github/workflows/release.yml', ref: 'tag' }),
});
/** Tinfoil's router enclave, for routes of kind `speech` only: the second code identity a rule is signed for. */
export const TINFOIL_ROUTER_IDENTITY = Object.freeze({ project: 'tinfoilsh/confidential-model-router', project_id: '1077094187', owner_id: '168487856', issuer: 'https://token.actions.githubusercontent.com', workflow: '.github/workflows/tinfoil-release-publish.yml', ref: 'tag' });
/** Sign-time checks of an AcceptedList body beyond its shape → list of problems (empty = fine). */
export function lintAcceptedList(body) {
  const out = [];
  (Array.isArray(body?.entries) ? body.entries : []).forEach((e, i) => {
    if (e?.kind === NEAR_WORKLOAD_KIND && (e.provider !== 'near' || parseNearWorkload(e.measurement) === null)) {
      out.push(`entries[${i}].measurement: near-model-workload is '<model>|<workload>' (provider near; printable ASCII, no spaces)`);
    }
    if (e?.kind === RELEASE_RULE_KIND) {
      const known = e.admits === 'tinfoil-code-digest' && e.project === TINFOIL_ROUTER_IDENTITY.project ? TINFOIL_ROUTER_IDENTITY : Object.hasOwn(TINFOIL_RELEASE_IDENTITY, String(e.admits)) ? TINFOIL_RELEASE_IDENTITY[e.admits] : {};
      const other = Object.keys(known).filter((k) => e[k] !== known[k]);
      if (e.provider !== 'tinfoil' || other.length || !Object.keys(known).length) out.push(`entries[${i}]: release-rule: not Tinfoil's known signing identity (${other.join(', ') || 'provider or admits'})`);
    }
  });
  if (Array.isArray(body?.entries) && body.entries.some(e => e?.kind === PHALA_RULE_KIND) && !phalaRuleOf(body.entries)) out.push('invalid or duplicate Phala Stable rule');
  out.push(...lintBuildRules(body?.entries));
  return out;
}
export const AcceptedEntry = (v, p) => (v?.kind === 'project' ? ProjectEntry : v?.kind === RELEASE_RULE_KIND ? ReleaseRuleEntry : MeasurementEntry)(v, p);
const AcceptedListShape = listBody('idyl.accepted-list', AcceptedEntry);
export const AcceptedListBody = (v, p) => {
  AcceptedListShape(v, p);
  const routes = v.entries.filter((e) => e.kind === 'project').map((e) => e.route);
  if (new Set(routes).size !== routes.length) throw new ProtocolError('bad_request', `${p}.entries: one project entry per route`);
  const rules = releaseRulesOf(v).map((e) => `${e.admits}|${e.project}`);
  if (new Set(rules).size !== rules.length) throw new ProtocolError('bad_request', `${p}.entries: one release rule per measurement kind and project`);
  return v;
};
/** v0.7: the release rules of an AcceptedList body. */
export const releaseRulesOf = (body) => (Array.isArray(body?.entries) ? body.entries : []).filter((e) => e?.kind === RELEASE_RULE_KIND);
/** v0.4: route → pinned Tinfoil project from a verified AcceptedList body (null when the list names none). */
export const routeProjectOf = (body, route) => (Array.isArray(body?.entries) ? body.entries : []).find((e) => e?.kind === 'project' && e.provider === 'tinfoil' && e.route === route)?.value ?? null;
const Sig = T.obj({ alg: T.str(64), key: T.hex(32), ed25519: T.b64(), ml_dsa_65: T.b64() });
export const SignedDoc = T.obj({ body: T.any(), sigs: T.arr(Sig, 16) });

const KINDS = {
  'idyl.release-list': { domain: DOMAIN.RELEASE_LIST, schema: ReleaseListBody, maxLife: LIMITS.RELEASE_LIST_EXPIRY_MS },
  'idyl.accepted-list': { domain: DOMAIN.ACCEPTED_LIST, schema: AcceptedListBody, maxLife: LIMITS.ACCEPTED_LIST_EXPIRY_MS },
};

/**
 * Sign a list body with one or more release keys (the signing tool and tests; the real key's custody is IDYL's).
 * To add a co-signature later: addSignature(doc, key).
 */
export function signList(body, releaseKeys, { deterministic = false } = {}) {
  const k = Object.hasOwn(KINDS, String(body?.type)) ? KINDS[body.type] : undefined;
  if (!k) throw new Error('signList: unknown type');
  check(k.schema, body, 'body');
  const keys = Array.isArray(releaseKeys) ? releaseKeys : [releaseKeys];
  return { body, sigs: keys.map((key) => hybridSign(key.secret, key.publicKey, k.domain, canonicalBytes(body), { deterministic })) };
}
export function addSignature(doc, releaseKey, { deterministic = false } = {}) {
  const k = Object.hasOwn(KINDS, String(doc?.body?.type)) ? KINDS[doc.body.type] : undefined;
  return { body: doc.body, sigs: [...doc.sigs, hybridSign(releaseKey.secret, releaseKey.publicKey, k.domain, canonicalBytes(doc.body), { deterministic })] };
}

/**
 * verifyList(doc, releaseKeys, { type, highestSeen, threshold = 1, now }) → { ok: true, body } | { ok: false, reason }
 * releaseKeys: one public key or an array of accepted ones; at least `threshold` distinct accepted keys must have
 * signed. highestSeen is required (0 only on a first run). reasons: 'args', 'malformed', 'signature', 'expired'
 * (expired, issued in the future, or valid longer than one expiry period), 'version' (lower than the highest seen).
 * The same version as the highest seen is accepted (re-fetch of the same list). Never throws.
 */
export function verifyList(doc, releaseKeys, { type, highestSeen, threshold = 1, now = Date.now() } = {}) {
  const k = Object.hasOwn(KINDS, String(type)) ? KINDS[type] : undefined;
  const keys = Array.isArray(releaseKeys) ? releaseKeys : [releaseKeys];
  if (!k || !Number.isSafeInteger(highestSeen) || highestSeen < 0 || !Number.isSafeInteger(threshold) || threshold < 1 || keys.length < threshold) return { ok: false, reason: 'args' };
  try { check(SignedDoc, doc, 'list'); check(k.schema, doc.body, 'list.body'); } catch { return { ok: false, reason: 'malformed' }; }
  let msg;
  try { msg = canonicalBytes(doc.body); } catch { return { ok: false, reason: 'malformed' }; }
  const signers = new Set();
  for (const k0 of keys) {
    // A key may also be given as the key holder's public file (ceremony `<name>.public.json`: { alg, pem, mlDsa65,
    // fingerprint }), as pasted into a measured config; it is read with its fingerprint checked, else skipped.
    let pk, fp;
    try { pk = typeof k0?.pem === 'string' ? fromReleaseKeyJson(k0) : k0; fp = fingerprint(pk); } catch { continue; }
    if (doc.sigs.some((sig) => hybridVerify(pk, k.domain, msg, sig))) signers.add(fp);
  }
  if (signers.size < threshold) return { ok: false, reason: 'signature' };
  const b = doc.body;
  if (b.expires_at <= now || b.issued_at > now + LIMITS.CLOCK_SKEW_MS || b.issued_at > b.expires_at || b.expires_at - b.issued_at > k.maxLife) return { ok: false, reason: 'expired' };
  if (b.version < highestSeen) return { ok: false, reason: 'version' };
  return { ok: true, body: b };
}

/** The release hash (G7, R-G8): sha256 over the canonical identity of a release-list entry. Hex. */
export function releaseHash(entry) {
  const { mrtd, rtmr0, rtmr1, rtmr2, compose_hash, app_id, kms_id } = entry;
  return hex(sha256(DOMAIN.RELEASE_HASH, Buffer.from([0]), canonicalBytes({ mrtd, rtmr0, rtmr1, rtmr2, compose_hash, app_id, kms_id })));
}

/** The gateway entry whose identity equals `id` in all four parts (R-G1), or null. */
export function matchRelease(body, id, role = 'gateway') {
  return body.entries.find((e) => e.role === role && e.mrtd === id.mrtd && e.rtmr0 === id.rtmr0 && e.rtmr1 === id.rtmr1 && e.rtmr2 === id.rtmr2
    && e.compose_hash === id.compose_hash && e.app_id === id.app_id && e.kms_id === id.kms_id) || null;
}

/**
 * Compatibility (v0.4, 2026-12-15): fields of signed list bodies added after v0.2, with the minor version that
 * added them. A signed list cannot be tailored per client, so a list may carry such a field only once every client
 * still supported knows it (an older client refuses the whole list, and with it G0). minProtoOf(body) is the oldest
 * client version that accepts the body; the key ceremony shows it before signing.
 */
export const LIST_FIELDS_SINCE = Object.freeze([
  { path: ['tcb_policy', 'amd_sev_snp'], since: 3 },
  { path: ['tcb_policy', 'amd_sev_snp', 'previous'], since: 5 },
  { path: ['tcb_policy', 'provider_grace'], since: 5 },
]);
/** Entry kinds added later (v0.4: Tinfoil project entries and NEAR workload pins in the AcceptedList, v0.7: release rules; only gateways and v0.4+ apps read that list). */
export const LIST_ENTRY_KINDS_SINCE = Object.freeze([{ type: 'idyl.accepted-list', kind: 'project', since: 4 }, { type: 'idyl.accepted-list', kind: 'near-model-workload', since: 4 }, { type: 'idyl.accepted-list', kind: 'release-rule', since: 7 }]);
/**
 * Apps read the release list at G0; the AcceptedList is read only by gateways (upgraded first) and by the re-check
 * of v0.4+ apps, so only a field above v0.4 counts (else 0). The TCB policy is the same in both lists (R-G6), so a policy field
 * still reaches apps through the release list.
 */
export function minProtoOf(body) {
  const release = body?.type === 'idyl.release-list';
  let min = 0;
  for (const f of LIST_FIELDS_SINCE) {
    let o = body;
    for (const k of f.path) o = o == null ? undefined : o[k];
    if (o !== undefined) min = Math.max(min, f.since);
  }
  for (const k of LIST_ENTRY_KINDS_SINCE) if (body?.type === k.type && Array.isArray(body.entries) && body.entries.some((e) => e?.kind === k.kind)) min = Math.max(min, k.since);
  // AcceptedList: the re-check of v0.4+ apps reads it; only a field above v0.4 matters (the ceremony warns).
  return release ? min : (min > 4 ? min : 0);
}
