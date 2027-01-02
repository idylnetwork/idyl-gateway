// Continuous snapshots and change notes (policy 2026-12-15 (12)).
//
// Policy (2026-12-15): "(12) Pilot: a rollback to an older ledger snapshot is allowed only when the named people of
// R-G3.8 sign it; the gateway then lists the accounts changed after that snapshot so they are corrected by hand.
// Before real money: an encrypted snapshot is sent with every anchor checkpoint, so the newest snapshot always
// equals the anchor's head and no rollback is needed."
//
// With `snapshots: { sink, key }` the ledger seals every version it checkpoints and puts it to the sink BEFORE it
// asks the anchor (ledger.js #checkpoint), so every version the anchor ever recorded is in the sink. A put that
// fails is handled as an unreachable anchor (R-G3.5): nothing new is admitted, the same version is retried.
//
// With each version it also puts a change note: (n, hash, prev_hash) in clear (authenticated) and, sealed, the ids
// of the accounts whose data changed in that version (balance, API keys, login methods, status, sessions, tasks,
// reservations, records, top-ups). Content-free apart from account ids; small; kept much longer than the full
// snapshots. On a rollback to version k the notes k+1..head, chained by hash down from the anchor's head, give the
// exact list of accounts to correct by hand (changedAccountsSince). A note that does not chain is never trusted.
//
// Where the sink lives (policy 2026-12-15 (15)): "Pilot: snapshots stay in a file on the gateway's encrypted disk;
// no external storage yet. Later (before real money): encrypted copies in storage outside Phala (e.g. Cloudflare R2
// or Backblaze), kept 30 days."
//   - pilot: a FileSink directory on the gateway's encrypted disk, OUTSIDE the ledger's state dir (a sibling, never
//     the state dir or inside it: refused at open), so it never meets the archive (`<state dir>/archive/`) or the
//     restore checks; it survives a gateway process or VM restart, not the loss of that disk (then: rollback,
//     recovery procedure part B, as far as its versions reach);
//   - before real money: an external sink with the same interface (put/get/has/latest/list/putNote/notes) that keeps
//     the sealed copies 30 days. The snapshots are sealed before they reach any sink.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { canonical } from './canonical.js';
import { keyOf, restore, openSnapshot, readRestoreMarker, RESTORE_MARKER, ROLLBACK_CHANGED_FILE } from './backup.js';
import { writeFileDurable } from './disk.js';
import { ARCHIVE_DIR } from './archive.js';
import { newWriterKey } from '../../anchor/src/wire.js';
import { LedgerError } from './errors.js';

export const NOTE_FORMAT = 'idyl-ledger-change-note/1';
/** State maps whose entries belong to one account (key = account id for `accounts`, else entry.account_id). */
export const NOTE_MAPS = new Set(['accounts', 'sessions', 'reservations', 'records', 'tasks', 'payment_events', 'recoveries', 'refusals', 'orders']);
/** FileSink defaults: full snapshots kept (distinct versions) and change notes kept (versions) [to set]. */
export const SNAPSHOTS_KEPT = 8;
export const NOTES_KEPT = 200_000;
const NOTE_SEGMENT = 1000; // versions per notes file

const bad = (code, msg) => new LedgerError(code, msg);
const HEX64 = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------- canonical text with per-entry parts

/**
 * canonical(state), also returning the canonical text of every entry of the NOTE_MAPS maps (`map\nkey` → text).
 * Same bytes as canonical(state) (tested): the parts come for free while the text is built.
 */
export function canonicalWithParts(state) {
  const parts = new Map();
  const keys = Object.keys(state).filter((k) => state[k] !== undefined).sort();
  const out = keys.map((k) => {
    const v = state[k];
    if (NOTE_MAPS.has(k) && v && typeof v === 'object' && !Array.isArray(v)) {
      const ks = Object.keys(v).filter((x) => v[x] !== undefined).sort();
      const inner = ks.map((x) => {
        const c = canonical(v[x]);
        parts.set(`${k}\n${x}`, c);
        return `${JSON.stringify(x)}:${c}`;
      });
      return `${JSON.stringify(k)}:{${inner.join(',')}}`;
    }
    return `${JSON.stringify(k)}:${canonical(v)}`;
  });
  return { text: `{${out.join(',')}}`, parts };
}

