// R-G8 / R-B7 across restarts: the recorded outcome of each ended request (its refusal code, or its signed evidence
// frame without the provider evidence) and one copy of each provider evidence, on the encrypted volume. A resend or
// op `result` after a restart then answers with the stored settlement and the ORIGINAL boot's evidence bundle, which
// the client checks against its stored record of that boot (the client's "old boot record").
// Content-free: ids, codes, hashes, signatures, provider attestation documents.
//
//   seg-<n>.jsonl   records, one line each: {"id": request_id, "v": { code } | { evidence, evidenceRef?, evidenceParted?, buildRule? }}
//                   written to the newest segment; a segment holds maxEntries/SEGMENTS lines; the oldest segment is
//                   deleted once the others hold maxEntries (no rewrite, no pause on the request path)
//   pev/<hash>.b64  provider evidence by provider_attestation_hash (hex): tmp + fsync + rename, checked against its
//                   hash when read (a torn file is dropped, never served); oldest removed past maxEvidenceBytes
//
// Record appends are not fsynced one by one: a crash may lose the last few lines, and such a request then answers
// with its settlement only (gateway.js recordedFrames), never with something wrong. Boot reads segments in chunks
// (never one string: a full store is hundreds of MB) and starts a new segment, so a torn tail is never appended to.
import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync, renameSync, openSync, readSync, fsyncSync, closeSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const HASH_RE = /^[0-9a-f]{64}$/;
const SEG_RE = /^seg-(\d{1,15})\.jsonl$/;
const SEGMENTS = 8;
const MAX_LINE = 1 << 20; // a record is ~5.5 KB

/** Calls fn(line) for each complete line of a file, reading 1 MiB at a time. */
function eachLine(path, fn) {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let rest = Buffer.alloc(0);
    let skipping = false; // inside a line longer than MAX_LINE (not ours: dropped up to its '\n')
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      let chunk = rest.length ? Buffer.concat([rest, buf.subarray(0, n)]) : buf.subarray(0, n);
      let i;
      while ((i = chunk.indexOf(10)) >= 0) {
        if (!skipping) fn(chunk.subarray(0, i).toString('utf8'));
        skipping = false;
        chunk = chunk.subarray(i + 1);
      }
      if (chunk.length > MAX_LINE) {
        skipping = true;
        chunk = chunk.subarray(0, 0);
      }
      rest = Buffer.from(chunk);
    }
    // a last line without '\n' is torn: skipped
  } finally {
    closeSync(fd);
  }
}

export function createReplayStore({ dir, maxEntries, maxEvidenceBytes }) {
  mkdirSync(join(dir, 'pev'), { recursive: true, mode: 0o700 });
  const perSegment = Math.max(1, Math.ceil(maxEntries / SEGMENTS));
  const segPath = (n) => join(dir, `seg-${n}.jsonl`);
  const segments = () => readdirSync(dir).map((f) => SEG_RE.exec(f)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);
  let current = Math.max(0, ...segments()); // segment written to: created by its first append
  let currentLines = 0;
  let total = 0; // lines in all segments

  // the next segment: never append after a possibly torn last line (also when append runs before or without load)
  const roll = () => {
    current++;
    currentLines = 0;
    // drop the oldest segments while the rest still hold maxEntries
    const segs = segments();
    while (segs.length > 1 && total - countOf(segs[0]) >= maxEntries) {
      total -= countOf(segs[0]);
      unlinkSync(segPath(segs[0]));
      counts.delete(segs[0]);
      segs.shift();
    }
  };
  const counts = new Map(); // segment → lines
  const countOf = (n) => counts.get(n) ?? 0;

  /** Boot: the newest records (oldest first), torn or foreign lines skipped; then a fresh segment for appends. */
  function load() {
    const byId = new Map();
    total = 0;
    counts.clear();
    current = Math.max(current, ...segments());
    for (const n of segments()) {
      let c = 0;
      eachLine(segPath(n), (line) => {
        c++;
        try {
          const { id, v } = JSON.parse(line);
          if (typeof id !== 'string' || !v || typeof v !== 'object') return;
          byId.delete(id);
          byId.set(id, v); // a later line for the same id wins and moves to the end
        } catch {
          /* not a record */
        }
      });
      if (c === 0) {
        unlinkSync(segPath(n)); // empty or only a torn line: no file per boot or per failed append piles up
        continue;
      }
      counts.set(n, c);
      total += c;
      current = Math.max(current, n);
    }
    roll();
    const out = [];
    let skip = byId.size - maxEntries;
    for (const e of byId) if (skip-- <= 0) out.push(e);
    return out;
  }

  roll(); // appends start past every existing segment, load() or not

  function append(id, v) {
    if (currentLines >= perSegment) roll();
    try {
      appendFileSync(segPath(current), JSON.stringify({ id, v }) + '\n', { mode: 0o600 });
    } catch (e) {
      try {
        if (currentLines === 0 && statSync(segPath(current)).size === 0) unlinkSync(segPath(current)); // no empty file per failed append
      } catch {
        /* not created */
      }
      roll(); // a partial line stays the last of its segment, where boot skips it
      throw e;
    }
    currentLines++;
    counts.set(current, currentLines);
    total++;
  }

  // provider evidence: one file per hash, oldest (by mtime) removed past the byte budget
  const sizes = new Map();
  let bytes = 0;
  for (const f of readdirSync(join(dir, 'pev'))) {
    const h = f.slice(0, -4);
    if (!f.endsWith('.b64') || !HASH_RE.test(h)) {
      if (f.endsWith('.tmp')) unlinkSync(join(dir, 'pev', f)); // an interrupted write
      continue;
    }
    const st = statSync(join(dir, 'pev', f));
    sizes.set(h, { size: st.size, at: st.mtimeMs });
    bytes += st.size;
  }
  const path = (h) => join(dir, 'pev', `${h}.b64`);
  const drop = (h) => {
    try {
      unlinkSync(path(h));
    } catch {
      /* already gone */
    }
    bytes -= sizes.get(h)?.size ?? 0;
    sizes.delete(h);
  };
  function trim() {
    if (bytes <= maxEvidenceBytes) return;
    for (const [h] of [...sizes].sort((a, b) => a[1].at - b[1].at)) {
      if (bytes <= maxEvidenceBytes || sizes.size <= 1) break;
      drop(h);
    }
  }
  trim();

  function putEvidence(h, b64) {
    if (!HASH_RE.test(h) || sizes.has(h)) return;
    const tmp = `${path(h)}.tmp`;
    writeFileSync(tmp, b64, { mode: 0o600 });
    const fd = openSync(tmp, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path(h));
    sizes.set(h, { size: b64.length, at: Date.now() });
    bytes += b64.length;
    trim();
  }

  /** The evidence whose bytes hash to h, else undefined (a damaged file is removed). */
  function getEvidence(h) {
    if (!HASH_RE.test(h) || !sizes.has(h)) return undefined;
    let b64;
    try {
      b64 = readFileSync(path(h), 'utf8');
    } catch {
      drop(h);
      return undefined;
    }
    if (createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex') !== h) {
      drop(h);
      return undefined;
    }
    return b64;
  }

  return { load, append, putEvidence, getEvidence, get segments() { return segments().length; } };
}
