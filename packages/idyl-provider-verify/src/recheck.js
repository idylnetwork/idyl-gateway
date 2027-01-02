// Client-side re-check of provider evidence (R-K2: "Desktop and SDK/broker re-check provider evidence fully").
// For idyl-verify's recheckEvidence: createClient({ providerVerifiers }) calls
//   providerVerifiers[provider](provider_evidence_b64, bundleBody) → { ok: true } | { ok: false, reason }
// where provider = the bundle's route id prefix before ':' (route ids are `<provider>:<upstream model>`).
//
// What a re-check establishes: the provider evidence the gateway signed a hash of (A checks that hash) belongs to the
// bundle (route, enclave key, checked_at, AcceptedList version), and the attestation inside it verifies on its own,
// judged at the gateway's checked_at (freshness means "checked by the gateway at checked_at": a cached check cannot
// carry a client nonce, R-K2): CPU quote and provenance, GPU tokens from NVIDIA, the enclave key bound in it, the
// measurements equal to what the evidence names, and in the signed AcceptedList of the evidence's version (required) or
// admitted by a release rule in it, whose release evidence is inside the same document and verified here again; or, for NEAR,
// by the build rule in it (build-rule.js), judged again from the configuration and the build proofs that lie in the evidence.
// No network at all: every input is passed in (evidence bytes, the signed AcceptedList and its TCB policy, the release
// keys and threshold, NVIDIA's JWKS) or bundled in the evidence (Intel collateral, NRAS tokens, provider documents).
// NVIDIA's NRAS keys: the keys in the evidence (`nras_keys`) are used only when their x5c chain verifies offline to
// the pinned NVIDIA root at checked_at and NVIDIA's CRL in the evidence (`nras_crl`) does not revoke the intermediate
// (nvidiaKeysOf); the JWKS the app fetched itself is the fallback. A key
// is never taken from the evidence on the gateway's word. Neither → `jwks_missing`. Never throws.
import { decodeEvidence } from './evidence.js';
import { MEASUREMENT_KINDS, ROUTER_KINDS } from './constants.js';
import { verifyList, RELEASE_RULE_KIND, TINFOIL_ROUTER_IDENTITY } from '../../idyl-protocol/src/lists.js';
import { verifyNrasTokens, nvidiaKeysOf } from './nras.js';
import { evaluateMachine } from './g4.js';
import { verifyDocument, verifyRouter, defaultTinfoilVerifier, PROJECT_RE } from './tinfoil.js';
import { stableAdmits, verifyStable } from './phala-release.js';
import { PHALA_COMPOSE } from '../../idyl-protocol/src/phala-rule.js';
import { releaseAdmits } from './release-rule.js';
import { buildAdmits, NOT_DECIDED } from './build-rule.js';
import { recheck as nearRecheck } from './near.js';
import { recheck as phalaRecheck } from './phala.js';

function commonChecks(ev, body, provider) {
  if (ev.provider !== provider) return 'provider';
  for (const k of ['route', 'enclave_key', 'checked_at', 'accepted_list_version']) if (ev[k] !== body?.[k]) return k;
  if (body?.tcb_policy_version != null && ev.tcb_policy_version !== body.tcb_policy_version) return 'tcb_policy_version';
  if (!String(ev.route).startsWith(`${provider}:`)) return 'route';
  return null;
}

// Listed, or admitted by a release rule of the same signed list (R-P3): `releases` are the ones this re-check proved
// itself from the evidence document, never the gateway's word.
function listCheck(provider, measurements, body, releases = null, kinds = MEASUREMENT_KINDS[provider]) {
  for (const kind of kinds) {
    const ok = body.entries?.some((e) => e.provider === provider && e.kind === kind && e.measurement === measurements?.[kind])
      || releaseAdmits(body.entries, provider, kind, measurements?.[kind], releases?.[kind])
      || stableAdmits(body.entries, provider, kind, measurements?.[kind], releases?.[kind])
      || buildAdmits(body.entries, provider, kind, measurements?.[kind], releases?.[kind]);
    // a rule for this kind exists, but this build could not read the release in the evidence: not judged, never ok
    if (!ok && provider === 'tinfoil' && !releases?.[kind] && body.entries?.some((e) => e.kind === RELEASE_RULE_KIND && e.admits === kind)) return 'release_unreadable';
    if (!ok) return 'measurement_not_accepted';
  }
  return null;
}

/**
 * The AcceptedList the evidence names, verified like the gateway verifies it (release-key signature, valid at the
 * gateway's checked_at), with the same version; its signed TCB policy is the one the re-check applies (R-G6), and its
 * version must be the evidence's tcb_policy_version. → { body } | { reason }
 */
