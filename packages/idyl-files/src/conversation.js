// The files of one conversation, as one model gets them: the texts of its messages, and the answers to its questions. Where the texts are
// kept is the host's: Desktop's sealed files, the browser's storage.
import { carry, messageText, startOf, startText } from './carry.js';
import { check, reachable, tell, wanted } from './tools.js';
import { unpack } from './pack.js';
import { fewer } from './cost.js';
import { DESCRIPTION_EARLIER, PART_MAX } from './limits.js';

const EARLIER = { one: DESCRIPTION_EARLIER, all: 2 * DESCRIPTION_EARLIER };
export const GONE = '[This attached file is no longer on this computer.]';

/**
 * @param {{ content: string, files?: object[], numbers?: number[] }[]} messages in order, each with the records of its files; numbers: those given to them already
 * @param {{ contextTokens: number, tools: boolean, from?: number }} model from: in a task, the message that is its request (carry.js)
 * @param {{ open: (record: object) => object|Promise<object>, piece: (id: string, i: number) => Promise<Uint8Array|null>, look: Function }} host
 *   open: { id, hash, about, text } of a record; text null: a large file, whose pieces piece() gives; about.gone: it is not there any more
 */
export async function conversation(messages, model, { open, piece, look }) {
  const opened = await Promise.all(messages.map((m) => Promise.all((m.files ?? []).map(async (r, i) => ({ ...await open(r), ...(m.numbers ? { n: m.numbers[i] } : {}) })))));
  const carried = carry(opened.map((l) => l.filter((f) => !f.about.gone)), model);
  const files = reachable(carried);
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
  return {
    files,
    /** Whether the tools are offered (R-F7). */
    offered: model.tools && (model.from === undefined ? wanted(carried) : files.length > 0), // the engine sums up a long task: what stood whole may be gone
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
     * again, shorter, and then says where it goes on. Never throws but 'cancelled'.
     */
    async answer(name, args, { room = Infinity, signal = null } = {}) {
      let q;
      try { q = check(name, args, files); } catch (e) { return e?.more ?? 'This could not be read.'; }
      const once = async (most) => tell(q, (await look([{ ...q, most, files: q.files.map(({ file }) => ({ id: file.id, about: file.about, ...(file.text === null ? {} : { text: file.text }) })) }], { signal, block: piece }))[0]);
      let most = Math.min(PART_MAX, room);
      let text = await once(most);
      for (let i = 0; i < 3 && size(text) > room; i++) text = await once(most = fewer(Math.min(most, text.length), size(text), room));
      return size(text) > room ? null : text;
    },
  };
}
