// dstack evidence helpers for the Phala module (pure, no network): RTMR3 event-log replay, the TD attributes of a
// verified TDX quote, and the dstack KMS custody chain (what PAP's id-5 checks with --accept-subject and
// --accept-dstack-kms-root-public-key).
import crypto from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { runtimeEventDigest, replayRtmr, DSTACK_RUNTIME_EVENT } from '../../idyl-protocol/src/attestation.js';
import { CheckFailed } from './errors.js';

const hex = (b) => Buffer.from(b).toString('hex');
const TD_ATTRIBUTES_OFFSET = 48 + 16 + 48 + 48 + 8; // quote header + tee_tcb_svn, mr_seam, mr_signer_seam, seam_attributes

/** TDX debug attribute (TUD.DEBUG, bit 0 of td_attributes) of a v4 TDX quote. */
export function tdDebug(quote) {
  const q = Buffer.from(quote);
  if (q.length < 632 || q.readUInt16LE(0) !== 4 || q.readUInt32LE(4) !== 0x81) return true; // not a TDX v4 quote: treat as unsafe
  return (q[TD_ATTRIBUTES_OFFSET] & 1) === 1;
}

/**
 * Replay a dstack event log (JSON string or array) against the RTMR3 a verified quote states (hex). Every IMR3 event
 * must be a dstack runtime event whose digest recomputes; names are unique (an ambiguous name would let a log say two
 * things). Returns { events: { name: Buffer }, order: [name...] }. Throws CheckFailed(term, ...).
 */
export function replayEventLog(eventLog, rtmr3Hex, term = 'measurement') {
  let events;
  try {
    events = typeof eventLog === 'string' ? JSON.parse(eventLog) : eventLog;
  } catch {
    throw new CheckFailed(term, 'event_log_format');
  }
  if (!Array.isArray(events)) throw new CheckFailed(term, 'event_log_format');
  const out = {};
  const order = [];
  for (const e of events) {
    if (e?.imr !== 3) continue;
    if (e.event_type !== DSTACK_RUNTIME_EVENT || typeof e.event !== 'string' || e.event.includes(':') || typeof e.event_payload !== 'string' || !/^(?:[0-9a-f]{2})*$/.test(e.event_payload)) {
      throw new CheckFailed(term, 'event_log_format');
    }
    const payload = Buffer.from(e.event_payload, 'hex');
    if (hex(runtimeEventDigest(e.event_type, e.event, payload)) !== e.digest) throw new CheckFailed(term, 'event_digest');
    if (e.event in out) throw new CheckFailed(term, 'event_repeated');
    out[e.event] = payload;
    order.push(e.event);
  }
  if (replayRtmr(events.filter((e) => e?.imr === 3), 3) !== String(rtmr3Hex).toLowerCase()) throw new CheckFailed(term, 'rtmr3_replay');
  return { events: out, order };
}

/** Identity events every dstack CVM measures. Throws CheckFailed(term, 'event_missing') when one is absent. */
export function dstackIdentity(events, term = 'measurement') {
  const need = (k, len) => {
    const v = events[k];
    if (!v || (len != null && v.length !== len)) throw new CheckFailed(term, `event_missing:${k}`);
    return v;
  };
  let kp;
  try {
    kp = JSON.parse(need('key-provider').toString('utf8'));
  } catch (e) {
    if (e instanceof CheckFailed) throw e;
    throw new CheckFailed(term, 'key_provider_format');
  }
  if (!kp || typeof kp.name !== 'string' || !/^[a-z0-9-]{1,32}$/.test(kp.name) || typeof kp.id !== 'string' || !/^(?:[0-9a-f]{2}){0,1024}$/.test(kp.id)) {
    throw new CheckFailed(term, 'key_provider_format');
  }
  return {
    compose_hash: hex(need('compose-hash', 32)),
    app_id: hex(need('app-id', 20)),
    instance_id: hex(need('instance-id')),
    os_image_hash: hex(need('os-image-hash', 32)),
    key_provider: `${kp.name}:${kp.id}`,
  };
}

const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
export { sha256hex };

function recover(message, sigHex) {
  const s = Buffer.from(String(sigHex), 'hex');
  if (s.length !== 65 || s[64] > 3) throw new Error('signature format');
  const sig = secp256k1.Signature.fromBytes(s.subarray(0, 64), 'compact').addRecoveryBit(s[64]);
  return hex(sig.recoverPublicKey(keccak_256(message)).toBytes(true));
}

/**
 * dstack KMS custody of one derived key: signature_chain[0] = the app key's secp256k1 signature (keccak256) over
 * "<purpose>:<kms_public_key hex>", signature_chain[1] = the KMS root's over "dstack-kms-issued:" ‖ app_id (20 bytes) ‖
 * app public key (33 bytes, compressed). Returns { app_key, root } (compressed hex), both recovered; the caller
 * compares root with the pinned value. Throws CheckFailed('binding', 'custody_chain') when malformed.
 *
 * Limit (same as PAP's id-5): for an ed25519 or X25519 key the chain covers the secp256k1 key at the same KMS path
 * (kms_public_key), not the ed25519/X25519 public key itself, which dstack derives from that path's secret; the
 * public key is bound to the quote only through the keyset digest in report_data.
 */
export function custodyChain(key, appIdHex) {
  try {
    if (!Array.isArray(key?.signature_chain) || key.signature_chain.length !== 2) throw new Error('chain');
    if (typeof key.purpose !== 'string' || !/^[0-9a-f]{66}$/.test(key.kms_public_key ?? '')) throw new Error('fields');
    const appKey = recover(Buffer.from(`${key.purpose}:${key.kms_public_key}`), key.signature_chain[0]);
    const root = recover(Buffer.concat([Buffer.from('dstack-kms-issued:'), Buffer.from(appIdHex, 'hex'), Buffer.from(appKey, 'hex')]), key.signature_chain[1]);
    return { app_key: appKey, root };
  } catch {
    throw new CheckFailed('binding', 'custody_chain');
  }
}
