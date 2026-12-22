// X-Wing hybrid KEM (draft-connolly-cfrg-xwing-kem): ML-KEM-768 + X25519, combined with SHA3-256. I8: every
// connection on the route uses hybrid ML-KEM-768 + X25519; this is the client ↔ gateway envelope's KEM.
//   pk = pk_M (1184) ‖ pk_X (32)        ct = ct_M (1088) ‖ ct_X (32)        ss = 32 bytes
import crypto from 'node:crypto';
import { ml_kem768 } from '../vendor/ml-kem-768.js';
import { concat, sha3_256, shake256 } from './bytes.js';

export const XWING = Object.freeze({ PK: 1216, CT: 1120, SS: 32, SEED: 32, ESEED: 64, KEM_ID: 0x647a });
const LABEL = Buffer.from('5c2e2f2f5e5c', 'hex'); // "\.//^\"
const X_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X_SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const xPriv = (raw) => crypto.createPrivateKey({ key: concat(X_PKCS8, raw), format: 'der', type: 'pkcs8' });
const xPub = (raw) => crypto.createPublicKey({ key: concat(X_SPKI, raw), format: 'der', type: 'spki' });
const xPubOf = (raw) => crypto.createPublicKey(xPriv(raw)).export({ format: 'der', type: 'spki' }).subarray(-32);
const x25519 = (privRaw, pubRaw) => crypto.diffieHellman({ privateKey: xPriv(privRaw), publicKey: xPub(pubRaw) });

function expand(seed) {
  const e = shake256(seed, 96);
  const m = ml_kem768.keygen(Uint8Array.from(e.subarray(0, 64)));
  const skX = e.subarray(64, 96);
  return { pkM: Buffer.from(m.publicKey), skM: m.secretKey, skX, pkX: xPubOf(skX) };
}

/** Key pair from a 32-byte seed (the X-Wing secret key is the seed). */
export function xwingKeygen(seed = crypto.randomBytes(32)) {
  if (seed.length !== 32) throw new Error('xwing: seed must be 32 bytes');
  const { pkM, pkX } = expand(seed);
  return { publicKey: concat(pkM, pkX), secretKey: Buffer.from(seed) };
}

export function xwingEncaps(pk, eseed = crypto.randomBytes(64)) {
  const p = Buffer.from(pk);
  if (p.length !== XWING.PK || eseed.length !== 64) throw new Error('xwing: bad public key or eseed');
  const pkM = p.subarray(0, 1184);
  const pkX = p.subarray(1184);
  const { cipherText: ctM, sharedSecret: ssM } = ml_kem768.encapsulate(Uint8Array.from(pkM), Uint8Array.from(eseed.subarray(0, 32)));
  const ekX = Buffer.from(eseed.subarray(32, 64));
  const ctX = xPubOf(ekX);
  const ssX = x25519(ekX, pkX);
  return { ct: concat(ctM, ctX), ss: sha3_256(ssM, ssX, ctX, pkX, LABEL) };
}

export function xwingDecaps(seed, ct) {
  const c = Buffer.from(ct);
  if (c.length !== XWING.CT) throw new Error('xwing: bad ciphertext');
  const { skM, skX, pkX } = expand(seed);
  const ctM = c.subarray(0, 1088);
  const ctX = c.subarray(1088);
  const ssM = ml_kem768.decapsulate(Uint8Array.from(ctM), skM);
  const ssX = x25519(skX, ctX);
  return sha3_256(ssM, ssX, ctX, pkX, LABEL);
}
