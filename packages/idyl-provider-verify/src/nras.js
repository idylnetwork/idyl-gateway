// G4 "GPU (NVIDIA)", offline part: NVIDIA Remote Attestation Service (NRAS) tokens checked under NVIDIA's JWKS.
// Ported from an earlier IDYL reference client (v4 claims; v3 for Phala): the platform JWT and one JWT per GPU,
// ES384 under NVIDIA's JWKS, issuer, time and nonce; the overall result;
// per GPU: measurements, secure boot, debug off, report signature, nonce match, certificate chain, driver and VBIOS
// RIMs; distinct GPU identities.
//
// verifyNrasTokens(tokens, { nonce, jwks, now, expectCount }) is pure (no network): the gateway runs it on NRAS's
// answer (services/provider-tee src/nras.js asks NRAS and fetches the JWKS), and the client re-check (R-K2) runs it
// again on the same tokens at the gateway's checked_at time, with the client's own copy of NVIDIA's JWKS.
import crypto from 'node:crypto';
import { CheckFailed } from './errors.js';

/**
 * NVIDIA's NRAS signing keys rotate several times a day (each leaf certificate lives 12 h), so a client cannot hold
 * them from a signed list. Each key in NVIDIA's JWKS carries an x5c chain [leaf "NVIDIA Attestation Service GPU
 * GH100", intermediate "NVIDIA Attestation Service GPU Intermediate 00n"]; the intermediates are issued by the root
 * "NVIDIA Attestation Service CA 001", which NVIDIA serves with the current intermediate at
 * https://prod.vault.nvidia.com/v1/dgxc-attestation/pki/nras-prod/ca_chain (fetched 2026-12-15 over hybrid TLS; root
 * self-signed, 2025-12-10 → 2055-12-03; Intermediate 004 and 005 both verify under it). The root is PINNED below (whole
 * certificate). The gateway puts in the evidence the keys its tokens were signed with, chains included (`nras_keys`),
 * and NVIDIA's CRL for the intermediates (`nras_crl`, https://crl.ndis.nvidia.com/crl-nras/nv-nras-l1-root.crl, the
 * intermediate's CRL distribution point, signed by the root). The client accepts a key only if: the intermediate is a
 * CA issued and signed by the pinned root, the leaf is an NRAS GPU signing certificate issued and signed by that
 * intermediate, both are valid at the gateway's checked_at (60 s skew), the CRL is signed by the root and current at
 * checked_at and does not list the intermediate, and the key is the leaf's. Leaves carry no revocation pointer (they
 * live 12 h). The JWKS the app fetched itself stays as a fallback.
 */
