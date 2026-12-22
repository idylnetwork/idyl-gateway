// HPKE (RFC 9180), base mode, single-shot, with KEM = X-Wing (0x647a), KDF = HKDF-SHA256 (0x0001),
// AEAD = AES-256-GCM (0x0002). Answer keys come from the HPKE exporter, so only the holder of the request's context
// (the client that sealed it, and the gateway that opened it) can read or forge answer frames.
import crypto from 'node:crypto';
import { concat, u16be, utf8, xor } from './bytes.js';
import { XWING, xwingEncaps, xwingDecaps } from './xwing.js';

const KDF_ID = 0x0001;
const AEAD_ID = 0x0002;
const suiteOf = (kem, kdf, aead) => concat('HPKE', u16be(kem), u16be(kdf), u16be(aead));
const SUITE = suiteOf(XWING.KEM_ID, KDF_ID, AEAD_ID);
const NK = 32;
const NN = 12;
const NH = 32;

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const extract = (salt, ikm) => hmac(salt.length ? salt : Buffer.alloc(NH), ikm);
function expandH(prk, info, L) {
  const out = [];
  let t = Buffer.alloc(0);
  for (let i = 1; Buffer.concat(out).length < L; i++) { t = hmac(prk, concat(t, info, Buffer.from([i]))); out.push(t); }
  return Buffer.concat(out).subarray(0, L);
}
const labeledExtract = (salt, label, ikm, suite = SUITE) => extract(salt, concat('HPKE-v1', suite, label, ikm));
const labeledExpand = (prk, label, info, L, suite = SUITE) => expandH(prk, concat(u16be(L), 'HPKE-v1', suite, label, info), L);

/** RFC 9180 KeySchedule, base mode. `suite` and `nk` are parameters only so the RFC's known-answer tests can run. */
export function keySchedule(ss, info, { suite = SUITE, nk = NK } = {}) {
  const pskIdHash = labeledExtract(Buffer.alloc(0), 'psk_id_hash', Buffer.alloc(0), suite);
  const infoHash = labeledExtract(Buffer.alloc(0), 'info_hash', info, suite);
  const ctx = concat(Buffer.from([0]), pskIdHash, infoHash);
  const secret = labeledExtract(ss, 'secret', Buffer.alloc(0), suite);
  const exporter = labeledExpand(secret, 'exp', ctx, NH, suite);
  return {
    key: labeledExpand(secret, 'key', ctx, nk, suite),
    baseNonce: labeledExpand(secret, 'base_nonce', ctx, NN, suite),
    exporter,
    export: (exporterContext, L) => labeledExpand(exporter, 'sec', Buffer.from(exporterContext), L, suite),
  };
}
export { suiteOf };

function aeadSeal(key, nonce, aad, pt) {
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(aad);
  return concat(c.update(pt), c.final(), c.getAuthTag());
}
function aeadOpen(key, nonce, aad, ct) {
  if (ct.length < 16) throw new Error('aead: short');
  const d = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  d.setAAD(aad);
  d.setAuthTag(ct.subarray(ct.length - 16));
  return concat(d.update(ct.subarray(0, ct.length - 16)), d.final());
}
const seqNonce = (base, seq) => { const s = Buffer.alloc(NN); s.writeUInt32BE(seq, NN - 4); return xor(base, s); };

function context(ks) {
  return { export: (exporterContext, L) => ks.export(utf8(exporterContext), L) };
}

/** Single-shot seal (sequence 0). Returns { enc, ct, ctx }. */
export function hpkeSeal(pkR, info, aad, pt, eseed) {
  const { ct: enc, ss } = xwingEncaps(pkR, eseed);
  const ks = keySchedule(ss, Buffer.from(info));
  return { enc, ct: aeadSeal(ks.key, seqNonce(ks.baseNonce, 0), Buffer.from(aad), Buffer.from(pt)), ctx: context(ks) };
}

/** Single-shot open. Throws on any failure. Returns { pt, ctx }. */
export function hpkeOpen(skR, enc, info, aad, ct) {
  const ss = xwingDecaps(skR, enc);
  const ks = keySchedule(ss, Buffer.from(info));
  return { pt: aeadOpen(ks.key, seqNonce(ks.baseNonce, 0), Buffer.from(aad), Buffer.from(ct)), ctx: context(ks) };
}

export { aeadSeal, aeadOpen, extract, expandH };
