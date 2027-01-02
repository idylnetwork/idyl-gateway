// Exact totals of what each account was charged, kept in the anchored state beside the balances and changed in the
// same mutation as the balance (ledger.js), so a restart, a restore or a rollback moves both together:
//   usage_totals = { n, done, accounts: { id: { requests, charged, days: { 'YYYY-MM-DD': [requests, charged] }, gap_until? } } }
// n: the version this code wrote them in; done: old records are counted too. Days are UTC, by the time a request
// finished; only the newest KEEP_DAYS are kept. A request counts while its charge is above 0.
// gap_until: the older records did not add up to what the balance lost (some are gone). Then the number of requests in
// all stays unknown, and the days are right from that time on.
// Nothing here throws, and old records are counted in short steps after the start: a count never stops a charge or a start. The proof is chargedOf: what was credited, less
// what was taken back, less the balance and what is held, is what was charged.
import { dayOf } from './archive.js';
import { isOpen } from './orders.js';

export const USAGE_DAYS = 7;
const KEEP_DAYS = USAGE_DAYS + 1; // one more than shown, for a clock that is set back a little
const DAY_MS = 24 * 3600 * 1000;
export const NO_CHARGES = Object.freeze({ requests: 0, charged: 0, days: Object.freeze({}) });

const object = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
export const wellFormed = (t) => object(t) && Number.isSafeInteger(t.n) && typeof t.done === 'boolean' && object(t.accounts);

function add(totals, account_id, day, requests, charged) {
  const a = (totals.accounts[account_id] ??= { requests: 0, charged: 0, days: {} });
  a.requests += requests;
  a.charged += charged;
  if (!a.days[day] && requests <= 0) return; // a refund on a day that is no longer kept
  const d = (a.days[day] ??= [0, 0]);
  d[0] += requests;
  d[1] += charged;
  const days = Object.keys(a.days);
  if (days.length > KEEP_DAYS) for (const old of days.sort().slice(0, -KEEP_DAYS)) delete a.days[old];
}

/** The record's charge was `was` (0: it is new) and is now rec.amount. */
export function countCharge(totals, rec, was) {
  if (rec.amount === was || !Number.isSafeInteger(rec.amount) || !Number.isSafeInteger(rec.finished_at) || typeof rec.account_id !== 'string') return;
  add(totals, rec.account_id, dayOf(rec.finished_at), (rec.amount > 0) - (was > 0), rec.amount - was);
}

/** Adds `b`, what the archive holds of one account (undefined: nothing). */
export function addTotals(totals, id, b) {
  if (!b) return;
  const a = (totals.accounts[id] ??= { requests: 0, charged: 0, days: {} });
  a.requests += b.requests;
  a.charged += b.charged;
  for (const [day, [requests, charged]] of Object.entries(b.days)) {
    const d = (a.days[day] ??= [0, 0]);
    d[0] += requests;
    d[1] += charged;
  }
  for (const old of Object.keys(a.days).sort().slice(0, -KEEP_DAYS)) delete a.days[old];
}

/** What running requests and orders hold: account_id → sum, of all or of one account. */
export function heldOf(s, only = null) {
  const out = new Map();
  for (const id in s.reservations) {
    const r = s.reservations[id];
    if (only === null || r.account_id === only) out.set(r.account_id, (out.get(r.account_id) ?? 0) + r.max_cost);
  }
  for (const id in s.orders) {
    const o = s.orders[id];
    if (isOpen(o) && (only === null || o.account_id === only)) out.set(o.account_id, (out.get(o.account_id) ?? 0) + o.held);
  }
  return out;
}

/** What requests took from the account's balance in all, by the money alone. `events`: the ids of its payment events (one that `s` does not have yet is left out). */
export function chargedOf(s, account_id, events = [], held = 0) {
  let n = -s.accounts[account_id].balance_usd_micro - held;
  for (const id of events) {
    const e = s.payment_events[id];
    if (e) n += e.amount - (e.taken_back ?? []).reduce((t, x) => t + x.amount, 0);
  }
  return n;
}

/** After counting old records: do they add up to `charged`? If not, the count says from when on it is right. */
export function proveTotals(totals, account_id, charged, now) {
  const a = totals.accounts[account_id];
  if ((a?.charged ?? 0) === charged) return;
  totals.accounts[account_id] = { requests: a?.requests ?? 0, charged, days: a?.days ?? {}, gap_until: now };
}

/** The last USAGE_DAYS days, today included; null when they are not all known. */
export function recentOf(a, now) {
  const since = Date.parse(dayOf(now)) - (USAGE_DAYS - 1) * DAY_MS;
  if (a.gap_until !== undefined && a.gap_until >= since) return null;
  const out = { days: USAGE_DAYS, since, requests: 0, charged: 0 };
  const first = dayOf(since);
  for (const [day, [requests, charged]] of Object.entries(a.days)) if (day >= first) { out.requests += requests; out.charged += charged; }
  return out;
}