/**
 * Account ids whose entries differ between two versions' parts. `state` is the newer version (for owners).
 * `unchanged`: keys (`map\nkey`) whose removal is no change of the account: finished records moved to the archive
 * and recorded refusals pruned after the replay window (no balance, key, status or charge changes). An entry in it
 * that is still present, or present with other content, is compared as usual.
 */
export function changedAccounts(prevParts, parts, state, unchanged = null) {
  const ids = new Set();
  const owner = (map, key, entry) => (map === 'accounts' ? key : entry?.account_id ?? (map === 'recoveries' ? state.records?.[key]?.account_id : undefined));
  const add = (k, entry) => {
    const i = k.indexOf('\n');
    const id = owner(k.slice(0, i), k.slice(i + 1), entry);
    if (typeof id === 'string') ids.add(id);
  };
  for (const [k, c] of parts) {
    if (prevParts?.get(k) === c) continue;
    const i = k.indexOf('\n');
    add(k, state[k.slice(0, i)]?.[k.slice(i + 1)]);
  }
  if (prevParts) for (const [k, c] of prevParts) if (!parts.has(k) && !unchanged?.has(k)) add(k, JSON.parse(c)); // removed entries
  return [...ids].sort();
}

// ---------------------------------------------------------------- sealed change notes

const noteAad = (h) => Buffer.from(`${NOTE_FORMAT}\n${h.n}\n${h.hash}\n${h.prev_hash ?? ''}\n${h.created_at}`, 'utf8');

export function sealNote({ n, hash, prev_hash, accounts }, key, now = Date.now()) {
  const header = { format: NOTE_FORMAT, n, hash, prev_hash: prev_hash ?? null, created_at: now };
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyOf(key), iv);
  c.setAAD(noteAad(header));
  const ct = Buffer.concat([c.update(JSON.stringify({ accounts }), 'utf8'), c.final()]);
  return { header, iv: iv.toString('base64'), ct: ct.toString('base64'), tag: c.getAuthTag().toString('base64') };
}

export function openNote(sealed, key) {
  const h = sealed?.header;
  if (!h || h.format !== NOTE_FORMAT || !Number.isSafeInteger(h.n) || h.n < 1 || !HEX64.test(h.hash ?? '') || !(h.prev_hash === null || HEX64.test(h.prev_hash)) || !Number.isSafeInteger(h.created_at)) {
    throw bad('bad_note', 'malformed header');
  }
  let body;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', keyOf(key), Buffer.from(sealed.iv, 'base64'));
    d.setAAD(noteAad(h));
    d.setAuthTag(Buffer.from(sealed.tag, 'base64'));
    body = JSON.parse(Buffer.concat([d.update(Buffer.from(sealed.ct, 'base64')), d.final()]).toString('utf8'));
  } catch {
    throw bad('bad_note', 'cannot open (wrong key or tampered)');
  }
  if (!Array.isArray(body?.accounts) || !body.accounts.every((a) => typeof a === 'string')) throw bad('bad_note', 'malformed body');
  return { n: h.n, hash: h.hash, prev_hash: h.prev_hash, accounts: body.accounts };
}

// ---------------------------------------------------------------- sinks

/**
 * Sink interface (all may be async):
 *   put(n, sealed)          store sealed snapshot n (several hashes at one n may coexist: a discarded pending,
 *                           or the cut history after a rollback); a put of a stored (n, hash) refreshes its order
 *   get(n, hash?)           that snapshot, or null; without hash the one put last at n
 *   has(n, hash)            (optional) whether that snapshot is stored; the ledger checks it after every put
 *   latest()                the snapshot PUT LAST (not the highest n: after a rollback the cut history has higher
 *                           n), or null
 *   list()                  [{ n, hash }] ascending by n
 * Retention is by put order (the newest puts are kept), never by n.
 *   putNote(n, sealedNote)  store a change note
 *   notes(from, to)         every sealed note with from ≤ n ≤ to (several per n possible)
 * A put resolves only once durable.
 */
