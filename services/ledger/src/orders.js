// Orders at a service outside whose work runs for minutes (ST15; the model is model/orders.mjs). What they do to the state; the steps, their order on
// the disk and with the anchor are in ledger.js. state.orders: request_id → {
//   request_id, account_id, offering_id, held, at,       held: taken from the balance, the price the person saw
//   state,        'held' | 'sent' (written down before anything goes out) | 'doubt' (sent, and nobody has its number) | 'running' (numbered);
//                 then 'paid' (the file was here) | 'billed' (the bill came first) | 'free', only while a late bill is asked about (rows 15, 21); any
//                 other that ends free leaves at once. Its row in `records` stays.
//   print?,       fingerprint of the request, until the end: to tell a changed repeat
//   sent_at?, route_id?, provider?, number?,             number: the service's own, in the clear for a lawful question and to fetch the file
//   doubted?,     it came into doubt once; one that is repeated with its key may do so again, and counts once
//   with?,        the machine that holds or sends it, after that one's last version (handover.js)
//   ended_at?, charge?, cost?, file?, lost?              charge: what the person pays now; cost: the last one the service named; file: it has been here;
//                                                        lost: what of its bills stands in `losses`
// }
// An order that is asked about after its end stays here until the gateway has done so for the last time (`last`), and its row in `records` with it: what
// the service pays back goes back to the person, and what it bills after a free end is ours. Beside it: orders_doubted: [ms], the orders of the last 24 hours that came into doubt; orders_paused_at?: ms, no new one since.
import { netOf } from './bonus.js';
import { ORDER_DOUBTS, ORDER_DOUBTS_MS, ORDER_KEPT_MS } from './constants.js';

const OPEN = new Set(['held', 'sent', 'doubt', 'running']);
/** It holds money: it has not ended. */
export const isOpen = (o) => OPEN.has(o.state);
/** The machine that has it is not done with it. */
export const isInHand = (o) => o.state === 'held' || o.state === 'sent';
/** `since`: this machine's start. A release without orders may have served for weeks, and then the last question is still to come. */
export const isStale = (o, since, now) => !isOpen(o) && now >= Math.max(o.ended_at, since) + ORDER_KEPT_MS;
/** The event of a grant by which a release without orders ends one (row 19): what is to go back of what was held. */
export const GIFT = 'gift:order-';
/** The events that carry what came back for an order whose row was put away: BACK + its id + `-1` and so on. */
export const BACK = 'paid:back-';
const backId = (id, n) => `${BACK}${id}-${n}`;
export function backOf(s, id) {
  let sum = 0;
  for (let n = 1; s.payment_events[backId(id, n)]; n++) sum += s.payment_events[backId(id, n)].amount;
  return sum;
}

/** What one like this costs us as a rule, in the proportion of our price to our usual cost: our loss where nobody can name a bill. Unknown: what was held. */
export const usualOf = (o, offering) => (offering?.usual > 0 && offering.price_out > 0 ? Math.round((o.held * offering.usual) / offering.price_out) : o.held);

/** ST15l: an order came into doubt. → true when it is one too many: from now on no new one is taken. */
export function doubted(s, o, now) {
  if (o.doubted) return false;
  o.doubted = true;
  s.orders_doubted = [...(s.orders_doubted ?? []).filter((at) => at > now - ORDER_DOUBTS_MS), now];
  if (s.orders_doubted.length < ORDER_DOUBTS || s.orders_paused_at !== undefined) return false;
  s.orders_paused_at = now;
  return true;
}

/**
 * Ends an order: charged once, never more than was held. → { rec, loss }, the row for `records` and what the bill was beyond the charge.
 * `charge` is what the rule says for this end; `cost` what the service bills (null: unknown), after a free end what it may bill. `follow`: free, and asked
 * about for a day more.
 */
