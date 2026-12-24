// G4 "GPU (NVIDIA)": NVIDIA Remote Attestation Service (NRAS) over hybrid TLS (nras.attestation.nvidia.com offers
// X25519MLKEM768, checked 2026-12-15). Ported from an earlier IDYL reference client (v4
// claims; v3 for Phala): the platform JWT and one JWT per GPU, ES384 under NVIDIA's JWKS,
// issuer, time and nonce; the overall result; per GPU: measurements, secure boot, debug off, report signature,
// nonce match, certificate chain, driver and VBIOS RIMs; distinct GPU identities.
//
// The token checks (verifyJwt, verifyNrasTokens: pure, no network) are packages/idyl-provider-verify/src/nras.js,
// shared with the client re-check (R-K2); this file asks NRAS and fetches NVIDIA's JWKS over hybrid TLS.
import { pqFetch, pqGet, serviceUnreachable } from './pq-transport.js';
import { CheckFailed } from './errors.js';
import { NRAS_URL, verifyNrasTokens, nrasKeysUsed, nvidiaCrl } from '../../../packages/idyl-provider-verify/src/nras.js';

export { NRAS_URL, verifyJwt, verifyNrasTokens, nrasKeysUsed, nvidiaKeysOf } from '../../../packages/idyl-provider-verify/src/nras.js';

const JWKS_TTL_MS = 60 * 60_000;
/** NVIDIA's CRL for the NRAS intermediates (the intermediate's CRL distribution point; signed by the root). */
export const NRAS_CRL_URL = 'https://crl.ndis.nvidia.com/crl-nras/nv-nras-l1-root.crl';
let crlCache = null; // { at, pem | null }
const CRL_FAIL_RETRY_MS = 5 * 60_000;

/**
 * NVIDIA's CRL over hybrid TLS (crl.ndis.nvidia.com offers X25519MLKEM768, checked 2026-12-15), validated (signed by
 * the pinned root, current) and cached 1 h; a failure is cached 5 min and a still-valid older copy is served. It goes
 * into the evidence (`nras_crl`) for the client's offline revocation check. Never fails or slows a check: at most 5 s,
 * run in parallel with the NRAS request; a failure gives evidence without a CRL.
 */
let crlInflight = null;
export function fetchNrasCrl({ get = pqGet, now = Date.now } = {}) {
  const t = now();
  if (crlCache && t - crlCache.at < (crlCache.fresh ? JWKS_TTL_MS : CRL_FAIL_RETRY_MS)) return Promise.resolve(usable(crlCache.pem, t));
  crlInflight ??= refreshCrl(get, t).finally(() => (crlInflight = null)); // one fetch for concurrent checks
  return crlInflight;
}
async function refreshCrl(get, t) {
  let pem = null;
  try {
    const { bytes } = await get(NRAS_CRL_URL, { max: 1 << 20, signal: AbortSignal.timeout(5_000), connectTimeoutMs: 5_000 });
    pem = Buffer.from(bytes).toString('utf8').trim();
    nvidiaCrl(pem, { now: t });
    crlCache = { at: t, pem, fresh: true };
    return pem;
  } catch {
    crlCache = { at: t, pem: crlCache?.pem ?? null, fresh: false }; // keep the last good copy, retry in 5 min
    return usable(crlCache.pem, t);
  }
}
function usable(pem, t) {
  if (!pem) return null;
  try {
    nvidiaCrl(pem, { now: t });
    return pem;
  } catch {
    return null;
  }
}
let jwksCache = null; // { at, keys }
let jwksLoading = null; // the one fetch under way: all routes wait for it
/** NVIDIA replaces its signing keys several times a day, one server after the other. */
const JWKS_MISS_RETRY_MS = 10_000;

const fail = (reason) => {
  throw new CheckFailed('gpu', reason);
};

/**
 * NVIDIA's signing keys, kept for an hour. kids: the keys an answer names. One that is not in the kept list means that
 * NVIDIA has new keys: the list is read again at once, but not within JWKS_MISS_RETRY_MS of the last read. A kid that is
 * still missing then fails in verifyJwt ('jwt_key'), as before: a key is only ever taken from NVIDIA's list.
 */
export async function fetchJwks({ fetch = pqFetch, now = Date.now, kids = [] } = {}) {
  const age = jwksCache ? now() - jwksCache.at : Infinity;
  const missing = () => kids.some((kid) => !jwksCache.keys.some((k) => k?.kid === kid));
  if (age < JWKS_TTL_MS && (age < JWKS_MISS_RETRY_MS || !missing())) return jwksCache.keys;
  jwksLoading ??= loadJwks({ fetch, now }).finally(() => {
    jwksLoading = null;
  });
  return jwksLoading;
}

async function loadJwks({ fetch, now }) {
  let r;
  try {
    r = await fetch(`${NRAS_URL}/.well-known/jwks.json`, { signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    fail(serviceUnreachable(e) ? 'jwks_unreachable' : 'jwks_fetch');
  }
  if (!r.ok) fail(`jwks_http_${r.status}`);
  const j = await r.json().catch(() => null);
  if (!Array.isArray(j?.keys) || j.keys.length === 0) fail('jwks_format');
  jwksCache = { at: now(), keys: j.keys };
  return j.keys;
}

/** The key ids an NRAS answer names, unchecked: only to see whether the kept list is too old. */
function kidsOf(tokens) {
  const kids = new Set();
  for (const t of [tokens?.[0]?.[1], ...Object.values(tokens?.[1] ?? {})]) {
    try {
      const { kid } = JSON.parse(Buffer.from(t.split('.')[0], 'base64url').toString('utf8'));
      if (typeof kid === 'string') kids.add(kid);
    } catch {
      // verifyNrasTokens refuses it
    }
  }
  return [...kids];
}

/**
 * Ask NRAS (v4) to attest the GPUs: evidenceList = [{ evidence, certificate }], arch 'HOPPER' | 'BLACKWELL'.
 * Returns { tokens, count, models }. Every failure is CheckFailed('gpu').
 */
export async function attestGpus({ nonce, arch, evidenceList, fetch = pqFetch, now = Date.now, crlGet = pqGet }) {
  if (!['HOPPER', 'BLACKWELL'].includes(arch)) fail('gpu_arch');
  if (!Array.isArray(evidenceList) || evidenceList.length === 0) fail('no_gpu_evidence');
  const crl = fetchNrasCrl({ get: crlGet, now }); // in parallel with the NRAS request; never throws
  let r;
  try {
    r = await fetch(`${NRAS_URL}/v4/attest/gpu`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nonce, arch, claims_version: '4.0', evidence_list: evidenceList }),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (e) {
    fail(serviceUnreachable(e) ? 'nras_unreachable' : 'nras_fetch');
  }
  if (!r.ok) fail(`nras_http_${r.status}`);
  const tokens = await r.json().catch(() => null);
  const jwks = await fetchJwks({ fetch, now, kids: kidsOf(tokens) });
  const v = verifyNrasTokens(tokens, { nonce, jwks, now: now(), expectCount: evidenceList.length });
  return { tokens, ...v, keys: nrasKeysUsed(tokens, jwks), crl: await crl }; // for the evidence
}

/** Test hook: clear the JWKS cache. */
export function _resetJwksCache() {
  jwksCache = null;
  jwksLoading = null;
}
