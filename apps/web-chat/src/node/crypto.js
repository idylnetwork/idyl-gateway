// `node:crypto` for the browser (the page's import map points node:crypto here). Only what IDYL's protocol and client
// code use: SHA-2 hashes, HMAC-SHA256, AES-256-GCM, ed25519 and X25519 keys (raw 32 bytes in the fixed DER wrappers
// idyl-protocol writes), sign/verify, diffieHellman, randomBytes, timingSafeEqual. Synchronous, like node:crypto, over
// the pinned pure-JS libraries in ../../vendor/browser-deps.js. Anything else throws: a call this file does not know
// fails closed instead of doing something approximate.
import { Buffer, sha256, sha384, sha512, hmac, ed25519, x25519, gcm } from '../../vendor/browser-deps.js';

const HASHES = { sha256, sha384, sha512 };
// The DER prefixes idyl-protocol uses (xwing.js, hybrid-sig.js), then 32 raw key bytes.
const DER = {
  ed25519: { pkcs8: '302e020100300506032b657004220420', spki: '302a300506032b6570032100' },
  x25519: { pkcs8: '302e020100300506032b656e04220420', spki: '302a300506032b656e032100' },
};
const unsupported = (what) => { throw new Error(`node:crypto (browser): ${what} is not supported`); };
const bytes = (v, encoding) => (typeof v === 'string' ? Buffer.from(v, encoding || 'utf8') : Buffer.from(v.buffer ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v));
const out = (u8, encoding) => { const b = Buffer.from(u8); return encoding ? b.toString(encoding) : b; };

class Digest {
  constructor(fn) { this.fn = fn; this.parts = []; }
  update(data, encoding) { this.parts.push(bytes(data, encoding)); return this; }
  digest(encoding) { return out(this.fn(Buffer.concat(this.parts)), encoding); }
  copy() { const d = new Digest(this.fn); d.parts = [...this.parts]; return d; }
}

export function createHash(alg) {
  const fn = HASHES[String(alg).toLowerCase()];
  if (!fn) unsupported(`hash ${alg}`);
  return new Digest(fn);
}

export function createHmac(alg, key) {
  const fn = HASHES[String(alg).toLowerCase()];
  if (!fn) unsupported(`hmac ${alg}`);
  const k = bytes(key);
  return new Digest((m) => hmac(fn, k, m));
}

export function randomBytes(n) {
  if (!Number.isSafeInteger(n) || n < 0 || n > 65536) unsupported('randomBytes size');
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return Buffer.from(b);
}

