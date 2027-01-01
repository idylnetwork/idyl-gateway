// The files of one conversation, as one model gets them: the texts of its messages, and the answers to its questions. Where the texts are
// kept is the host's: Desktop's sealed files, the browser's storage.
import { carry, messageText, startOf, startText } from './carry.js';
import { check, definitions, reachable, tell, TOOL_NAMES, wanted } from './tools.js';
import { unpack } from './pack.js';
import { fewer } from './cost.js';
import { DESCRIPTION_EARLIER, PAGE_SIDE, PAGES_MOST, PART_MAX } from './limits.js';
import { whole } from './places.js';

const EARLIER = { one: DESCRIPTION_EARLIER, all: 2 * DESCRIPTION_EARLIER };
export const GONE = '[This attached file is no longer on this computer.]';
/** No room for one more picture in the request. */
const NO_PLACE = 'Not shown: this page is a picture, and there are too many pictures in this request already. Read it in the next step, or say that you have not seen it.';
/** Nor will there be any in this answer: the pictures of the conversation itself take all of it. */
const NEVER = 'Not shown: this page is a picture, and this conversation has no room left for one more. That does not change in this answer: do not read the page again, and tell the user that you have not seen it. In a new chat with this file alone it can be shown.';

/**
 * @param {{ content: string, files?: object[], numbers?: number[] }[]} messages in order, each with the records of its files; numbers: those given to them already
 * @param {{ contextTokens: number, tools: boolean, from?: number, sees?: ((width: number, height: number) => number)|null }} model from: in a task, the message
 *   that is its request (carry.js); sees: it sees pictures: the most tokens that one of this size can count
 * @param {{ open: (record: object) => object|Promise<object>, piece: (id: string, i: number) => Promise<Uint8Array|null>, look: Function, draw?: Function }} host
 *   open: { id, hash, about, text } of a record; text null: a large file, whose pieces piece() gives; about.gone: it is not there any more;
 *   draw(id, pages, { signal }): host.js draw(), of a file with about.drawn
 */
