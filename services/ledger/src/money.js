// Prices are integer micro-USD per 1M tokens; amounts integer micro-USD. Costs round up, so rounding never
// charges less than the price × usage (R-B0).
import { PER_MILLION, INPUT_MARGIN_PERMILLE, IMPLAUSIBLE_INPUT_FACTOR } from './constants.js';

export const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
export const isAmount = (n) => Number.isSafeInteger(n) && n > 0;

/** The cached part of a usage's input: a whole number from 0 to input_tokens; anything else is 0. */
export const cachedOf = (u) => (isCount(u?.cached_input_tokens) && u.cached_input_tokens <= u.input_tokens ? u.cached_input_tokens : 0);

/** An offering's price for cached input: its own when it is a whole number from 0 to price_in, else price_in. */
export const cachedPriceOf = ({ price_in, price_cached }) => (isCount(price_cached) && price_cached <= price_in ? price_cached : price_in);

/**
 * ceil((uncached in × price_in + cached in × price_cached + out × price_out) / 1M), exact (BigInt, any size). Never
 * above the same tokens with no cached part.
 */
export function exactCost(prices, input_tokens, output_tokens, cached_tokens = 0) {
  const { price_in, price_out } = prices;
  const total = BigInt(input_tokens - cached_tokens) * BigInt(price_in) + BigInt(cached_tokens) * BigInt(cachedPriceOf(prices)) + BigInt(output_tokens) * BigInt(price_out);
  return (total + PER_MILLION - 1n) / PER_MILLION;
}

/** exactCost as a number; a RangeError past the safe range. */
export function costOf(prices, input_tokens, output_tokens, cached_tokens = 0) {
  const c = exactCost(prices, input_tokens, output_tokens, cached_tokens);
  if (c > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('cost out of range');
  return Number(c);
}

/** R-B1: ceil(our input count × margin) for input, plus max_tokens of output. */
export function inputBound(input_tokens, margin_permille = INPUT_MARGIN_PERMILLE) {
  return Number((BigInt(input_tokens) * BigInt(margin_permille) + 999n) / 1000n);
}

/** The hold: every input token at the full input price, since what is cached is known only afterwards. */
export function maxCost(prices, input_tokens, max_tokens, margin_permille) {
  return costOf(prices, inputBound(input_tokens, margin_permille), max_tokens);
}

/** The most output tokens `room` (micro-USD) can hold beside this input: maxCost of them is at most `room`. 0: none. */
export function outputHeldBy(room, prices, input_tokens, margin_permille) {
  const left = BigInt(Math.max(0, room)) * PER_MILLION - BigInt(inputBound(input_tokens, margin_permille)) * BigInt(prices.price_in);
  if (left < 0n) return 0;
  const n = prices.price_out > 0 ? left / BigInt(prices.price_out) : BigInt(Number.MAX_SAFE_INTEGER);
  return n > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(n);
}

/**
 * R-B3: how long an answer may be with `room` micro-USD free: `wanted`, or less where the money ends.
 * A number the client named is kept while the money holds it. An answer that is to be as long as possible (`shared`), and a named
 * number the money does not hold, leaves something for the requests beside it (sub-agents, another chat; `others` can still come):
 *   - it takes half of what is free at most, and leaves each of the others an answer like this one of `usual` tokens, the length
 *     gateways before v0.24 asked for: so what could run side by side then still can;
 *   - where that would make it shorter than `usual`, it takes `usual` if the others are still left `least`, else half; and all there
 *     is, up to `usual`, where no other request could be held anyway.
 * Never below `least`: where the money does not hold that, the request is refused as before.
 */
export function answerLength(wanted, { room, prices, input_tokens, margin_permille }, { least, usual, shared, others = 0 }) {
  const holds = (money) => outputHeldBy(money, prices, input_tokens, margin_permille);
  const leaving = (tokens) => holds(room - others * costs(tokens));
  if (!shared && wanted <= holds(room)) return wanted;
  const costs = (tokens) => maxCost(prices, input_tokens, tokens, margin_permille);
  const half = Math.floor(holds(room) / 2);
  const alone = room - costs(half) < costs(least);
  return Math.min(wanted, Math.max(Math.min(half, leaving(usual)), Math.min(usual, alone ? holds(room) : Math.max(half, leaving(least))), least));
}

/**
 * R-B2: provider usage is plausible when both counts are non-negative integers, output ≤ max_tokens, and input ≤
 * our own input count × margin × IMPLAUSIBLE_INPUT_FACTOR (logic leaves "implausible" input open: to be decided).
 */
export function plausibleUsage(u, { max_tokens, input_tokens, margin_permille }) {
  if (!u || typeof u !== 'object' || !isCount(u.input_tokens) || !isCount(u.output_tokens) || u.output_tokens > max_tokens) return false;
  return u.input_tokens <= inputBound(input_tokens, margin_permille) * IMPLAUSIBLE_INPUT_FACTOR;
}
