// The search in the list of conversations, without the DOM (tested in Node). It reads what this browser keeps; nothing of it is sent anywhere.
import { everyMessage } from './versions.js';
import { onlyPicture } from './sight.js';

/** Small letters, at the same places: a letter that would become two stays as it is. */
export function small(text) {
  const all = text.toLowerCase();
  return all.length === text.length ? all : text.replace(/[^]/gu, (c) => { const s = c.toLowerCase(); return s.length === c.length ? s : c; });
}
/** The words that must all be there. */
export const wordsOf = (query) => small(query).split(/\s+/).filter(Boolean);

/** What a person reads of a message: its text and the names of its files. */
const textOf = (m) => [onlyPicture(m) ? '' : m.content, ...[...m.files ?? [], ...m.made ?? []].map((f) => f.name)].filter(Boolean).join('\n');

const read = new WeakMap(); // a kept conversation → what the search reads of it, once
function linesOf(conv) {
  if (!read.has(conv)) read.set(conv, { title: small(conv.title ?? ''), messages: everyMessage(conv).map((m) => { const text = textOf(m); return { id: m.id, text, low: small(text) }; }).filter((m) => m.text) });
  return read.get(conv);
}

const BEFORE = 14; // the list is narrow: the word itself must be seen
const AFTER = 90;
/** The place of a word in a text, on one line: { before, hit, after }. */
function around({ text, low }, word) {
  const i = low.indexOf(word);
  let from = Math.max(0, i - BEFORE);
  for (let n = 0; n < 12 && from > 0 && /\S/.test(text[from - 1]); n++) from--;
  const line = (part) => part.replace(/^[\udc00-\udfff]|[\ud800-\udbff]$|\*\*|`/g, '').replace(/\s+/g, ' ');
  return { before: (from > 0 ? '…' : '') + line(text.slice(from, i)).trimStart(), hit: line(text.slice(i, i + word.length)), after: line(text.slice(i + word.length, i + word.length + AFTER)) };
}

/**
 * The conversations in which every word stands, in the order they came: [{ conv, at }]. at: null when the title says it all, else
 * { id: the message to open, word, before, hit, after }: the last message with all the words, or else with most of them.
 */
export function findIn(convs, query) {
  const words = wordsOf(query);
  if (!words.length) return convs.map((conv) => ({ conv, at: null }));
  const out = [];
  for (const conv of convs) {
    const { title, messages } = linesOf(conv);
    const rest = words.filter((w) => !title.includes(w));
    if (!rest.length) { out.push({ conv, at: null }); continue; }
    const missing = new Set(rest);
    let best = null;
    let most = 0;
    for (const m of messages) {
      let n = 0;
      for (const w of rest) if (m.low.includes(w)) { n++; missing.delete(w); }
      if (n && n >= most) { most = n; best = m; }
    }
    if (missing.size) continue;
    const word = rest.find((w) => best.low.includes(w));
    out.push({ conv, at: { id: best.id, word, ...around(best, word) } });
  }
  return out;
}
