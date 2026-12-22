// Byte helpers. Every encoding on the wire is strict: hex is lowercase, base64 is standard and canonical.
import crypto from 'node:crypto';
import { ProtocolError } from './errors.js';
import { sha3_256 as nobleSha3_256, shake256 as nobleShake256 } from '../vendor/sha3.js';

export const enc = new TextEncoder();
export const utf8 = (s) => enc.encode(String(s));
export const toBuf = (u) => Buffer.from(u.buffer ? Buffer.from(u.buffer, u.byteOffset, u.byteLength) : u);

export function concat(...parts) {
  return Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'utf8') : Buffer.from(p))));
}
export function u16be(n) { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; }
export function u32be(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; }

export const HEX = /^(?:[0-9a-f]{2})*$/;
export const B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function hex(b) { return Buffer.from(b).toString('hex'); }
export function fromHex(s, bytes, what = 'hex') {
  if (typeof s !== 'string' || !HEX.test(s) || (bytes != null && s.length !== bytes * 2)) throw new ProtocolError('bad_request', `${what}: not ${bytes ?? ''} bytes of lowercase hex`);
  return Buffer.from(s, 'hex');
}
export function b64(b) { return Buffer.from(b).toString('base64'); }
export function fromB64(s, bytes, what = 'base64') {
  if (typeof s !== 'string' || !B64.test(s)) throw new ProtocolError('bad_request', `${what}: not canonical base64`);
  const b = Buffer.from(s, 'base64');
  if (b.toString('base64') !== s || (bytes != null && b.length !== bytes)) throw new ProtocolError('bad_request', `${what}: wrong length or not canonical`);
  return b;
}

export const sha256 = (...p) => crypto.createHash('sha256').update(concat(...p)).digest();
export const sha384 = (...p) => crypto.createHash('sha384').update(concat(...p)).digest();
export const sha512 = (...p) => crypto.createHash('sha512').update(concat(...p)).digest();
// SHA3 is pure JS on every platform: Electron's BoringSSL lacks sha3-256 and shake256 (node:crypto throws
// "Digest method not supported"). Only SHA-2, HMAC-SHA256, AES-256-GCM, ed25519 and X25519 come from node:crypto.
export const sha3_256 = (...p) => Buffer.from(nobleSha3_256(Uint8Array.from(concat(...p))));
export const shake256 = (data, outputLength) => Buffer.from(nobleShake256(Uint8Array.from(Buffer.from(data)), { dkLen: outputLength }));

export function equal(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
export function xor(a, b) {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] ^ b[i];
  return out;
}
