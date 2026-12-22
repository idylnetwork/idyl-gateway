// Server-sent events over the raw bytes as received (R-K1: the end-of-answer proof is checked over the raw bytes as
// received; NEAR and Phala sign hashes of the exact response body). The parser never re-serialises: it hashes every
// byte it is given, in order, and yields each event's data string.
import crypto from 'node:crypto';

/** createSseReader() → { push(chunk) → [data strings], end() → [data strings], hash() → hex sha256 of all bytes, bytes } */
export function createSseReader({ maxEventBytes = 8 * 1024 * 1024 } = {}) {
  const h = crypto.createHash('sha256');
  let buf = '';
  let total = 0;
  const decoder = new TextDecoder('utf-8', { fatal: false });
  function take(final) {
    const out = [];
    for (;;) {
      const m = /\r\n\r\n|\n\n|\r\r/.exec(buf);
      if (!m) break;
      const block = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      const data = [];
      for (const line of block.split(/\r\n|\n|\r/)) {
        if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
      }
      if (data.length) out.push(data.join('\n'));
    }
    if (buf.length > maxEventBytes) throw new Error('sse: event too large');
    if (final && buf.trim().length) {
      const data = buf.split(/\r\n|\n|\r/).filter((l) => l.startsWith('data:')).map((l) => l.slice(l[5] === ' ' ? 6 : 5));
      buf = '';
      if (data.length) out.push(data.join('\n'));
    }
    return out;
  }
  return {
    push(chunk) {
      const b = Buffer.from(chunk);
      h.update(b);
      total += b.length;
      buf += decoder.decode(b, { stream: true });
      return take(false);
    },
    end() {
      buf += decoder.decode();
      return take(true);
    },
    hash: () => h.copy().digest('hex'),
    get bytes() {
      return total;
    },
  };
}

/**
 * Record gate between the raw provider stream and a decrypting layer (R-K1: a cut answer is not a mismatch).
 * It passes bytes on only up to the last complete SSE record, so the layer never sees a partial record. At the end
 * of the stream the bytes after the last record end (the fragment) are judged here:
 *   - blank (a partial separator): dropped;
 *   - a complete data record that only lacks its blank line (JSON object or [DONE]): passed on, terminated, so the
 *     layer checks it (a tampered one fails there → invalid);
 *   - anything else (an incomplete record): withheld, and `cut` is set.
 * Hence every error the layer raises concerns bytes that arrived as complete records: a mismatch, never a cut.
 * mode 'lf': records end at /\r?\n\r?\n/ (Phala's E2EE layer); 'sse': CR, LF or CRLF line ends, a blank line ends a
 * record (the SSE rule NEAR's SDK uses). Bytes stay bytes: CR and LF never occur inside UTF-8 sequences.
 */
export function createRecordGate(mode = 'lf', { maxRecordBytes = 8 * 1024 * 1024 } = {}) {
  const scan = createBoundaryScanner(mode);
  let chunks = []; // bytes not yet released, scanned once each (linear in the stream)
  let pendingLen = 0;
  let base = 0; // absolute offset of chunks[0]
  let overflow = false;
  const gate = { cut: false, released: 0 };
  const take = (n) => {
    const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    chunks = rest.length ? [rest] : [];
    pendingLen = rest.length;
    base += n;
    return out;
  };
  const tooLarge = () => Object.assign(new Error('record_too_large'), { code: 'record_too_large' });
  gate.push = (chunk) => {
    // A record that never ends is refused, after the complete records before it were released (and judged).
    if (overflow) throw tooLarge();
    const b = Buffer.from(chunk);
    for (let i = 0; i < b.length; i++) scan.byte(b[i], base + pendingLen + i);
    chunks.push(b);
    pendingLen += b.length;
    const end = scan.lastBoundary();
    let out = null;
    if (end > base) {
      out = take(end - base);
      gate.released += out.length;
    }
    if (pendingLen > maxRecordBytes) overflow = true;
    return out;
  };
  /** Bytes received but not yet released (part of a record still open). */
  gate.pending = () => pendingLen;
  gate.end = () => {
    if (overflow) throw tooLarge();
    const frag = take(pendingLen);
    if (!frag.some((x) => x !== 0x0d && x !== 0x0a)) return null; // only a partial separator
    if (isRecordPrefix(frag, gate.released === 0)) {
      gate.cut = true; // an incomplete record: withheld, the stream was cut
      return null;
    }
    // A complete record without its blank line, or bytes no record could start with: passed on unchanged (only the
    // trailing line ends replaced by one blank line), so the layer judges exactly the bytes received.
    let end = frag.length;
    while (end > 0 && (frag[end - 1] === 0x0d || frag[end - 1] === 0x0a)) end--;
    const out = Buffer.concat([frag.subarray(0, end), Buffer.from('\n\n')]);
    gate.released += out.length;
    return out;
  };
  return gate;
}

/**
 * Incremental record-end scanner; byte(b, absoluteIndex), lastBoundary() → absolute offset after the last record end.
 * 'lf': the ends of the matches of /\r?\n\r?\n/ (leftmost, non-overlapping). 'sse': SSE line rules (CR, LF or CRLF; a
 * blank line ends a record; a CR is decided only when the next byte is known).
 */