function signedListFor(ev, getDoc, releaseKeys, threshold) {
  const doc = typeof getDoc === 'function' ? getDoc(ev.accepted_list_version) : null;
  if (!doc) return { reason: 'accepted_list_missing' };
  const keys = Array.isArray(releaseKeys) ? releaseKeys : releaseKeys ? [releaseKeys] : [];
  if (keys.length === 0) return { reason: 'no_release_key' };
  const r = verifyList(doc, keys, { type: 'idyl.accepted-list', highestSeen: 0, threshold, now: ev.checked_at });
  if (!r.ok) return { reason: `accepted_list_${r.reason}` };
  if (r.body.version !== ev.accepted_list_version) return { reason: 'accepted_list_version' };
  if (r.body.tcb_policy?.version !== ev.tcb_policy_version) return { reason: 'tcb_policy_version' };
  return { body: r.body };
}

/** NVIDIA's JWKS as the client holds it: a non-empty array of keys, or a JWKS document { keys: [...] }. */
function jwksKeys(jwks) {
  const keys = Array.isArray(jwks) ? jwks : Array.isArray(jwks?.keys) ? jwks.keys : null;
  return keys && keys.length > 0 ? keys : null;
}

/**
 * createProviderVerifiers({ releaseKeys, releaseThreshold?, acceptedList, routeProjects, jwks, tinfoilVerifier?,
 *   extra? }) → { tinfoil, near, phala }
 *   releaseKeys: the release public key(s) the client trusts (they sign the AcceptedList, R-G7). Required.
 *   releaseThreshold: distinct release keys that must have signed it (release_threshold; default 1).
 *   acceptedList: (version) → the signed AcceptedList doc of that version (e.g. the one served at /v1/accepted-list).
 *     Required: its signed TCB policy is the one applied, and the measurements must be in it.
 *   routeProjects: route_id → Tinfoil project from the measured route config (required for Tinfoil evidence).
 *   jwks: NVIDIA's JWKS (the keys of https://nras.attestation.nvidia.com/.well-known/jwks.json, as an array or the
 *     document), obtained by the client itself. Optional since the evidence carries chain-verified keys
 *     (nras_keys); the fallback for evidence without them or with a chain this build cannot verify.
 *   nrasCrl: NVIDIA's CRL for the NRAS intermediates (PEM, https://crl.ndis.nvidia.com/crl-nras/nv-nras-l1-root.crl),
 *     fetched by the app itself (optional, recommended): counted with the evidence's copy, so a gateway cannot hide a
 *     revocation by replaying an older CRL (each lives a year).
 *   tinfoilVerifier: { lib, v } (default: @tinfoilsh/verifier with its embedded trust material); extra: overrides per
 *   provider (tests).
 * Each verifier: (provider_evidence_b64, bundleBody) → Promise<{ ok: true } | { ok: false, reason }>, never throws.
 */
/**
 * The NRAS keys for one evidence: chain-verified evidence keys first, then the app's JWKS (kid not already given).
 * → { keys } | { reason }. Evidence keys that fail their chain are ignored when the app has keys (e.g. a newer NVIDIA
 * intermediate than this build pins); with no app keys the chain failure is the reason.
 */
function nrasKeysFor(evKeys, appKeys, checkedAt, crl, appCrls = [], root = undefined) {
  let own = [];
  let why = null;
  if (evKeys != null) {
    try {
      own = nvidiaKeysOf(evKeys, { now: checkedAt, crl, appCrl: appCrls, ...(root ? { root } : {}) });
    } catch (e) {
      why = e?.term ? `${e.term}:${e.reason}` : 'gpu:nras_key_format';
    }
  }
  if (why === 'gpu:nras_key_revoked') return { reason: why }; // NVIDIA revoked the intermediate: no fallback overrides it
  const kids = new Set(own.map((k) => k.kid));
  const keys = [...own, ...(appKeys ?? []).filter((k) => !kids.has(k?.kid))];
  if (keys.length > 0) return { keys };
  // Only a cryptographic failure (a leaf the pinned NVIDIA intermediate did not sign, a key that is not the leaf's) or
  // a leaf outside its validity at checked_at is a verdict; anything else (an intermediate this build does not pin,
  // a format NVIDIA changed) is not judged, like a missing JWKS, never 'invalid'.
  const judged = ['gpu:nras_key_signature', 'gpu:nras_key_mismatch', 'gpu:nras_key_expired', 'gpu:nras_key_revoked'];
  return { reason: judged.includes(why) ? why : 'jwks_missing' };
}