export function endOrder(s, o, { outcome, cost = null, charge = 0, file = false, reason = null, follow = false }, now) {
  const acct = s.accounts[o.account_id];
  const amount = outcome === 'free' ? 0 : Math.min(charge, o.held);
  acct.balance_usd_micro += o.held - amount;
  const rec = {
    request_id: o.request_id, account_id: o.account_id, api_key_id: null, offering_id: o.offering_id, agent_task_id: null,
    route_id: o.route_id ?? null, provider: o.provider ?? null, provider_key_id: null, provider_request_id: o.number ?? null,
    tokens_in: 0, tokens_out: 0, ...(outcome === 'free' ? {} : { studio_jobs: 1 }), usage_source: null,
    amount, paid_quota: 0, paid_balance: amount, balance_after: acct.balance_usd_micro, started_at: o.at, finished_at: now,
    outcome: outcome === 'free' ? 'refused' : 'settled', order: outcome, reason, proof: outcome === 'free' ? null : 'none',
  };
  s.records[o.request_id] = rec;
  const free = outcome === 'free';
  if (free && !follow) delete s.orders[o.request_id];
  else {
    for (const k of ['print', 'with', 'doubted']) delete o[k];
    Object.assign(o, { state: outcome, ended_at: now, charge: amount, cost: free ? null : cost, ...(file ? { file: true } : {}) }); // free: nobody has named one
  }
  const loss = lostMore({ charge: amount }, cost ?? 0);
  if (loss) s.losses.push({ request_id: o.request_id, offering_id: o.offering_id, amount: loss, piece: true, at: now });
  if (loss) o.lost = loss;
  return { rec, loss };
}

/** What a bill takes from us beyond what was written down as our loss before: one that falls and rises again is one loss. */
function lostMore(o, cost) {
  const more = Math.max(0, cost - o.charge - (o.lost ?? 0));
  if (more) o.lost = (o.lost ?? 0) + more;
  return more;
}

/**
 * What the service says about an order after its end (ST15e; after a free one each bill is ours). The cost is compared with the last one written down, never with the charge, so our share
 * never goes back by being asked about; where none was named, the first one counts like a lower one. `charge`: the rule on the new cost, by how the order
 * ended: one that was billed without its file never pays our share. → { rec, was, rose, loss, event } or null when nothing is new. rec: its row, if it is
 * still here; `event`: else, a payment event that carries the credit, for a row that was put away meanwhile (by a release without orders) stays as it is.
 */
export function orderNews(s, o, { cost = null, charge = 0, file = false }, now) {
  const before = o.cost ?? null;
  const other = cost !== null && cost !== before;
  if (!other && !(file && !o.file)) return null;
  if (file) o.file = true;
  const rec = s.records[o.request_id] ?? null;
  const out = { rec, was: o.charge, rose: 0, loss: 0, event: null };
  if (!other) return out;
  o.cost = cost;
  const known = before ?? o.charge; // none was named: the price shown was charged
  if (cost > known) { // nobody is charged for it
    if (o.state !== 'free') out.rose = cost - known;
    out.loss = lostMore(o, cost);
    if (out.loss) s.losses.push({ request_id: o.request_id, offering_id: o.offering_id, amount: out.loss, piece: true, at: now });
    return out;
  }
  const amount = Math.min(o.charge, charge, o.state === 'billed' ? cost : Infinity);
  const back = o.charge - amount;
  if (!back) return out;
  const acct = s.accounts[o.account_id];
  acct.balance_usd_micro += back;
  o.charge = amount;
  if (rec) Object.assign(rec, { amount, paid_balance: amount, balance_after: acct.balance_usd_micro });
  else {
    let n = 1;
    while (s.payment_events[backId(o.request_id, n)]) n++;
    out.event = backId(o.request_id, n);
    s.payment_events[out.event] = { account_id: o.account_id, amount: back, applied_at: now };
  }
  return out;
}

/**
 * Row 19: a grant of a release without orders ended this one by hand. The bill is what was held less the grant; the grant goes back into the order, so
 * the balance stays as it is and nothing is credited twice. Over the whole hold: free, and `usual` is our loss. → how it ends, or null.
 */
export function endOfGift(s, o, now, usual) {
  const e = s.payment_events[GIFT + o.request_id];
  const given = e?.account_id === o.account_id ? Math.min(netOf(e), o.held) : 0;
  if (given <= 0) return null;
  s.accounts[o.account_id].balance_usd_micro -= given;
  (e.taken_back ??= []).push({ amount: given, at: now, by: 'order' });
  const cost = o.held - given;
  return cost > 0 ? { outcome: 'billed', cost, charge: cost, reason: 'by_hand' } : { outcome: 'free', cost: usual, reason: 'by_hand' };
}
