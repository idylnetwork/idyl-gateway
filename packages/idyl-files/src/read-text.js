// Text, code and CSV: the file's own text, in pieces. UTF-8, UTF-16 with its mark, or an older table of letters, which is said.
import { count, createWriter, stop, utf8 } from './blocks.js';
import { contentsList } from './archive.js';
import { eachRow, signsOf, sniff } from './csv.js';
import { pieces } from './source.js';

const LOOK = 1024 * 1024;
/** A row that has no end in so many characters: a quote that is never closed. */
const ROW_MAX = 4 * 1024 * 1024;

/** The name of the letters' table a text is written in; null: not a text. */
export function encodingOf(b, whole = false) {
  if (b[0] === 0xff && b[1] === 0xfe) return 'utf-16le';
  if (b[0] === 0xfe && b[1] === 0xff) return 'utf-16be';
  if (b.includes(0)) return null;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b, { stream: !whole });
    return 'utf-8';
  } catch { /* not UTF-8 */ }
  let control = 0;
  let high = 0;
  let cyrillic = 0;
  for (const c of b) {
    if (c < 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 27) control++;
    else if (c >= 128) { high++; if (c >= 0xc0 || c === 0xa8 || c === 0xb8) cyrillic++; }
  }
  if (control > b.length / 1000) return null;
  // Of a Western text only single letters are above 127; of a Cyrillic one nearly all.
  let letters = 0;
  for (const c of b) if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) letters++;
  return cyrillic > 0.9 * high && high > letters / 3 ? 'windows-1251' : high > b.length / 2 ? null : 'windows-1252';
}

/** The same where its sender has said it (`named`): that counts, unless the text itself shows another. */
export function encodingAs(b, named, whole = false) {
  const own = encodingOf(b, whole);
  if (!named || own?.startsWith('utf-16') || (own === 'utf-8' && b.some((c) => c > 127))) return own;
  try { return new TextDecoder(named).encoding.replace(/^utf-8$/, own ?? ''); } catch { return own; }
}

async function* textOf(source, progress, charset) {
  const first = await source.read(0, Math.min(LOOK, source.size));
  const encoding = encodingAs(first, charset, source.size <= LOOK);
  if (!encoding) throw stop('kind');
  yield encoding;
  const decoder = new TextDecoder(encoding);
  let lost = 0;
  let r = '';
  for await (const { bytes, at } of pieces(source)) {
    let s = r + decoder.decode(bytes, { stream: true });
    r = s.endsWith('\r') ? '\r' : ''; // \r\n can be cut in the middle
    s = (r ? s.slice(0, -1) : s).replace(/\r\n?/g, '\n');
    if (s.includes('\u0000')) throw stop('kind');
    lost += count(s, '\ufffd');
    if (lost > 1000 && lost > (at + bytes.length) / 1000) throw stop('kind');
    yield s;
    progress((at + bytes.length) / source.size);
  }
  yield r ? '\n' : '';
  yield (decoder.decode() + '').replace(/\r\n?/g, '\n');
}

export async function readText(source, { emit, progress, name = '', charset }) {
  const w = createWriter({ what: 'line', emit });
  const contents = contentsList();
  const marked = /\.(md|markdown|mdx)$/i.test(name);
  const all = textOf(source, progress, charset);
  const encoding = (await all.next()).value;
  let seen = 0;
  let open = '';
  for await (const s of all) {
    if (marked) {
      const lines = (open + s).split('\n');
      open = lines.pop().slice(0, 1000);
      for (const l of lines) { seen++; const m = /^(#{1,6})\s+(.+)/.exec(l); if (m) contents.add(m[2], seen, m[1].length); }
    }
    await w.add(s);
  }
  return { ...(await w.end()), contents: contents.list, missing: {}, ...(encoding === 'utf-8' ? {} : { encoding }) };
}

const heads = (cells) => cells.slice(0, 200).map((c) => c.replace(/\s+/g, ' ').trim().slice(0, 80));

export async function readCsv(source, { emit, progress, name = '', charset }) {
  const all = textOf(source, progress, charset);
  const encoding = (await all.next()).value;
  const w = createWriter({ what: 'row', emit });
  let delimiter = /\.(tsv|tab)$/i.test(name) ? '\t' : null;
  let rest = '';
  let columns = null;
  const signs = signsOf();
  const take = async (last) => {
    delimiter ??= sniff(rest);
    let n = 0;
    const end = eachRow(rest, delimiter, (cells) => { n++; columns ??= heads(cells); signs.row(cells); }, { ignoreLast: !last });
    if (n) await w.addRows(rest.slice(0, end), n);
    rest = rest.slice(end);
  };
  for await (const s of all) {
    rest += s;
    if (rest.length < 256 * 1024) continue;
    await take(false);
    if (rest.length > ROW_MAX) throw stop('rows'); // read.js reads it as plain text then
  }
  if (rest) await take(true);
  const end = await w.end();
  return { ...end, delimiter, parts: [{ name: '', columns: columns ?? [], header: 1, rows: end.n[0], ...signs.told({ delimiter }) }], missing: {}, ...(encoding === 'utf-8' ? {} : { encoding }) };
}

/** The description of a small text that was kept without one (attached before 2026-12-27). */
export function aboutText(name, text, kind) {
  const w = { v: 1, kind, name, size: utf8(text), bytes: utf8(text), chars: text.length, blocks: [[1, 0, 0, text.length]], contents: [], missing: {} };
  if (kind !== 'csv') return { ...w, what: 'line', n: [count(text, '\n') + (text.endsWith('\n') ? 0 : 1)] };
  const delimiter = /\.(tsv|tab)$/i.test(name) ? '\t' : sniff(text);
  let n = 0;
  let columns = [];
  const signs = signsOf();
  eachRow(text, delimiter, (cells) => { if (!n++) columns = heads(cells); signs.row(cells); });
  return { ...w, what: 'row', n: [n], delimiter, parts: [{ name: '', columns, header: 1, rows: n, ...signs.told({ delimiter }) }] };
}
