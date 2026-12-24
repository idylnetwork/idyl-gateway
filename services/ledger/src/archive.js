// Archive of finished RequestRecords, paged out of the anchored state (B soak finding: the state kept every record
// forever, twice in memory, and rewrote it at every checkpoint).
//
// Only finished records leave the state: never one younger than RECORD_KEEP_MS (≥ 2 × the R-G8 replay window +
// margin, so every replay and "request_id already known" check is answered from the state exactly as before), never
// one with a pending R-B4 (b) recovery, never one a pending time-matched recovery may still compare against.
// All money effects (balances, task spent/held, losses, margins) stay in the anchored state; a record only says
// what was charged. The archive is used for R-B7 lookups of old ids, the R-B6 reconciliation and R-P5 reports.
//
// On the gateway's encrypted disk, `<ledger dir>/archive/`, never in a snapshot:
//   records-YYYY-MM-DD.jsonl  one canonical JSON record per line, by the UTC day of finished_at; append-only.
//                             Every append starts with a newline, so a line torn by a crash never glues onto the
//                             next one; unparsable lines are skipped.
//   index-XX.tsv              64 shards by request_id: `request_id \t day \t offset \t length` per line
// Order (ledger.js archiveTick): day files fsynced, then index files fsynced, THEN the state mutation that removes
// the records (anchored like any other). A crash in between leaves a record in both: every read dedupes by
// request_id (the copies are equal: a finished record never changes). A crash before the fsync leaves the state as it
// was; the record is archived again later.
// Not anchored. Retention of archive files: [to set], everything is kept for now.
//
// Memory: an id filter (Bloom, ~2 bytes per archived id, rebuilt larger as it fills) answers "never archived" without
// touching the disk, so the gateway's per-request "already known?" lookup costs no I/O; a positive reads one index
// shard and one line. Found records go to a bounded cache (most recently used).
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { canonical } from './canonical.js';
import { LedgerError } from './errors.js';

export const ARCHIVE_DIR = 'archive';
const SHARDS = 64;
const HEX32 = /^[0-9a-f]{32}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_FILE = /^records-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const BLOOM_BITS_PER_ID = 16;
const BLOOM_K = 8;
const BLOOM_MIN_IDS = 1 << 16;

export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const shardOf = (id) => parseInt(id.slice(0, 2), 16) >> 2; // 0..63
const shardName = (i) => `index-${String(i).padStart(2, '0')}.tsv`;
const dayName = (d) => `records-${d}.jsonl`;

/** Tests: replace the write of an append (fh, buf, offset, length) → { bytesWritten } to simulate short/failed writes. */
export const archiveTestHooks = { write: null };
const SHARD_CHUNK = 1 << 20; // index shards are scanned in 1 MiB pieces: memory per lookup stays bounded

/**
 * Bloom filter over request ids, hashed with a random per-process salt (SHA-256), so nobody can choose ids that pass
 * it and force disk reads. No false negatives.
 */
class IdFilter {
  constructor(capacity) {
    this.salt = crypto.randomBytes(16);
    let m = 1;
    while (m < capacity * BLOOM_BITS_PER_ID) m *= 2;
    this.mask = m - 1;
    this.bits = new Uint32Array(Math.max(1, m >>> 5));
    this.capacity = capacity;
    this.count = 0;
  }
  #slots(id, fn) {
    const d = crypto.createHash('sha256').update(this.salt).update(id).digest();
    const h1 = d.readUInt32LE(0);
    const h2 = d.readUInt32LE(4) | 1;
    for (let i = 0; i < BLOOM_K; i++) {
      const b = ((h1 + Math.imul(i, h2)) >>> 0) & this.mask;
      if (fn(b) === false) return false;
    }
    return true;
  }
  add(id) {
    this.#slots(id, (b) => {
      this.bits[b >>> 5] |= 1 << (b & 31);
    });
    this.count++;
  }
  has(id) {
    return this.#slots(id, (b) => (this.bits[b >>> 5] & (1 << (b & 31))) !== 0);
  }
}

function fsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* directory fsync not supported here */
  }
}

/**
 * Append `text` (starting with a newline) to file; returns the file size before the append. Durable on return.
 * Every byte is written (short writes are continued) and the size afterwards must be exactly size + length: anything
 * else throws, so the caller never removes records whose lines are not all on disk where the index says.
 */
async function appendDurable(file, text) {
  const buf = Buffer.from(text, 'utf8');
  const fh = await fsp.open(file, 'a', 0o600);
  try {
    const { size } = await fh.stat();
    let off = 0;
    while (off < buf.length) {
      const { bytesWritten } = archiveTestHooks.write ? await archiveTestHooks.write(fh, buf, off, buf.length - off) : await fh.write(buf, off, buf.length - off);
      if (!(bytesWritten > 0)) throw new Error('archive: write made no progress');
      off += bytesWritten;
    }
    await fh.sync();
    const after = (await fh.stat()).size;
    if (after !== size + buf.length) throw new Error(`archive: ${path.basename(file)} is ${after} bytes, expected ${size + buf.length}`);
    return size;
  } finally {
    await fh.close();
  }
}

