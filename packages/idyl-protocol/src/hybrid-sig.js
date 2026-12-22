// Hybrid signatures: ed25519 + ML-DSA-65 (FIPS 204), both must verify. Used for the release key (R-G7: release list,
// AcceptedList, TCB policy) and the gateway's per-boot evidence key (sig_pub, R-K2).
//   ed25519 signs  domain ‖ 0x00 ‖ message
//   ML-DSA-65 signs message with FIPS 204 context = domain
// Public key JSON: { alg: 'ed25519+ml-dsa-65', ed25519: b64(32), ml_dsa_65: b64(1952) }
// Fingerprint: sha256(ed25519 raw ‖ ML-DSA-65 raw), hex: the same as apps/desktop/src/main/release-sig.js.
import crypto from 'node:crypto';
import { ml_dsa65 } from '../vendor/ml-dsa-65.js';
import { b64, fromB64, hex, sha256, utf8, concat } from './bytes.js';
import { ProtocolError } from './errors.js';

export const HYBRID_ALG = 'ed25519+ml-dsa-65';
const ED_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const ML_DSA_SPKI_PREFIX = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex');
export const SIZES = Object.freeze({ ED_PK: 32, ED_SIG: 64, ML_DSA_PK: 1952, ML_DSA_SIG: 3309, SEED: 32 });

/**
 * A key pair from a 64-byte seed (32 for ed25519, 32 for ML-DSA-65). Tests and vectors derive the seed from a label;
 * real keys come from crypto.randomBytes. Returns { publicKey (JSON form), secret: {ed, mlDsa} }.
 */
export function hybridKeygen(seed = crypto.randomBytes(64)) {
  const s = Buffer.from(seed);
  if (s.length !== 64) throw new Error('hybridKeygen: seed must be 64 bytes');
  const ed = crypto.createPrivateKey({ key: concat(ED_PKCS8, s.subarray(0, 32)), format: 'der', type: 'pkcs8' });
  const edPub = crypto.createPublicKey(ed).export({ format: 'der', type: 'spki' }).subarray(-32);
  const ml = ml_dsa65.keygen(Uint8Array.from(s.subarray(32, 64)));
  return {
    publicKey: { alg: HYBRID_ALG, ed25519: b64(edPub), ml_dsa_65: b64(ml.publicKey) },
    secret: { ed, mlDsa: ml.secretKey },
  };
}

/** Parse and check a public key JSON; throws ProtocolError('bad_request') when malformed. */
export function parsePublicKey(pk) {
  if (!pk || pk.alg !== HYBRID_ALG) throw new ProtocolError('bad_request', 'public key: alg must be ed25519+ml-dsa-65');
  const ed = fromB64(pk.ed25519, SIZES.ED_PK, 'ed25519 key');
  const ml = fromB64(pk.ml_dsa_65, SIZES.ML_DSA_PK, 'ML-DSA-65 key');
  return { ed, ml, fingerprint: hex(sha256(ed, ml)) };
}
export const fingerprint = (pk) => parsePublicKey(pk).fingerprint;

/**
 * The public half of a release key in the format scripts/release-key.mjs `public` prints
 * ({ alg, pem, mlDsa65: base64 SPKI, fingerprint }), converted to this package's JSON form.
 */
export function fromReleaseKeyJson(j) {
  if (j?.alg !== HYBRID_ALG) throw new ProtocolError('bad_request', 'release key: hybrid key required');
  // Only an ed25519 PUBLIC key: a private PEM (a leaked key) or another key type is refused, never read as ed25519.
  if (typeof j.pem !== 'string' || !j.pem.trim().startsWith('-----BEGIN PUBLIC KEY-----')) throw new ProtocolError('bad_request', 'release key: pem must be a public key');
  const edKey = crypto.createPublicKey(j.pem);
  if (edKey.asymmetricKeyType !== 'ed25519') throw new ProtocolError('bad_request', 'release key: pem must be an ed25519 key');
  const edPub = edKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const der = fromB64(j.mlDsa65, null, 'mlDsa65');
  if (der.length !== ML_DSA_SPKI_PREFIX.length + SIZES.ML_DSA_PK || !der.subarray(0, ML_DSA_SPKI_PREFIX.length).equals(ML_DSA_SPKI_PREFIX)) throw new ProtocolError('bad_request', 'release key: ML-DSA-65 SPKI');
  const pk = { alg: HYBRID_ALG, ed25519: b64(edPub), ml_dsa_65: b64(der.subarray(ML_DSA_SPKI_PREFIX.length)) };
  if (j.fingerprint !== fingerprint(pk)) throw new ProtocolError('bad_request', 'release key: fingerprint does not match');
  return pk;
}

/**
 * { alg, key: fingerprint, ed25519: b64, ml_dsa_65: b64 }. ML-DSA-65 is hedged (randomised) by default; `deterministic`
 * only for reproducible test vectors.
 */
export function hybridSign(secret, publicKey, domain, message, { deterministic = false } = {}) {
  const msg = Buffer.from(message);
  const edSig = crypto.sign(null, concat(utf8(domain), Buffer.from([0]), msg), secret.ed);
  const mlSig = ml_dsa65.sign(Uint8Array.from(msg), secret.mlDsa, deterministic ? { context: utf8(domain), extraEntropy: false } : { context: utf8(domain) });
  return { alg: HYBRID_ALG, key: fingerprint(publicKey), ed25519: b64(edSig), ml_dsa_65: b64(mlSig) };
}

/** true only if both signatures verify under `publicKey` for `domain`; never throws. */
export function hybridVerify(publicKey, domain, message, sig) {
  try {
    const { ed, ml, fingerprint: fp } = parsePublicKey(publicKey);
    if (!sig || sig.alg !== HYBRID_ALG || sig.key !== fp) return false;
    const edSig = fromB64(sig.ed25519, SIZES.ED_SIG);
    const mlSig = fromB64(sig.ml_dsa_65, SIZES.ML_DSA_SIG);
    const msg = Buffer.from(message);
    const edKey = crypto.createPublicKey({ key: concat(ED_SPKI, ed), format: 'der', type: 'spki' });
    if (!crypto.verify(null, concat(utf8(domain), Buffer.from([0]), msg), edKey, edSig)) return false;
    return ml_dsa65.verify(Uint8Array.from(mlSig), Uint8Array.from(msg), Uint8Array.from(ml), { context: utf8(domain) }) === true;
  } catch {
    return false;
  }
}
