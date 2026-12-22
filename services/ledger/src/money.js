// Prices are integer micro-USD per 1M tokens; amounts integer micro-USD. Costs round up, so rounding never
// charges less than the price × usage (R-B0).
import { PER_MILLION, INPUT_MARGIN_PERMILLE, IMPLAUSIBLE_INPUT_FACTOR } from './constants.js';

export const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
export const isAmount = (n) => Number.isSafeInteger(n) && n > 0;

/** ceil((in × price_in + out × price_out) / 1M), exact (BigInt). */
export function costOf({ price_in, price_out }, input_tokens, output_tokens) {
  const total = BigInt(input_tokens) * BigInt(price_in) + BigInt(output_tokens) * BigInt(price_out);
  const c = (total + PER_MILLION - 1n) / PER_MILLION;
  if (c > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('cost out of range');
  return Number(c);
}

/** R-B1: ceil(our input count × margin) for input, plus max_tokens of output. */
export function inputBound(input_tokens, margin_permille = INPUT_MARGIN_PERMILLE) {
  return Number((BigInt(input_tokens) * BigInt(margin_permille) + 999n) / 1000n);
}

export function maxCost(prices, input_tokens, max_tokens, margin_permille) {
  return costOf(prices, inputBound(input_tokens, margin_permille), max_tokens);
}

/**
 * R-B2: provider usage is plausible when both counts are non-negative integers, output ≤ max_tokens, and input ≤
 * our own input count × margin × IMPLAUSIBLE_INPUT_FACTOR (logic leaves "implausible" input open: to be decided).
 */
export function plausibleUsage(u, { max_tokens, input_tokens, margin_permille }) {
  if (!u || typeof u !== 'object' || !isCount(u.input_tokens) || !isCount(u.output_tokens) || u.output_tokens > max_tokens) return false;
  return u.input_tokens <= inputBound(input_tokens, margin_permille) * IMPLAUSIBLE_INPUT_FACTOR;
}
