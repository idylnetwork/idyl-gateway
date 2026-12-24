// The measured limits of crypto top-ups, as one pure rule: what may be credited now, to whom first, and when the rest
// will be. topup.js credits by it and tells people the time from it, so both always agree.
//
// Three limits over the last 24 hours, not a calendar day (which would allow twice the limit around midnight): one
// deposit, one account, all accounts. Each may be Infinity (the config's "none"): then a deposit is credited whole, at once.
// With a number, a deposit above what is free now is credited in parts.
//
// IDYL's own token has two more, `limits.token`: one account and all accounts, for payments in it (`token` on them). It counts towards the others as
// every coin does. When there is no room for it, payments in other coins go past it.
//
// Accounts take turns: next is the one that was given least in these 24 hours, among equals the one whose deposit came first;
// each account's own deposits go in order of arrival. So nobody's many or large deposits hold up somebody else's.
//
// Every credit is an entry the ledger keeps for ever. Money bounds how many larger ones there can be. Small ones have a count of their
// own, for one account and for all, and above it only small ones wait. Small is a credit whose own amount is below the stated minimum, whatever
// its deposit was or became: a large deposit in parts leaves no small rest.

export const DAY = 24 * 3_600_000;

/** The least of `list` by `before`, taken out in O(log n). */
function heap(list, before) {
  const h = [];
  const swap = (i, j) => { [h[i], h[j]] = [h[j], h[i]]; };
  const push = (x) => {
    h.push(x);
    for (let i = h.length - 1; i > 0;) {
      const up = (i - 1) >> 1;
      if (!before(h[i], h[up])) break;
      swap(i, up);
      i = up;
    }
  };
  const pop = () => {
    swap(0, h.length - 1);
    const x = h.pop();
    for (let i = 0; ;) {
      let least = i;
      for (const c of [2 * i + 1, 2 * i + 2]) if (c < h.length && before(h[c], h[least])) least = c;
      if (least === i) return x;
      swap(i, least);
      i = least;
    }
  };
  for (const x of list) push(x);
  return { push, pop, get size() { return h.length; } };
}

/**
 * @param {object[]} queue   in order of arrival: { id, account, identity, amount, done, token? } (micro-USD; done = credited so far)
 * @param {object[]} recent  what the ledger applied: { account_id, identity, amount, applied_at, token? }; older ones are ignored
 * @returns {{ id, offset, amount }[]}  what to credit now; never more than the limits leave
 */
export function creditsNow(queue, recent, at, limits) {
  const since = at - DAY;
  let all = 0;
  let small = 0;
  let tokens = 0;
  let noTokens = false; // a payment in it waits for room of all accounts: the ones behind it do too, or small ones would keep it waiting for ever
  const tokensOf = new Map();
  const ofAccount = new Map();
  const smallOf = new Map();
  const { min_usd_micro: min = 0, small_credits_day: most = Infinity, account_small_credits_day: mostOf = Infinity } = limits;
  const ofDeposit = new Map();
  const of = (m, k) => m.get(k) ?? 0;
  const add = (m, k, n) => m.set(k, of(m, k) + n);
  const count = (account, identity, amount, token) => {
    all += amount;
    if (token) {
      tokens += amount;
      add(tokensOf, account, amount);
    }
    add(ofAccount, account, amount);
    add(ofDeposit, identity, amount);
    if (amount < min) {
      small++;
      add(smallOf, account, 1);
    }
  };
  for (const e of recent) if (e.applied_at >= since) count(e.account_id, e.identity, e.amount, e.token);
  // a window frees up in crumbs: a part is a tenth of the largest one at least, or the whole rest
  const usual = Math.max(1, min, Math.floor(limits.single_usd_micro / 10));
  const leastToken = Math.min(usual, Math.max(1, min)); // the page offers what is left from the minimum on: a payment worth a few cents more by now does not wait a day for them
  const lines = new Map(); // account → its deposits, and where it is in them
  queue.forEach((q, place) => {
    if (q.amount - q.done <= 0) return;
    if (!lines.has(q.account)) lines.set(q.account, { account: q.account, next: 0, list: [] });
    lines.get(q.account).list.push({ q, place });
  });
  const turns = heap(lines.values(), (a, b) => of(ofAccount, a.account) - of(ofAccount, b.account) < 0 || (of(ofAccount, a.account) === of(ofAccount, b.account) && a.list[a.next].place < b.list[b.next].place));
  const out = [];
  while (turns.size) {
    const line = turns.pop();
    const { q } = line.list[line.next];
    const left = q.amount - q.done;
    const least = q.token ? leastToken : usual;
    const need = Math.min(left, least);
    const ownToken = q.token ? (limits.token?.account_day_usd_micro ?? 0) - of(tokensOf, q.account) : Infinity;
    const allToken = q.token ? (limits.token?.total_day_usd_micro ?? 0) - tokens : Infinity;
    if (ownToken >= need && allToken < need) noTokens = true;
    const own = limits.single_usd_micro - of(ofDeposit, q.identity);
    const account = limits.account_day_usd_micro - of(ofAccount, q.account);
    if (own >= need && ownToken >= need && !(q.token && noTokens) && !(left < min && (small >= most || of(smallOf, q.account) >= mostOf))) { // else only this deposit waits
      if (account < need) continue; // and the later ones of this account behind it
      const total = limits.total_day_usd_micro - all;
      if (total < need) break; // whoever is next waits for it, and everyone behind too, or small ones would keep it waiting for ever
      let amount = Math.min(left, own, account, total, ownToken, allToken);
      if (left - amount > 0 && left - amount < min && left - min >= least) amount = left - min;
      out.push({ id: q.id, offset: q.done, amount });
      count(q.account, q.identity, amount, q.token);
    }
    line.next++;
    if (line.next < line.list.length) turns.push(line);
  }
  return out;
}

/** → Map id → when its last part is credited, if nothing else happens. One missing: too far off to say. */
export function creditTimes(queue, recent, at, limits, steps = 400) {
  const open = queue.map((q) => ({ ...q }));
  const byId = new Map(open.map((q) => [q.id, q]));
  let window = recent.filter((e) => e.applied_at >= at - DAY);
  const done = new Map();
  for (let i = 0; i < steps && done.size < byId.size; i++) {
    for (const p of creditsNow(open, window, at, limits)) {
      const q = byId.get(p.id);
      q.done += p.amount;
      window.push({ account_id: q.account, identity: q.identity, amount: p.amount, applied_at: at, token: q.token });
      if (q.done >= q.amount) done.set(q.id, at);
    }
    if (!window.length) break;
    at = Math.max(at, window.reduce((m, e) => Math.min(m, e.applied_at), Infinity) + DAY + 1); // the next credit leaves the window
    window = window.filter((e) => e.applied_at >= at - DAY);
  }
  return done;
}