function parseIndexLine(line) {
  const p = line.split('\t');
  if (p.length !== 4 || !HEX32.test(p[0]) || !DAY.test(p[1])) return null;
  const offset = Number(p[2]);
  const length = Number(p[3]);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 2 || length > 1 << 20) return null;
  return { id: p[0], day: p[1], offset, length };
}

export class Archive {
  constructor(ledgerDir, { cacheMax = 1000 } = {}) {
    this.dir = path.join(ledgerDir, ARCHIVE_DIR);
    this.cacheMax = cacheMax;
    this.cache = new Map(); // request_id → record, most recently used last
    this.misses = new Map(); // ids that passed the filter but are not in the index (false positives), bounded
    this.filter = null;
    this.stats = { lookups_from_disk: 0, filter_false_positives: 0 };
  }

  /** Loads the id filter from the index (boot). Sync: boot only. */
  open() {
    const ids = [];
    for (let i = 0; i < SHARDS; i++) {
      let text;
      try {
        text = fs.readFileSync(path.join(this.dir, shardName(i)), 'utf8');
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        throw e;
      }
      for (const line of text.split('\n')) if (line.length > 32 && HEX32.test(line.slice(0, 32)) && line[32] === '\t') ids.push(line.slice(0, 32));
    }
    this.#newFilter(ids);
    return this;
  }

