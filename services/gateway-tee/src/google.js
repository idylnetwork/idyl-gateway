// Google sign-in (owner decision 2026-12-21; protocol v0.9 login.google.*). The gateway checks the Google ID token itself,
// inside the enclave: nothing the website or the app says about it is trusted.
//   - RS256 signature, with a key from Google's published key set (fetched by the gateway from one fixed address over
//     hybrid post-quantum TLS like every other outgoing connection, bounded in size and time, cached);
//   - `iss` Google, `aud` (and `azp` when present) = the measured config's client ID (`login.google.client_id`);
//   - `exp` / `iat` with a small skew; `sub` well-formed. The nonce is the ledger's (single use, 10 minutes).
// What is kept: only a hash of `sub` (the ledger, accounts.js googleIdHash). The email in the token is not read here.
// G5: no token, claim, key id or Google answer reaches a log line or an Error message.

import crypto from 'node:crypto';
import { pqRequest, readBody } from '../../provider-tee/src/pq-transport.js';
import { BootRefused } from './env.js';

/** Where Google publishes its ID token keys (fixed here, R-G5: no URL from env or config). */
export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
export const GOOGLE_ISSUERS = Object.freeze(['https://accounts.google.com', 'accounts.google.com']);
/** A Google OAuth client ID ("<project number>-<id>.apps.googleusercontent.com"). */
export const GOOGLE_CLIENT_ID_RE = /^[0-9]{6,20}-[a-z0-9]{8,64}\.apps\.googleusercontent\.com$/;
export const GOOGLE = Object.freeze({
  SKEW_MS: 60_000,
  MAX_TOKEN_CHARS: 4096,
  JWKS_MAX_BYTES: 64 * 1024,
  JWKS_MAX_KEYS: 16,
  JWKS_FETCH_MS: 5_000,
  JWKS_MIN_TTL_MS: 5 * 60_000,
  JWKS_MAX_TTL_MS: 6 * 3600_000,
  /** Any refetch (expired set or unknown key id) at most this often (Google rotates keys; a flood of made-up ids, or
   *  Google being unreachable, cannot make the gateway fetch more). */
  JWKS_REFETCH_MS: 60_000,
  /** An expired set is still used while Google cannot be reached, but not longer than this past its expiry. */
  JWKS_STALE_MAX_MS: 24 * 3600_000,
});

export class GoogleTokenError extends Error {
  constructor(reason) {
    super(`google_token_${reason}`); // fixed text: the reason only
    this.reason = reason;
  }
}

/** What is wrong with the measured config's Google settings (check-release.mjs and boot), or null. Off when absent. */
export function googleConfigProblem(config) {
  const g = config?.login?.google;
  if (g === undefined || g === null || g === false) return null;
  if (typeof g !== 'object' || Array.isArray(g) || Object.keys(g).some((k) => k !== 'client_id') || typeof g.client_id !== 'string' || !GOOGLE_CLIENT_ID_RE.test(g.client_id)) {
    return 'google_bad: login.google must be { client_id: "<number>-<id>.apps.googleusercontent.com" }';
  }
  return null;
}

const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
const B64URL = /^[A-Za-z0-9_-]+$/;

/** Google's key set response → Map(kid → KeyObject). Only RSA signing keys of at least 2048 bits. */
export function parseJwks(text) {
  const keys = new Map();
  const j = JSON.parse(text);
  if (!j || !Array.isArray(j.keys)) throw new Error('jwks');
  for (const k of j.keys.slice(0, GOOGLE.JWKS_MAX_KEYS)) {
    if (!k || k.kty !== 'RSA' || typeof k.kid !== 'string' || k.kid.length > 128 || (k.alg !== undefined && k.alg !== 'RS256') || (k.use !== undefined && k.use !== 'sig')) continue;
    if (typeof k.n !== 'string' || typeof k.e !== 'string' || !B64URL.test(k.n) || !B64URL.test(k.e)) continue;
    try {
      const key = crypto.createPublicKey({ key: { kty: 'RSA', n: k.n, e: k.e }, format: 'jwk' });
      if ((key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048) keys.set(k.kid, key);
    } catch {
      /* skipped */
    }
  }
  return keys;
}

/** max-age from Cache-Control, bounded. */
function ttlOf(cacheControl) {
  const m = /max-age=(\d{1,9})/.exec(String(cacheControl || ''));
  const ms = m ? Number(m[1]) * 1000 : GOOGLE.JWKS_MIN_TTL_MS;
  return Math.min(GOOGLE.JWKS_MAX_TTL_MS, Math.max(GOOGLE.JWKS_MIN_TTL_MS, ms));
}

/** Fetches Google's key set: { text, ttlMs }. `connect` is injectable for tests (pq-transport). */
export function googleJwksFetcher({ connect } = {}) {
  return async () => {
    const r = await pqRequest(GOOGLE_JWKS_URL, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': 'idyl-gateway' },
      signal: AbortSignal.timeout(GOOGLE.JWKS_FETCH_MS),
      ...(connect ? { connect } : {}),
    });
    const body = await readBody(r.body, GOOGLE.JWKS_MAX_BYTES);
    if (r.status !== 200) throw new Error('jwks_status');
    return { text: body.toString('utf8'), ttlMs: ttlOf(r.headers?.['cache-control']) };
  };
}

