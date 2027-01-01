// A conversation's turns with the texts of its files, for Desktop and the web chat alike: each builds its turns itself, and asks here for
// the text of a message with its files. build(say) may be called more than once and must ask for the same texts in the same order.
import { readBefore, reading } from './answer.js';
import { bytesOf, textBytes, turnsBytes, typedRoom } from './bytes.js';
import { fileText, missing } from './carry.js';
import { inputMost, readingLimit } from './cost.js';
import { goesLine } from './say.js';

/** What a model takes in, where the catalog does not say it. */
export const CONTEXT_UNKNOWN = 32_768;

/** Every page that can be read is a picture (R-SP7). */
const scanned = ({ drawn, missing: m, n }) => Boolean(drawn && drawn.length + (m?.broken?.length ?? 0) === n[0]);
/** The record of a file that was read, as a message keeps it. id: { ref } or { id }, as its host names it. scan: a model that sees no pictures gets nothing of it. */
export function recordOf(id, about, text) {
  const note = missing(about).join(' ');
  return { ...id, name: about.name, kind: about.kind, size: about.size, bytes: about.bytes, hash: about.hash, ...(text === undefined ? { large: true } : {}), ...(note ? { note } : {}), ...(scanned(about) ? { scan: true } : {}),
    goes: textBytes(fileText({ n: 1, file: { about }, as: text === undefined ? 'parts' : 'whole' }, text)) - 2 };
}

/** What answered since the last message with files, that one's included: { id: the model, goes: what was said then, micro-USD }. has(message): it has files. */
export function answeredSince(messages, has) {
  const at = messages.findLastIndex(has);
  return at < 0 ? [] : messages.slice(at).filter((m) => m.role !== 'user' && m.offering).map((m) => ({ id: m.offering, goes: m.goes }));
}
/**
 * Where the line of the files stands (R-F10, R-F8): above the box while files are attached there; once their message went only in the
 * details beside the limit, unless it costs at least twice what was said, or the model cannot read as far as the last one.
 * @param {{ attached: boolean, used: any[], now: any, line: (model: any) => Promise<{ cut: string|null, cost: string|null, micro: number }|null> }} o
 *   used: answeredSince(), each with its `model`; now: the model picked for the next message
 * @returns {Promise<{ above: string|null, details: string }|null>}
 */
export async function filesWord({ attached, used, now, line }) {
  const known = new Map();
  const of = async (model) => { if (!known.has(model)) known.set(model, await line(model)); return known.get(model); };
  const word = await of(now);
  if (!word) return null;
  const both = (cut, cost) => [cut, cost].filter(Boolean).join(' ') || null;
  const details = both(word.cut, word.cost);
  const parts = (cut, cost) => (word.parts ? { parts: { cut, cost: cost && word.parts } } : {}); // for aboveLine()
  if (attached) return { above: details, details, ...parts(word.cut, word.cost) };
  if (!used.length) return { above: null, details };
  let said = 0;
  for (const { model, goes } of used) {
    const micro = goes ?? (await of(model))?.micro ?? 0; // more may go along now than did then
    if (!said || micro >= 2 * said) said = micro;
  }
  const cut = word.cut !== ((await of(used.at(-1).model))?.cut ?? null) ? word.cut : null;
  const cost = word.micro >= 2 * said ? word.cost : null;
  const above = both(cut, cost);
  return { above, details, ...(above ? parts(cut, cost) : {}) };
}

/** @param {(asked: { content: string, files: object[] }[], model: object, o?: any) => Promise<object>} plan conversation() over the host's files */
export function talking(plan) {
  /**
   * @param {(say: (text: string, files?: object[]) => string) => any} build
   * @param {(n: number) => { contextTokens: number, tools: boolean, from?: number }} model n: how many texts there are
   * @returns {Promise<{ built: any, plan: object, asked: { content: string, files: object[] }[] }>}
   */
  async function texts(build, model, o) {
    const asked = [];
    build((content, files) => { asked.push({ content: String(content ?? ''), files: files ?? [] }); return ''; });
    const made = await plan(asked, model(asked.length), o);
    const all = await Promise.all(asked.map((_, i) => made.text(i)));
    let i = 0;
    return { built: build(() => all[i++]), plan: made, asked };
  }
  /** The one reckoning, of what is said and of what holds. first: the turns without what was read before, where there is any. */
  async function cost(built, first, made, priceIn, { task = false, typed = 0 } = {}) {
    const { bytes, ...goes } = await made.goes();
    const read = first ? turnsBytes(built) - turnsBytes(first) : 0;
    const limit = readingLimit(turnsBytes(built) + typed, priceIn);
    const line = goesLine({ along: inputMost(bytes + read, priceIn), looks: task ? 0 : limit, task, ...goes });
    return { line, micro: line?.micro ?? 0, limit };
  }
  /** The turns with what was read for the answers right before (answer.js readBefore). first: without. */
  async function withRead(build, messages, model, how, o) {
    const first = await texts((say) => build(say, { read: null }), model, o);
    const read = await readBefore(first.plan, messages, model(first.asked.length), how);
    if (!read.size) return first;
    return { ...await texts((say) => build(say, { read }), model, o), first: first.built };
  }
  return {
    texts,
    /**
     * The turns of a plain answer, and its looks into the files; `look` null: the model gets no tools for them.
     * @param {(say: Function, o: { read: Map|null }) => object[]} build
     * @param {object[]} messages of the conversation, the one to be answered last
     * @param {{ contextTokens: number, tools: boolean }} model
     * @param {{ priceIn: number, priceOut: number }} prices micro-USD for one token
     * @param {{ signal?: AbortSignal }} [o] and what the host's plan takes. Rejects only with 'cancelled'
     * @returns {Promise<{ turns: object[], plan: object, look: object|null, goes: number }>} goes: what line() says of it, to be kept with the answer (answeredSince)
     */
    async answer(build, messages, model, prices, { signal = null, ...o } = {}) {
      const { built, first, plan: made } = await withRead(build, messages, () => model, { signal }, o);
      // The very number that line() said while this was typed.
      const text = messages.at(-1)?.content ?? '';
      const { micro, limit } = await cost(built, first, made, prices.priceIn, { typed: typedRoom(text) - bytesOf(text) });
      return { turns: built, plan: made, goes: micro, look: made.offered ? reading(made, { ...prices, contextTokens: model.contextTokens, limit }) : null };
    },
    /**
     * What is said of the files before a message goes (say.js goesLine), null: nothing. build, messages: as answer(), of a task as texts();
     * the new message is the last one. typed: bytes set aside for what is typed in it.
     */
    async line(build, messages, model, priceIn, { task = false, typed = 0 } = {}) {
      // What was read before the limit goes along with this message too: its size is known, so nothing is read for this line.
      const load = async (_name, _args, { size }) => 'x'.repeat(size);
      const { built, plan: made, first } = task ? await texts(build, model) : await withRead(build, messages, model, { load });
      return (await cost(built, first, made, priceIn, { task, typed })).line;
    },
  };
}