  #newFilter(ids) {
    const f = new IdFilter(Math.max(BLOOM_MIN_IDS, 2 * ids.length));
    for (const id of ids) f.add(id);
    this.filter = f;
  }

  /** Archived ids (with duplicates after a crash): what the filter holds. */
  get size() {
    return this.filter?.count ?? 0;
  }

  /**
   * Durably append finished records (day files, then index). Resolves only once both are fsynced; the caller removes
   * the records from the state only after that.
   */
  async append(records) {
    if (!records.length) return;
    if (!fs.existsSync(this.dir)) {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 }); // made at the first archive write
      fsyncDir(path.dirname(this.dir)); // its entry in the ledger dir is durable
    }
    const byDay = new Map();
    for (const r of records) {
      if (!HEX32.test(r.request_id ?? '') || !Number.isSafeInteger(r.finished_at)) throw new Error('archive: malformed record');
      const d = dayOf(r.finished_at);
      (byDay.get(d) ?? byDay.set(d, []).get(d)).push(r);
    }
    const shards = new Map();
    for (const [day, recs] of byDay) {
      const lines = recs.map((r) => canonical(r));
      const base = await appendDurable(path.join(this.dir, dayName(day)), `\n${lines.join('\n')}\n`);
      let off = base + 1; // after the leading newline
      for (let i = 0; i < recs.length; i++) {
        const len = Buffer.byteLength(lines[i]);
        const id = recs[i].request_id;
        const s = shardOf(id);
        (shards.get(s) ?? shards.set(s, []).get(s)).push(`${id}\t${day}\t${off}\t${len}`);
        off += len + 1;
      }
    }
    for (const [s, lines] of shards) await appendDurable(path.join(this.dir, shardName(s)), `\n${lines.join('\n')}\n`);
    fsyncDir(this.dir); // new files' names
    for (const r of records) {
      this.filter.add(r.request_id);
      this.misses.delete(r.request_id);
    }
    if (this.filter.count > this.filter.capacity) await this.#grow();
  }

  /** The filter is full: rebuild it twice as large from the index (async, between batches). */
  async #grow() {
    const ids = [];
    for (let i = 0; i < SHARDS; i++) {
      let text;
      try {
        text = await fsp.readFile(path.join(this.dir, shardName(i)), 'utf8');
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        throw e;
      }
      for (const line of text.split('\n')) if (line.length > 32 && line[32] === '\t' && HEX32.test(line.slice(0, 32))) ids.push(line.slice(0, 32));
    }
    this.#newFilter(ids);
  }

  /**
   * An archived record by request_id, or null when no index line names it. Sync (lookup() is sync): filter, caches,
   * then a scan of one index shard (in bounded pieces) and one line of a day file. An index line that names the id
   * but cannot be read, or an unreadable shard, throws `archive_unavailable`: the id must never pass for a new one
   * (I14), so the caller fails closed.
   */
  get(request_id) {
    if (!HEX32.test(request_id) || !this.filter?.has(request_id)) return null;
    const hit = this.cache.get(request_id);
    if (hit) {
      this.cache.delete(request_id);
      this.cache.set(request_id, hit);
      return hit;
    }
    if (this.misses.has(request_id)) return null;
    this.stats.lookups_from_disk++;
    const entries = this.#indexEntries(request_id);
    for (const e of entries) {
      const rec = this.#readAt(e);
      if (rec?.request_id === request_id) {
        this.cache.set(request_id, rec);
        if (this.cache.size > this.cacheMax) this.cache.delete(this.cache.keys().next().value);
        return rec;
      }
    }
    if (entries.length) throw new LedgerError('archive_unavailable', 'an archived record cannot be read');
    this.stats.filter_false_positives++;
    this.misses.set(request_id, true);
    if (this.misses.size > this.cacheMax) this.misses.delete(this.misses.keys().next().value);
    return null;
  }

  /** Index lines naming request_id in its shard, read in SHARD_CHUNK pieces (sync). */
  #indexEntries(request_id) {
    let fd;
    try {
      fd = fs.openSync(path.join(this.dir, shardName(shardOf(request_id))), 'r');
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw new LedgerError('archive_unavailable', 'archive index unreadable');
    }
    const out = [];
    try {
      const buf = Buffer.alloc(SHARD_CHUNK);
      let pos = 0;
      let carry = '';
      for (;;) {
        const n = fs.readSync(fd, buf, 0, SHARD_CHUNK, pos);
        if (n <= 0) break;
        pos += n;
        const text = carry + buf.toString('latin1', 0, n); // the index is ASCII
        const lines = text.split('\n');
        carry = lines.pop();
        for (const line of lines) if (line.startsWith(request_id)) {
          const e = parseIndexLine(line);
          if (e?.id === request_id) out.push(e);
        }
        if (carry.length > SHARD_CHUNK) carry = ''; // no index line is that long: garbage
      }
      if (carry.startsWith(request_id)) {
        const e = parseIndexLine(carry); // a last line without newline (torn): used only if complete
        if (e?.id === request_id) out.push(e);
      }
    } catch {
      throw new LedgerError('archive_unavailable', 'archive index unreadable');
    } finally {
      fs.closeSync(fd);
    }
    return out;
  }

  #readAt({ day, offset, length }) {
    let fd;
    try {
      fd = fs.openSync(path.join(this.dir, dayName(day)), 'r');
      const buf = Buffer.alloc(length);
      if (fs.readSync(fd, buf, 0, length, offset) !== length) return null;
      return JSON.parse(buf.toString('utf8'));
    } catch {
      return null;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  /** Day files present, ascending; none when nothing was archived yet. Any other error throws: "cannot be read" is not "no records". */
  days() {
    try {
      return fs.readdirSync(this.dir).map((f) => DAY_FILE.exec(f)?.[1]).filter(Boolean).sort();
    } catch (e) {
      if (e?.code === 'ENOENT') return [];
      throw new LedgerError('archive_unavailable', 'archive folder unreadable');
    }
  }

  /** Streams the records of one day file (torn or malformed lines skipped; duplicates NOT removed); with `containing`, only lines
   *  that hold that text (cheap, before parsing); `check` runs at every line and may throw to stop. */
  async *#records(day, containing = null, check = null) {
    const stream = fs.createReadStream(path.join(this.dir, dayName(day)), { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        check?.();
        if (!line || (containing !== null && !line.includes(containing))) continue;
        let r;
        try {
          r = JSON.parse(line);
        } catch {
          continue;
        }
        if (r && typeof r === 'object' && HEX32.test(r.request_id ?? '')) yield r;
      }
    } finally {
      rl.close();
      stream.destroy();
    }
  }

  /** Every archived record with from ≤ finished_at < to, one per request_id (R-B6). */
  async between(from, to) {
    const out = new Map();
    const lo = dayOf(from);
    const hi = dayOf(to - 1);
    for (const day of this.days()) {
      if (day < lo || day > hi) continue;
      for await (const r of this.#records(day)) if (r.finished_at >= from && r.finished_at < to) out.set(r.request_id, r);
    }
    return [...out.values()];
  }

  /** Size of one day file (0 when it cannot be read). */
  daySize(day) {
    try {
      return fs.statSync(path.join(this.dir, dayName(day))).size;
    } catch {
      return 0;
    }
  }

  /** One account's archived records of one day (duplicates NOT removed). */
  async ofAccount(day, account_id, check = null) {
    const out = [];
    for await (const r of this.#records(day, account_id, check)) if (r.account_id === account_id) out.push(r);
    return out;
  }

  /** Every charge of one day, one per request (the later line when a crash left two): id → { account_id, amount, finished_at }. */
  async charges(day, check = null) {
    const out = new Map();
    for await (const { request_id, account_id, amount, finished_at } of this.#records(day, null, check)) out.set(request_id, { account_id, amount, finished_at });
    return out;
  }

  /** R-P5: the archived record of a provider's request id (a scan, newest day first; rare). */
  async findProvider(provider, provider_request_id) {
    for (const day of this.days().reverse()) {
      for await (const r of this.#records(day)) if (r.provider === provider && r.provider_request_id === provider_request_id) return r;
    }
    return null;
  }
}

/** bin/reconcile.js: archived records of a ledger dir for [from, to), without a running ledger. */
export async function archivedRecords(ledgerDir, from, to) {
  if (!fs.existsSync(path.join(ledgerDir, ARCHIVE_DIR))) return [];
  return new Archive(ledgerDir).between(from, to);
}