export const NVIDIA_NRAS_ROOT_PEM = `-----BEGIN CERTIFICATE-----
MIICUDCCAdagAwIBAgIUF11XI0bGzc7WYhmjf6qrdvR1ntYwCgYIKoZIzj0EAwMw
VjELMAkGA1UEBhMCVVMxGzAZBgNVBAoMEk5WSURJQSBDb3Jwb3JhdGlvbjEqMCgG
A1UEAwwhTlZJRElBIEF0dGVzdGF0aW9uIFNlcnZpY2UgQ0EgMDAxMCAXDTI1MTIx
MDAwMTg1MVoYDzIwNTUxMjAzMDAxODUxWjBWMQswCQYDVQQGEwJVUzEbMBkGA1UE
CgwSTlZJRElBIENvcnBvcmF0aW9uMSowKAYDVQQDDCFOVklESUEgQXR0ZXN0YXRp
b24gU2VydmljZSBDQSAwMDEwdjAQBgcqhkjOPQIBBgUrgQQAIgNiAASQz1nh45YS
HgbSQtZ99x0Y+i+l4HkK7sEA48ZmaW3BoI4yndSr2B7+O80zJpDuB567TqbJZYkS
kBpYV0huK6v4oJ3K8jCG+j6mTEBwW/NxUJCo+3zQQYPvdr9HV9a039mjYzBhMA8G
A1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMB0GA1UdDgQWBBS+Cm/tecJI
qoo3Cyb2hTcxbHIEvzAfBgNVHSMEGDAWgBS+Cm/tecJIqoo3Cyb2hTcxbHIEvzAK
BggqhkjOPQQDAwNoADBlAjA7uesOrKwGhWEkZhSnXEVaMVIDbXe+ThfWz02dXBCD
jytfIMcvpjnhrLK+jN1+YZsCMQCU+1mar0sQ7kFvSsvSGbGgEBv8DQNuNFhF8MS3
L2EYuOBzIY0rUStYQago+aIYpyY=
-----END CERTIFICATE-----`;
/** sha256 of the root certificate (DER): checked when the pinned PEM is loaded. */
export const NVIDIA_NRAS_ROOT_CERT_SHA256 = 'cde269e3f72c667aecc2d8c1ab32c4e42aaf5507379f15f221c77c5518101a1e';
const MAX_NRAS_KEYS = 16;
let rootCert = null;
function pinnedRoot() {
  if (!rootCert) {
    const c = new crypto.X509Certificate(NVIDIA_NRAS_ROOT_PEM);
    if (crypto.createHash('sha256').update(c.raw).digest('hex') !== NVIDIA_NRAS_ROOT_CERT_SHA256) throw new Error('provider-verify: pinned NVIDIA root altered');
    rootCert = c;
  }
  return rootCert;
}

const kidOf = (token) => {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[0], 'base64url').toString('utf8'))?.kid ?? null;
  } catch {
    return null;
  }
};

/** The JWKS entries (with their x5c) that signed an NRAS answer: what the gateway puts in the evidence. Pure. */
export function nrasKeysUsed(tokens, jwks) {
  if (!Array.isArray(tokens) || !Array.isArray(tokens[0]) || !tokens[1] || typeof tokens[1] !== 'object') return null;
  const kids = new Set([kidOf(tokens[0][1]), ...Object.values(tokens[1]).map(kidOf)].filter((k) => typeof k === 'string'));
  const out = [];
  for (const kid of kids) {
    const k = (jwks ?? []).filter((x) => x?.kid === kid);
    if (k.length !== 1 || !Array.isArray(k[0].x5c)) return null;
    out.push({ kty: k[0].kty, crv: k[0].crv, kid, x: k[0].x, y: k[0].y, x5c: [...k[0].x5c] });
  }
  return out.length > 0 ? out : null;
}

// ---- minimal DER reader for the CRL (node:crypto has no CRL API; pure, Electron-safe) ----
function tlv(b, off) {
  if (off + 2 > b.length) fail('nras_crl');
  const tag = b[off];
  let len = b[off + 1];
  let hdr = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 4 || off + 2 + n > b.length) fail('nras_crl');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + b[off + 2 + i];
    hdr = 2 + n;
  }
  const start = off + hdr;
  if (start + len > b.length) fail('nras_crl');
  return { tag, start, end: start + len, off };
}
const children = (b, t) => {
  const out = [];
  for (let o = t.start; o < t.end; ) {
    const c = tlv(b, o);
    out.push(c);
    o = c.end;
  }
  return out;
};
function timeOf(b, t) {
  const s = t ? b.subarray(t.start, t.end).toString('latin1') : '';
  let m;
  if (t?.tag === 0x17 && (m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s))) return Date.UTC((+m[1] < 50 ? 2000 : 1900) + +m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  if (t?.tag === 0x18 && (m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s))) return Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  fail('nras_crl');
}
const serialHex = (x) => String(x).toUpperCase().replace(/^0+/, '');
const ECDSA_SHA384 = Buffer.from('06082a8648ce3d040303', 'hex');

/**
 * NVIDIA's CRL for the NRAS intermediates (PEM), verified against the pinned root and current at `now`:
 * → Set of revoked serials (uppercase hex, no leading zeros). Any defect → CheckFailed('gpu', 'nras_crl').
 */
