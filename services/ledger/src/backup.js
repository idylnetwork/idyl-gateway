// Ledger backup and restore for the pilot (R-G3.1, R-G3.4, I6; no replication: policy 2026-12-15).
//
// Snapshot: the committed state version (epoch, n, hash, state) sealed with AES-256-GCM under a key the gateway
// gets from the KMS for its app identity (dstack getKey, path SNAPSHOT_KEY_PATH): only a gateway CVM of an
// accepted release can derive it (R-G2: the KMS derives the disk keys), so only such a gateway can open it.
// The header (format, epoch, n, hash, created_at) is authenticated as AAD. Content-free beyond the ledger state
// itself; the writer key is never in a snapshot (a restored VM is a new writer).
//
// A snapshot is taken only while no reservation is held: a restored VM cannot know whether a held reservation
// was forwarded (its journal is gone), so R-B4 (a) "never forwarded → refund all" could not be decided safely.
// Continuous snapshots (snapshots.js, policy (12)) seal every version, held reservations included: a restored
// VM settles them by R-B4 (b), else (c), else (d), never (a) (policy 2026-12-15 (14); ledger.js #recoverOrphans),
// using the forward mark the ledger keeps in the anchored reservation; alert `restored_held_reservations`.
//
// Restore proves continuity with the anchor (R-G3.4): the snapshot must be exactly the anchor's head (n, hash).
// Older or different → refused (no rollback, no fork). Restore writes the version into an empty state dir with a
// restore marker; the next boot takes the epoch over at the anchor (from_epoch = the epoch seen at restore,
// (n, hash) = head), so the old writer is fenced from then on (I13). If anything changed at the anchor in between
// (another checkpoint or takeover), the takeover is refused and the gateway does not serve.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sha256hex } from './canonical.js';
import { writeFileDurable } from './disk.js';
import { LedgerError } from './errors.js';

export const SNAPSHOT_FORMAT = 'idyl-ledger-snapshot/1';
export const SNAPSHOT_KEY_PATH = 'idyl/ledger-snapshot/v1'; // B: dstack getKey(path) → 32 bytes
export const RESTORE_MARKER = 'restore.json';
/** Policy (12) pilot rollback: the accounts changed after the snapshot, kept on the restored VM's disk. */
export const ROLLBACK_CHANGED_FILE = 'rollback-changed-accounts.json';
// A restored VM must take the epoch over within this time; later, restore again (the head may have moved).
export const RESTORE_MARKER_TTL_MS = 60 * 60 * 1000;

const bad = (code, msg) => new LedgerError(code, msg);
const HEX64 = /^[0-9a-f]{64}$/;

export function keyOf(key) {
  const k = Buffer.isBuffer(key) ? key : typeof key === 'string' && HEX64.test(key) ? Buffer.from(key, 'hex') : null;
  if (!k || k.length !== 32) throw bad('bad_key', 'snapshot key must be 32 bytes (Buffer or 64 hex)');
  return k;
}

const aadOf = (h) => Buffer.from(`${SNAPSHOT_FORMAT}\n${h.epoch}\n${h.n}\n${h.hash}\n${h.created_at}`, 'utf8');

/** Seal one version file { epoch, n, hash, state }. */
export function sealVersion(v, key, now = Date.now()) {
  if (sha256hex(v.state) !== v.hash) throw bad('bad_snapshot', 'state does not match its hash');
  const header = { format: SNAPSHOT_FORMAT, epoch: v.epoch, n: v.n, hash: v.hash, created_at: now };
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyOf(key), iv);
  c.setAAD(aadOf(header));
  const ct = Buffer.concat([c.update(v.state, 'utf8'), c.final()]);
  return { header, iv: iv.toString('base64'), ct: ct.toString('base64'), tag: c.getAuthTag().toString('base64') };
}

/** Open a sealed snapshot; any wrong key, tampering or malformed field → bad_snapshot. */
export function openSnapshot(sealed, key) {
  const k = keyOf(key);
  const h = sealed?.header;
  if (!h || h.format !== SNAPSHOT_FORMAT || !Number.isSafeInteger(h.epoch) || !Number.isSafeInteger(h.n) || h.n < 1 || typeof h.hash !== 'string' || !HEX64.test(h.hash) || !Number.isSafeInteger(h.created_at)) {
    throw bad('bad_snapshot', 'malformed header');
  }
  let state;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(sealed.iv, 'base64'));
    d.setAAD(aadOf(h));
    d.setAuthTag(Buffer.from(sealed.tag, 'base64'));
    state = Buffer.concat([d.update(Buffer.from(sealed.ct, 'base64')), d.final()]).toString('utf8');
  } catch {
    throw bad('bad_snapshot', 'cannot open (wrong key or tampered)');
  }
  if (sha256hex(state) !== h.hash) throw bad('bad_snapshot', 'state does not match its hash');
  return { epoch: h.epoch, n: h.n, hash: h.hash, state, created_at: h.created_at };
}

