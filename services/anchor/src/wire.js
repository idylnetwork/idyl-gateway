// Wire formats shared by the anchor and the ledger (one component). Content-free: epochs, version
// numbers, state hashes and writer public keys only (system logic 1.2, R-G3).
import crypto from 'node:crypto';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export const HEX64 = /^[0-9a-f]{64}$/;

/** Bytes the writer signs for checkpoint (epoch, n, hash) (R-G3.1, R-G3.2). */
export function checkpointMessage({ epoch, n, hash }) {
  return Buffer.from(`idyl-anchor-checkpoint-v0\n${epoch}\n${n}\n${hash}`, 'utf8');
}

/**
 * Bytes a writer signs to take the epoch (R-G3.1, R-G9). `from_epoch` must be the anchor's current epoch, so an
 * old takeover cannot be replayed once the epoch moved; (n, hash) must equal the anchor's head, because the pilot
 * has no replication: a writer may take over only state it already holds.
 */
export function takeoverMessage({ writer_pub, from_epoch, n, hash }) {
  return Buffer.from(`idyl-anchor-takeover-v0\n${writer_pub}\n${from_epoch}\n${n}\n${hash ?? ''}`, 'utf8');
}

/**
 * Bytes each named human signs to recover a lost anchor (R-G3.8): the gateway's committed head to re-seat, the
 * writer that holds it, the anchor's one-time challenge (binds the approval to this anchor, this attempt) and a
 * short reason.
 */
export function recoveryMessage({ epoch, n, hash, writer_pub, nonce, reason }) {
  return Buffer.from(`idyl-anchor-recover-v0\n${epoch}\n${n}\n${hash}\n${writer_pub}\n${nonce}\n${reason}`, 'utf8');
}

/**
 * Bytes each named human signs to roll the anchor back to an older ledger snapshot (policy 2026-12-15 (12),
 * pilot): the anchor's current head `from` (binds the approval to the history being cut), the snapshot's version
 * (to_n, to_hash), the restored VM's writer key, the anchor's one-time challenge and a short reason.
 */
export function rollbackMessage({ from, to_n, to_hash, writer_pub, nonce, reason }) {
  return Buffer.from(`idyl-anchor-rollback-v0\n${from?.epoch}\n${from?.n}\n${from?.hash}\n${to_n}\n${to_hash}\n${writer_pub}\n${nonce}\n${reason}`, 'utf8');
}

export function newWriterKey() {
  const seed = crypto.randomBytes(32);
  return { seed: seed.toString('hex'), pub: writerPubOf(seed.toString('hex')) };
}

function privateKey(seedHex) {
  return crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seedHex, 'hex')]), format: 'der', type: 'pkcs8' });
}

export function writerPubOf(seedHex) {
  const der = crypto.createPublicKey(privateKey(seedHex)).export({ format: 'der', type: 'spki' });
  return der.subarray(-32).toString('hex');
}

export function sign(seedHex, message) {
  return crypto.sign(null, message, privateKey(seedHex)).toString('hex');
}

export function verify(pubHex, message, sigHex) {
  if (typeof pubHex !== 'string' || !HEX64.test(pubHex)) return false;
  if (typeof sigHex !== 'string' || !/^[0-9a-f]{128}$/.test(sigHex)) return false;
  try {
    const key = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pubHex, 'hex')]), format: 'der', type: 'spki' });
    return crypto.verify(null, message, key, Buffer.from(sigHex, 'hex'));
  } catch {
    return false;
  }
}

export const isVersion = (n) => Number.isSafeInteger(n) && n >= 0;
