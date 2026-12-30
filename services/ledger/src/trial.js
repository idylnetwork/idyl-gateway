// R-FC2–4. A trial is never a payment or a balance. Its two counters include the
// single open reservation, so a restart cannot expose an unfinished call's room.
// The gateway supplies prices only for eligible text models on the chosen route.
import { isAmount, isCount, maxCost, outputHeldBy, exactCost, cachedOf, inputBound } from './money.js';
import { LedgerError } from './errors.js';

const CALLS = 20;
const BUDGET = 30_000; // micro-USD per account
const MIN_OUTPUT = 256;
const MAX_OUTPUT = 2_048;
const MAX_OUTPUT_CHEAP = 4_096; // where that holds at most a third of BUDGET: thinking counts too, and 2,048 can end before the first word
// R-FC2 (2026-12-30): new accounts have the allowance since the first gateway with it started, 41 s after this. No gateway ran at this moment.
const OFFERED_SINCE = Date.UTC(2026, 11, 30, 7, 53);
const supplierRates = new WeakMap(); // working reservation only. Never in a snapshot, history, or settlement.

/** Lower bound supplied by the gateway for the cheapest eligible input, with any route overhead included. */
export const trialMinimum = (prices, input, margin) => maxCost(trialPrice(prices), input, MIN_OUTPUT, margin);

/**
 * What an account has used of its allowance, or undefined: it has none. A new account gets it written when it is made. One from before the
 * offer has it too: its first call writes it (holdTrial), and from then on only what is written counts, for an older release as well.
 * Asked only for accounts that never had a credit (the ledger's payment events, which are kept for ever).
 */
export function trialOf(acct) {
  if (acct.trial) return acct.trial;
  return acct.created_at < OFFERED_SINCE && acct.status === 'active' && acct.balance_usd_micro === 0 ? { used: 0, spent: 0 } : undefined;
}

export function trialView(state, acct, floor = 1) {
  const t = trialOf(acct);
  if (!t) return undefined;
  // Accounts with a payment are excluded from the public view by Ledger.account.
  if (t.closed) return { state: 'ended', remaining: 0 };
  const remaining = Math.max(0, CALLS - t.used);
  if (Object.values(state.reservations).some((r) => r.account_id === acct.id && r.trial_hold)) return { state: 'busy', remaining };
  if (!remaining || BUDGET - t.spent < Math.max(1, floor)) return { state: 'ended', remaining: 0 };
  return { state: 'active', remaining };
}

export function trialPrice(p) {
  if (!isAmount(p?.price_in) || !isAmount(p.price_out) || (p.price_cached !== undefined && (!isCount(p.price_cached) || p.price_cached > p.price_in))) {
    throw new LedgerError('bad_request', 'trial prices');
  }
  return { price_in: p.price_in, price_out: p.price_out, price_cached: p.price_cached ?? p.price_in };
}

/** Called inside reserve's mutation, with no changes until all admission checks pass. */
export function fitTrial(s, acct, prices, input, wanted, margin) {
  const view = trialView(s, acct);
  if (view?.state === 'busy') throw new LedgerError('rate_limited');
  if (view?.state !== 'active' || acct.balance_usd_micro !== 0) return null;
  const room = BUDGET - trialOf(acct).spent;
  const most = Math.max(MAX_OUTPUT, Math.min(MAX_OUTPUT_CHEAP, outputHeldBy(BUDGET / 3, prices, input, margin)));
  const tokens = Math.min(wanted, most, outputHeldBy(room, prices, input, margin));
  if (tokens < MIN_OUTPUT) return null;
  return { tokens, hold: maxCost(prices, input, tokens, margin) };
}

export function holdTrial(acct, res, prices, fit) {
  acct.trial = trialOf(acct);
  acct.trial.used++;
  acct.trial.spent += fit.hold;
  res.trial_hold = fit.hold;
  supplierRates.set(res, prices);
}

/**
 * A known unsent call returns both holds. Once sent, keep the slot and settle at
 * the supplier's count, including reasoning. An estimate, a synthetic zero on a
 * disconnect, or a crash with no trusted count keeps the full reservation.
 * Only a measured cost may explain an actual provider bill at reconciliation.
 * `unbilled`: the provider refused the call before a word and says itself that it bills nothing (R-P7). The slot stays used.
 */
export function finishTrial(acct, res, forwarded, usage, alert, { outcome, proof, trialLowerBound, unbilled = false, estimate, journalOut } = {}) {
  const t = acct.trial;
  const held = res.trial_hold;
  if (!forwarded) {
    t.spent -= held;
    t.used--;
    return 0;
  }
  const breach = () => {
    t.closed = true;
    alert({ type: 'provider_billed_beyond_reservation', offering_id: res.offering_id });
    return 0;
  };
  // Check hard limits before discarding implausible usage, even if the stream later failed.
  // An interim count can prove an overrun, never a saving.
  for (const count of [usage, trialLowerBound]) {
    if ((isCount(count?.input_tokens) && count.input_tokens > inputBound(res.input_tokens, res.margin_permille)) ||
        (isCount(count?.output_tokens) && count.output_tokens > res.max_tokens)) return breach();
  }
  if (unbilled && outcome === 'refused' && usage?.input_tokens === 0 && usage.output_tokens === 0 && !(estimate?.output_tokens > 0) && !(journalOut > 0)) {
    t.spent -= held;
    return 0;
  }
  // A cut can carry an earlier chunk's usage, even if the supplier kept writing.
  // Open routes have no proof by design. A completed open answer still has a final count.
  if (outcome !== 'settled' || !['valid', 'channel_only', 'none'].includes(proof)) return 0;
  const prices = supplierRates.get(res);
  if (!prices || !isAmount(usage?.input_tokens) || !isCount(usage.output_tokens)) return 0;
  if (usage.output_tokens === 0 && (estimate?.output_tokens > 0 || journalOut > 0)) return 0;
  const actual = exactCost(prices, usage.input_tokens, usage.output_tokens, cachedOf(usage));
  if (actual > BigInt(held)) return breach();
  t.spent -= held - Number(actual);
  return Number(actual);
}