/**
 * The gateway's Google verifier, or null when Google sign-in is off (no `login.google` in the measured config).
 * verify(idToken) → { sub, nonce } or throws GoogleTokenError. The nonce is checked (and used up) by the ledger.
 * @param {object} config measured config
 * @param {object} [o] { fetchJwks, now } tests only
 */
export function googleVerifierOf(config, { fetchJwks = googleJwksFetcher(), now = Date.now } = {}) {
  const g = config?.login?.google;
  if (g === undefined || g === null || g === false) return null;
  const problem = googleConfigProblem(config);
  if (problem) throw new BootRefused(problem);
  return createGoogleVerifier({ clientId: g.client_id, fetchJwks, now });
}

export function createGoogleVerifier({ clientId, fetchJwks, now = Date.now }) {
  let keys = new Map();
  let expires = 0;
  let lastFetch = -Infinity;
  let pending = null;
  let failed = false; // the last fetch brought no keys

  async function refresh() {
    if (pending) return pending;
    lastFetch = now();
    failed = true;
    pending = (async () => {
      try {
        const { text, ttlMs } = await fetchJwks();
        const k = parseJwks(text);
        if (k.size) {
          keys = k;
          expires = now() + ttlMs;
          failed = false;
        }
      } finally {
        pending = null;
      }
    })();
    return pending;
  }

  const mayFetch = () => now() - lastFetch >= GOOGLE.JWKS_REFETCH_MS;
  async function keyFor(kid) {
    // A fetch under way (another sign-in started it) may bring the key: wait for it, it is not a fetch of our own.
    if (pending && (now() >= expires || !keys.has(kid))) await pending.catch(() => null);
    if (now() >= expires && mayFetch()) await refresh().catch(() => null); // an old set is used while Google is unreachable...
    if (!keys.has(kid) && mayFetch()) await refresh().catch(() => null);
    if (now() >= expires + GOOGLE.JWKS_STALE_MAX_MS) return null; // ...but not for more than a day past its expiry
    return keys.get(kid) ?? null;
  }

  return {
    clientId,
    async verify(idToken) {
      if (typeof idToken !== 'string' || idToken.length > GOOGLE.MAX_TOKEN_CHARS) throw new GoogleTokenError('malformed');
      const parts = idToken.split('.');
      if (parts.length !== 3 || !parts.every((p) => p.length > 0 && B64URL.test(p))) throw new GoogleTokenError('malformed');
      let header;
      let claims;
      try {
        header = b64json(parts[0]);
        claims = b64json(parts[1]);
      } catch {
        throw new GoogleTokenError('malformed');
      }
      if (!header || typeof header !== 'object' || !claims || typeof claims !== 'object' || Array.isArray(claims)) throw new GoogleTokenError('malformed');
      if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.crit !== undefined) throw new GoogleTokenError('alg');
      const key = await keyFor(header.kid);
      if (!key) throw new GoogleTokenError(failed ? 'keys_unavailable' : 'key'); // not checked at all, or checked and unknown
      const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`, 'ascii'), key, Buffer.from(parts[2], 'base64url'));
      if (!ok) throw new GoogleTokenError('signature');
      if (!GOOGLE_ISSUERS.includes(claims.iss)) throw new GoogleTokenError('issuer');
      if (claims.aud !== clientId) throw new GoogleTokenError('audience'); // a string only: never a list
      if (claims.azp !== undefined && claims.azp !== clientId) throw new GoogleTokenError('audience');
      const t = now();
      if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= t - GOOGLE.SKEW_MS) throw new GoogleTokenError('expired');
      if (!Number.isFinite(claims.iat) || claims.iat * 1000 > t + GOOGLE.SKEW_MS) throw new GoogleTokenError('time');
      if (typeof claims.sub !== 'string' || !/^[A-Za-z0-9_-]{1,255}$/.test(claims.sub)) throw new GoogleTokenError('subject');
      if (typeof claims.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(claims.nonce)) throw new GoogleTokenError('nonce');
      return { sub: claims.sub, nonce: claims.nonce };
    },
  };
}
