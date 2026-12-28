// What reading a large file may cost in one answer (R-F9), reckoned before the model gets a part. Money in micro-USD; prices in USD
// for a million tokens, which is micro-USD for one.
import { BYTES_A_TOKEN, LOOKS_IN_ANSWER, READING_MOST, READING_TIMES } from './limits.js';

const MORE = 1.1;
const LAST = 4000; // what the last request has more: a refused call and our word for it
/** Input tokens at the full price, and 10%. */
export const inputMost = (tokens, priceIn) => Math.ceil(tokens * priceIn * MORE);
/**
 * What the requests after the first one of an answer may cost together. Reckoned from the size of the first one's texts, before it goes:
 * the line above the box says this same number (talk.js), so that what is said is what holds.
 */
export const readingLimit = (bytes, priceIn) => Math.max(READING_MOST, READING_TIMES * inputMost(bytes / BYTES_A_TOKEN, priceIn));

/**
 * How many bytes more the model may be given; 0: no further look. After them there is always room for one last request, in which it
 * answers. Every byte counts as a token here: no reader of any model makes more of it.
 * @param {{ limit: number, spent: number, tokens: number, priceIn: number, looks: number }} o spent: what the requests after the first
 *   one were charged; tokens: what the provider counted for the last request, in and out; looks: those given so far
 */
export function roomLeft({ looks, ...o }) {
  if (looks >= LOOKS_IN_ANSWER) return 0;
  const bytes = Math.floor(spare(o) / 2);
  return bytes >= 1000 ? bytes : 0;
}
/** What is left for more text once two more requests are paid for: the next one, and one in which the model answers. Below 0: the next is the last. */
export const spare = ({ limit, spent, tokens, priceIn }) => (limit - spent) / (priceIn * MORE) - 2 * tokens - LAST;
/** Characters for the next try, where a part of `chars` characters took `bytes` and only `room` are left. */
export const fewer = (chars, bytes, room) => Math.max(200, Math.floor((chars * room * 0.9) / bytes) - 400);
/** What the model gets instead of a part. */
export const ENOUGH = 'Not read: the limit for reading in one answer is reached. Do not call a tool again now. Answer with what you have read, and say plainly which parts of which files you have not read. The user can let you go on in the next message.';
