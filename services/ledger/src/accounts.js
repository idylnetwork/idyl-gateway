// Account helpers (R-U1–R-U3; state model: the system logic, 2.1 Account).
// Pilot login methods: wallet and email (policy 2026-12-15); passkey later; Google (2026-12-21).
// Secrets are stored only as SHA-256: API keys (R-U3), session tokens, email addresses (the address itself is
// never needed after sign-in, so it is not kept).
import crypto from 'node:crypto';
import { sha256hex } from './canonical.js';

export const API_KEY_PREFIX = 'idyl_sk_'; // same prefix as the production gateway (services/gateway/lib/auth.js)
export const SESSION_PREFIX = 'idyl_ss_';

export const randomId = () => crypto.randomBytes(16).toString('hex');
export const newSecret = (prefix) => prefix + crypto.randomBytes(32).toString('base64url');
export const secretHash = (s) => sha256hex(`idyl-secret-v0\n${s}`);

// base58 (Bitcoin alphabet), the encoding of Solana keys and signatures; as in services/gateway/lib/base58.js.
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const MAP = new Map([...ALPHABET].map((c, i) => [c, i]));
export function b58decode(str, expectedLength) {
  if (typeof str !== 'string' || !str || str.length > 128) return null;
  const bytes = []; // little-endian
  for (const ch of str) {
    const v = MAP.get(ch);
    if (v === undefined) return null;
    let carry = v;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let zeros = 0;
  while (zeros < str.length && str[zeros] === '1') zeros++;
  const out = Buffer.from([...new Array(zeros).fill(0), ...bytes.reverse()]);
  return out.length === expectedLength ? out : null;
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
export function verifyEd25519(pubRaw, message, signature) {
  try {
    const key = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, pubRaw]), format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(message, 'utf8'), key, signature);
  } catch {
    return false;
  }
}

/** The text a wallet signs (Sign-In-With-Solana layout, like services/gateway/lib/signin.js; names the site). */
export function walletMessage({ domain, wallet, nonce, issuedAt }) {
  return [
    `${domain} wants you to sign in with your Solana account:`,
    wallet,
    '',
    'IDYL sign-in. Signing is free and moves no funds.',
    '',
    `URI: https://${domain}`,
    'Version: 1',
    'Chain ID: mainnet',
    `Nonce: ${nonce}`,
    `Issued At: ${new Date(issuedAt).toISOString()}`,
  ].join('\n');
}

export function normalizeEmail(email) {
  if (typeof email !== 'string') return null;
  const e = email.trim().toLowerCase();
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return null;
  return e;
}
export const emailHash = (email) => sha256hex(`idyl-email-v0\n${email}`);
/** Google sign-in (2026-12-21): the account key is a hash of Google's subject id (`sub`); no email is kept. */
export const GOOGLE_SUB_RE = /^[A-Za-z0-9_-]{1,255}$/;
export const googleIdHash = (sub) => sha256hex(`idyl-google-v0\n${sub}`);

/** Eight decimal digits, uniform. */
export function emailCode() {
  return String(crypto.randomInt(0, 100_000_000)).padStart(8, '0');
}

export function safeEqualHex(a, b) {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function emptyAccount(id, now) {
  return {
    id,
    login_methods: [], // [{ type: 'wallet', id: <base58> } | { type: 'email', id: <emailHash> } | { type: 'google', id: <googleIdHash> }]
    status: 'active',
    blocked_providers: [],
    balance_usd_micro: 0,
    subscription: null, // no subscription in the first version (policy 2026-12-15)
    api_keys: [],
    prefs: { allow_relay: true },
    provider_key_slot: null,
    created_at: now,
  };
}