export function createBoundaryScanner(mode) {
  let last = -1;
  if (mode === 'lf') {
    let st = 0; // 0 start, 1 CR, 2 LF, 3 LF CR
    return {
      byte(c, i) {
        if (c === 0x0a) {
          if (st === 2 || st === 3) {
            last = i + 1;
            st = 0;
          } else st = 2;
        } else if (c === 0x0d) st = st === 2 ? 3 : 1;
        else st = 0;
      },
      lastBoundary: () => last,
    };
  }
  let lineStart = 0;
  let cr = -1;
  const lineEnd = (at, next) => {
    if (at === lineStart) last = next;
    lineStart = next;
  };
  return {
    byte(c, i) {
      if (cr >= 0) {
        const at = cr;
        cr = -1;
        if (c === 0x0a) return lineEnd(at, i + 1);
        lineEnd(at, i);
      }
      if (c === 0x0d) cr = i;
      else if (c === 0x0a) lineEnd(i, i + 1);
    },
    lastBoundary: () => last,
  };
}

/**
 * True when the fragment can only be the start of a record that was cut: valid UTF-8 so far (a multi-byte character
 * may be cut), every finished line a data or comment line, the last line a prefix of one, and the data not yet a
 * complete JSON object or [DONE]. A BOM is allowed only at the very start of the stream (the layers strip it there).
 */
function isRecordPrefix(frag, atStart) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(frag, { stream: true });
  } catch {
    return false;
  }
  if (atStart && text.startsWith('\ufeff')) text = text.slice(1);
  const lines = text.split(/\r\n|\r|\n/);
  const last = lines.pop();
  const field = (l) => l === '' || l.startsWith('data:') || l.startsWith(':');
  if (!lines.every(field)) return false;
  if (!(field(last) || 'data:'.startsWith(last))) return false;
  const data = [...lines, last].filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
  if (data === '[DONE]') return false;
  try {
    const j = JSON.parse(data);
    return !(j && typeof j === 'object' && !Array.isArray(j));
  } catch {
    return true;
  }
}

/**
 * The data payloads of the SSE records in `chunks`, decoded chunk by chunk with fatal UTF-8 (decoding stops at the
 * first invalid chunk, where the layer itself fails). mode 'sse' (NEAR's SDK): CR, LF or CRLF line ends, a field line
 * exactly 'data' counts; mode 'lf' (Phala's layer): records end at /\r?\n\r?\n/, lines at /\r?\n/. A leading BOM is
 * stripped only when `atStart` (the chunks begin the stream), as the layers' decoders do.
 */
export function sseDataRecords(chunks, { mode = 'sse', atStart = true } = {}) {
  const out = [];
  // NEAR's SDK decodes fatally; Phala's layer does not (invalid bytes become U+FFFD, e.g. inside comment lines).
  const dec = new TextDecoder('utf-8', { fatal: mode !== 'lf', ignoreBOM: true });
  let text = '';
  for (const c of Array.isArray(chunks) ? chunks : [chunks]) {
    try {
      text += dec.decode(Buffer.from(c), { stream: true });
    } catch {
      break;
    }
  }
  if (atStart && text.startsWith('\ufeff')) text = text.slice(1);
  if (mode === 'lf') {
    for (const rec of text.split(/\r?\n\r?\n/)) {
      const data = rec.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, ''));
      if (data.length) out.push(data.join('\n'));
    }
    return out;
  }
  let data = [];
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line === '') {
      if (data.length) out.push(data.join('\n'));
      data = [];
    } else if (line === 'data') data.push('');
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (data.length) out.push(data.join('\n'));
  return out;
}

/**
 * The bytes of `chunk` (complete records, as the gate releases them) up to and including the first record whose data
 * is [DONE], by the layer's own rules → { head, tail }, or null when there is none. Only `head` may reach the layer:
 * what follows [DONE] is hashed, never judged or shown, whatever the read split.
 */
export function splitAtDone(chunk, mode, atStart) {
  const scan = createBoundaryScanner(mode);
  const b = Buffer.from(chunk);
  let prev = 0;
  let seen = -1;
  for (let i = 0; i < b.length; i++) {
    scan.byte(b[i], i);
    const end = scan.lastBoundary();
    if (end > seen) {
      seen = end;
      if (sseDataRecords([b.subarray(prev, end)], { mode, atStart: atStart && prev === 0 }).includes('[DONE]')) {
        return { head: b.subarray(0, end), tail: b.subarray(end) };
      }
      prev = end;
    }
  }
  // The chunk ends on a record boundary (the gate's guarantee); a final lone CR the scanner left undecided ends it.
  if (prev < b.length && sseDataRecords([b.subarray(prev)], { mode, atStart: atStart && prev === 0 }).includes('[DONE]')) {
    return { head: b, tail: b.subarray(b.length) };
  }
  return null;
}

/**
 * After [DONE]: read the rest of the response for the proof hash only (never shown), up to EOF, bounded so a provider
 * holding the connection open is not waited for. → { complete: true } at EOF, { complete: false } at the bound.
 * The caller has already hashed the bytes counted in `already`.
 */
export async function drainAfterDone(src, onBytes, { idleMs = 2000, maxMs = 5000, maxBytes = 64 * 1024, already = 0 } = {}) {
  // `already`: bytes after the [DONE] record that came in the same read as it. Every byte after [DONE] counts toward
  // maxBytes, whichever read it arrived in, so the outcome never depends on how the network split the stream.
  let total = already;
  if (total > maxBytes) return { complete: false };
  const until = Date.now() + maxMs;
  for (;;) {
    let timer;
    const wait = Math.min(idleMs, until - Date.now());
    if (wait <= 0) return { complete: false };
    const next = src.next();
    next.catch(() => {});
    const step = await Promise.race([next, new Promise((res) => (timer = setTimeout(() => res(null), wait)))]).catch(() => null);
    clearTimeout(timer);
    if (step === null) return { complete: false };
    if (step.done) return { complete: true };
    total += step.value.length;
    if (total > maxBytes) return { complete: false };
    onBytes(Buffer.from(step.value));
  }
}
