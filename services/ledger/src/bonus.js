// The bonus on a top-up in IDYL's own token (R-B8): whole micro-USD, rounded down. A bonus is a payment event of its own beside the one it belongs
// to; `bonus` on it holds the terms it was given by: { bps, promo_bps, promo_paid }, of which promo_paid is how much of the payment had the promo's rate.

export const BONUS = 'bonus:'; // + the id of the event it came with
const BPS_MAX = 5_000; // a bonus is never near its payment, whoever calls (the measured config's own limits are lower)

const int = (v, min) => Number.isSafeInteger(v) && v >= min;
const bps = (v) => int(v, 0) && v <= BPS_MAX;
const only = (o, ...keys) => o !== null && typeof o === 'object' && Object.keys(o).every((k) => keys.includes(k));

/** `until` null: no end; `total_usd_micro` null: no sum for all accounts together. */
export const bonusRuleOk = (r) => only(r, 'bps', 'promo') && bps(r.bps) && (r.promo === null
  || (only(r.promo, 'bps', 'per_account_usd_micro', 'until', 'total_usd_micro') && bps(r.promo.bps) && int(r.promo.per_account_usd_micro, 1) && (r.promo.until === null || int(r.promo.until, 1)) && (r.promo.total_usd_micro === null || int(r.promo.total_usd_micro, 1))));

const part = (amount, rate) => Number((BigInt(amount) * BigInt(rate)) / 10_000n);
/** What `paid` micro-USD earn on these terms. */
export function bonusOn(terms, paid) {
  const promo = Math.min(paid, terms.promo_paid);
  return part(promo, terms.promo_bps) + part(paid - promo, terms.bps);
}
/** What is left of an event after what was taken back; 0 for none. */
export const netOf = (e) => (e ? e.amount - (e.taken_back ?? []).reduce((n, x) => n + x.amount, 0) : 0);

/** How much the account paid at a promo's rate, less what was taken back. `events`: its own [id, event]. */
export const promoPaid = (s, events) => events.reduce((n, [id, e]) => (e.bonus ? n + Math.min(e.bonus.promo_paid, netOf(s.payment_events[id.slice(BONUS.length)])) : n), 0);

/** What the promo still has: { own: for this account, all: for all accounts together (Infinity without such a sum) }, in micro-USD of payments. */
export function promoLeft(s, events, p) {
  let all = Infinity;
  if (p.total_usd_micro !== null) {
    let given = 0; // of all accounts: what the promo's rate gave
    for (const [id, e] of Object.entries(s.payment_events)) if (e.bonus) given += part(Math.min(e.bonus.promo_paid, netOf(s.payment_events[id.slice(BONUS.length)])), e.bonus.promo_bps);
    all = p.bps === 0 ? 0 : Math.floor((Math.max(0, p.total_usd_micro - given) * 10_000) / p.bps);
  }
  return { own: Math.max(0, p.per_account_usd_micro - promoPaid(s, events)), all };
}

/** The terms of a payment of `amount` now: the ordinary rate, and the promo's for as much of it as the account has left. */
export function bonusTerms(s, events, rule, amount, now) {
  const p = rule.promo;
  const none = { bps: rule.bps, promo_bps: 0, promo_paid: 0 };
  if (!p || p.bps === 0 || (p.until !== null && now >= p.until)) return none;
  const { own, all } = promoLeft(s, events, p);
  const left = Math.min(amount, own, all);
  return left > 0 ? { bps: rule.bps, promo_bps: p.bps, promo_paid: left } : none;
}