export class MemorySink {
  constructor({ keep = Infinity } = {}) {
    this.snaps = new Map(); // `${n}\n${hash}` → { n, hash, sealed, order }
    this.keep = keep;
    this.order = 0;
    this.noteList = [];
    this.fail = false; // tests: every put rejects while set
    this.puts = 0;
  }
  async put(n, sealed) {
    if (this.fail) throw new Error('sink down');
    if (sealed?.header?.n !== n) throw new Error('n does not match the snapshot');
    const k = `${n}\n${sealed.header.hash}`;
    this.snaps.delete(k);
    this.snaps.set(k, { n, hash: sealed.header.hash, sealed: structuredClone(sealed), order: ++this.order });
    this.puts++;
    for (const [key] of [...this.snaps].sort((a, b) => b[1].order - a[1].order).slice(this.keep)) this.snaps.delete(key);
  }
  #pick(fn) {
    let best = null;
    for (const e of this.snaps.values()) if (fn(e) && (!best || e.order > best.order)) best = e;
    return best ? structuredClone(best.sealed) : null;
  }
  async get(n, hash) {
    return this.#pick((e) => e.n === n && (hash === undefined || e.hash === hash));
  }
  async has(n, hash) {
    return this.snaps.has(`${n}\n${hash}`);
  }
  async latest() {
    return this.#pick(() => true);
  }
  async list() {
    return [...this.snaps.values()].sort((a, b) => a.n - b.n || a.order - b.order).map(({ n, hash }) => ({ n, hash }));
  }
  async putNote(n, sealed) {
    if (this.fail) throw new Error('sink down');
    if (sealed?.header?.n !== n) throw new Error('n does not match the note');
    this.noteList.push(structuredClone(sealed));
  }
  async notes(from, to) {
    return this.noteList.filter((x) => x.header.n >= from && x.header.n <= to).map((x) => structuredClone(x));
  }
}

async function fsyncDir(dir) {
  try {
    const fh = await fsp.open(dir, 'r');
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  } catch {
    /* directory fsync unsupported here */
  }
}

/**
 * Durable file sink with bounded disk: the last `keep` puts of full snapshots (put order), and change notes for at least the
 * last `keepNotes` versions (append-only segment files of NOTE_SEGMENT versions; whole segments are dropped when a
 * new one starts, so at most keepNotes + 2 × NOTE_SEGMENT are kept). Every put:
 * temp file + fsync + rename + directory fsync (snapshots); append + fsync (notes; a torn line from a crash is
 * skipped on read: each line starts with a newline, so the next one is never glued to it).
 */
export class FileSink {
  constructor(dir, { keep = SNAPSHOTS_KEPT, keepNotes = NOTES_KEPT } = {}) {
    if (!Number.isSafeInteger(keep) || keep < 1 || !Number.isSafeInteger(keepNotes) || keepNotes < 1) throw new TypeError('keep, keepNotes ≥ 1');
    // Policy (15): never inside a ledger state dir. Here: refused before anything is created when dir or an
    // ancestor already holds ledger state files. The full check (real paths, also a state dir with no files yet) is
    // in the ledger's boot, and covers sinks that expose a string `.dir`; an external sink has no place on this disk.
    // real path of the deepest existing ancestor plus the parts still to be made: a symlink cannot hide the state dir
    let base = path.resolve(dir);
    const rest = [];
    while (!fs.existsSync(base) && path.dirname(base) !== base) {
      rest.unshift(path.basename(base));
      base = path.dirname(base);
    }
    for (let d = path.join(fs.realpathSync(base), ...rest); ; d = path.dirname(d)) {
      if (['writer.json', 'committed.json', 'pending.json'].some((f) => fs.existsSync(path.join(d, f)))) throw new TypeError('FileSink: the dir is inside a ledger state dir');
      if (path.dirname(d) === d) break;
    }
    Object.assign(this, { dir, keep, keepNotes });
    this.snapDir = path.join(dir, 'snapshots');
    this.noteDir = path.join(dir, 'notes');
    for (const d of [this.snapDir, this.noteDir]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      for (const f of fs.readdirSync(d)) if (f.endsWith('.tmp')) fs.rmSync(path.join(d, f), { force: true });
    }
    this.index = new Map(); // `${n}\n${hash}` → { n, hash, file, order }; order = put order (mtime at load)
    this.lastOrder = 0;
    for (const f of fs.readdirSync(this.snapDir)) {
      const m = /^snap-(\d{16})-([0-9a-f]{64})\.json$/.exec(f);
      if (!m) continue;
      const order = fs.statSync(path.join(this.snapDir, f)).mtimeMs;
      this.index.set(`${Number(m[1])}\n${m[2]}`, { n: Number(m[1]), hash: m[2], file: f, order });
      this.lastOrder = Math.max(this.lastOrder, order);
    }
    this.maxNote = 0;
    for (const f of fs.readdirSync(this.noteDir)) {
      const m = /^notes-(\d{12})\.log$/.exec(f);
      if (m) this.maxNote = Math.max(this.maxNote, (Number(m[1]) + 1) * NOTE_SEGMENT - 1);
    }
  }