export function nvidiaCrl(crl, { now, root = pinnedRoot(), anyThisUpdate = false } = {}) {
  const m = typeof crl === 'string' && crl.length < 65536 ? /^-----BEGIN X509 CRL-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END X509 CRL-----$/.exec(crl.trim()) : null;
  if (!m) fail('nras_crl');
  const der = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
  const top = tlv(der, 0);
  if (top.tag !== 0x30 || top.end !== der.length) fail('nras_crl');
  const [tbs, alg, sig, ...rest] = children(der, top);
  if (rest.length || tbs?.tag !== 0x30 || alg?.tag !== 0x30 || sig?.tag !== 0x03) fail('nras_crl');
  if (!der.subarray(alg.start, alg.end).equals(ECDSA_SHA384) || der[sig.start] !== 0) fail('nras_crl');
  let ok = false;
  try {
    ok = crypto.verify('sha384', der.subarray(tbs.off, tbs.end), root.publicKey, der.subarray(sig.start + 1, sig.end));
  } catch {
    ok = false;
  }
  if (!ok) fail('nras_crl'); // not signed by NVIDIA's pinned root
  const f = children(der, tbs);
  let i = 0;
  if (f[i]?.tag === 0x02) i++; // version
  i += 2; // signature algorithm, issuer (the root's signature over the whole list binds them)
  const thisUpdate = timeOf(der, f[i++]);
  const nextUpdate = f[i] && (f[i].tag === 0x17 || f[i].tag === 0x18) ? timeOf(der, f[i++]) : null;
  if (!Number.isFinite(now) || !(anyThisUpdate || thisUpdate <= now + 60_000) || nextUpdate == null || !(now < nextUpdate)) fail('nras_crl');
  const revoked = new Set();
  if (f[i]?.tag === 0x30) {
    for (const entry of children(der, f[i])) {
      const [serial] = entry.tag === 0x30 ? children(der, entry) : [];
      if (serial?.tag !== 0x02) fail('nras_crl');
      revoked.add(serialHex(der.subarray(serial.start, serial.end).toString('hex')));
    }
    i++;
  }
  // crlExtensions [0]: a scoped (issuing distribution point) or delta CRL, or any unknown critical extension, would
  // not be the complete list → refused. NVIDIA's current CRL has only AKI and CRL Number.
  if (f[i]?.tag === 0xa0) {
    const inner = children(der, f[i]);
    if (inner.length !== 1) fail('nras_crl');
    const [exts] = inner;
    for (const x of exts?.tag === 0x30 ? children(der, exts) : fail('nras_crl')) {
      const parts = x.tag === 0x30 ? children(der, x) : [];
      if (parts[0]?.tag !== 0x06) fail('nras_crl');
      const oid = der.subarray(parts[0].start, parts[0].end).toString('hex');
      const critical = parts[1]?.tag === 0x01 && der[parts[1].start] !== 0;
      if (oid === CRL_OID.idp || oid === CRL_OID.delta) fail('nras_crl');
      if (critical && oid !== CRL_OID.aki && oid !== CRL_OID.number) fail('nras_crl');
    }
    i++;
  }
  if (i !== f.length) fail('nras_crl');
  return revoked;
}
const CRL_OID = { aki: '551d23', number: '551d14', idp: '551d1c', delta: '551d1b' };

/**
 * The NRAS keys from evidence verified offline at `now` (the gateway's checked_at): chain to the pinned NVIDIA root,
 * intermediate not revoked by the CRL (`crl`, required) → JWK list for verifyNrasTokens. Any failure →
 * CheckFailed('gpu', 'nras_key_*' | 'nras_crl').
 */
