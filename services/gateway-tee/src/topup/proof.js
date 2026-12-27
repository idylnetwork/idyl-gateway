// The proof that a deposit address belongs to the owner's offline wallet (payment service contract v1, section 3.1):
// a Merkle path from the address to a root in a header signed with one of the owner's manifest keys. They are pinned in the
// measured config, never taken from the service. It does not prove whose address it is: topup.js remembers the addresses
// of each account.
//
// The owner may change the wallet (3.2). One key is active and proves any address. A replaced key proves only addresses with an index
// below its number for that family, the ones it had given out by then: it can never prove a later one.

import { createHash, createPublicKey, verify } from 'node:crypto';

const sha256 = (...parts) => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest();
};
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
const HEX32 = /^[0-9a-f]{64}$/;
const count = (v) => Number.isSafeInteger(v) && v >= 0;
/** JSON as the manifest's signer writes it: keys sorted, no spaces, ASCII only. */
function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${canonicalJson(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** 'active' or 'replaced', by the pinned key under which `proof` proves `address` of `family`; anything unexpected is null. */
export function addressProven({ address, family, proof, manifestKeys, environment }) {
  for (const k of manifestKeys) {
    if (!provenBy(k.key, { address, family, proof, environment })) continue;
    if (!k.families) return 'active';
    return Object.hasOwn(k.families, family) && proof.leaf.index < k.families[family] ? 'replaced' : null;
  }
  return null;
}

/** Of a proven address: how many of its family come after it in the owner's signed list, and how many that list has. Given out in this order. */
export function leftInList({ leaf, header }) {
  const parts = JSON.parse(header).batches.filter((b) => b.family === leaf.family);
  const sum = (of) => parts.reduce((n, b) => n + of(b), 0);
  return { left: sum((b) => Math.max(0, b.first_index + b.count - Math.max(b.first_index, leaf.index + 1))), all: sum((b) => b.count) };
}

function provenBy(manifestKey, { address, family, proof, environment }) {
  try {
    const { leaf, leaf_position, siblings, header, signature, signer_key_id } = proof;
    const key = Buffer.from(manifestKey, 'hex');
    if (key.length !== 32 || typeof header !== 'string' || header.length > 65_536 || typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
    const keyId = sha256(key).toString('hex');
    if (signer_key_id !== keyId) return false;
    const pub = createPublicKey({ key: Buffer.concat([SPKI_ED25519, key]), format: 'der', type: 'spki' });
    if (!verify(null, Buffer.from(header, 'utf8'), pub, Buffer.from(signature, 'base64url'))) return false;
    const h = JSON.parse(header);
    // canonical: the text the signature covers has one reading only (a duplicate key would have two)
    if (canonicalJson(h) !== header || h.schema !== 'cps-manifest-v1' || h.environment !== environment || h.signer_key_id !== keyId || !Array.isArray(h.batches)) return false;
    if (leaf.environment !== environment || leaf.family !== family || leaf.address !== address || !count(leaf.index) || !count(leaf_position)) return false;
    if (typeof address !== 'string' || typeof leaf.path !== 'string' || /\n/.test(address + leaf.path)) return false;
    const batch = h.batches.find((b) => b.family === family && count(b.first_index) && count(b.count) && leaf.index >= b.first_index && leaf.index < b.first_index + b.count);
    if (!batch || !HEX32.test(batch.root) || leaf_position !== leaf.index - batch.first_index) return false;
    const levels = batch.count > 1 ? (batch.count - 1).toString(2).length : 0;
    if (!Array.isArray(siblings) || siblings.length !== levels || !siblings.every((s) => typeof s === 'string' && HEX32.test(s))) return false;
    let node = sha256(Buffer.of(0), Buffer.from(`cps-leaf-v1\n${environment}\n${family}\n${leaf.index}\n${address}\n${leaf.path}`, 'utf8'));
    let at = leaf_position;
    for (const s of siblings) {
      const other = Buffer.from(s, 'hex');
      node = at % 2 === 0 ? sha256(Buffer.of(1), node, other) : sha256(Buffer.of(1), other, node);
      at = Math.floor(at / 2);
    }
    return at === 0 && node.toString('hex') === batch.root;
  } catch {
    return false;
  }
}
