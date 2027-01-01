// What of the attached files stands in a request (R-F5, R-F6, R-F8). Depends on the files of the conversation, their order and the model
// alone: the beginning of every later request is then the same text, and the provider's lower price for it holds.
// A file here: { id, hash?, about } with about as read.js gives it (of a file from before this package: { name, bytes }).
import { DESCRIPTION_ALL, DESCRIPTION_EARLIER, DESCRIPTION_ONE, BLIND_SHARE, BYTES_A_TOKEN, WHOLE_ALL, WHOLE_FILE, WHOLE_SHARE } from './limits.js';
import { cutAt } from './blocks.js';
import { textBytes } from './bytes.js';
import { KIND_WORD } from './kinds.js';
import { places, thousands } from './places.js';
import { sizeText } from './say.js';

const paged = (about) => about.what === 'page' || about.what === 'slide';
const sum = (list) => (list ?? []).reduce((n, x) => n + x, 0);
/** What a file's whole text takes, with the marks of its pages and the names of its sheets. */
export const weight = (about) => (about.bytes || 0) + (paged(about) ? 16 * sum(about.n) : 0) + (about.parts?.length > 1 ? about.parts.reduce((n, p) => n + textBytes(p.name) + 14, 0) : 0);

/**
 * @param {{ id, hash?: string, about, n?: number }[][]} messages the files of each message, in order. n: the number it was given already
 * @param {{ contextTokens: number, tools: boolean, from?: number }} model tools: it can call attached_read and the others. from: in a
 *   task, the message that is its request: of the files before it only short ones stand whole, the others are described until attached anew
 * @returns {{ n, file, as: 'whole'|'parts'|'start'|'again', bytes?: number }[][]} n: the file's number in this conversation;
 *   again: the same text stands whole further up under this number; start: only so many bytes from its beginning
 */
export function carry(messages, { contextTokens, tools, from = 0 }) {
  const known = new Map(); // text → { n: its number, early: it stands before the task }
  // The same text under another number, told to the model already, is another file to it.
  let count = 0;
  let roomEarlier = 2 * DESCRIPTION_EARLIER;
  const seen = [];
  const out = messages.map((files, m) => files.map((file) => {
    const key = file.hash ?? file.id;
    const early = tools && m < from;
    const same = known.get(key);
    const had = same && (file.n ?? same.n) === same.n ? same : null;
    if (had && (early || !had.early)) return { n: had.n, file, as: 'again' };
    const one = { n: file.n ?? had?.n ?? count + 1, file, as: 'parts' };
    count = Math.max(count, one.n);
    known.set(key, { n: one.n, early });
    if (!early) seen.push(one);
    else {
      // A short one is no longer than its description.
      const w = weight(file.about);
      if (w <= DESCRIPTION_EARLIER && w <= roomEarlier) { one.as = 'whole'; roomEarlier -= w; }
    }
    return one;
  }));
  const takes = Math.max(0, Number(contextTokens) || 0) * BYTES_A_TOKEN;
  if (tools) {
    const room = Math.min(WHOLE_ALL, takes * WHOLE_SHARE);
    let used = 0;
    for (const o of seen) {
      const w = weight(o.file.about);
      if (w > WHOLE_FILE || used + w > room) continue;
      o.as = 'whole';
      used += w;
    }
  } else {
    // Shared out evenly: what a small file leaves over goes to the others.
    let room = Math.floor(takes * BLIND_SHARE);
    const bySize = [...seen].sort((a, b) => weight(a.file.about) - weight(b.file.about) || a.n - b.n);
    bySize.forEach((o, i) => {
      const share = Math.floor(room / (bySize.length - i));
      const w = weight(o.file.about);
      if (w <= share) o.as = 'whole';
      else Object.assign(o, { as: 'start', bytes: share });
      room -= Math.min(w, share);
    });
  }
  // A file named again whose first place is not whole is described again there: "further up" has only a description too.
  return out;
}

