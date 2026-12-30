// R-B6 provider reconciliation (pilot: a daily script, policy 2026-12-15). Per provider key and period: what we
// charged users for requests on that key vs what the provider billed IDYL for it. Provider billed more than we
// charged → alert and review (a loss), and the routes on that key get their R-B4 (c) tail raised.
// Routes in raise_tail_routes go to ledger.raiseTail(route_id) (admin op), which applies the raise.
// `losses` (the ledger's own list): what requests with pictures lost is known and booked already (R-V6). It explains that much of
// a gap, so it neither alerts again nor raises the tail, which is for text.
// Inputs are content-free: RequestRecords (amount, provider, provider_key_id, route_id, finished_at) and the
// provider's billing export reduced to { provider, provider_key_id, billed_usd_micro }.
import { billsFor } from './bills.js';
import { LedgerError } from './errors.js';

export function reconcile(records, bills, { from, to, losses = [] }) {
  // bin/bills.js output { from, to, bills } is checked against the run's period; a bare array is the older form.
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new LedgerError('bad_bill', 'reconcile period: from < to, in ms');
  if (!Array.isArray(bills)) bills = billsFor(bills, from, to);
  for (const b of bills) {
    // a malformed row (missing, negative or non-integer amount) would sum to NaN or cancel out and hide a loss
    if (!b || typeof b.provider !== 'string' || !b.provider || (b.provider_key_id != null && typeof b.provider_key_id !== 'string') || !Number.isSafeInteger(b.billed_usd_micro) || b.billed_usd_micro < 0) {
      throw new LedgerError('bad_bill', `malformed bill row ${JSON.stringify(b)}`);
    }
  }
  const lost = new Map(losses.filter((x) => x.sight).map((x) => [x.request_id, x.amount]));
  const explained = new Map();
  // Only a measured sponsorship explains a bill. A hold retained after a lost response
  // or restart cannot hide other unexplained provider charges (R-FC4).
  const sponsored = new Map();
  const ours = new Map();
  const routes = new Map();
  let pending = 0;
  for (const r of records) {
    if (!r.provider || r.finished_at < from || r.finished_at >= to) continue;
    if (r.refund_rule === 'pending') {
      pending++; // R-B4 (b) still waiting: its final charge is not known, so it is left out and counted
      continue;
    }
    const k = `${r.provider}\n${r.provider_key_id ?? ''}`;
    ours.set(k, (ours.get(k) ?? 0) + r.amount);
    if (Number.isSafeInteger(r.sponsored) && r.sponsored > 0) sponsored.set(k, (sponsored.get(k) ?? 0) + r.sponsored);
    if (lost.has(r.request_id)) explained.set(k, (explained.get(k) ?? 0) + lost.get(r.request_id));
    if (r.route_id) (routes.get(k) ?? routes.set(k, new Set()).get(k)).add(r.route_id);
  }
  const rows = [];
  const keys = new Set([...ours.keys(), ...bills.map((b) => `${b.provider}\n${b.provider_key_id ?? ''}`)]);
  for (const k of keys) {
    const [provider, provider_key_id] = k.split('\n');
    const mine = bills.filter((b) => `${b.provider}\n${b.provider_key_id ?? ''}` === k);
    const billed = mine.reduce((s, b) => s + b.billed_usd_micro, 0);
    const charged = ours.get(k) ?? 0;
    const trial = sponsored.get(k) ?? 0;
    const gap = billed - charged - trial;
    const sight = explained.get(k) ?? 0;
    const open = gap > sight;
    const row = { provider, provider_key_id: provider_key_id || null, charged_usd_micro: charged, billed_usd_micro: billed, ...(trial > 0 ? { sponsored_usd_micro: trial } : {}), loss_usd_micro: Math.max(0, gap), ...(sight > 0 ? { sight_loss_usd_micro: sight } : {}), alert: gap > 0 && open, raise_tail_routes: gap > 0 && open ? [...(routes.get(k) ?? [])].sort() : [] };
    // A key we charged on with no bill row at all is not "billed 0": the provider's bill is unknown → review.
    // No tail raise (no loss is known).
    if (!mine.length && charged + trial > 0) Object.assign(row, { alert: true, reason: 'no_bill' });
    rows.push(row);
  }
  rows.sort((a, b) => (a.provider + a.provider_key_id).localeCompare(b.provider + b.provider_key_id));
  return { from, to, rows, alerts: rows.filter((r) => r.alert).length, pending_recoveries: pending };
}