export function timingSafeEqual(a, b) {
  if (a.length !== b.length) throw new RangeError('Input buffers must have the same byte length');
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

// AES-256-GCM, the node:crypto cipher shape: update() collects, final() does the whole operation (GCM needs the tag
// before any plaintext may be released, so nothing comes out of update()).
class Gcm {
  constructor(decrypt, alg, key, iv) {
    if (String(alg).toLowerCase() !== 'aes-256-gcm') unsupported(`cipher ${alg}`);
    this.decrypt = decrypt; this.key = bytes(key); this.iv = bytes(iv); this.aad = Buffer.alloc(0); this.parts = []; this.tag = null;
    if (this.key.length !== 32 || this.iv.length !== 12) unsupported('AES-256-GCM key or nonce size');
  }
  setAAD(aad) { this.aad = bytes(aad); return this; }
  setAuthTag(tag) { this.tag = bytes(tag); return this; }
  getAuthTag() { if (!this.tagOut) throw new Error('getAuthTag before final'); return this.tagOut; }
  update(data) { this.parts.push(bytes(data)); return Buffer.alloc(0); }
  final() {
    const c = gcm(this.key, this.iv, this.aad);
    const data = Buffer.concat(this.parts);
    if (!this.decrypt) {
      const sealed = Buffer.from(c.encrypt(data));
      this.tagOut = sealed.subarray(sealed.length - 16);
      return sealed.subarray(0, sealed.length - 16);
    }
    if (!this.tag || this.tag.length !== 16) throw new Error('Unsupported state or unable to authenticate data');
    try { return Buffer.from(c.decrypt(Buffer.concat([data, this.tag]))); } catch { throw new Error('Unsupported state or unable to authenticate data'); }
  }
}
export const createCipheriv = (alg, key, iv) => new Gcm(false, alg, key, iv);
export const createDecipheriv = (alg, key, iv) => new Gcm(true, alg, key, iv);

// ed25519 and X25519 keys. A KeyObject-like value: { type, asymmetricKeyType, raw, export() }.
class Key {
  constructor(type, kind, raw) { this.type = type; this.asymmetricKeyType = kind; this.raw = Buffer.from(raw); }
  export({ format, type } = {}) {
    if (format !== 'der' || type !== (this.type === 'private' ? 'pkcs8' : 'spki')) unsupported(`key export ${format}/${type}`);
    return Buffer.concat([Buffer.from(DER[this.asymmetricKeyType][type], 'hex'), this.raw]);
  }
}

function fromDer(der, type) {
  const d = bytes(der);
  for (const kind of Object.keys(DER)) {
    const p = Buffer.from(DER[kind][type], 'hex');
    if (d.length === p.length + 32 && d.subarray(0, p.length).equals(p)) return new Key(type === 'pkcs8' ? 'private' : 'public', kind, d.subarray(p.length));
  }
  return unsupported(`${type} key`);
}

function pemBody(pem, label) {
  const m = String(pem).trim().match(new RegExp(`^-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]+)-----END ${label}-----$`));
  if (!m) unsupported('PEM form');
  return Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
}

export function createPrivateKey(input) {
  if (input && typeof input === 'object' && input.format === 'der' && input.type === 'pkcs8') return fromDer(input.key, 'pkcs8');
  return unsupported('private key input');
}

export function createPublicKey(input) {
  if (input instanceof Key) {
    if (input.type === 'public') return input;
    const pub = input.asymmetricKeyType === 'ed25519' ? ed25519.getPublicKey(input.raw) : x25519.getPublicKey(input.raw);
    return new Key('public', input.asymmetricKeyType, pub);
  }
  if (typeof input === 'string') return fromDer(pemBody(input, 'PUBLIC KEY'), 'spki');
  if (input && typeof input === 'object' && input.format === 'der' && input.type === 'spki') return fromDer(input.key, 'spki');
  return unsupported('public key input');
}

const edKey = (k, type) => {
  if (!(k instanceof Key) || k.asymmetricKeyType !== 'ed25519' || k.type !== type) unsupported('key for ed25519');
  return k.raw;
};

export function sign(alg, data, key) {
  if (alg !== null && alg !== undefined) unsupported(`sign ${alg}`);
  return Buffer.from(ed25519.sign(bytes(data), edKey(key, 'private')));
}

export function verify(alg, data, key, signature) {
  if (alg !== null && alg !== undefined) unsupported(`verify ${alg}`);
  const s = bytes(signature);
  if (s.length !== 64) return false;
  // RFC 8032 rules as OpenSSL applies them (not ZIP-215), so the browser and Node agree on every signature.
  try { return ed25519.verify(s, bytes(data), edKey(key, 'public'), { zip215: false }); } catch { return false; }
}

export function diffieHellman({ privateKey, publicKey } = {}) {
  if (!(privateKey instanceof Key) || !(publicKey instanceof Key) || privateKey.asymmetricKeyType !== 'x25519' || publicKey.asymmetricKeyType !== 'x25519') unsupported('diffieHellman keys');
  const s = Buffer.from(x25519.getSharedSecret(privateKey.raw, publicKey.raw));
  // OpenSSL refuses an all-zero shared secret (a low-order point); do the same.
  if (s.every((b) => b === 0)) throw new Error('diffieHellman: all-zero shared secret');
  return s;
}

export const webcrypto = globalThis.crypto;
export class X509Certificate { constructor() { unsupported('X509Certificate'); } }

export default { createHash, createHmac, randomBytes, timingSafeEqual, createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, sign, verify, diffieHellman, webcrypto, X509Certificate };