export function nvidiaKeysOf(entries, { now, crl, appCrl = [], root = pinnedRoot() } = {}) {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_NRAS_KEYS) fail('nras_key_format');
  if (!Number.isFinite(now)) fail('nras_key_format');
  // `crl`: one PEM or several (the evidence's and the app's own): every valid one counts (all are NVIDIA-signed, so
  // their union of revoked serials is safe); at least one must be valid. An app-fetched CRL stops a gateway from
  // replaying an old CRL (a CRL lives a year).
  const revoked = new Set();
  let valid = 0;
  // An app-fetched CRL (`appCrl`) is newer than checked_at by nature: its thisUpdate is not compared with the gateway's
  // checked_at (a backdated checked_at must not drop it), only its signature and nextUpdate.
  // The evidence brings at most one CRL (a string; anything else is ignored); the app's copies (≤ 4) always count, so
  // a gateway can never crowd them out.
  const all = [...(typeof crl === 'string' ? [[crl, false]] : []), ...(Array.isArray(appCrl) ? appCrl : [appCrl]).filter((c) => typeof c === 'string').slice(0, 4).map((c) => [c, true])];
  for (const [c, anyThisUpdate] of all) {
    try {
      for (const s of nvidiaCrl(c, { now, root, anyThisUpdate })) revoked.add(s);
      valid++;
    } catch {
      /* an invalid copy is ignored; another may be valid */
    }
  }
  if (valid === 0) fail('nras_crl');
  const kids = new Set();
  const within = (c) => Date.parse(c.validFrom) <= now + 60_000 && now - 60_000 < Date.parse(c.validTo);
  const named = (c, prefix) => String(c.subject).split('\n').includes('O=NVIDIA Corporation') && String(c.subject).split('\n').some((l) => l.startsWith(`CN=${prefix}`));
  return entries.map((e) => {
    if (!e || e.kty !== 'EC' || e.crv !== 'P-384' || typeof e.kid !== 'string' || !e.kid || kids.has(e.kid) || !Array.isArray(e.x5c) || e.x5c.length !== 2 || !e.x5c.every((c) => typeof c === 'string' && c.length < 8192)) fail('nras_key_format');
    kids.add(e.kid);
    let leaf;
    let inter;
    try {
      leaf = new crypto.X509Certificate(Buffer.from(e.x5c[0], 'base64'));
      inter = new crypto.X509Certificate(Buffer.from(e.x5c[1], 'base64'));
    } catch {
      fail('nras_key_chain');
    }
    // the intermediate: a CA the pinned root issued and signed, named as an NRAS GPU intermediate
    if (!inter.ca || !inter.checkIssued(root) || !named(inter, 'NVIDIA Attestation Service GPU Intermediate')) fail('nras_key_root');
    if (!inter.verify(root.publicKey)) fail('nras_key_signature');
    if (revoked.has(serialHex(inter.serialNumber))) fail('nras_key_revoked'); // revoked is final, whatever the dates
    if (!within(inter)) fail('nras_key_expired');
    // the leaf: an NRAS GPU signing certificate the intermediate issued and signed (it also signs TLS certificates)
    if (leaf.ca || !leaf.checkIssued(inter) || !named(leaf, 'NVIDIA Attestation Service GPU ')) fail('nras_key_chain');
    if (!leaf.verify(inter.publicKey)) fail('nras_key_signature');
    if (!within(leaf)) fail('nras_key_expired');
    let jwk;
    try {
      jwk = leaf.publicKey.export({ format: 'jwk' });
    } catch {
      fail('nras_key_chain');
    }
    if (jwk.crv !== 'P-384' || jwk.x !== e.x || jwk.y !== e.y) fail('nras_key_mismatch');
    return { kty: 'EC', crv: 'P-384', kid: e.kid, x: e.x, y: e.y };
  });
}

/** NRAS's base URL: the issuer every NRAS token must name. */
export const NRAS_URL = 'https://nras.attestation.nvidia.com';

