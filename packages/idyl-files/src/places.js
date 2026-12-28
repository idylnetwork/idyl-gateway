// The places in a file, and the words that the tools take, apart from the readers: the web chat's page loads these, and only its worker the readers.
import { stop } from './blocks.js';

/** What the model did wrong, in words for it. */
export const bad = (message) => stop('bad_call', message);
export const thousands = (n) => n.toLocaleString('en-US');
const PLACE = { line: ['line', 'lines'], page: ['page', 'pages'], slide: ['slide', 'slides'], row: ['row', 'rows'] };
export const places = (what, n) => `${thousands(n)} ${PLACE[what][n === 1 ? 0 : 1]}`;
export const placeWord = (what) => PLACE[what][0];

/** The sheet that is meant: by its name or number; the first where none is named. */
export function partOf(about, sheet) {
  const parts = about.parts ?? [];
  if (sheet == null || sheet === '' || !parts.length) return 0;
  const same = parts.flatMap((p, i) => (p.name.trim().toLowerCase() === String(sheet).trim().toLowerCase() ? [i] : []));
  if (same.length > 1) throw bad(`There are several sheets “${String(sheet).slice(0, 60)}”: ${same.slice(0, 20).map((i) => i + 1).join(', ')}. Use the number.`);
  if (same.length) return same[0];
  if (/^\d+$/.test(String(sheet)) && parts[sheet - 1]) return Number(sheet) - 1;
  throw bad(`There is no sheet “${String(sheet).slice(0, 60)}”. There are: ${parts.slice(0, 30).map((p) => p.name).join(', ')}.`);
}

/** The pieces of one sheet, from the one that holds a place. */
export function piecesFrom(about, part, at = 1, off = 0) {
  const all = about.blocks.map((b, i) => ({ i, at: b[0], off: b[1], part: b[2] })).filter((b) => b.part === part);
  let first = 0;
  for (let k = 0; k < all.length; k++) if (all[k].at < at || (all[k].at === at && all[k].off <= off)) first = k;
  return all.slice(first);
}
export function whole(v, least, name) {
  if (v == null) return null;
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  if (!Number.isSafeInteger(n) || n < least) throw bad(`"${name}" must be a whole number from ${least}.`);
  return n;
}

/** What a question to a table may compare and calculate (table.js). */
export const COMPARED = Object.freeze({ '=': (c) => c === 0, '!=': (c) => c !== 0, '>': (c) => c > 0, '>=': (c) => c >= 0, '<': (c) => c < 0, '<=': (c) => c <= 0 });
export const CONDITIONS = Object.freeze([...Object.keys(COMPARED), 'contains', 'empty', 'not empty']);
export const SUMS = Object.freeze(['count', 'sum', 'average', 'min', 'max']);
