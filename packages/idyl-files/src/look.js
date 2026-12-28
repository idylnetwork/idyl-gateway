// A look into a kept file (R-F7): a part of it, or a search. Runs in the reader's process or worker, never in the window or the main
// process: a pattern can be written so that it never ends, and is then ended from outside (LOOK_SILENT_MS).
// file: { about, block(i) → text } (blocks.js). `alive` is called while it works. The question to a table: table.js.
import { PART_MAX, PLACES_MAX } from './limits.js';
import { count, cutAt, SEPARATOR } from './blocks.js';
import { eachRow } from './csv.js';
import { bad, partOf, piecesFrom, placeWord, whole } from './places.js';

/**
 * { offset, limit, skip, sheet } → so many places from one on, at most `most` characters: lines and rows with their number before each, as the
 * agent reads files in a folder. skip: characters of the first place that were read already.
 * @returns {Promise<{ text, from, to, part, next: { offset, skip }|null, cut?: true }>} next: where it goes on, null: the file ends here; cut: a row was longer than a part
 */
export async function read({ about, block }, args = {}, alive = () => {}, most = PART_MAX) {
  const part = partOf(about, args.sheet);
  const last = about.n[part] ?? 0;
  const from = whole(args.offset, 1, 'offset') ?? 1;
  const to = Math.min(from - 1 + (whole(args.limit, 1, 'limit') ?? last), last);
  const skip = whole(args.skip, 0, 'skip') ?? 0;
  if (from > last) throw bad(`offset ${from} is out of range (${last} ${placeWord(about.what)}${last === 1 ? '' : 's'}).`);
  const rows = about.what === 'row';
  const numbered = rows || about.what === 'line';
  const sep = SEPARATOR[about.what];
  let out = '';
  let at = from; // the next character is in this place,
  let off = rows ? 0 : skip; // behind so many of its characters
  let begun = false;
  let fresh = true; // the next character is the first told of its place
  const after = (offset, inside = 0) => (offset <= last ? { offset, skip: inside } : null);
  for (const b of piecesFrom(about, part, from, off)) {
    alive();
    let text = await block(b.i);
    if (!begun) {
      begun = true;
      let cut = 0;
      let here = b.at;
      if (rows) { if (here < from) eachRow(text, about.delimiter, (_c, end) => { cut = end; return ++here < from; }); }
      else for (; here < from; here++) cut = text.indexOf(sep, cut) + 1;
      const inside = off - (b.at === from ? b.off : 0);
      if (inside > 0) {
        const end = text.indexOf(sep, cut);
        if (cut + inside > (end < 0 ? text.length : end)) throw bad(`"skip" is behind the end of this ${placeWord(about.what)}.`);
        cut += inside;
      }
      text = text.slice(cut);
    }
    let used = 0;
    let full = false;
    if (rows) {
      let cut = false;
      eachRow(text, about.delimiter, (_c, end) => {
        if (at > to) return false;
        const row = `${at}: ${text.slice(used, end)}`;
        if (out.length + row.length > most) {
          full = true;
          if (out) return false;
          out = row.slice(0, cutAt(row, most)); // one row longer than a part: its beginning
          cut = true;
          at++;
          return false;
        }
        out += row;
        used = end;
        at++;
        return true;
      });
      if (full) return { text: out, from, to: at - 1, part, next: after(at), ...(cut ? { cut } : {}) };
    } else {
      while (used < text.length && at <= to) {
        const end = text.indexOf(sep, used);
        const upTo = end < 0 ? text.length : end + 1;
        const head = numbered && fresh ? `${at}: ` : '';
        const room = most - out.length - head.length;
        if (upTo - used > room) {
          if (!out) { const some = text.slice(0, cutAt(text, room)); out = head + some; off += some.length; } // a place longer than a part: goes on inside it
          return { text: out, from, to: off > 0 ? at : at - 1, part, next: after(at, off) };
        }
        out += head + text.slice(used, upTo);
        fresh = end >= 0;
        if (end < 0) off += upTo - used;
        else { at++; off = 0; }
        used = upTo;
      }
    }
    if (at > to) break;
  }
  return { text: out, from, to, part, next: after(to + 1) };
}

const plain = (word) => word.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
/**
 * { query, regex, offset, sheet } → the places where it stands. Words are looked for in any case and across line breaks.
 * @returns {Promise<{ found: { part, at, text }[], total, more: boolean, next: number|null }>} more: counting stopped; next: the first place not told
 */
export async function search({ about, block }, args = {}, alive = () => {}, most = PART_MAX) {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query || query.length > 1000) throw bad('"query" must be text of 1 to 1,000 characters.');
  let re;
  try {
    re = args.regex === true ? new RegExp(query, 'gimu') : new RegExp(query.split(/\s+/).map(plain).join('\\s+'), 'giu');
  } catch {
    throw bad('This is not a valid JavaScript regular expression.');
  }
  const only = args.sheet == null || args.sheet === '' ? null : partOf(about, args.sheet);
  const from = whole(args.offset, 1, 'offset') ?? 1;
  const rows = about.what === 'row';
  const paged = about.what === 'page' || about.what === 'slide';
  const sep = SEPARATOR[about.what];
  const found = [];
  let total = 0;
  let size = 0;
  let next = null;
  let before = ''; // the end of the piece before, where this one goes on in the same place
  let last = '';
  for (let i = 0; i < about.blocks.length; i++) {
    const [at, off, part] = about.blocks[i];
    const after = about.blocks[i + 1];
    if ((only !== null && part !== only) || (after?.[2] === part && after[0] < from)) { before = ''; continue; }
    alive();
    const lead = off > 0 ? before : '';
    const text = lead + await block(i);
    before = text.slice(-1000);
    let here = at;
    let seen = 0;
    let ends = null; // of the rows, looked up only where something is found
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (m[0] === '') { re.lastIndex++; continue; }
      if (m.index + m[0].length <= lead.length) continue; // told with the piece before
      let start = 0;
      if (rows) {
        if (!ends) { ends = []; eachRow(text, about.delimiter, (_c, end) => { ends.push(end); }); }
        while (seen < ends.length && ends[seen] <= m.index) seen++;
        here = at + seen;
        start = ends[seen - 1] ?? 0;
      } else {
        here += count(text.slice(seen, m.index), sep);
        seen = m.index;
      }
      const place = `${part}:${here}:${paged ? Math.floor(m.index / 300) : 0}`; // twice in one line is one place, on a page only where close
      if (here < from || place === last) continue;
      last = place;
      total++;
      const said = next === null && found.length < PLACES_MAX ? around(text, m.index, m[0].length, start, !paged) : null;
      if (said !== null && (size += said.length + 40) <= most) found.push({ part, at: here, text: said });
      else next ??= here;
      if (total >= 10_000) return { found, total, more: true, next };
    }
  }
  return { found, total, more: false, next };
}
/** What stands around a find: of its line, or of its page, some 240 characters. */
function around(text, at, length, start, inLine) {
  const sep = inLine ? '\n' : '\f';
  const begins = Math.max(start, at > 0 ? text.lastIndexOf(sep, at - 1) + 1 : 0);
  const end = text.indexOf(sep, at + length);
  const ends = end < 0 ? text.length : end;
  const a = cutAt(text, Math.max(begins, at - 100));
  const b = cutAt(text, Math.min(ends, at + Math.min(length, 400) + 140));
  return `${a > begins ? '…' : ''}${text.slice(a, b).replace(/\s+/g, ' ').trim()}${b < ends ? '…' : ''}`;
}
