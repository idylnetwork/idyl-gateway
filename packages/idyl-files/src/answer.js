// The looks into files within one answer: what they may cost together (R-F9), what they were, and what of them goes along with the next
// message when the limit was reached, so that nothing is read twice. The host sends the requests; it says what each was charged.
import { ENOUGH, inputMost, roomLeft, spare } from './cost.js';
import { BYTES_A_TOKEN, READING_MOST, WHOLE_SHARE } from './limits.js';
import { isFileTool, lookLine } from './tools.js';

const size = (s) => new TextEncoder().encode(s).length;
/** Tokens that the answer itself may need after the last look. */
const FOR_THE_ANSWER = 16_000;

/**
 * @param {object} plan of conversation()
 * @param {{ priceIn: number, priceOut?: number, contextTokens: number, limit?: number }} o prices in micro-USD for one token; limit: cost.js readingLimit()
 */
export function reading(plan, { priceIn, priceOut = 0, contextTokens, limit = READING_MOST }) {
  let first = true;
  let spent = 0; // by the requests after the first one
  let tokens = 0;
  let given = 0; // bytes given to the model since its last request
  let looks = 0;
  let drawn = 0; // pictures made for this answer
  let over = false; // the next request is this answer's last
  let short = false; // it asked for something that it did not get
  const steps = [];
  const seen = [];
  const seenAt = [];
  let to = 0;
  return {
    files: plan.files,
    definitions: plan.definitions,
    /**
     * A request of this answer is over. charge: micro-USD, null: not known yet; tokensIn, tokensOut: as the provider counted them, null:
     * it did not; bytes: of the whole request, for that case.
     */
    counted({ charge = null, tokensIn = null, tokensOut = null, bytes = 0 }) {
      const read = tokensIn ?? bytes;
      const wrote = tokensOut ?? 0;
      if (first) first = false;
      else spent += charge ?? inputMost(read, priceIn) + Math.ceil(wrote * priceOut);
      tokens = read + wrote;
      given = 0;
    },
    /** The calls of the last request that are still followed: once the limit is reached none are, whatever they are, and the answer ends. */
    follow(calls) {
      if (!over || !calls.length) return calls;
      short = true;
      return [];
    },
    /**
     * All that came of one step. got: for each call what look() gave, null: it was a call for something else; at: how long the answer was
     * by then; pictures: how many were made for this answer by now.
     */
    step(text, calls, got, at, { pictures = 0 } = {}) {
      const mine = calls.map(({ id, name, arguments: a }, i) => ({ call: { id, name, arguments: a }, got: got[i] })).filter((x) => x.got && isFileTool(x.call.name));
      if (mine.length) steps.push({ text, calls: mine.map((x) => x.call), rooms: mine.map((x) => x.got.room), sizes: mine.map((x) => size(x.got.text)), at, ...(mine.some((x) => x.got.shown) ? { shown: mine.map((x) => [...x.got.shown ?? []]) } : {}) });
      // Before the first look a step that made a picture has the limit of the pictures alone.
      if ((looks || pictures === drawn) && spare({ limit, spent, tokens: tokens + given, priceIn }) < 0) over = true;
      drawn = pictures;
    },
    /**
     * → { text, room, pictures?, shown? }: what the model gets for a call, of a tool that is not there too; at: how long its answer is by now; places: so
     * many pictures still go into the next request, null: into none of this answer; pictures, shown: conversation.js answer(). Rejects only with 'cancelled'.
     */
    async look(name, args, { signal = null, at = 0, places = 0 } = {}) {
      let got = null;
      const left = contextTokens - Math.min(FOR_THE_ANSWER, contextTokens / 4) - tokens - given;
      const room = over ? 0 : Math.min(roomLeft({ limit, spent, tokens: tokens + given, priceIn }), left);
      if (room >= 1000) got = await plan.answer(name, args, { room, signal, places });
      const { text, tokens: counts = 0, ...pages } = got === null || typeof got === 'string' ? { text: got } : got;
      to = at;
      if (text === null) { over = short = true; return { text: ENOUGH, room: 0 }; }
      looks++;
      given += size(text) + counts;
      if (!isFileTool(name)) return { text, room };
      seen.push(lookLine(name, args, plan.files));
      seenAt.push(at);
      return { text, room, ...pages };
    },
    /** The limit is reached: one more request, for the answer. */
    get over() { return over; },
    /** The answer was ended, or not given all it asked for, because of the limit. */
    get short() { return short; },
    /** Kept with the answer for the person: a line for each look, and where in its text it was (fold.js). */
    get seen() { return { looks: [...seen], looksAt: [...seenAt], looksTo: to }; },
    /** Kept with an answer that reached the limit, or its length. */
    get steps() { return steps.filter((s) => s.rooms.some(Boolean)); },
  };
}

/**
 * What was read for the answers directly before the last message, if they reached the limit or their length: read again here, from the kept text, and not
 * by the model. At most a third of what the model takes in, the newest first.
 * @param {{ role: string, read?: object[], content: string }[]} messages of the conversation, the new message last
 * @param {{ load?: (name: string, args: any, o: { room: number, size: number, had: Map }) => Promise<string|null>, signal?: AbortSignal|null }} [o] load: how a part is had again,
 *   without the pictures of its pages (R-SP6); had: what came of them
 * @returns {Promise<Map<object, { steps: { text, calls, results }[], rest: string }>>} for such an answer: what stands before `rest` of its text
 */
export async function readBefore(plan, messages, { contextTokens }, { signal = null, load = (name, args, { room, had }) => plan.answer(name, args, { room, signal, had }) } = {}) {
  const out = new Map();
  if (!plan.offered) return out;
  let left = contextTokens * BYTES_A_TOKEN * WHOLE_SHARE;
  for (let i = messages.length - 2; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user') continue;
    if (!m.read?.length) break;
    const again = [];
    for (const s of [...m.read].reverse()) {
      if ((left -= s.sizes.reduce((n, x) => n + x, 0)) < 0) break;
      again.unshift(s);
    }
    if (!again.length) break;
    const steps = await Promise.all(again.map(async (s) => ({ text: s.text, calls: s.calls, results: await Promise.all(s.calls.map(async (c, k) => (s.rooms[k] ? await load(c.name, c.arguments, { room: s.rooms[k], size: s.sizes[k], had: new Map(s.shown?.[k]) }) : null) ?? ENOUGH)) })));
    const dropped = m.read.length - steps.length;
    if (dropped) steps[0].text = m.content.slice(0, m.read[dropped].at).trim(); // what it wrote until then
    out.set(m, { steps, rest: m.content.slice(m.read.at(-1).at).trim() });
    if (left < 0) break;
  }
  return out;
}