  async put(n, sealed) {
    const h = sealed?.header;
    if (h?.n !== n || !Number.isSafeInteger(n) || n < 1 || !HEX64.test(h.hash ?? '')) throw new Error('bad snapshot for put');
    const name = `snap-${String(n).padStart(16, '0')}-${h.hash}.json`;
    const file = path.join(this.snapDir, name);
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      const fh = await fsp.open(tmp, 'w', 0o600);
      try {
        await fh.writeFile(JSON.stringify(sealed));
        await fh.sync();
      } finally {
        await fh.close();
      }
      await fsp.rename(tmp, file);
    } catch (e) {
      await fsp.rm(tmp, { force: true });
      throw e;
    }
    await fsyncDir(this.snapDir);
    this.lastOrder = Math.max(Date.now(), this.lastOrder + 1);
    this.index.set(`${n}\n${h.hash}`, { n, hash: h.hash, file: name, order: this.lastOrder });
    await this.#prune();
  }

  /** Keep the `keep` newest puts (put order, never by n). */
  async #prune() {
    const old = [...this.index.entries()].sort((a, b) => b[1].order - a[1].order).slice(this.keep);
    for (const [k, x] of old) {
      await fsp.rm(path.join(this.snapDir, x.file), { force: true });
      this.index.delete(k);
    }
  }

  #pick(fn) {
    let best = null;
    for (const e of this.index.values()) if (fn(e) && (!best || e.order > best.order)) best = e;
    return best;
  }

  async #read(x) {
    if (!x) return null;
    try {
      return JSON.parse(await fsp.readFile(path.join(this.snapDir, x.file), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  async get(n, hash) {
    return this.#read(this.#pick((e) => e.n === n && (hash === undefined || e.hash === hash)));
  }

  async has(n, hash) {
    const x = this.index.get(`${n}\n${hash}`);
    if (!x) return false;
    try {
      await fsp.access(path.join(this.snapDir, x.file));
      return true;
    } catch {
      return false;
    }
  }

  async latest() {
    return this.#read(this.#pick(() => true));
  }

  async list() {
    return [...this.index.values()].sort((a, b) => a.n - b.n || a.order - b.order).map(({ n, hash }) => ({ n, hash }));
  }

  #segFile(seg) {
    return path.join(this.noteDir, `notes-${String(seg).padStart(12, '0')}.log`);
  }

  async putNote(n, sealed) {
    if (sealed?.header?.n !== n || !Number.isSafeInteger(n) || n < 1) throw new Error('bad note for put');
    const file = this.#segFile(Math.floor(n / NOTE_SEGMENT));
    const created = !fs.existsSync(file);
    const fh = await fsp.open(file, 'a', 0o600);
    try {
      await fh.write(`\n${JSON.stringify(sealed)}\n`);
      await fh.sync();
    } finally {
      await fh.close();
    }
    if (created) await fsyncDir(this.noteDir);
    if (n > this.maxNote) this.maxNote = n;
    // drop whole segments older than keepNotes versions
    const minSeg = Math.floor(Math.max(0, this.maxNote - this.keepNotes + 1) / NOTE_SEGMENT);
    if (created && minSeg > 0) {
      for (const f of await fsp.readdir(this.noteDir)) {
        const m = /^notes-(\d{12})\.log$/.exec(f);
        if (m && Number(m[1]) < minSeg) await fsp.rm(path.join(this.noteDir, f), { force: true });
      }
    }
  }

  async notes(from, to) {
    const out = [];
    for (let seg = Math.floor(from / NOTE_SEGMENT); seg <= Math.floor(to / NOTE_SEGMENT); seg++) {
      let text;
      try {
        text = await fsp.readFile(this.#segFile(seg), 'utf8');
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        throw e;
      }
      for (const line of text.split('\n')) {
        if (!line) continue;
        let x;
        try {
          x = JSON.parse(line);
        } catch {
          continue; // torn by a crash: never acknowledged
        }
        if (x?.header?.n >= from && x.header.n <= to) out.push(x);
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------- restore and rollback helpers

/**
 * 12a restore: the sink's snapshot of exactly the anchor's head (n, hash). The newest snapshot may be one version
 * past the head (put, then the anchor was never asked): it is never used. No snapshot at the head → the rollback
 * procedure, never an automatic rollback.
 */
export async function restoreFromSink({ dir, sink, key, anchor, now = Date.now() }) {
  let head;
  try {
    head = await anchor.head();
  } catch {
    throw bad('anchor_unreachable', 'restore needs the anchor');
  }
  if (!head.n) throw bad('nothing_to_restore', 'the anchor holds no version');
  const sealed = await sink.get(head.n, head.hash);
  if (!sealed) throw bad('no_snapshot_at_head', `the sink has no snapshot of the anchor head n=${head.n}: rollback needs the named people (recovery procedure)`);
  return restore({ dir, sealed, key, anchor, now });
}

/**
 * Policy (12) pilot: "lists the accounts changed after that snapshot". Accounts changed in versions
 * to.n+1 .. head.n, from the change notes, chained by hash DOWN from the anchor's head (the only chain the anchor
 * proves): note(head.n).hash = head.hash, note(i).prev_hash = hash of version i−1, down to the snapshot. A note
 * that does not chain (a pending version the anchor never recorded, a fork, a tampered note) is never counted.
 * Where the chain breaks (a note missing or pruned) the versions from the snapshot up to the break are listed in
 * `missing` = { from, to } (inclusive): the list is then incomplete, and says so. `unverified_accounts` = accounts named by any note of a
 * missing version (a hint only; the true note may be absent).
 * `several_paths`: more than one history fits; the accounts of all of them are listed.
 * Returns { accounts, complete, missing, unverified_accounts, ancestry_verified, bad_notes, several_paths }. Throws snapshot_not_in_history
 * when the chain reaches the snapshot's n with another hash (the snapshot was never part of the anchored history).
 */
export async function changedAccountsSince({ sink, key, to, head }) {
  if (!Number.isSafeInteger(to?.n) || !Number.isSafeInteger(head?.n) || to.n >= head.n) throw bad('bad_request', 'to.n < head.n');
  const byN = new Map();
  let bad_notes = 0;
  for (const s of await sink.notes(to.n + 1, head.n)) {
    let x;
    try {
      x = openNote(s, key);
    } catch {
      bad_notes++;
      continue;
    }
    if (!byN.has(x.n)) byN.set(x.n, []);
    byN.get(x.n).push(x);
  }
  const accounts = new Set();
  // a hash covers the state alone, so a cut history can hold the same state under the same number: every note that fits is
  // followed, and the list names a few accounts too many rather than one too few
  let several = false;
  let want = new Set([head.hash]);
  let i = head.n;
  for (; i > to.n; i--) {
    const fit = (byN.get(i) ?? []).filter((x) => want.has(x.hash));
    if (!fit.length) break;
    for (const c of fit) for (const a of c.accounts) accounts.add(a);
    want = new Set(fit.map((c) => c.prev_hash));
    several ||= want.size > 1;
  }
  if (i === to.n && !want.has(to.hash)) throw bad('snapshot_not_in_history', `the anchored version ${to.n} has another hash than the snapshot`);
  // versions to.n+1 .. i have no note on the anchored chain
  const missing = i > to.n ? { from: to.n + 1, to: i } : null;
  const unverified = new Set();
  for (let j = to.n + 1; j <= i; j++) for (const x of byN.get(j) ?? []) for (const a of x.accounts) unverified.add(a);
  for (const a of accounts) unverified.delete(a);
  return { accounts: [...accounts].sort(), complete: !missing, missing, unverified_accounts: [...unverified].sort(), ancestry_verified: i === to.n, bad_notes, several_paths: several };
}

/**
 * Policy (12) pilot: prepare a rollback to an OLDER snapshot on a new gateway VM (empty state dir, gateway
 * stopped). Writes the restore marker (kind 'rollback') first, then this VM's new writer key, the snapshot as the
 * committed version and the changed-accounts list (ROLLBACK_CHANGED_FILE). Nothing changes at the anchor here.
 * Returns { request, changed }: `request` = { from: the anchor's head, to_n, to_hash, writer_pub } for the named
 * people to sign (services/anchor bin/recover.js rollback-request). The VM serves only once the anchor
 * applied that signed rollback (head = { from.epoch + 1, to_n, to_hash, this writer_pub }); the old writer is then
 * fenced (I13). A prepare that was not approved may be redone in place (its writer key is dropped).
 * `changed.ancestry_verified` false + several snapshots at that n → refused (`ancestry_unproven`) unless
 * `acceptUnprovenAncestry`; `changed.warnings` lists what the signers must weigh (also `bad_notes`).
 */
export async function prepareRollback({ dir, sealed, key, anchor, sink, now = Date.now(), acceptUnprovenAncestry = false }) {
  const v = openSnapshot(sealed, key);
  let head;
  try {
    head = await anchor.head();
  } catch {
    throw bad('anchor_unreachable', 'a rollback needs the anchor');
  }
  if (!head.n || !head.writer_pub) throw bad('anchor_lost', 'the anchor holds no head: R-G3.8 recovery, not a rollback');
  if (v.n === head.n && v.hash === head.hash) throw bad('snapshot_is_head', 'the snapshot is the anchor head: restore it, no rollback is needed');
  if (v.n >= head.n) throw bad('not_older', `snapshot n=${v.n}, anchor n=${head.n}: a rollback goes to an older version`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files = ['writer.json', 'committed.json', 'pending.json', 'journal.log', RESTORE_MARKER, ROLLBACK_CHANGED_FILE];
  // an archive (archive.js) left from another history would be served and counted: never
  if (fs.existsSync(path.join(dir, ARCHIVE_DIR))) throw bad('dir_not_empty', `${ARCHIVE_DIR}/ exists: prepare a rollback only into an empty state dir`);
  const marker = readRestoreMarker(dir);
  if (marker?.kind === 'rollback') {
    let pub = null;
    try {
      pub = JSON.parse(fs.readFileSync(path.join(dir, 'writer.json'), 'utf8'))?.pub ?? null;
    } catch {
      /* no key yet */
    }
    if (pub && pub === head.writer_pub) throw bad('dir_not_empty', 'this VM already holds the epoch: boot it');
    for (const f of files) fs.rmSync(path.join(dir, f), { force: true }); // not approved: redo
  } else {
    for (const f of files) if (fs.existsSync(path.join(dir, f))) throw bad('dir_not_empty', `${f} exists: prepare a rollback only into an empty state dir`);
  }
  const changed = await changedAccountsSince({ sink, key, to: { n: v.n, hash: v.hash }, head });
  // Without a full note chain nothing proves the snapshot's hash was ever anchored. With one hash at that n it is
  // the only candidate; with several (a discarded pending, a fork) the wrong one could be chosen: refused unless the
  // people explicitly accept it (recovery procedure part B step 3).
  changed.warnings = [];
  if (!changed.ancestry_verified) {
    const hashes = (await sink.list()).filter((x) => x.n === v.n).length;
    if (hashes > 1 && !acceptUnprovenAncestry) throw bad('ancestry_unproven', `the sink holds ${hashes} snapshots at n=${v.n} and the change notes do not prove which one was anchored`);
    changed.warnings.push(hashes > 1 ? `ancestry unproven: ${hashes} snapshots at n=${v.n}, accepted explicitly` : `ancestry unproven: the change notes do not reach n=${v.n}`);
  }
  if (changed.bad_notes) changed.warnings.push(`${changed.bad_notes} change notes could not be opened (wrong key or tampered)`);
  if (changed.several_paths) changed.warnings.push('more than one history fits the change notes (an earlier rollback left versions with the same number and state): the accounts of all of them are listed, some may be unchanged');
  const writer = newWriterKey();
  writeFileDurable(path.join(dir, RESTORE_MARKER), JSON.stringify({ kind: 'rollback', from_epoch: head.epoch, from_n: head.n, from_hash: head.hash, n: v.n, hash: v.hash, writer_pub: writer.pub, snapshot_at: v.created_at, created_at: now }));
  writeFileDurable(path.join(dir, 'writer.json'), JSON.stringify({ seed: writer.seed, pub: writer.pub }));
  writeFileDurable(path.join(dir, 'committed.json'), JSON.stringify({ epoch: head.epoch + 1, n: v.n, hash: v.hash, state: v.state }));
  writeFileDurable(path.join(dir, ROLLBACK_CHANGED_FILE), JSON.stringify({ from: { epoch: head.epoch, n: head.n, hash: head.hash }, to: { n: v.n, hash: v.hash }, ...changed, created_at: now }));
  return { request: { from: { epoch: head.epoch, n: head.n, hash: head.hash }, to_n: v.n, to_hash: v.hash, writer_pub: writer.pub }, changed };
}