/** A fence is one longer than any in the text. Of a file with hundreds in a row it is none to a reader anyway, and would double its size. */
const fenced = (body) => {
  let most = 2;
  for (const [run] of body.matchAll(/`{3,}/g)) most = Math.max(most, run.length);
  const fence = '`'.repeat(Math.min(most + 1, 200));
  return `${fence}\n${body.replace(/\n$/, '')}\n${fence}`;
};
const MARK = { page: 'Page', slide: 'Slide' };
const PICTURE = { is: 'a picture', shown: 'as a picture below', blank: 'empty, or it could not be drawn', failed: 'a picture that could not be drawn', gone: 'as a picture, shown to you before and no longer here' };
/**
 * A stretch of a file as the model reads it: pages and slides with their number before each, those without text in one line.
 * @param {{ from?: number, skip?: number, shown?: Map<number, string> }} o where the stretch begins; shown: page → what came of its picture (PICTURE)
 */
export function marked(what, text, { from = 1, skip = 0, shown = null } = {}) {
  if (!MARK[what]) return text;
  const list = text.split('\f');
  if (list.at(-1) === '') list.pop();
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const n = from + i;
    const is = shown?.get(n);
    if (list[i].trim()) { out.push(`[${MARK[what]} ${n}${i === 0 && skip ? ', continued' : ''}${is ? `, ${PICTURE[is]}` : ''}]\n${list[i].trimEnd()}`); continue; }
    let to = i;
    while (to + 1 < list.length && !list[to + 1].trim() && shown?.get(from + to + 1) === is) to++;
    out.push(`[${MARK[what]}${to > i ? `s ${n} to ${from + to}` : ` ${n}`}: ${is ? PICTURE[is] : 'no text'}]`);
    i = to;
  }
  return out.join('\n');
}
/** Its pages that are pictures, where none of them is shown. */
export const pictured = (about) => (about.drawn?.length ? new Map(about.drawn.map((n) => [n, 'is'])) : null);
/** The whole text of a file, its sheets one after the other. */
export function wholeText(about, text) {
  if (!(about.parts?.length > 1)) return marked(about.what, text, { shown: pictured(about) });
  const out = [];
  let at = 0;
  let block = 0;
  for (const [i, p] of about.parts.entries()) {
    let to = at;
    for (; about.blocks[block]?.[2] === i; block++) to += about.blocks[block][3];
    out.push(`[Sheet “${p.name}”]\n${text.slice(at, to)}`);
    at = to;
  }
  return out.join('');
}

/** "3, 7 to 9 and 20 more" */
export function numbers(list, most = 12) {
  const runs = [];
  for (const n of list) { const r = runs.at(-1); if (r && r[1] === n - 1) r[1] = n; else runs.push([n, n]); }
  const said = runs.slice(0, most).map(([a, b]) => (a === b ? thousands(a) : `${thousands(a)} to ${thousands(b)}`)).join(', ');
  const rest = runs.slice(most).reduce((n, [a, b]) => n + b - a + 1, 0);
  return rest ? `${said} and ${thousands(rest)} more` : said;
}
/** What our reader could not give of a file: sentences, for the person and the model alike. */
export function missing(about) {
  const m = about.missing ?? {};
  const out = [];
  const some = (n, one, many) => `${thousands(n)} ${n === 1 ? one : many}`;
  if (m.pages?.length) out.push(`${some(m.pages.length, 'page has', 'pages have')} no text, only a picture: ${numbers(m.pages)}.`);
  if (m.broken?.length) out.push(`${some(m.broken.length, 'page', 'pages')} could not be read: ${numbers(m.broken)}.`);
  if (m.pictures) out.push(`${some(m.pictures, 'picture is', 'pictures are')} not read.`);
  if (m.chapters) out.push(`${some(m.chapters, 'chapter', 'chapters')} could not be read.`);
  if (m.formulas) out.push(`${some(m.formulas, 'formula has', 'formulas have')} no result in the file.`);
  if (about.encoding && !/^utf/.test(about.encoding)) out.push(`Its letters were read as ${about.encoding}.`);
  return out;
}
/** Of the pages that are pictures (read-pdf.js `drawn`), for the model. shows: it can be shown them (R-SP4, R-SP7). */
function drawnNote({ drawn }, shows) {
  if (!drawn?.length) return [];
  return [`${thousands(drawn.length)} ${drawn.length === 1 ? 'page is a picture' : 'pages are pictures'} with little or no text: ${numbers(drawn)}. ${shows ? 'attached_read shows them to you.' : 'You cannot see pictures: say so where the answer depends on them.'}`];
}
/** "PDF, 12.4 MB, 600 pages" */
export function summary(about) {
  const size = sizeText(about.size ?? about.bytes);
  const parts = about.parts?.length > 1 ? `${thousands(about.parts.length)} sheets, ` : '';
  return [KIND_WORD[about.kind] ?? 'text', size, about.n ? parts + places(about.what, sum(about.n)) : null].filter(Boolean).join(', ');
}

/** The description of a file in parts: at most `most` characters. */
export function describe(n, about, most = DESCRIPTION_ONE, shows = false) {
  const table = about.what === 'row';
  const out = [`Attached file ${n}: ${about.name} (${summary(about)}). It is too long to stand here whole. Read what you need with attached_search, attached_read${table ? ' and attached_table' : ''}.`, ...missing(about), ...drawnNote(about, shows)];
  let room = most - out.join('\n').length - 200;
  const add = (title, lines, share) => {
    let left = Math.floor(room * share);
    const said = [];
    for (const l of lines) { if ((left -= l.length + 1) < 0) break; said.push(l); }
    if (!said.length) return;
    const rest = lines.length - said.length;
    const text = `${title}\n${said.join('\n')}${rest ? `\n… and ${thousands(rest)} more` : ''}`;
    room -= text.length + 1;
    out.push(text);
  };
  if (table) {
    add(about.parts.length > 1 ? 'Sheets, with their columns:' : 'Columns:', about.parts.map((p) => {
      const columns = p.columns.map((c, i) => c || `(${i + 1})`).join(', ');
      const text = about.parts.length > 1 ? `- ${p.name}${p.hidden ? ' (hidden)' : ''}, ${places('row', p.rows)}: ${columns}` : columns;
      return text.length > 1500 ? `${text.slice(0, cutAt(text, 1500))}…` : text;
    }), 0.6);
  } else if (about.contents?.length) {
    const word = about.what === 'line' ? 'line' : about.what;
    add('Contents:', about.contents.map(([title, at, level]) => `${'  '.repeat(level - 1)}- ${title} (${word} ${at})`), 0.5);
  }
  if (room > 200 && about.head) out.push(`It begins:\n${fenced(marked(about.what, about.head.slice(0, cutAt(about.head, room - 60)), { shown: pictured(about) }))}`);
  return out.join('\n');
}

/**
 * The text of one attached file in a message, for the model.
 * @param {object} o of carry()
 * @param {string|null} text the whole text; of 'start' its first bytes; null: it is no longer kept, or of 'parts' lies in pieces
 */
export function fileText({ n, file: { about }, as, shows }, text, most = DESCRIPTION_ONE) {
  const head = `Attached file ${n}: ${about.name}`;
  if (as === 'again') return `${head}\n(The same file as further up.)`;
  if (as === 'parts') return describe(n, about.head || !text ? about : { ...about, head: text }, most, shows);
  if (text === null) return `${head}\n[This attached file is no longer on this computer.]`;
  const notes = [...missing(about), ...drawnNote(about, shows)].join(' ');
  if (as === 'whole' && about.drawn && !text.trim()) return `${head} (${KIND_WORD[about.kind]})\n${notes}`;
  if (as === 'whole') return `${head}${about.kind && about.kind !== 'text' ? ` (${KIND_WORD[about.kind]})` : ''}${notes ? `\n${notes}` : ''}\n${fenced(wholeText(about, text))}`;
  return `${head} (${summary(about)})${notes ? `\n${notes}` : ''}\nOnly its beginning stands here, ${startOf(about, text)}. Nothing further of it can be read in this conversation. Say so where the answer may depend on the rest.\n${fenced(marked(about.what, text, { shown: pictured(about) }))}`;
}
/** "the first 40 of 600 pages" */
export function startOf(about, text) {
  const all = sum(about.n);
  const sep = paged(about) ? '\f' : '\n';
  const n = Math.min(all, Math.max(1, text.split(sep).length - 1));
  return all ? `the first ${thousands(n)} of ${places(about.what, all)}` : `the first ${sizeText(text.length)}`;
}
/** A message: what the person typed, then its files. `texts` in the order of `files`. */
export function messageText(content, files, texts, { one = DESCRIPTION_ONE, all = DESCRIPTION_ALL } = {}) {
  const inParts = files.filter((f) => f.as === 'parts').length;
  const most = Math.min(one, Math.floor(all / Math.max(1, inParts)));
  return [String(content ?? '').trim(), ...files.map((f, i) => fileText(f, texts[i] ?? null, most))].filter(Boolean).join('\n\n');
}
/** The first bytes of a text, up to the end of a place where there is one. */
export function startText(about, text, bytes) {
  let s = text.slice(0, cutAt(text, bytes)); // a character has at least one byte
  const encoder = new TextEncoder();
  const { read } = encoder.encodeInto(s, new Uint8Array(Math.max(0, bytes)));
  s = s.slice(0, read);
  if (s.length === text.length) return s;
  const end = s.lastIndexOf(paged(about) ? '\f' : '\n');
  return end > s.length / 2 ? s.slice(0, end + 1) : s;
}