const fail = (reason) => {
  throw new CheckFailed('gpu', reason);
};
const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Verify one NRAS JWT: ES384 under a JWKS key (exactly one with that kid), issuer, nbf/exp at `now`, eat_nonce. */
export function verifyJwt(token, { nonce, jwks, now = Date.now() }) {
  const p = typeof token === 'string' ? token.split('.') : [];
  if (p.length !== 3) fail('jwt_format');
  let header;
  let claims;
  try {
    header = JSON.parse(Buffer.from(p[0], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(p[1], 'base64url').toString('utf8'));
  } catch {
    fail('jwt_format');
  }
  if (header?.alg !== 'ES384') fail('jwt_alg');
  const keys = (jwks ?? []).filter((k) => k?.kid === header.kid);
  if (keys.length !== 1 || keys[0].kty !== 'EC' || keys[0].crv !== 'P-384') fail('jwt_key');
  let ok = false;
  try {
    const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-384', x: keys[0].x, y: keys[0].y }, format: 'jwk' });
    ok = crypto.verify('sha384', Buffer.from(`${p[0]}.${p[1]}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(p[2], 'base64url'));
  } catch {
    ok = false;
  }
  if (!ok) fail('jwt_signature');
  const t = now / 1000;
  if (claims.iss !== NRAS_URL || !(typeof claims.nbf === 'number' && claims.nbf <= t + 60) || !(typeof claims.exp === 'number' && t < claims.exp)) fail('jwt_claims');
  if (claims.eat_nonce !== nonce) fail('jwt_nonce');
  return claims;
}

/**
 * tokens = NRAS answer: [["JWT", platformJwt], { "<label>": gpuJwt, ... }]. Returns { count, models }.
 * expectCount: the number of GPU evidences sent (each must be answered).
 */
export function verifyNrasTokens(tokens, { nonce, jwks, now = Date.now(), expectCount } = {}) {
  if (!Array.isArray(tokens) || tokens.length !== 2 || !Array.isArray(tokens[0]) || tokens[0][0] !== 'JWT' || typeof tokens[1] !== 'object' || tokens[1] == null) fail('nras_format');
  const platform = verifyJwt(tokens[0][1], { nonce, jwks, now });
  if (platform['x-nvidia-overall-att-result'] !== true) fail('nras_overall_false');
  const subs = tokens[1];
  const submods = platform.submods ?? {};
  const labels = Object.keys(subs).sort();
  if (labels.length === 0 || JSON.stringify(Object.keys(submods).sort()) !== JSON.stringify(labels)) fail('nras_token_set');
  if (expectCount != null && labels.length !== expectCount) fail('nras_count');
  const ueids = new Set();
  const models = [];
  for (const label of labels) {
    const tok = subs[label];
    if (JSON.stringify(submods[label]) !== JSON.stringify(['DIGEST', ['SHA-256', sha256hex(tok)]])) fail('nras_digest');
    const c = verifyJwt(tok, { nonce, jwks, now });
    const ok =
      c.measres === 'success' &&
      c.secboot === true &&
      c.dbgstat === 'disabled' &&
      c['x-nvidia-gpu-attestation-report-nonce-match'] === true &&
      c['x-nvidia-gpu-attestation-report-signature-verified'] === true &&
      c['x-nvidia-gpu-attestation-report-cert-chain-fwid-match'] === true &&
      c['x-nvidia-gpu-driver-rim-signature-verified'] === true &&
      c['x-nvidia-gpu-driver-rim-version-match'] === true &&
      c['x-nvidia-gpu-vbios-rim-signature-verified'] === true &&
      c['x-nvidia-gpu-vbios-rim-version-match'] === true &&
      typeof c.ueid === 'string' &&
      c.ueid.length > 0 &&
      !ueids.has(c.ueid);
    if (!ok) fail('gpu_policy');
    ueids.add(c.ueid);
    models.push(String(c.hwmodel ?? ''));
  }
  return { count: labels.length, models: models.sort() };
}