/**
 * A failure's reason. `gpu:jwt_key` (no NVIDIA key with the token's kid among those this check could use: NVIDIA's
 * leaves rotate every 12 h) is not a verdict → 'jwks_missing' (not judged). The nras_key_* verdicts are best-effort:
 * a gateway can always get 'not judged' by omitting its keys, never 'ok' for forged tokens.
 */
const reasonOf = (e) => (!e?.term ? 'malformed' : e.term === 'gpu' && e.reason === 'jwt_key' ? 'jwks_missing' : `${e.term}:${e.reason}`);

// TEST ONLY: a substitute NVIDIA root (not exported by index.js, never an option a config object could carry). The hook
// works only under Node's test runner (NODE_TEST_CONTEXT, set by `node --test`); anywhere else it throws, so production
// always uses the pinned root.
const testRoot = { cert: null };
export const TEST_HOOKS = Object.freeze({
  setNrasRoot(cert) {
    if (typeof process === 'undefined' || !process.env?.NODE_TEST_CONTEXT) throw new Error('test hook outside the test runner');
    testRoot.cert = cert ?? null;
  },
});

export function createProviderVerifiers({ releaseKeys = [], releaseThreshold = 1, jwks = null, nrasCrl = null, acceptedList = null, extra = {}, tinfoilVerifier = null, routeProjects = null } = {}) {
  const keys = jwksKeys(jwks);
  const appCrls = typeof nrasCrl === 'string' ? [nrasCrl] : []; // NVIDIA's CRL as the app fetched it (optional)

  async function tinfoil(evidenceB64, body) {
    try {
      const ev = decodeEvidence(evidenceB64);
      // Which kind of machine this route may be is the signed list's word (its project entry), never the evidence's.
      const pinned = typeof routeProjects === 'function' ? routeProjects(body?.route) : null;
      if (pinned === TINFOIL_ROUTER_IDENTITY.project) return await router(ev, body);
      const nk = nrasKeysFor(ev.data?.nras_keys, keys, ev.checked_at, ev.data?.nras_crl, appCrls, testRoot.cert);
      if (!nk.keys) return { ok: false, reason: nk.reason };
      const bad = commonChecks(ev, body, 'tinfoil');
      if (bad) return { ok: false, reason: bad };
      const sl = signedListFor(ev, acceptedList, releaseKeys, releaseThreshold);
      if (!sl.body) return { ok: false, reason: sl.reason };
      const tcbPolicy = sl.body.tcb_policy;
      const d = ev.data ?? {};
      if (!PROJECT_RE.test(d.project ?? '') || typeof d.document !== 'string' || typeof d.nonce !== 'string' || d.nonce !== ev.nonce) return { ok: false, reason: 'data' };
      // The project is pinned per route in the measured route config (G4 measurement, R-P6), never taken from the
      // evidence alone: routeProjects(route_id) → project. Unknown → refused.
      if (typeof pinned !== 'string' || pinned !== d.project) return { ok: false, reason: 'route_project' };
      const verifier = tinfoilVerifier ?? (await defaultTinfoilVerifier());
      const v = await verifyDocument(Buffer.from(d.document, 'base64'), {
        verifier,
        project: d.project,
        nonce: Buffer.from(d.nonce, 'hex'),
        when: new Date(ev.checked_at),
        tcbPolicy,
        gpu: async (_arch, list, nonceHex) => ({ tokens: d.nras, ...verifyNrasTokens(d.nras, { nonce: nonceHex, jwks: nk.keys, now: ev.checked_at, expectCount: list.length }) }),
      });
      if (v.tlsFp !== ev.enclave_key) return { ok: false, reason: 'enclave_key' };
      // Same cpu rule as the gateway's G4: SEV-SNP only when Tinfoil's verifier enforced its signed minimum TCB.
      if (v.facts.cpu?.kind === 'sev-snp' && v.facts.cpu.min_tcb_enforced !== true) return { ok: false, reason: 'cpu:snp_tcb_unchecked' };
      for (const kind of MEASUREMENT_KINDS.tinfoil) if (v.facts.measurements[kind] !== ev.measurements?.[kind]) return { ok: false, reason: 'measurements' };
      const lc = listCheck('tinfoil', ev.measurements, sl.body, v.facts.releases);
      if (lc) return { ok: false, reason: lc };
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: reasonOf(e) };
    }
  }

  /** A speech route: Tinfoil's router, which has no GPU, so there are no NVIDIA tokens to judge. */
  async function router(ev, body) {
    const no = (reason) => ({ ok: false, reason });
    const bad = commonChecks(ev, body, 'tinfoil');
    if (bad) return no(bad);
    const sl = signedListFor(ev, acceptedList, releaseKeys, releaseThreshold);
    if (!sl.body) return no(sl.reason);
    const d = ev.data ?? {};
    if (d.project !== TINFOIL_ROUTER_IDENTITY.project) return no('route_project');
    if (typeof d.document !== 'string' || typeof d.nonce !== 'string' || d.nonce !== ev.nonce) return no('data');
    const v = await verifyRouter(Buffer.from(d.document, 'base64'), { verifier: tinfoilVerifier ?? (await defaultTinfoilVerifier()), nonce: Buffer.from(d.nonce, 'hex'), when: new Date(ev.checked_at), tcbPolicy: sl.body.tcb_policy });
    if (v.tlsFp !== ev.enclave_key) return no('enclave_key');
    if (v.facts.cpu?.kind === 'sev-snp' && v.facts.cpu.min_tcb_enforced !== true) return no('cpu:snp_tcb_unchecked');
    if (v.facts.releases['tinfoil-code-digest']?.project !== TINFOIL_ROUTER_IDENTITY.project) return no('release_unreadable');
    for (const kind of ROUTER_KINDS) if (v.facts.measurements[kind] !== ev.measurements?.[kind]) return no('measurements');
    const lc = listCheck('tinfoil', ev.measurements, sl.body, v.facts.releases, ROUTER_KINDS);
    return lc ? no(lc) : { ok: true };
  }

  // NEAR and Phala: the module re-verifies the evidence offline to G4 facts at checked_at; every G4 term is then judged
  // here as the gateway did (TCB policy, nonce age at checked_at, binding, protocol), the facts must name the same
  // enclave key and measurements as the evidence, and the signed AcceptedList must list them.
  function viaFacts(provider, factsOf) {
    return async (evidenceB64, body) => {
      try {
        const ev = decodeEvidence(evidenceB64);
        const gw = provider === 'phala' ? ev.data?.worker : ev.data;
        const nk = nrasKeysFor(gw?.nras_keys, keys, ev.checked_at, gw?.nras_crl, appCrls, testRoot.cert);
        if (!nk.keys) return { ok: false, reason: nk.reason };
        const bad = commonChecks(ev, body, provider);
        if (bad) return { ok: false, reason: bad };
        const sl = signedListFor(ev, acceptedList, releaseKeys, releaseThreshold);
        if (!sl.body) return { ok: false, reason: sl.reason };
        const tcbPolicy = sl.body.tcb_policy;
        const f = await factsOf(ev, nk.keys, tcbPolicy, sl.body.entries);
        if (f?.enclave_key !== ev.enclave_key) return { ok: false, reason: 'enclave_key' };
        // The nonce the attestation is bound to must be the one the evidence names; its time is the gateway's checked_at.
        if (f.nonce?.sent !== ev.nonce) return { ok: false, reason: 'nonce' };
        f.nonce = { ...f.nonce, at: ev.checked_at };
        for (const kind of MEASUREMENT_KINDS[provider]) if (f.measurements?.[kind] !== ev.measurements?.[kind]) return { ok: false, reason: 'measurements' };
        const stub = { tcbPolicy: () => tcbPolicy, version: () => ev.accepted_list_version, accepts: () => true };
        evaluateMachine(provider, f, { acceptedList: stub, now: ev.checked_at });
        if (provider === 'phala' && (ev.data.stable ? f.measurements[PHALA_COMPOSE] : undefined) !== body.phala_stable)
          return { ok:false, reason:'phala_rule' };
        if (provider === 'phala' && ev.data.stable) {
          const compose = JSON.parse(ev.data.gateway.attestation).attestation.evidence.app_compose;
          f.releases = { [PHALA_COMPOSE]: await verifyStable({ compose, proof: ev.data.stable,
            at: ev.checked_at, entries: sl.body.entries, measurements: f.measurements, deployment: f.deployment }) };
        }
        const lc = listCheck(provider, ev.measurements, sl.body, f.releases);
        // R-P3 build rule: accepted by it, but this version or this evidence cannot decide it again: not judged, never ok and never false
        if (lc && f.refused && NOT_DECIDED.includes(f.refused.reason)) return { ok: false, reason: 'build_rule_unproven' };
        if (lc) return { ok: false, reason: lc };
        return { ok: true };
      } catch (e) {
        return { ok: false, reason: reasonOf(e) };
      }
    };
  }
  const near = viaFacts('near', (ev, k, tcbPolicy, entries) => nearRecheck(ev, { tcbPolicy, jwks: k, entries }));
  const phala = viaFacts('phala', (ev, k, tcbPolicy) => phalaRecheck(ev.data, { checkedAt: ev.checked_at, tcbPolicy, jwks: k }));

  return { tinfoil, near, phala, ...extra };
}
createProviderVerifiers.phalaStable = true;