export async function conversation(messages, model, { open, piece, look, draw = null }) {
  const opened = await Promise.all(messages.map((m) => Promise.all((m.files ?? []).map(async (r, i) => ({ ...await open(r), ...(m.numbers ? { n: m.numbers[i] } : {}) })))));
  const carried = carry(opened.map((l) => l.filter((f) => !f.about.gone)), model);
  for (const c of carried.flat()) if (c.file.about.drawn) c.shows = Boolean(model.tools && model.sees && draw);
  const files = reachable(carried);
  const names = wanted(carried);
  const placed = opened.map((l, m) => { const next = carried[m].values(); return l.map((f) => (f.about.gone ? { gone: f.about.name } : next.next().value)); });

  async function beginning(file, bytes) {
    if (file.text !== null) return file.text;
    let out = '';
    for (let i = 0; i < file.about.blocks.length && out.length < bytes; i++) {
      const data = await piece(file.id, i);
      if (!data) return null;
      out += await unpack(data);
    }
    return out;
  }
  async function textOf({ file, as, bytes }) {
    if (as === 'whole') return beginning(file, Infinity);
    if (as !== 'start') return file.text; // described: how it begins
    const text = await beginning(file, bytes);
    return text === null ? null : startText(file.about, text, bytes);
  }
  const size = (s) => new TextEncoder().encode(s).length;

  /**
   * R-SP4: which pages of a look are shown as pictures, as many as there are places and room; it ends before the first that is not. had: what
   * came of them before, where it is only told again. → { args, shown: page → what came of it, room } | { text }: what is said instead
   */
  function pagesOf({ file: { about } }, args, { room, places, had }) {
    let from;
    let to;
    try { from = whole(args.offset, 1, 'offset') ?? 1; to = from - 1 + (whole(args.limit, 1, 'limit') ?? about.n[0]); } catch { return { args, shown: new Map(), room }; } // the reader says what is wrong
    const asked = about.drawn.filter((n) => n >= from && n <= to);
    const each = model.sees(PAGE_SIDE, Math.ceil(PAGE_SIDE * about.shape));
    const go = had ? asked.filter((n) => had.has(n)) : asked.slice(0, Math.max(0, Math.min(PAGES_MOST, places ?? 0, Math.floor((room - 1000) / each))));
    const next = asked.find((n) => !go.includes(n));
    if (next === from) return { text: !had && places === null ? NEVER : had || places < 1 ? NO_PLACE : null };
    return { args: next ? { ...args, limit: next - from } : args, shown: new Map(go.map((n) => [n, had && had.get(n) !== 'shown' ? had.get(n) : had ? 'gone' : 'shown'])), room: room - go.length * each };
  }

  return {
    files,
    /** Whether the tools are offered (R-F7). */
    offered: model.tools && (model.from === undefined ? names.length > 0 : files.length > 0), // the engine sums up a long task: what stood whole may be gone
    /** Those tools, for the provider. */
    definitions: () => definitions({ names: model.from === undefined ? names : TOOL_NAMES, pages: files.some((c) => c.shows) }),
    /** Whether any file goes in parts, for the line above the box (R-F10). */
    inParts: files.some((c) => c.as === 'parts'),
    /** The text of one message as the model gets it. */
    async text(i) {
      const there = placed[i].filter((c) => c.gone === undefined);
      const text = messageText(messages[i].content, there, await Promise.all(there.map(textOf)), i < (model.from ?? 0) ? EARLIER : undefined);
      return [text, ...placed[i].filter((c) => c.gone !== undefined).map((c) => `Attached file: ${c.gone}\n${GONE}`)].filter(Boolean).join('\n\n');
    },
    /** For the line above the box (R-F10): bytes: of what goes along of the files; tables: one that goes whole can be asked questions too. */
    async goes() {
      let bytes = 0;
      for (const [i, m] of messages.entries()) if (placed[i].length) bytes += size(await this.text(i)) - size(String(m.content ?? '').trim());
      return { bytes, inParts: model.tools && this.inParts, tables: this.offered && !this.inParts, cut: await this.cut() };
    },
    /** What stands of files that a model without tools does not get whole: [{ name, has: "the first 40 of 600 pages" }] (R-F8). */
    cut: () => Promise.all(files.filter((c) => c.as === 'start').map(async (c) => ({ name: c.file.about.name, has: startOf(c.file.about, await textOf(c) ?? '') }))),
    /**
     * The answer to one call of a tool, for the model. room: how many bytes it may have (cost.js roomLeft); a longer one is asked for
     * again, shorter, and then says where it goes on. places: so many pictures still go into the request; null: none, in no later one of this answer either; had: see pagesOf(). Never throws but 'cancelled'.
     * @returns {Promise<string|null|{ text: string, pictures: { file, n, width, height, data }[], tokens: number, shown: Map<number, string> }>} null: there is
     *   no room; with pictures: of the pages that are some, what they count, and what came of each page
     */
    async answer(name, args, { room = Infinity, signal = null, places = 0, had = null } = {}) {
      let q;
      try { q = check(name, args, files); } catch (e) { return e?.more ?? 'This could not be read.'; }
      const c = q.look === 'read' && q.files[0].shows ? q.files[0] : null;
      let shown = null;
      if (c) {
        const pages = pagesOf(c, q.args, { room, places, had });
        if (pages.text !== undefined) return pages.text;
        q = { ...q, args: pages.args };
        ({ shown, room } = pages);
      }
      let results;
      const once = async (most) => {
        [results] = await look([{ ...q, most, files: q.files.map(({ file }) => ({ id: file.id, about: file.about, ...(file.text === null ? {} : { text: file.text }) })) }], { signal, block: piece });
        return tell(q, results, shown);
      };
      let most = Math.min(PART_MAX, room);
      let text = await once(most);
      for (let i = 0; i < 3 && size(text) > room; i++) text = await once(most = fewer(Math.min(most, text.length), size(text), room));
      if (size(text) > room) return null;
      if (!shown?.size || results[0].error || had) return text;
      for (const n of [...shown.keys()]) if (n > results[0].to) shown.delete(n);
      const drawn = await draw(c.file.id, [...shown.keys()], { signal });
      for (const n of shown.keys()) { const p = drawn.find((x) => x.n === n); shown.set(n, !p ? 'failed' : p.blank ? 'blank' : 'shown'); }
      const pictures = drawn.filter((p) => !p.blank).map((p) => ({ file: c.n, ...p }));
      return { text: tell(q, results, shown), pictures, tokens: pictures.reduce((n, p) => n + model.sees(p.width, p.height), 0), shown };
    },
  };
}
