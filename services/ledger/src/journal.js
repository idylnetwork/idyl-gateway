// R-B4 journal: content-free, per request, on the encrypted disk. JSON lines:
//   {k:'f', id, t, boot, route, provider, key, in, max, rates?}   forwarded (fsynced before the upstream POST); rates: of a free call (R-FC4)
//   {k:'p', id, out, prid?}                               progress: out_tokens, provider_request_id (every 2 s)
//   {k:'s', id}                                           settled: entry removed
// A torn last line (crash mid-append) is ignored: an append that did not finish never returned to its caller.
import fs from 'node:fs';
import path from 'node:path';
import { writeFileDurable } from './disk.js';

export class Journal {
  constructor(dir) {
    this.file = path.join(dir, 'journal.log');
    this.entries = new Map();
    this.dirty = new Set();
    this.fd = null;
  }

  open() {
    let text = '';
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    // A torn last line would glue onto the next append: cut it before appending again.
    if (text && !text.endsWith('\n')) {
      const keep = text.lastIndexOf('\n') + 1;
      fs.truncateSync(this.file, Buffer.byteLength(text.slice(0, keep)));
      text = text.slice(0, keep);
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        continue;
      }
      this.#apply(r);
    }
    this.fd = fs.openSync(this.file, 'a', 0o600);
  }

  #apply(r) {
    if (r.k === 'f') {
      this.entries.set(r.id, { forwarded_at: r.t, boot_id: r.boot, route_id: r.route, provider: r.provider, provider_key_id: r.key, input_tokens: r.in, max_tokens: r.max, ...(r.rates ? { rates: r.rates } : {}), out_tokens: 0, provider_request_id: null });
    } else if (r.k === 'p') {
      const e = this.entries.get(r.id);
      if (e) {
        if (Number.isSafeInteger(r.out) && r.out > e.out_tokens) e.out_tokens = r.out;
        if (r.prid) e.provider_request_id = r.prid;
      }
    } else if (r.k === 's') this.entries.delete(r.id);
  }

  #append(records) {
    if (!records.length) return;
    // Leading newline: a line left half-written by an earlier failed write can never glue onto this one.
    const buf = Buffer.from('\n' + records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    let off = 0;
    while (off < buf.length) off += fs.writeSync(this.fd, buf, off, buf.length - off);
    fs.fsyncSync(this.fd);
  }

  get(id) {
    return this.entries.get(id) ?? null;
  }

  /** Durable before it returns (R-B4 (a) relies on it). */
  forwarded(id, info) {
    const r = { k: 'f', id, ...info };
    this.#append([r]);
    this.#apply(r);
    this.entries.get(id).since = performance.now(); // here only: a clock that is set back makes no time shorter
  }

  /** In memory; written by flush() (every JOURNAL_INTERVAL_MS). */
  progress(id, { out_tokens, provider_request_id }) {
    const e = this.entries.get(id);
    if (!e) return false;
    if (Number.isSafeInteger(out_tokens) && out_tokens > e.out_tokens) e.out_tokens = out_tokens;
    const newPrid = typeof provider_request_id === 'string' && provider_request_id && e.provider_request_id !== provider_request_id;
    if (newPrid) e.provider_request_id = provider_request_id;
    this.dirty.add(id);
    if (newPrid) this.flush(); // durable at once: R-B4 (b) needs it even if the VM dies within the 2 s
    return true;
  }

  flush() {
    const out = [];
    for (const id of this.dirty) {
      const e = this.entries.get(id);
      if (e) out.push({ k: 'p', id, out: e.out_tokens, ...(e.provider_request_id ? { prid: e.provider_request_id } : {}) });
    }
    this.dirty.clear();
    this.#append(out);
  }

  settled(id) {
    if (!this.entries.has(id) || this.fd === null) return; // closed: the entry is compacted away at next boot
    this.entries.delete(id);
    this.dirty.delete(id);
    this.#append([{ k: 's', id }]);
  }

  /** Rewrite the file with only the entries in `keep` (boot, after recovery). */
  compact(keep = new Set()) {
    for (const id of [...this.entries.keys()]) if (!keep.has(id)) this.entries.delete(id);
    const lines = [];
    for (const [id, e] of this.entries) {
      lines.push(JSON.stringify({ k: 'f', id, t: e.forwarded_at, boot: e.boot_id, route: e.route_id, provider: e.provider, key: e.provider_key_id, in: e.input_tokens, max: e.max_tokens, ...(e.rates ? { rates: e.rates } : {}) }));
      lines.push(JSON.stringify({ k: 'p', id, out: e.out_tokens, ...(e.provider_request_id ? { prid: e.provider_request_id } : {}) }));
    }
    if (this.fd !== null) fs.closeSync(this.fd);
    writeFileDurable(this.file, lines.length ? lines.join('\n') + '\n' : '');
    this.fd = fs.openSync(this.file, 'a', 0o600);
  }

  close() {
    if (this.fd === null) return;
    try {
      this.flush();
    } finally {
      fs.closeSync(this.fd);
      this.fd = null;
    }
  }
}
