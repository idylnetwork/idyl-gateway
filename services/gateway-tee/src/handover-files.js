// What goes from one machine's disk to the next one's in a hand-over, beside the ledger's last version (R-U8 (4), 2026-12-30).
// The writer key of the ledger and this machine's own TLS identity (anchor-tls) never do: the next machine has its own.
//
//   first    read by the next machine at its start: the key and certificates of the public address, the accepted lists, the
//            provider layer's state (bans, reviews). If one of them changes before the switch, the switch does not take place.
//   grows    only ever appended to: what came since is sent with the last version.
//   whole    written anew each time: sent again with the last version.
//   records  the outcomes of ended requests: copied once, the later ones go over one by one (tap below).
import { closeSync, existsSync, fsyncSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

const PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;
const PLACES = Object.freeze([
  { kind: 'first', file: 'accepted-list.json' },
  { kind: 'first', file: 'provider-state.json' },
  { kind: 'first', file: 'picture-provider-state.json' },
  { kind: 'first', file: 'dictation-provider-state.json' },
  { kind: 'first', file: 'phala-proofs.json' },
  { kind: 'first', file: 'near-builds.json' }, // R-P3 build rule: without them a value that only the rule accepts fails the check of the routes
  { kind: 'first', file: 'near-rule-state.json' },
  { kind: 'first', dir: 'tls' },
  { kind: 'first', dir: 'acme' },
  { kind: 'first', dir: 'accepted-lists' },
  { kind: 'whole', file: 'route-speed.json' },
  { kind: 'whole', file: 'topup/state.json' },
  { kind: 'grows', file: 'topup/addresses.jsonl' },
  { kind: 'grows', dir: 'ledger/archive' },
  { kind: 'records', dir: 'replay' },
  { kind: 'records', dir: 'replay/pev' },
  { kind: 'records', dir: 'own-refusals' },
]);
/** Release 41 refuses this name, and with it the whole hand-over. It has no Phala rule and needs no proof of it. */
export const UNKNOWN_TO_41 = Object.freeze(['phala-proofs.json']);
export const PIECE = 4 << 20;

/** The kind of a name, or null: not one of ours, so it is never written. */
export function kindOf(name) {
  if (typeof name !== 'string' || !name.split('/').every((p) => PART.test(p)) || name.endsWith('.tmp')) return null;
  return PLACES.find((p) => (p.file ? p.file === name : dirname(name) === p.dir))?.kind ?? null;
}

/** The names of one kind that are on this disk. */
export function filesOf(root, kind) {
  const out = [];
  for (const p of PLACES.filter((x) => x.kind === kind)) {
    if (p.file) {
      if (existsSync(join(root, p.file))) out.push(p.file);
    } else if (existsSync(join(root, p.dir))) {
      for (const e of readdirSync(join(root, p.dir), { withFileTypes: true })) if (e.isFile() && kindOf(`${p.dir}/${e.name}`)) out.push(`${p.dir}/${e.name}`);
    }
  }
  return out;
}

/** The pieces of a file from `from` on, as it is now: [{ at, bytes, end }]; a file deleted meanwhile has none. */
export function* piecesOf(root, name, from = 0) {
  let fd;
  try {
    fd = openSync(join(root, name), 'r');
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  try {
    const { size } = fstatSync(fd);
    for (let at = from; at < size || at === 0; ) {
      const bytes = Buffer.alloc(Math.min(PIECE, size - at));
      let got = 0;
      while (got < bytes.length) {
        const n = readSync(fd, bytes, got, bytes.length - got, at + got);
        if (n === 0) break;
        got += n;
      }
      yield { at, bytes: bytes.subarray(0, got), end: at + got };
      at += got;
      if (got === 0) return;
    }
  } finally {
    closeSync(fd);
  }
}

/** One piece onto the next machine's disk. at 0 begins the file anew; what was behind the piece is gone, so one sent twice changes nothing. */
export function writePiece(root, name, at, bytes) {
  if (!kindOf(name)) throw new Error('handover: not a name of ours');
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, at === 0 ? 'w' : 'r+', 0o600);
  try {
    if (at !== 0 && fstatSync(fd).size < at) throw new Error('handover: a piece is missing');
    let done = 0;
    while (done < bytes.length) done += writeSync(fd, bytes, done, bytes.length - done, at + done);
    if (at !== 0) ftruncateSync(fd, at + bytes.length);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export const sizeOf = (root, name) => {
  try {
    return statSync(join(root, name)).size;
  } catch {
    return 0;
  }
};

/**
 * What a `first` file says, so that a change is seen: its bytes, but of the provider layer's state only what the next machine
 * cannot find out by its own checks. A slow route or an empty balance it sees for itself.
 */
export function meaningOf(root, name) {
  let bytes;
  try {
    bytes = readFileSync(join(root, name));
  } catch {
    return null;
  }
  if (name.endsWith('provider-state.json')) {
    const { accepted_list_highest, accepted_list_highest_sha256 = null, bans = {}, pools = {}, reviews = [], later = {} } = JSON.parse(bytes.toString('utf8'));
    bytes = JSON.stringify([accepted_list_highest, accepted_list_highest_sha256, bans, pools, [...reviews].sort(), later]);
  }
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The records written since the copy began. Laid over a replay store: it goes on as before, and what is appended is kept here
 * too once `on()` was called, until `take()` fetches it for the next machine.
 */
export function createTap() {
  let kept = null;
  const over = (store, which) => Object.assign(Object.create(store), {
    append(id, v) {
      kept?.records.push([which, id, v]); // also when the disk refuses it: the next machine may keep it
      return store.append(id, v);
    },
    putEvidence(h, b64) {
      kept?.evidence.push([h, b64]);
      return store.putEvidence(h, b64);
    },
  });
  return {
    over,
    on() {
      kept ??= { records: [], evidence: [] };
    },
    off() {
      kept = null;
    },
    take() {
      if (!kept || kept.records.length + kept.evidence.length === 0) return null;
      const all = kept;
      kept = { records: [], evidence: [] };
      return all;
    },
    /** Not delivered: first in line again. */
    back(all) {
      if (kept && all) kept = { records: [...all.records, ...kept.records], evidence: [...all.evidence, ...kept.evidence] };
    },
    get waiting() {
      return kept ? kept.records.length + kept.evidence.length : 0;
    },
  };
}