/**
 * Snapshot of a serving ledger's committed version (what the anchor recorded). Refused while a reservation is
 * held (see above): the caller retries at a quiet moment, or drains first (planned migration).
 */
export function snapshot(ledger, key) {
  if (!ledger.serving || ledger.closed) throw bad('not_serving', 'snapshot needs a serving ledger');
  const v = ledger.disk.read('committed');
  if (!v) throw bad('nothing_to_snapshot', 'no committed version yet');
  const s = JSON.parse(v.state);
  if (Object.keys(s.reservations ?? {}).length) throw bad('reservations_held', 'a reservation is held: retry when none is');
  return sealVersion(v, key, ledger.now());
}

/**
 * Restore into an empty state dir on a new gateway VM, with no gateway process running on that dir (no lock). `anchor` is the anchor client ({ head() }). Writes the
 * version as committed plus a restore marker; boot() then takes the epoch over. Nothing at the anchor changes here.
 * `handed`: the version comes from the machine that hands over (R-U8), which sent the archive before it.
 */
export async function restore({ dir, sealed, key, anchor, handed = false, now = Date.now() }) {
  const v = openSnapshot(sealed, key);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A restore that crashed before boot (marker, maybe committed.json, no writer key yet) may be redone.
  const partial = fs.existsSync(path.join(dir, RESTORE_MARKER));
  for (const f of ['writer.json', 'committed.json', 'pending.json', 'journal.log', RESTORE_MARKER, 'archive']) { // archive/: archive.js ARCHIVE_DIR
    if (partial && (f === 'committed.json' || f === RESTORE_MARKER || f === 'writer.json')) continue; // checked below
    if (handed && f === 'archive') continue;
    if (fs.existsSync(path.join(dir, f))) throw bad('dir_not_empty', `${f} exists: restore only into an empty state dir`);
  }
  let head;
  try {
    head = await anchor.head();
  } catch {
    throw bad('anchor_unreachable', 'restore needs the anchor');
  }
  // A restored VM whose takeover never reached the anchor (failed or expired marker) may be restored again: its
  // writer key is unknown to the anchor, so it is dropped with the rest.
  const wf = path.join(dir, 'writer.json');
  if (fs.existsSync(path.join(dir, RESTORE_MARKER)) && fs.existsSync(wf) && !fs.existsSync(path.join(dir, 'pending.json'))) {
    const pub = JSON.parse(fs.readFileSync(wf, 'utf8'))?.pub;
    if (pub === head.writer_pub) throw bad('dir_not_empty', 'this VM already holds the epoch: boot it');
    fs.rmSync(wf, { force: true });
  }
  if (v.n < head.n) throw bad('snapshot_older_than_anchor', `snapshot n=${v.n}, anchor n=${head.n}: restoring it would roll back`);
  if (v.n !== head.n || v.hash !== head.hash) throw bad('snapshot_not_anchor_head', 'snapshot is not the anchor\'s last checkpoint');
  // marker first: a crash between the two writes leaves a dir restore() may redo, never a bare committed.json
  writeFileDurable(path.join(dir, RESTORE_MARKER), JSON.stringify({ from_epoch: head.epoch, n: v.n, hash: v.hash, created_at: now, ...(handed ? { kind: 'handed' } : {}) }));
  writeFileDurable(path.join(dir, 'committed.json'), JSON.stringify({ epoch: head.epoch, n: v.n, hash: v.hash, state: v.state }));
  return { n: v.n, hash: v.hash, from_epoch: head.epoch };
}

/** The restore marker, or null. A malformed marker throws (the gateway does not serve). */
export function readRestoreMarker(dir) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, RESTORE_MARKER), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  const m = JSON.parse(text);
  if (!Number.isSafeInteger(m?.from_epoch) || !Number.isSafeInteger(m.n) || typeof m.hash !== 'string' || !Number.isSafeInteger(m.created_at)) throw new Error('bad restore marker');
  if (m.restored_at !== undefined && !(Number.isSafeInteger(m.restored_at) && m.restored_at >= m.created_at)) throw new Error('bad restore marker'); // Policy (14) stamp
  return m;
}

/** Removes the marker durably (the directory is fsynced): a crash must never bring it back after serving began. */
export function clearRestoreMarker(dir) {
  fs.rmSync(path.join(dir, RESTORE_MARKER), { force: true });
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* directory fsync unsupported here */
  }
}

/** For "anchor lost" recovery (R-G3.8): the gateway's committed head, read from its disk without serving. */
export function recoveryInfo(dir) {
  const read = (f) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  };
  const w = read('writer.json');
  const c = read('committed.json');
  if (!w?.pub || !c) throw bad('no_state', 'no writer key or committed version on this disk');
  if (sha256hex(c.state) !== c.hash) throw bad('bad_state', 'committed version is corrupt');
  return { epoch: c.epoch, n: c.n, hash: c.hash, writer_pub: w.pub };
}
