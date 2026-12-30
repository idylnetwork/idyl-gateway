// Requirement labels in comments (R-B8, I14, I15, G5, ...) are explained in GLOSSARY.md at the repository root.
// Crypto top-ups (R-B8). The gateway pulls the payment service's events and gives each on-chain transfer its balance once,
// through the ledger's grant; it shows a signed-in person their addresses and deposits.
//
// Two books, and money moves only by the difference between them:
//   - what is due for a transfer: the service's stream, read from its first event after every start (books.js);
//   - what it was given: the ledger's own entries for it, less what was taken back.
// The difference is taken anew before every step. Nothing about money is kept in a file beside the ledger, so a crash at any
// point, a lost file, or a ledger restored from an older copy can neither lose nor double anything: what is missing is given,
// what is there is not given again. And nothing moves, in either direction, before one whole reading of the stream has ended
// and the newest event is known; a payment and its correction that are read together never move money at all.
//
// The payment service is treated as possibly hacked. It can say what it likes about deposits; what that can do here:
//   - a credit is given only when the event is well formed, names an account and a token of the measured config, its value
//     agrees with its amount and price, a stablecoin is not above 1 USD, and the address is the one this account was
//     given. What does not agree is not credited; it is checked again by itself.
//   - credits are given within the measured limits (limits.js): one deposit, one account and all accounts in 24 h, each a
//     sum or "none", small ones also by number; accounts take turns. Above a sum the rest follows in parts, by itself.
//   - a large payment, much in an hour or a day, or other sums at the service than its events have: a person is told at
//     once (alarms). That holds nothing up.
//   - dust (less than the measured dust_usd_micro) is not accepted, so entries of the ledger cost real money.
//   - an address is shown only with a proof under the owner's pinned key, and only the first one an account was given.
//   - "credited" and the amount shown to a person come from the ledger (I15), never from the service.
//   - it can have a credit taken back only if that credit was given before its payment was final (the ledger wrote that down
//     when it applied it, and nothing the service says later can set it), the service says itself that it was not, was asked back within 7 days, and within the
//     a total of its own in 24 h.
//   - before a payment is final it is credited only within the measured before_final (laneOf): so much of one account on all networks
//     together, so much on one network. Counted from the ledger's own entries: what it gave as not final and did not mark final since,
//     and what was taken back in the last 24 h, so money that was spent and taken back does not make room for the next. That is also why
//     a day's take-backs never come to more than these sums. What the service calls final is no longer in there: for that word it is believed, as for the payment itself.
//
// Nobody approves anything in ordinary operation. What is still open has a reason:
//   limit            in the queue
//   final            the payment is not final yet, and may not be credited before (config final_only, before_final)
//   settle           is being taken back                RECHECKED       looked at again by itself
//   INCIDENTS        no money moves: the service contradicts itself, a person should look
// IDYL's own token (own-token.js) is a coin like the others, named later by the operator, with two limits of its own (limits.js) and a bonus the ledger
// writes with each credit. While it is switched off, what arrives in it waits (nothing is lost) and what was credited in it is taken back as usual.
//
// An operator can close one (`state.dismissed`); that, the addresses, and nothing else is kept beside the ledger.
//
// A ledger entry's id is `cps:<event id>:<transfer>:<n>-<digest>-<amount>-<rate>`: the credit's event, a hash of the on-chain transfer,
// which one of its entries this is, a hash of what payment the event names, and the value it was first credited by (micro-USD and
// price, base 36), which stands whatever the service says later.
//
// G5: only fixed alert names leave this file through logs and counters: no account, amount, address or event id.

import { ADDRESS_RE, NO_CAP, contractKey, limitsOf } from './config.js';
import { addressProven, leftInList } from './proof.js';
import { TopupError } from './client.js';
import { DAY, creditsNow, creditTimes } from './limits.js';
import { addressKey as groupOf } from '../address.js';
import { wideNetworkOf } from '../login.js';
import { CLOCK_SLACK_MS, createClock } from './clock.js';
import { createBooks } from './books.js';
import { createOwnToken } from './own-token.js';
import { DEPOSIT_ID, DIGITS, KEY, NETWORK, TXID, addressKey, creditOf, identityOf, markOf, plain, str, mostRate, valueRules, worth } from './events.js';

export { addressKey, identityOf };
export const LEDGER_PREFIX = 'cps:';
export const TOPUP = Object.freeze({
  POLL_MS: 15_000,
  READ_ON_MS: 50, // the first reading after a start is not over: go on at once
  NUDGE_MS: 3_000, // a person is looking at a deposit the ledger does not have yet: ask again this soon at most
  PAGE: 100,
  PAGES_PER_TICK: 20,
  NETWORKS_TTL_MS: 30_000,
  NETWORKS_WAIT_MS: 2_500, // Home and Billing ask for the networks first: a service that hangs holds them no longer than this
  RETRY_MS: 10_000, // after a failed call for shared data, no person's request waits for another one this long
  TRANSFER_TTL_MS: 5_000,
  ADDRESS_FRESH_MS: 20_000, // asked again after this: the waiting times change, and the service then looks at the chain more often
  ADDRESS_RECHECK_MS: 3_600_000, // an address confirmed this recently is still shown while the service does not answer
  OPEN_MAX: 20_000, // what waits here at most; one more is left out and found again when there is room
  REPLACED_MAX: 20, // addresses of one account and family that others replaced
  EXPORT_MAX: 20_000, // addresses in one answer of topupAddresses
  LIST_MAX: 1_000, // an operator's list; the totals are of all
  CLOSED_MAX: 10_000, // closed by the operator and still known; above it the ones closed first are forgotten
  TICK_MS: 20_000, // one reading ends after this long and goes on at the next: operator calls and the shutdown wait less
  PEOPLE_CALLS: 16, // calls to the service for people at one time; more wait their turn, in the order they came
  PEOPLE_LINE: 500, // waiting at one time; more are told "unavailable"
  PEOPLE_WAIT_MS: 10_000, // for this long at most (the page waits 25 s for an address)
  DOWN_AFTER: 3, // failed polls in a row
  RECHECK_MS: 60_000, // the first look again; then twice as long each time
  RECHECK_MAX_MS: 3_600_000,
  RECHECKS_PER_TICK: 20,
  STUCK_MS: DAY, // still not consistent after so long: a person should look, the rechecks go on
  TAKE_BACK_MS: 7 * DAY, // a credit older than this is not taken back when that is asked for; the ledger holds to it too
  TAKE_STEPS: 20, // one credit is taken back in so many steps at most; the ledger holds to it too
  NEARLY: 0.8, // this much of the day's small credits given: said
  PEERS_MAX: 20_000, // networks remembered for the day's new addresses
  CREDITS_AT_ONCE: 50, // handed to the ledger together
  SUMS_PER_TICK: 20, // accounts whose sum is compared with the service's in one reading
  SUMS_LOOKS: 3, // differing this many readings in a row, or without an answer so many times (a minute, then two apart): said
  SUMS_UNANSWERED: 3, // so many without an answer end the comparison for this reading: each may take a whole call's time
  SILENT_MAX: 1_000, // accounts without an answer that are remembered across a restart
  TIMES_MAX: 200, // payments waiting in one line: above it nobody is told when his is credited, only that it is
  PRICE_MAX_MS: 10 * 60_000, // a coin's price for the page, older than this: none
  RECENT_MAX: 500, // an operator's list of the last day's credits, largest first
  QUEUE_ALERT: 25, // this many deposits in the queue, or more money than one day's limit: said every few hours
  QUEUE_ALERT_MS: 6 * 3_600_000,
});
/** Looked at again by itself, sooner first and every hour later. */
export const RECHECKED = Object.freeze(['unknown_account', 'usd_mismatch', 'price_out_of_range', 'address_mismatch', 'address_unproven', 'deposit_frozen']);
/** What only a broken or hacked service, or a person working on it, brings about. */
export const INCIDENTS = Object.freeze(['malformed', 'changed_event', 'correction', 'take_back']);
export const HOLD_REASONS = Object.freeze(['limit', 'final', 'settle', ...RECHECKED, ...INCIDENTS]);

const refuse = (code) => Object.assign(new Error(code), { code });
const timeOf = (v) => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isSafeInteger(t) && t >= 0 ? t : null;
};
/** Atomic units as the number a person reads. */
export function decimalOf(atomic, decimals) {
  const s = atomic.padStart(decimals + 1, '0');
  const frac = decimals ? s.slice(-decimals).replace(/0+$/, '') : '';
  return (decimals ? s.slice(0, -decimals) : s) + (frac ? `.${frac}` : '');
}
const parseLedgerId = (event_id) => {
  const [, evt, identity, part, more] = event_id.split(':');
  const m = /^(0|[1-9][0-9]{0,8})-([0-9a-f]{16})-([0-9a-z]{1,11})-([0-9a-z]{1,11})$/.exec(part ?? '');
  const value = m && { amount: parseInt(m[3], 36), rate: String(parseInt(m[4], 36)) };
  const odd = !m || more !== undefined || !Number.isSafeInteger(value.amount) || !Number.isSafeInteger(Number(value.rate));
  return { evt, identity: identity ?? '', n: m ? Number(m[1]) : 0, digest: m?.[2] ?? null, value: odd ? null : value, odd };
};
const ledgerIdOf = (t, n) => {
  const { amount, rate } = t.kept ?? t;
  return `${LEDGER_PREFIX}${t.evt}:${t.identity}:${n}-${t.digest}-${amount.toString(36)}-${Number(rate).toString(36)}`;
};

/**
 * @param {object} o
 * @param {object} o.config   the measured config's `topup`, checked by topupConfigProblem
 * @param {object} o.client   client.js
 * @param {object} o.ledger   the ledger: grant, askBack, dropAsk, takeBack, markFinal, account, paymentEvents, topupsPaused, pauseTopups,
 *                            topupsClockDoubt, doubtTopupsClock, topupToken, setTopupToken, trueBonuses, promoLeft
 * @param {object} o.store    store.js
 * @param {Function} [o.alert] (fixed name) → counted and logged by the gateway
 * @param {Function} [o.mono]  a clock nobody sets: every waiting time in here is counted with it
 */
export function createTopup({ config, client, ledger, store, alert = () => {}, now = Date.now, mono = () => performance.now(), timing = {} }) {
  const t = { ...TOPUP, ...timing };
  const limits = limitsOf(config);
  const { alarms } = config;
  const networks = new Map(config.networks.map((n) => [n.network, n]));
  const rules = valueRules(config);
  const { assetsOf } = rules;
  const own = createOwnToken({ config, ledger });
  /** Takes over what the ledger has of IDYL's own token: its contract, and its two limits. */
  const useOwn = () => {
    rules.setOwn(own.network, own.now?.asset ?? null);
    limits.token = own.now?.limits ?? null;
  };
  useOwn();
  const isLive = () => own.now?.state === 'live';
  /** A payment in IDYL's own token while that is switched off: it waits. */
  const held = (c) => !isLive() && rules.isOwn(c);
  const early = config.before_final ?? null;
  const strict = config.final_only === true || early !== null;

  const { first, state, pins: loaded } = store.load(); // throws: the caller switches top-ups off and pages
  const pins = new Map(); // account:family → its addresses [{ address, at }], the one shown now last; all stay the account's for ever
  const owners = new Map(); // family:address → account, so no two accounts are ever shown one address
  const pinKey = (account, family) => `${account}:${family}`;
  const ownerKey = (family, address) => `${family}:${addressKey(family, address)}`;
  const keepPin = ({ account, family, address, at, since }) => {
    const key = pinKey(account, family);
    if (!pins.has(key)) pins.set(key, []);
    pins.get(key).push({ address, at, since });
    owners.set(ownerKey(family, address), account);
  };
  for (const p of loaded) if (!owners.has(ownerKey(p.family, p.address))) keepPin(p); // the first one counts
  const current = (key) => pins.get(key)?.at(-1);
  const save = () => {
    try {
      store.save(state);
    } catch (e) {
      alert('topup_state_write_failed');
      throw e;
    }
  };
  if (first) {
    if (ledger.paymentEvents(LEDGER_PREFIX).length > 0) alert('topup_state_lost'); // addresses are asked for again; what was dismissed is judged anew
    save();
  }

  const clock = createClock({ now, mono, jumped: ledger.topupsClockDoubt() });
  const paused = () => ledger.topupsPaused();

  // Everything that moves money, reads events, dismisses or pins runs here, one step at a time.
  let chain = Promise.resolve();
  const exclusive = (fn) => {
    const p = chain.then(fn, fn);
    chain = p.catch(() => {});
    return p;
  };

  // ------------------------------------------------------------------------------------------ the service's state
  let failures = 0;
  let downSince = null;
  let lastOk = null;
  let badSince = null;
  const said = new Map(); // a state that lasts is alerted once an hour, not at every poll
  const once = (what, every = 3_600_000) => {
    if (mono() - (said.get(what) ?? -Infinity) < every) return;
    said.set(what, mono());
    alert(what);
  };
  let quietUntil = -Infinity; // after a call that got no answer: people get "unavailable" at once instead of each waiting it out
  function heard(e = null) {
    if (e === null) {
      failures = 0;
      downSince = null;
      badSince = null;
      lastOk = now();
      quietUntil = -Infinity;
      return;
    }
    if (closing) return; // cut by the shutdown
    if (e.code === 'bad_answer') {
      badSince ??= now();
      once('topup_bad_answer');
    }
    failures++;
    downSince ??= now();
    if (!(e instanceof TopupError)) {
      if (failures >= t.DOWN_AFTER) once('topup_poll_failed'); // the ledger or the disk, or a fault here: said, whatever it is
    } else if (failures >= t.DOWN_AFTER || e.reason === 'unauthorized' || e.reason === 'forbidden_scope') once('topup_service_down');
  }

  // ------------------------------------------------------------------------------------------ what the ledger gave
  const ahead = new Map(); // ledger id → monotonic time at which it was first seen dated in the future
  /** The ledger's entries of ours by transfer; `recent`, `taken`: what counts against the 24 h limits. */
  function appliedNow() {
    const x = { of: new Map(), evts: new Map(), recent: [], taken: 0, early: [], reversed: new Set(), future: false, add: null };
    const at = now();
    /** Within the last 24 h? A time in the future says that a clock was wrong: it counts until it was seen for 24 h. */
    const counts = (key, when) => {
      if (when <= at + CLOCK_SLACK_MS) {
        ahead.delete(key);
        return when >= at - DAY;
      }
      if (!ahead.has(key)) ahead.set(key, mono());
      if (mono() - ahead.get(key) >= DAY) return false;
      x.future = true;
      return true;
    };
    x.add = (e) => {
      const p = parseLedgerId(e.event_id);
      const part = { event_id: e.event_id, n: p.n, amount: e.amount, taken_back: e.taken_back, steps: e.takes.length, before_final: e.before_final, asked_back: e.asked_back, applied_at: e.applied_at, lately: 0 };
      let g = x.of.get(p.identity);
      if (!g) x.of.set(p.identity, g = { evt: p.evt, account: e.account_id, digest: p.digest, value: p.value, sum: 0, taken: 0, next: 0, parts: [], odd: false });
      g.parts.push(part);
      g.sum += e.amount;
      g.taken += part.taken_back;
      g.next = Math.max(g.next, p.n + 1);
      g.odd ||= p.odd || g.evt !== p.evt || g.account !== e.account_id || g.digest !== p.digest || g.value?.amount !== p.value?.amount || g.value?.rate !== p.value?.rate; // not written by this code, or for another event: nothing is added to it
      x.evts.set(p.evt, p.identity);
      if (counts(e.event_id, e.applied_at)) x.recent.push({ account_id: e.account_id, identity: p.identity, amount: e.amount, applied_at: e.applied_at, token: e.own_token });
      for (const [i, b] of e.takes.entries()) if (counts(`-${i}-${e.event_id}`, b.at)) {
        x.taken += b.amount;
        part.lately += b.amount;
      }
      if (e.takes.length) x.reversed.add(e.account_id);
      if (part.before_final || part.lately) x.early.push({ part, account: e.account_id, identity: p.identity });
    };
    for (const e of ledger.paymentEvents(LEDGER_PREFIX)) x.add(e);
    return x;
  }
  const takeable = (p) => p.taken_back < p.amount && p.steps < t.TAKE_STEPS && p.before_final && (p.asked_back || now() - p.applied_at <= t.TAKE_BACK_MS);
  /**
   * What is credited and not final, of each account and on each network, and what more may be. An entry whose transfer the stream does not
   * have counts on every network. One lane is for one look: what it lets through is counted at once.
   */
  function laneOf(applied) {
    const of = new Map();
    const on = new Map();
    let anywhere = 0;
    const add = (m, k, n) => m.set(k, (m.get(k) ?? 0) + n);
    for (const { part: p, account, identity } of early ? applied.early : []) {
      const n = (p.before_final ? p.amount - p.taken_back : 0) + p.lately;
      add(of, account, n);
      const network = live?.tx.get(identity)?.network;
      if (network === undefined) anywhere += n;
      else add(on, network, n);
    }
    const lane = {
      /** Why `amount` more of this account on this network has to wait until it is final, or null. */
      wait(account, network, amount) {
        if (!strict) return null;
        if (!early) return 'always';
        if (applied.reversed.has(account) || live?.dropped.has(account)) return 'history';
        if ((of.get(account) ?? 0) + amount > early.account_usd_micro) return 'amount';
        return anywhere + (on.get(network) ?? 0) + amount > early.network_usd_micro ? 'busy' : null;
      },
      /** How much could still be credited to it before it is final. `account` null: to somebody new. */
      room(account, network) {
        if (!strict) return Infinity;
        if (!early || applied.reversed.has(account) || live?.dropped.has(account)) return 0;
        return Math.max(0, Math.min(early.account_usd_micro - (of.get(account) ?? 0), early.network_usd_micro - anywhere - (on.get(network) ?? 0)));
      },
      /** books.open asks this for each one that is not final. What does not agree or is in doubt takes no room: it is not credited now. */
      waits(x, amount, unclear) {
        if (held(x)) return null;
        if (early && (unclear || checks.has(`t:${x.identity}`) || lastLook(x) !== null)) return null;
        const why = lane.wait(x.account, x.network, amount);
        if (why === null) {
          add(of, x.account, amount);
          add(on, x.network, amount);
        }
        return why;
      },
    };
    return lane;
  }
  const openOf = (books, applied) => {
    const lane = laneOf(applied);
    return { ...books.open(applied, takeable, lane.waits), lane };
  };

  // ------------------------------------------------------------------------------------------ looking again
  // What stands between a credit that is due and its balance: `t:<transfer>` or `n:<event id>` → { reason, since, tries, next }. Only in
  // memory: after a start everything is looked at anew.
  const checks = new Map();
  const keyOf = (e) => (e.t ? `t:${e.t.identity}` : `n:${e.n.id}`);

  /** What does not agree in a credit now, without asking anybody, or null. Every reason is in RECHECKED. */
  function lastLook(x) {
    if (!ledger.account(x.account)) return 'unknown_account';
    const why = rules.problem({ ...x, amount: x.sum }, x.terms);
    if (why) return why;
    const { family } = networks.get(x.network);
    if (!pins.has(pinKey(x.account, family))) return 'address_unproven';
    return owners.get(ownerKey(family, x.to)) === x.account ? null : 'address_mismatch';
  }
  /** The deposit as the service has it now; null: it does not give it. Throws when it does not answer. */
  async function askDeposit(id) {
    try {
      const { deposit: d } = await client.deposit(id);
      return plain(d) && d.id === id ? d : null;
    } catch (e) {
      if (e.code === 'down' || e.reason === 'rate_limited') throw e;
      return null;
    }
  }
  /** Asks the service about one that does not agree. → the reason that is left, or null. */
  async function lookAgain(e, reason) {
    if (e.n) {
      const d = e.n.deposit ? await askDeposit(e.n.deposit) : null;
      return d?.frozen === false && d.reversed !== true && d.status === 'credited' ? null : reason;
    }
    const x = e.t;
    if ((reason === 'usd_mismatch' || reason === 'price_out_of_range') && !x.fixes.size && !x.kept) {
      const d = await askDeposit(x.deposit);
      const c = d && creditOf({ data: { deposit: d, customer_external_id: d.customer_external_id } });
      if (c && c.identity === x.identity && c.account === x.account && c.atomic === x.atomic && c.to === x.to && c.contract === x.contract && c.decimals === x.decimals && (c.amount !== x.amount || c.rate !== x.rate)) live.amend(x, c.amount, c.rate);
    }
    if ((reason === 'address_unproven' || reason === 'address_mismatch') && ledger.account(x.account)) {
      const { family } = networks.get(x.network);
      try {
        await askAddress(x.account, x.network, family, { counted: false }); // lost here, or replaced since: asked for again, with its proof
      } catch (err) {
        // no proof to be had for this one now (refused, or its network is off there); any other failure is the service's or the disk's
        if (err.code !== 'topup_address_refused' && !(err.code === 'refused' && ![401, 403, 429].includes(err.status))) throw err;
      }
    }
    return lastLook(x);
  }
  /** Looks at everything that is due and not looked at, and again at what did not agree. No money moves here. */
  async function recheck(applied) {
    let open = openOf(live, applied);
    const keys = new Set();
    const due = [];
    for (const e of open.credits) {
      const key = keyOf(e);
      if (e.reason === 'doubted' || e.reason === 'final') continue;
      keys.add(key);
      let c = checks.get(key);
      const why = e.n ? 'deposit_frozen' : lastLook(e.t);
      if (!c && why === null) continue;
      if (!c) {
        // counted from its arrival after a start, from now on later
        c = { reason: why, since: mono() - (settled ? 0 : Math.max(0, now() - (e.n ?? e.t).at)), tries: 0, next: e.n ? mono() + t.RECHECK_MS : mono(), at: 0 };
        checks.set(key, c);
      }
      if (c.next <= mono()) due.push([key, c, e]);
    }
    for (const key of checks.keys()) if (!keys.has(key)) checks.delete(key);
    due.sort((a, b) => a[1].next - b[1].next);
    let failed = null;
    for (const [key, c, e] of due.slice(0, t.RECHECKS_PER_TICK)) {
      if (enough() || failed) break;
      let why = c.reason;
      try {
        why = await lookAgain(e, c.reason);
      } catch (err) {
        if (err.code === 'bad_answer') once('topup_bad_answer');
        failed = err; // no answer about this one: it waits longer, and what is already known to be right is credited all the same
      }
      if (why === null) {
        checks.delete(key);
        if (e.n) live.notes.delete(e.n.id);
      } else Object.assign(c, { reason: why, next: mono() + Math.min(t.RECHECK_MAX_MS, t.RECHECK_MS * 2 ** Math.min(c.tries, 20)), tries: c.tries + 1 });
    }
    return failed instanceof TopupError ? null : failed; // the disk or the ledger, not the service: counted after the money has moved
  }
  const stuck = (e) => mono() - (checks.get(keyOf(e))?.since ?? Infinity) >= t.STUCK_MS;

  // ------------------------------------------------------------------------------------------ money moves
  const over = new Set(); // transfers a person should look at: the take-back waits for the 24-hour total, or the ledger did not carry it out
  /** Answers of the ledger about this one deposit, not about the ledger: the others go on. */
  const ABOUT_ONE = { unknown_account: 'unknown_account', bad_request: 'price_out_of_range', unknown_event: null, final_event: null };
  /** One step of one deposit. → true, or false: the ledger did not do it, and nothing but this deposit waits for that. */
  async function step(identity, call, refused = null) {
    try {
      if ((await call())?.applied !== false) return true;
    } catch (e) {
      if (!Object.hasOwn(ABOUT_ONE, String(e?.code))) throw e;
      refused?.(ABOUT_ONE[e.code]);
    }
    over.add(identity);
    return false;
  }

  /** Takes back, then credits: only with a clock the 24 hours can be counted with, and while no operator has paused it. */
  async function move(applied) {
    const sane = clock.ok();
    if (ledger.topupsClockDoubt() !== clock.bad) await ledger.doubtTopupsClock(clock.bad);
    if (!sane || applied.future) return once('topup_clock');
    over.clear();
    const open = openOf(live, applied);
    // asked for in time, whatever it then waits for
    for (const e of open.takes) {
      for (const [p] of e.takes) {
        if (p.asked_back) continue;
        if (await step(e.t.identity, () => ledger.askBack({ event_id: p.event_id, by: e.t.by }))) p.asked_back = true;
      }
    }
    for (const p of open.drops) {
      if (await step(parseLedgerId(p.event_id).identity, () => ledger.dropAsk(p.event_id))) p.asked_back = false;
    }
    if (paused() !== null) return undefined;
    for (const p of open.finals) {
      if (await step(parseLedgerId(p.event_id).identity, () => ledger.markFinal(p.event_id))) {
        p.before_final = p.asked_back = false;
        timesChanged(applied.of.get(parseLedgerId(p.event_id).identity).account);
      }
    }
    for (const e of open.takes) {
      let some = false;
      for (const [p, amount] of e.takes) {
        if (enough()) break;
        if (applied.taken + amount > limits.take_back_day_usd_micro) {
          over.add(e.t.identity); // more than an honest day: a person should look; the rest follows by itself as the 24 hours free up
          break;
        }
        if (!await step(e.t.identity, () => ledger.takeBack({ event_id: p.event_id, account_id: e.t.account, amount, by: e.t.by }))) break; // counted anew at the next reading
        p.taken_back += amount;
        p.lately += amount;
        p.steps++;
        applied.reversed.add(e.t.account);
        timesChanged(e.t.account);
        p.asked_back = false;
        applied.of.get(e.t.identity).taken += amount;
        applied.taken += amount;
        some = true;
      }
      if (some) alert('topup_taken_back');
      if (enough()) return undefined;
    }
    // many at once: the ledger anchors all that wait in one version, so a hundred payments take no longer than a few
    const credit = async ({ id, amount }) => {
      const x = live.tx.get(id);
      const p = { id, amount, token: rules.isOwn(x) };
      const event_id = ledgerIdOf(x, applied.of.get(x.identity)?.next ?? 0);
      const before_final = !x.final;
      const looked = (reason) => checks.set(`t:${x.identity}`, { reason: reason ?? 'usd_mismatch', since: mono(), tries: 0, next: mono() + t.RECHECK_MS });
      if (!await step(x.identity, () => ledger.grant({ event_id, account_id: x.account, amount: p.amount, before_final, ...(p.token ? { own_token: own.now.rule } : {}) }), looked)) return;
      timesChanged(x.account);
      toCompare.set(x.account, toCompare.get(x.account) ?? { differs: 0, silent: 0, next: 0 });
      applied.add({ event_id, account_id: x.account, amount: p.amount, applied_at: now(), before_final, asked_back: false, taken_back: 0, takes: [], own_token: p.token });
    };
    let rest = creditsNow(queueOf(openOf(live, applied)), applied.recent, now(), limits);
    while (rest.length && !enough()) {
      const [batch, later, ids] = [[], [], new Set()];
      for (const p of rest) { // two parts of one payment are numbered one after the other, never at the same time
        if (batch.length < t.CREDITS_AT_ONCE && !ids.has(p.id)) batch.push(p);
        else later.push(p);
        ids.add(p.id);
      }
      rest = later;
      const failed = (await Promise.allSettled(batch.map(credit))).find((r) => r.status === 'rejected');
      if (failed) throw failed.reason; // after all of them: what was credited is counted
    }
    return undefined;
  }
  const itemOf = (e) => ({ id: e.t.identity, account: e.t.account, identity: e.t.identity, amount: e.amount, done: 0, token: rules.isOwn(e.t) });
  /** The queue, in order of arrival, without what does not agree and what is switched off. */
  const queueOf = (open) => open.credits.filter((e) => e.t && e.reason === 'limit' && e.amount > 0 && !held(e.t) && !checks.has(keyOf(e)) && lastLook(e.t) === null).map(itemOf);

  // ------------------------------------------------------------------------------------------ reading
  /** A page of events after `after`, checked: numbered upwards. Throws bad_answer. */
  async function page(after) {
    const d = await client.events(after, t.PAGE);
    if (!Array.isArray(d.events) || d.events.length > t.PAGE || typeof d.has_more !== 'boolean') throw new TopupError('bad_answer');
    let last = after;
    for (const ev of d.events) {
      if (!plain(ev) || !str(ev.seq, DIGITS) || !Number.isSafeInteger(Number(ev.seq)) || Number(ev.seq) <= last) throw new TopupError('bad_answer');
      if (Number(ev.seq) !== last + 1) once('topup_events_gap'); // the contract has no gaps; the daily reading finds what comes late
      last = Number(ev.seq);
    }
    return { events: d.events, more: d.has_more && d.events.length > 0 };
  }
  const newBooks = () => createBooks({ rules, limits, strict, openMax: t.OPEN_MAX, dismissed: state.dismissed, now });
  let live = null; // the books money moves by: read from the first event to the newest one
  let next = newBooks(); // being read from the first event: after a start, and every 24 h (R-B8 "checked against the processor daily")
  let nextSince = now();
  let nextAt = -Infinity;
  let settled = false; // money could move once since the start
  const readAnew = () => {
    next = newBooks();
    nextSince = now();
  };

  // One reading at a time, for so long at most; an operator who waits goes first.
  let deadline = Infinity;
  let operators = 0;
  const enough = () => closing || operators > 0 || performance.now() > deadline;

  /** Reads on. → 'end': it came to the newest event; 'again': the numbering changed, all of it must be read anew. */
  async function read(books, applied) {
    for (let i = 0; i < t.PAGES_PER_TICK && !enough(); i++) {
      // the last event read is asked for again: if the service no longer has it there, its database was replaced
      const overlap = i === 0 && books.after > 0;
      const { events, more } = await page(overlap ? books.after - 1 : books.after);
      if (overlap && (Number(events[0]?.seq) !== books.after || markOf(events[0]) !== books.last)) {
        alert('topup_events_changed');
        return 'again';
      }
      for (const ev of overlap ? events.slice(1) : events) {
        if (enough()) return null;
        books.apply(ev, applied, books === live, once);
        books.after = Number(ev.seq);
        books.last = markOf(ev);
      }
      if (!more) return 'end';
    }
    return null;
  }

  let day = { credited: null, taken: null, hour: null, largest: null }; // of the last 24 hours, by the ledger
  let recent = []; // the credits of the last 24 hours
  let seen = null; // what is open, as of the last reading: { open, by, queue, recent, times }
  /** The last 24 hours by the ledger alone, with their alarms: also at the start, and while the service does not answer. */
  function stock(applied) {
    const at = now();
    const each = new Map(); // transfer → what it was given in these 24 hours
    for (const e of applied.recent) each.set(e.identity, (each.get(e.identity) ?? 0) + e.amount);
    day = {
      credited: applied.recent.reduce((n, e) => n + e.amount, 0), taken: applied.taken,
      hour: applied.recent.reduce((n, e) => n + (e.applied_at >= at - 3_600_000 ? e.amount : 0), 0), largest: 0,
    };
    for (const n of each.values()) day.largest = Math.max(day.largest, n);
    recent = applied.recent;
    alarm(each, applied);
  }
  /** Takes stock for the pages and the alerts: no person's request goes through all of it. */
  function look(applied = appliedNow()) {
    stock(applied);
    if (!live) return;
    const open = openOf(live, applied);
    const by = new Map();
    for (const list of [open.credits, open.takes, open.incidents]) for (const e of list) if (e.t) by.set(e.t.identity, e);
    const accounts = new Map(); // account → its part of all this, so that a person's question costs what is his
    const of = (account) => { if (!accounts.has(account)) accounts.set(account, { queue: [], recent: [], open: [], ids: new Set() }); return accounts.get(account); };
    const queue = queueOf(open);
    for (const q of queue) of(q.account).queue.push(q);
    for (const e of applied.recent) of(e.account_id).recent.push(e);
    const token = []; // all accounts' open payments in IDYL's own token: they share a day
    const promised = []; // the same with those below: whenever they are credited, they take their part of the promo
    for (const e of open.credits) if (e.t && e.amount > 0 && !held(e.t)) {
      const q = itemOf(e);
      of(e.t.account).open.push(q);
      of(e.t.account).ids.add(e.t.identity);
      if (q.token) promised.push(q);
      if (q.token && !(checks.has(keyOf(e)) && stuck(e))) token.push(q); // one that waits for a person for a day already holds up nobody's day
    }
    const waiting = applied.early.map((x) => x.part).filter((p) => p.before_final && p.taken_back < p.amount);
    seen = {
      open, by, queue, accounts, token, promised, recent: applied.recent, times: null, after: live.after,
      not_final: waiting.reduce((n, p) => n + p.amount - p.taken_back, 0), late: waiting.some((p) => now() - p.applied_at >= t.STUCK_MS),
    };
  }
  // What a hacked service could invent has no bound but the limits, so what is unusual is told at once: every large payment, and a sum each
  // time it passes one more multiple of its alarm value. Counted from the ledger, so a restart repeats a day's at most and misses none.
  const large = new Set();
  const passed = { hour: 0, day: 0, token: 0 };
  function alarm(each, applied) {
    for (const id of large) if (!each.has(id)) large.delete(id);
    for (const [id, n] of each) {
      const { value, parts } = applied.of.get(id);
      // by the whole value of the payment, with its first part: the parts of the days after say nothing new
      if (Math.max(value?.amount ?? 0, n) < alarms.single_usd_micro || large.has(id) || parts.some((p) => p.applied_at < now() - DAY)) continue;
      large.add(id);
      alert('topup_large_payment');
    }
    for (const [what, sum, most, name] of [['hour', day.hour, alarms.hour_usd_micro, 'topup_hour_high'], ['day', day.credited, alarms.day_usd_micro, 'topup_day_high']]) {
      const times = Math.floor(sum / most);
      if (times > passed[what]) alert(name);
      passed[what] = times === 0 ? 0 : Math.max(times, Math.min(passed[what], times + 1)); // around one multiple it is said once
    }
    if (limits.token) { // half of what all accounts may be credited in IDYL's own token in 24 hours, and all of it: nothing waits for a person
      const sum = applied.recent.reduce((n, e) => n + (e.token ? e.amount : 0), 0);
      const halves = Math.floor((sum + limits.min_usd_micro) / (limits.token.total_day_usd_micro / 2));
      if (halves > passed.token) alert('topup_token_day_high');
      passed.token = halves === 0 ? 0 : Math.max(halves, Math.min(passed.token, halves + 1));
    }
  }
  // The service's own sum of a customer (its contract, 4.4) beside the sum of its events here. An honest one has the same ledger behind both.
  // After a start everybody credited in the last 24 hours is compared again, and who had no answer before it.
  const toCompare = new Map(); // account → { differs, silent: how often in a row the two differed, or it had no answer; next: not asked again before }
  for (const e of appliedNow().recent) toCompare.set(e.account_id, { differs: 0, silent: 0, next: 0 });
  for (const account of state.silent ?? []) toCompare.set(account, { differs: 0, silent: t.SUMS_LOOKS, next: 0 });
  /** Who has had no answer for long, on the disk: only written when that changes. */
  function keepSilent() {
    const list = [...toCompare].filter(([, c]) => c.silent >= t.SUMS_LOOKS).map(([account]) => account).slice(0, t.SILENT_MAX).sort();
    if (list.join() === (state.silent ?? []).join()) return;
    state.silent = list;
    save();
  }
  async function compareSums() {
    let unanswered = 0;
    for (const [account, c] of [...toCompare].filter(([, x]) => x.next <= mono()).slice(0, t.SUMS_PER_TICK)) {
      if (enough() || unanswered >= t.SUMS_UNANSWERED) break;
      let said;
      try {
        said = (await client.balance(account)).usd_micros;
      } catch (e) {
        if (closing || e.reason === 'rate_limited') break; // nothing about this account
        if (e.code === 'refused' && e.reason === 'not_found') said = null; // events for a customer it does not have
        else { // no answer about this one: later again, and later each time; the others go on
          unanswered++;
          toCompare.delete(account);
          toCompare.set(account, { ...c, silent: c.silent + 1, next: mono() + Math.min(t.RECHECK_MAX_MS, t.RECHECK_MS * 2 ** Math.min(c.silent, 20)) });
          if (c.silent + 1 >= t.SUMS_LOOKS) once('topup_sum_unanswered');
          continue;
        }
      }
      toCompare.delete(account);
      if (said === String(live.said.get(account) ?? 0n)) continue;
      if (c.differs + 1 < t.SUMS_LOOKS) toCompare.set(account, { differs: c.differs + 1, silent: 0, next: 0 }); // an event may have come in between
      else once('topup_sums_differ');
    }
    keepSilent();
  }
  const told = new Set(); // incidents that were alerted and are still open
  /** Said at the end of a reading: incidents, once each, and a queue that grows. */
  function speak() {
    if (!seen) return;
    const now_ = new Set();
    for (const list of [seen.open.incidents, seen.open.takes, seen.open.credits]) for (const e of list) if (kindOf(e) === 'incident') now_.add(`${keyOf(e)} ${e.reason}`);
    for (const k of now_) if (!told.has(k)) alert('topup_held');
    told.clear();
    for (const k of now_) told.add(k);
    if (early && seen.late) once('topup_early_not_final', t.QUEUE_ALERT_MS); // no network takes a day
    if (seen.open.credits.some((e) => e.t && !held(e.t) && rules.isOwn(e.t) && checks.get(keyOf(e))?.reason === 'price_out_of_range')) once('topup_token_price_high');
    if (seen.open.credits.some((e) => e.wait === 'busy')) once('topup_early_full', t.QUEUE_ALERT_MS);
    const left = seen.queue.reduce((s, q) => s + q.amount, 0);
    if (seen.queue.length >= t.QUEUE_ALERT || left > limits.total_day_usd_micro) once('topup_queue_long', t.QUEUE_ALERT_MS);
    if (seen.recent.filter((e) => e.amount < limits.min_usd_micro).length >= t.NEARLY * limits.small_credits_day) once('topup_small_credits_full', t.QUEUE_ALERT_MS);
  }
  // Without a limit on everybody together accounts do not wait for each other: each one's times are counted from its own payments alone.
  const alone = limits.total_day_usd_micro === Infinity;
  /**
   * When each payment of `list` is all credited, or null: not known now. Every person's question may ask this and it goes through the whole list again for
   * each day ahead, so it is worked out once per look and for a minute at most, and not at all for more than TIMES_MAX payments.
   */
  function timesOf(account, key, list, recent, at = now()) {
    if (!seen || paused() !== null || clock.bad || list.length > t.TIMES_MAX) return null;
    if (!seen.times || mono() - seen.times.at > 60_000) seen.times = { at: mono(), of: new Map() };
    const id = alone ? account : '';
    if (!seen.times.of.has(id)) seen.times.of.set(id, new Map());
    const kept = seen.times.of.get(id);
    if (!kept.has(key)) {
      if (kept.size >= 8) kept.clear(); // older pages, each with other payments on their way
      kept.set(key, creditTimes(list, recent, at, limits));
    }
    return kept.get(key);
  }
  /** One account's payments and credits, with everybody else's in IDYL's own token where it has one of those: they share a day. */
  function sharing(account, list, recent) {
    if (!list.some((q) => q.token)) return { list, recent };
    return { list: [...seen.token.filter((q) => q.account !== account), ...list], recent: [...seen.recent.filter((e) => e.token && e.account_id !== account), ...recent] };
  }
  const NONE = Object.freeze({ queue: [], recent: [], open: [] });
  const ofAccount = (account) => seen.accounts.get(account) ?? NONE;
  /** When all of a queued payment is credited, or null: not known now. */
  function creditedAt(identity, account) {
    if (!seen) return null;
    const mine = alone ? sharing(account, ofAccount(account).queue, ofAccount(account).recent) : { list: seen.queue, recent: seen.recent };
    return timesOf(account, 'queue', mine.list, mine.recent)?.get(identity) ?? null;
  }
  /**
   * An account's day (account_day_usd_micro), or null when it has no such limit. `left`: what could still be credited to it now, with all that is
   * already here for it counted; `at()`: when the stated minimum could be credited again, null while it can. `until(coming)` for payments [{ identity, amount }] on their way, the
   * oldest first → { many, at(identity) }: when all of it is credited if that is later than now, else null; `many`: too many wait to say.
   */
  function dayOf(account) {
    const most = limits.account_day_usd_micro;
    if (most === Infinity) return null;
    const at = now();
    const mine = seen ? ofAccount(account) : { ...NONE, recent: before().applied.recent.filter((e) => e.account_id === account) }; // before the first reading: what the ledger has
    const used = mine.recent.reduce((n, e) => n + (e.applied_at >= at - DAY ? e.amount : 0), 0);
    const left = Math.max(0, most - used - mine.open.reduce((n, q) => n + q.amount, 0));
    const others = alone || !seen ? 0 : seen.queue.length;
    const times = (key, more) => {
      if (mine.open.length + others + more.length > t.TIMES_MAX) return null; // before any list is made
      const items = more.map((x) => ({ id: x.identity, account, identity: x.identity, amount: x.amount, done: 0, token: x.token === true }));
      const list = [...(others ? seen.queue.filter((q) => q.account !== account) : []), ...mine.open, ...items];
      const x = alone && seen ? sharing(account, list, mine.recent) : { list, recent: seen ? seen.recent : mine.recent };
      return timesOf(account, key, x.list, x.recent, at);
    };
    const later = (time) => (time != null && time > at ? time : null);
    return {
      left,
      at: () => (left >= limits.min_usd_micro ? null : later(times(`next ${account}`, [{ identity: 'next', amount: limits.min_usd_micro }])?.get('next'))),
      until(coming) {
        const more = coming.filter((x) => !mine.ids?.has(x.identity));
        const of = times(`coming ${account} ${more.map((x) => `${x.identity} ${x.amount}`).join()}`, more);
        return { many: mine.open.length + more.length > t.TIMES_MAX, at: (identity) => later(of?.get(identity)) };
      },
    };
  }

  /**
   * What one account can still be credited in IDYL's own token: the least of its own 24 hours in it, of all accounts' and of its 24 hours in any coin, with
   * everything on its way counted. `used`: what leaves less than the stated minimum: this account's part in the coin ('account'), its day in any coin ('any') or the part of all accounts ('all'); or null; `free_at`: when that much is free again.
   */
  let ownDear = false; // its price now is above what is believed: the coin is not offered, as a payment would wait for a person
  let ownPrice = null; // the service's last display price of IDYL's own token, 1e-8 USD, however old: only to value what is on its way
  /** Payments in IDYL's own token that the service has seen and not credited: { account, identity, amount, at }; amount null: no price is known. */
  const arriving = () => [...(live?.coming.values() ?? [])].filter((c) => !seen?.by.has(c.identity)).map((c) => ({ account: c.account, identity: c.identity, at: c.at, amount: ownPrice === null ? null : worth(c.atomic, c.decimals, ownPrice) }))
    .filter((c) => c.amount === null || c.amount >= limits.dust_usd_micro);
  /** What a page may promise this account at the promo's rate: what is on its way, here or at the service, will have used its part first. */
  function promoFor(account, p) {
    if (!p || p.bps === 0 || (p.until !== null && now() >= p.until - 3_600_000)) return 0; // in its last hour a payment may come too late
    const { own: mine, all } = ledger.promoLeft(account, p);
    const waiting = new Map([[account, 0]]); // account → what it has on its way
    for (const x of [...seen.promised, ...arriving()]) waiting.set(x.account, (waiting.get(x.account) ?? 0) + (x.amount ?? Infinity));
    if (all === Infinity) return Math.max(0, mine - waiting.get(account));
    let spoken = 0; // of the sum for all: no account takes more of it than its own part
    for (const [id, n] of waiting) spoken += Math.min(n, id === account ? mine : ledger.promoLeft(id, p).own);
    return Math.max(0, Math.min(mine - waiting.get(account), all - spoken));
  }
  function tokenDayOf(account) {
    if (!limits.token) return null;
    const at = now();
    const recent = (seen ?? before().applied).recent.filter((e) => e.token && e.applied_at >= at - DAY);
    // one that has been on its way for more than a day waits for a person at the service: it holds up nobody's day
    const coming = arriving().filter((x) => x.amount > 0 && x.at >= at - DAY).map((x) => ({ id: x.identity, account: x.account, identity: x.identity, amount: x.amount, done: 0, token: true }));
    const open = [...(seen?.token ?? []), ...coming];
    const sum = (list) => list.reduce((n, x) => n + x.amount, 0);
    const day = dayOf(account);
    const ownLeft = limits.token.account_day_usd_micro - sum(recent.filter((e) => e.account_id === account)) - sum(open.filter((q) => q.account === account));
    // of all accounts' day everybody's open payments take no more today than that account's own day has left
    const [given, waits] = [recent.map((e) => [e.account_id, e.amount]), open.map((q) => [q.account, q.amount])].map((list) => {
      const m = new Map();
      for (const [id, n] of list) m.set(id, (m.get(id) ?? 0) + n);
      return m;
    });
    let allLeft = limits.token.total_day_usd_micro - sum(recent);
    for (const [id, n] of waits) allLeft -= Math.min(n, Math.max(0, limits.token.account_day_usd_micro - (given.get(id) ?? 0)));
    const anyLeft = day ? day.left - sum(coming.filter((q) => q.account === account)) : Infinity;
    const left = Math.max(0, Math.min(ownLeft, anyLeft, allLeft));
    const used = ownLeft < limits.min_usd_micro ? 'account' : anyLeft < limits.min_usd_micro ? 'any' : allLeft < limits.min_usd_micro ? 'all' : null;
    let free_at = null;
    if (used !== null && seen) {
      const x = { id: 'next', account, identity: 'next', amount: limits.min_usd_micro, done: 0, token: true };
      const all = alone ? sharing(account, [...ofAccount(account).open, ...coming, x], ofAccount(account).recent) : { list: [...seen.queue, ...coming, x], recent: seen.recent };
      const time = timesOf(account, `token ${account}`, all.list, all.recent, at)?.get('next') ?? null;
      free_at = time !== null && time > at ? time : null;
    }
    return { account_day_usd_micro: limits.token.account_day_usd_micro, left_usd_micro: left, used, free_at };
  }

  let lastTick = -Infinity;
  /** One reading. Never throws: a failure is counted, and the next one starts where this one stopped. */
  let reading = null; // asked for again while one runs or waits: the same one
  const tick = () => (reading ??= exclusive(async () => {
    if (closing) return false;
    lastTick = mono();
    deadline = performance.now() + t.TICK_MS;
    try {
      const applied = appliedNow();
      stock(applied);
      let came = null;
      if (live) came = await read(live, applied);
      if (came === 'again') {
        live = seen = null; // nothing moves until the new stream was read whole
        readAnew();
      }
      if (live && !next && (mono() >= nextAt || live.wantsMore(applied))) readAnew();
      if (next) {
        const end = await read(next, applied);
        if (end === 'again') readAnew();
        if (end === 'end') {
          // a credit of ours the service does not know: it lost data, or the credit was never real
          if ([...applied.evts].some(([evt, identity]) => !next.evts.has(evt) && applied.of.get(identity).sum > applied.of.get(identity).taken)) once('topup_ledger_unknown');
          for (const x of live?.tx.values() ?? []) { // a value put right since the event was sent
            const y = x.amended && next.tx.get(x.identity);
            if (y && y.digest === x.digest && !y.amended) next.amend(y, x.amount, x.rate);
          }
          live = next;
          next = null;
          nextAt = mono() + DAY;
          came = 'end';
        }
      }
      if (live && came === 'end') {
        look(applied); // what was on its way and is credited there now is counted without a gap while money moves
        try {
          const failed = await recheck(applied);
          if (!settled && await ledger.trueBonuses() > 0) alert('topup_bonus_corrected'); // a release that knows no bonus ran in between
          await move(applied);
          settled = true;
          look(applied); // the pages have the new credits at once: comparing the sums may take a while
          await compareSums();
          if (failed) throw failed;
        } finally {
          look();
          speak();
        }
      }
      heard();
      return true;
    } catch (e) {
      heard(e);
      return false;
    }
  }).finally(() => { reading = null; }));

  let timer = null;
  let stopped = true;
  let closing = false; // stop(): the step being done is finished, the next event is left for the next start
  const plan = (ms) => {
    clearTimeout(timer);
    if (stopped) return;
    timer = setTimeout(() => tick().then((ok) => plan(ok && !live ? t.READ_ON_MS : t.POLL_MS)), ms);
    timer.unref?.();
  };
  const nudge = () => {
    if (!stopped && !reading && mono() - lastTick >= t.NUDGE_MS) {
      lastTick = mono();
      plan(0);
    }
  };

  // ------------------------------------------------------------------------------------------ addresses
  const asking = new Map(); // account:family → requests under way for a first address: they count against the day's limit too
  /** What is open of this account changed: its waiting times are asked for anew at the next question. */
  const timesChanged = (account) => { for (const { family } of networks.values()) if (checkedAt.has(pinKey(account, family))) checkedAt.get(pinKey(account, family)).stale = true; };
  const checkedAt = new Map(); // account:family → { at, tiers, stale }: when the service last confirmed the address in this process, and this account's waiting times

  /** The service's waiting times by size, or none of them if one is not the contract's. */
  function tiersOf(list) {
    if (!Array.isArray(list) || list.length > 8) return [];
    const out = [];
    let last = 0;
    for (const [i, x] of list.entries()) {
      const end = i === list.length - 1;
      if (!plain(x) || !Number.isSafeInteger(x.expected_seconds) || x.expected_seconds < 0 || end !== (x.up_to_usd_micros === null)) return [];
      if (end) out.push({ up_to_usd_micro: null, expected_seconds: x.expected_seconds });
      else {
        const n = str(x.up_to_usd_micros, DIGITS) ? Number(x.up_to_usd_micros) : NaN;
        if (!Number.isSafeInteger(n) || n <= last) return [];
        last = n;
        out.push({ up_to_usd_micro: n, expected_seconds: x.expected_seconds });
      }
    }
    return out;
  }

  const finalIn = new Map(); // network → how long finality takes there, as the service said last
  /** The waiting times as they are here: above `room` a payment waits until it is final, whatever the service credits sooner. */
  function cutTiers(tiers, network, room) {
    if (!tiers.length || room === Infinity) return tiers;
    const last = { up_to_usd_micro: null, expected_seconds: Math.max(finalIn.get(network) ?? 0, tiers.at(-1).expected_seconds) };
    const out = [];
    for (const x of tiers) {
      if (out.length === 7 || (out.at(-1)?.up_to_usd_micro ?? 0) >= room || x.expected_seconds >= last.expected_seconds) break;
      out.push({ up_to_usd_micro: Math.min(x.up_to_usd_micro ?? Infinity, room), expected_seconds: x.expected_seconds });
    }
    return [...out, last];
  }
  let start_ = null; // the ledger's part before the first reading is over: nothing is credited until then, so a few seconds old is right
  const before = () => (start_ && mono() - start_.at < 5_000 ? start_ : (start_ = { at: mono(), applied: appliedNow() }));
  const laneNow = () => seen?.open.lane ?? (before().lane ??= laneOf(before().applied));
  /**
   * What fits into an account's day keeps its time; above `left` all of it is there after a day at the soonest, so that is the last time given.
   * A page that knows the day's sum says it in days (topup.networks account_day_usd_micro, topup.address day).
   */
  function cutToDay(tiers, left) {
    if (!tiers.length || left === Infinity) return tiers;
    const out = [];
    for (const x of tiers) {
      if (left <= (out.at(-1)?.up_to_usd_micro ?? 0) || out.length === 7) break;
      out.push({ up_to_usd_micro: Math.min(x.up_to_usd_micro ?? Infinity, left), expected_seconds: x.expected_seconds });
    }
    return [...out, { up_to_usd_micro: null, expected_seconds: DAY / 1_000 }];
  }

  const byPeer = new Map(); // network of a person's connection, and the wider one around it → when it asked for a first address. In memory only, never logged
  /**
   * May this account have a first address of a family now? Every one uses up the owner's addresses, and accounts cost nothing: so
   * many a day for one account and for one network, and the last part of the day's number is kept for accounts that have paid or have a balance.
   * Those are not counted by network either: an office or a phone company has many people behind one address.
   */
  function mayAsk(account, key, peer) {
    const since = now() - DAY;
    let fresh = 0;
    let own = 0;
    for (const [k, list] of pins) {
      for (const p of list) {
        if (p.at < since) continue;
        fresh++;
        if (k.startsWith(account)) own++;
      }
    }
    for (const k of asking.keys()) {
      if (k === key) continue;
      fresh++;
      if (k.startsWith(account)) own++;
    }
    if (fresh + 1 >= limits.new_addresses_day / 2) once('topup_address_half', DAY / 4);
    const known = customer(account);
    const full = limits.new_addresses_day - (known ? 0 : limits.reserved_addresses_day);
    if (fresh >= full) {
      once('topup_address_cap');
      throw refuse('topup_address_limit');
    }
    if (own >= limits.account_addresses_day) throw refuse('topup_address_limit');
    if (known || asking.has(key)) return () => {}; // the same question twice at once
    const near = groupOf(peer ?? 'invalid');
    const at = mono();
    const timesOf = (group) => (byPeer.get(group) ?? []).filter((x) => at - x < DAY);
    const groups = [[near, limits.peer_addresses_day], [`wide ${wideNetworkOf(near)}`, limits.wide_addresses_day]];
    if (groups.some(([group, most]) => timesOf(group).length >= most)) throw refuse('topup_address_limit');
    for (const [group] of groups) {
      const times = timesOf(group);
      byPeer.delete(group); // the one used last stands last
      byPeer.set(group, [...times, at]);
      if (byPeer.size > t.PEERS_MAX) byPeer.delete(byPeer.keys().next().value);
    }
    return () => { // no address came of it
      for (const [group] of groups) {
        const left = [...(byPeer.get(group) ?? [])];
        if (left.includes(at)) left.splice(left.indexOf(at), 1);
        if (left.length) byPeer.set(group, left);
        else byPeer.delete(group);
      }
    };
  }
  const customer = (account) => (ledger.account(account)?.balance_usd_micro ?? 0) > 0 || ledger.credits(account, { limit: 1 }).credits.length > 0;

  /**
   * Ask the service, check the answer, remember what is new in it. Throws topup_address_refused. Another address than the one
   * known here is taken only as the contract has it (3.2): the active key proves it, and the known one stands among those it replaced.
   */
  async function askAddress(account, network, family, { counted = true, peer = null } = {}) {
    const key = pinKey(account, family);
    const first = !pins.has(key) && counted;
    let undo = null;
    if (first) {
      undo = mayAsk(account, key, peer);
      asking.set(key, (asking.get(key) ?? 0) + 1);
    }
    let d;
    try {
      d = await client.address(account, network);
    } catch (e) {
      undo?.();
      if (e.reason === 'address_pool_empty') once('topup_pool_empty');
      if (e.reason === 'assignments_paused') once('topup_assignments_paused');
      if (e.reason === 'address_quota_reached') { // its own count of a day's addresses is used up: not a fault, and asking again soon does not help
        once('topup_address_cap');
        throw refuse('topup_address_limit');
      }
      throw e;
    } finally {
      if (first) {
        if (asking.get(key) > 1) asking.set(key, asking.get(key) - 1);
        else asking.delete(key);
      }
    }
    // from here on without a pause: what is remembered now is what this answer is compared with
    if (closing) throw new TopupError('down'); // R-U8: what is written now would stay on this machine; asked again, the next one gets the same address
    const pin = current(key);
    const a = d.address;
    const refused = () => {
      alert('topup_address_refused');
      return refuse('topup_address_refused');
    };
    /** What proves this address, when it can be this account's; else null. */
    const proves = (x) => {
      if (!plain(x) || typeof x.address !== 'string' || !ADDRESS_RE[family].test(x.address)) return null;
      const owner = owners.get(ownerKey(family, x.address));
      return owner === undefined || owner === account ? addressProven({ address: x.address, family, proof: x.proof, manifestKeys: config.manifest_keys, environment: config.environment }) : null; // never one address for two accounts
    };
    const same = (x, y) => addressKey(family, x) === addressKey(family, y);
    const by = plain(a) && a.family === family ? proves(a) : null;
    const old = a?.replaced ?? [];
    if (!by || !Array.isArray(old) || old.length > t.REPLACED_MAX || !old.every(proves)) throw refused();
    if (old.length && by !== 'active') throw refused();
    if (pin && !same(pin.address, a.address) && !old.some((x) => same(x.address, pin.address))) throw refused();
    if (first && by === 'active') {
      const { left, all } = leftInList(a.proof);
      if (left < all / 5) once('topup_addresses_low', DAY / 4); // while there is time to make the next list, away from any network
    }
    // oldest first, the one to show last: cut short by a crash, the rest follows at the next question
    for (const { address, assigned_at } of [...old].reverse().concat(a)) {
      if (owners.has(ownerKey(family, address))) continue;
      const at = now();
      const said = typeof assigned_at === 'string' ? Date.parse(assigned_at) : NaN;
      const p = { account, family, address, at, since: said > 0 && said <= at ? said : at }; // never later than now: the service passes over payments from before it
      store.addPin(p); // on disk before anyone sees it
      keepPin(p);
    }
    if (!same(current(key).address, a.address)) throw refused(); // back to one that was replaced
    checkedAt.delete(key);
    checkedAt.set(key, { at: mono(), tiers: new Map((Array.isArray(a.networks) ? a.networks : []).filter((n) => plain(n) && networks.has(n.network)).slice(0, networks.size).map((n) => [n.network, tiersOf(n.credit_tiers)])) });
    if (checkedAt.size > 50_000) checkedAt.delete(checkedAt.keys().next().value);
    return current(key);
  }

  // ------------------------------------------------------------------------------------------ what a person sees
  /** One answer shared by everyone for `ttl`; a failure is remembered for RETRY_MS, so nobody queues behind a dead service. */
  const shared = (load, ttl) => {
    let value = null;
    let at = -Infinity;
    let failedAt = -Infinity;
    let running = null;
    return async (anew = false) => {
      if (anew) at = failedAt = -Infinity;
      if (mono() - at < ttl) return value;
      if (mono() - failedAt < t.RETRY_MS) throw new TopupError('down');
      running ??= load().then((v) => { value = v; at = mono(); }, (e) => { failedAt = mono(); throw e; }).finally(() => { running = null; });
      await running;
      return value;
    };
  };

  /** What `p` gives, or a failure after `ms`; `p` itself goes on, and its answer serves the next one who asks. */
  const soon = (p, ms) => {
    let timer;
    return Promise.race([p, new Promise((_, no) => { timer = setTimeout(() => no(new TopupError('down')), ms); })]).finally(() => clearTimeout(timer));
  };

  let anyOpen = null; // of the last answer; null: none yet
  /** What a page may say a coin is worth: the service's display price, in its form and not above what the config believes, else null. Nothing is credited by it. */
  function priceOf(a, p) {
    if (a.stable || !plain(p) || !str(p.rate_e8, /^[1-9][0-9]{0,17}$/)) return null;
    const usd_micro = Number(BigInt(p.rate_e8) / 100n); // 0: less than a millionth of a dollar, which only the finer figure of IDYL's own token can say
    const at = timeOf(p.priced_at);
    return at !== null && BigInt(p.rate_e8) <= mostRate(a) ? { usd_micro, usd_e8: Number(p.rate_e8), at } : null;
  }
  /** An asset without its price once that is too old, or dated ahead. */
  const freshPrice = (p) => (p && Math.abs(now() - p.at) <= t.PRICE_MAX_MS ? p : null);
  const pricedNow = ({ price, ...a }) => (freshPrice(price) ? { ...a, price: { usd_micro: price.usd_micro, at: price.at } } : a);
  /** The assets of a network for one account: IDYL's own token first, only while it is live, with its logo, bonus and what is left of its day. */
  function assetsFor(account, assets) {
    const plain_ = assets.filter((a) => !a.own).map(pricedNow);
    const a = isLive() && seen && !ownDear ? assets.find((x) => x.own) : null; // seen: what is on its way is known
    if (!a) return plain_;
    const { rule, logo } = own.now;
    const p = rule.promo;
    const left = promoFor(account, p);
    const promo = left > 0 ? { bps: p.bps, per_account_usd_micro: p.per_account_usd_micro, left_usd_micro: left } : null;
    const price = freshPrice(a.own.price_e8);
    return [{ ...pricedNow(a), own: { logo, bonus_bps: rule.bps, promo, day: tokenDayOf(account), ...(price ? { price } : {}) } }, ...plain_];
  }
  const networksNow = shared(async () => {
    const [nets, watch] = await Promise.all([client.networks(), client.watchers()]);
    const list = Array.isArray(nets.networks) ? nets.networks.filter(plain) : null;
    const watchers = Array.isArray(watch.watchers ?? watch.networks) ? (watch.watchers ?? watch.networks).filter(plain) : null;
    if (!list || !watchers || nets.environment !== config.environment) throw new TopupError('bad_answer');
    let odd = false;
    const out = config.networks.map((n) => {
      const s = list.find((x) => x.network === n.network);
      const agrees = s && s.family === n.family && (n.family !== 'evm' || s.chain_id === n.chain_id);
      if (s && !agrees) odd = true;
      const w = watchers.find((x) => x.network === n.network)?.state;
      const assets = [];
      for (const a of assetsOf.get(n.network).values()) {
        const sa = agrees && Array.isArray(s.assets) ? s.assets.find((x) => plain(x) && (x.contract === null || typeof x.contract === 'string') && contractKey(x.contract) === contractKey(a.contract)) : null;
        if (!sa || sa.enabled !== true) continue;
        if (sa.decimals !== a.decimals || !str(sa.minimum_atomic, DIGITS) || (sa.program === 'token-2022') !== (a.program === 'token-2022')) {
          odd = true;
          continue;
        }
        const price = priceOf(a, sa.display_price);
        if (rules.isOwn({ network: n.network, contract: a.contract })) {
          if (price) ownPrice = String(price.usd_e8);
          const rate = plain(sa.display_price) && str(sa.display_price.rate_e8, /^[1-9][0-9]{0,17}$/) ? BigInt(sa.display_price.rate_e8) : null;
          if (rate !== null) ownDear = rate > mostRate(a);
          if (ownDear && isLive()) once('topup_token_price_high');
        }
        assets.push({ asset: a.asset, contract: a.contract, decimals: a.decimals, minimum_atomic: sa.minimum_atomic, stable: a.stable, ...(a.program ? { program: a.program } : {}), ...(price?.usd_micro ? { price } : {}), ...(rules.isOwn({ network: n.network, contract: a.contract }) ? { own: { price_e8: price ? { usd_e8: price.usd_e8, at: price.at } : null } } : {}) });
      }
      const on = agrees && s.enabled === true && w !== 'disabled' && assets.length > 0;
      const seconds = s?.finality?.expected_seconds;
      if (Number.isSafeInteger(seconds) && seconds >= 0) finalIn.set(n.network, seconds);
      return {
        network: n.network, name: n.name, family: n.family, chain_id: n.chain_id, state: !on ? 'off' : w === 'ok' ? 'ok' : 'delayed',
        expected_seconds: Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : null, credit_tiers: on ? tiersOf(s.credit_tiers) : [], assets: on ? assets : [],
      };
    });
    if (odd) once('topup_bad_answer');
    anyOpen = out.some((n) => n.state !== 'off');
    return out;
  }, t.NETWORKS_TTL_MS);

  const transferNow = shared(async () => {
    const d = await client.transferParams('solana');
    const height = Number(d.last_valid_block_height);
    if (!str(d.blockhash, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/) || !str(d.last_valid_block_height, DIGITS) || !Number.isSafeInteger(height) || height < 1) throw new TopupError('bad_answer');
    return { network: 'solana', blockhash: d.blockhash, last_valid_block_height: height };
  }, t.TRANSFER_TTL_MS);

  /** The service's reasons as the page's own. One it does not know says nothing. */
  const REASON = {
    waiting_for_price: 'price', price_not_trusted: 'price', price_limit: 'price', waiting_for_verification: 'verification', waiting_for_second_provider: 'verification', sources_disagree: 'verification', waiting_for_balance_proof: 'verification', checking_duplicate: 'verification', maturing: 'maturing',
    unknown_token: 'token_not_accepted', asset_not_enabled: 'token_not_accepted', below_minimum: 'below_minimum', duplicate: 'duplicate', rejected_duplicate: 'duplicate', unassigned_address: 'not_assigned', sent_from_own_address: 'not_assigned', before_assignment: 'not_assigned', returned_by_contract: 'not_assigned', transfer_failed: 'nothing_received', no_net_increase: 'nothing_received',
    not_in_final_chain: 'not_on_chain', not_on_chain: 'not_on_chain', rejected_by_operator: 'refused',
  };
  const FITS = { processing: ['price', 'verification', 'maturing'], failed: ['not_on_chain', 'refused'], not_accepted: ['token_not_accepted', 'below_minimum', 'duplicate', 'not_assigned', 'nothing_received', 'refused'] };
  const STATUS = { detected: 'seen', confirming: 'confirming', confirmed: 'processing', credited: 'processing', failed: 'failed', review: 'checking', ignored: 'not_accepted' };
  /** Service trouble of any kind is one answer for the person: top-ups are not available now. */
  const guarded = (fn) => async (...args) => {
    try {
      return await fn(...args);
    } catch (e) {
      if (e?.code === 'bad_request' || e?.code === 'topup_address_limit') throw e;
      if (e?.code === 'down') quietUntil = mono() + t.RETRY_MS;
      throw refuse('topup_unavailable');
    }
  };

  /** A call to the service for one person; only so many at once, so nobody's page can fill the memory with answers. The others wait in line. */
  let calls = 0;
  const line = []; // { go, until }
  let lineTimer = null;
  function serveLine() {
    clearTimeout(lineTimer);
    lineTimer = null;
    const at = mono();
    while (line.length && (at < quietUntil || line[0].until <= at)) line.shift().go(false);
    while (line.length && calls < t.PEOPLE_CALLS) {
      calls++;
      line.shift().go(true);
    }
    if (line.length) lineTimer = setTimeout(serveLine, 50).unref();
  }
  const forPerson = async (fn) => {
    if (mono() < quietUntil || line.length >= t.PEOPLE_LINE) throw refuse('topup_unavailable');
    const mine = new Promise((go) => { line.push({ go, until: mono() + t.PEOPLE_WAIT_MS }); });
    serveLine();
    if (!await mine) throw refuse('topup_unavailable');
    try {
      return await fn();
    } finally {
      calls--;
      serveLine();
    }
  };

  /** The account's deposits, newest first. `sender`: with the address each came from as the service names it, for the operator only. */
  async function depositsOf(account, cursor, { sender = false } = {}) {
    let d;
    try {
      const ask = () => client.deposits(account, { limit: 25, cursor });
      d = await (sender ? ask() : forPerson(ask));
    } catch (e) {
      if (e.reason === 'not_found' && cursor === null) return { deposits: [], next: null }; // no address yet, so no customer
      if (e.reason === 'invalid_request' && cursor !== null) throw refuse('bad_request');
      throw e;
    }
    if (!Array.isArray(d.deposits) || d.deposits.length > 25 || !(d.next_cursor == null || str(d.next_cursor, /^[\x21-\x7e]{1,512}$/))) throw new TopupError('bad_answer');
    const mine = new Map(); // identity → what the ledger has of it, anchored
    for (const e of ledger.paymentEvents(LEDGER_PREFIX, account)) {
      if (!e.anchored) continue;
      const { identity } = parseLedgerId(e.event_id);
      const m = mine.get(identity) ?? { sum: 0, taken: 0, bonus: 0, at: 0, early: false };
      mine.set(identity, { sum: m.sum + e.amount, taken: m.taken + e.taken_back, bonus: m.bonus + e.bonus, at: Math.max(m.at, e.applied_at), early: m.early || e.before_final });
    }
    const out = [];
    let waiting = false;
    const lane = early ? laneNow() : null;
    const day = dayOf(account);
    const coming = []; // still on their way: { row, identity, amount }
    for (const x of d.deposits) {
      // a row that is not this account's, or not the contract's, is not shown
      if (!plain(x) || x.customer_external_id !== account || !str(x.id, DEPOSIT_ID) || !str(x.network, NETWORK) || !str(x.txid, TXID) || !str(x.event_key, KEY) || !str(x.amount_atomic, DIGITS) || !Object.hasOwn(STATUS, String(x.status))) {
        once('topup_bad_answer');
        continue;
      }
      const identity = identityOf(x);
      const asset = x.token_contract === null || typeof x.token_contract === 'string' ? assetsOf.get(x.network)?.get(contractKey(x.token_contract)) : undefined;
      const got = mine.get(identity);
      if (['detected', 'confirming', 'confirmed', 'review'].includes(x.status) && !got) live?.arriving(x); // sooner than the stream says it
      const e = seen?.by.get(identity) ?? null; // still open here
      const v = { status: STATUS[x.status], reason: null, at: null, wait: null };
      const net = got ? got.sum - got.taken : 0;
      const more = e && e.due > net; // else the ledger is ahead of the last look
      const dollars = plain(x.usd) && str(x.usd.usd_micros, DIGITS) ? Number(x.usd.usd_micros) : null;
      const kind = e && kindOf(e);
      if (got && !more && (kind !== 'queue' || net === 0) && (e?.reason !== 'changed_event' || net > 0)) Object.assign(v, net > 0 ? { status: 'credited' } : { status: 'taken_back', reason: 'not_on_chain' });
      else if (e && kind === 'queue' && e.reason === 'limit') Object.assign(v, paused() !== null || held(e.t) ? { status: 'queued', reason: 'paused' } : { status: 'queued', reason: 'limit', at: creditedAt(identity, account) });
      else if (e?.reason === 'final' && kind === 'queue') Object.assign(v, { status: 'confirming', wait: e.wait });
      else if (e) Object.assign(v, { status: 'checking', reason: kind === 'incident' || (e.reason === 'doubted' && seen.open.incidents.some((o) => o.n && o.n.deposit === e.t.deposit)) ? 'person' : 'verification' });
      else if (Object.hasOwn(state.dismissed, `t:${identity}`)) Object.assign(v, { status: 'not_accepted', reason: 'refused' });
      else if (!asset) Object.assign(v, { status: 'not_accepted', reason: 'token_not_accepted' });
      else if (x.status === 'credited' && x.reversed !== true && dollars !== null && dollars < limits.dust_usd_micro) Object.assign(v, { status: 'not_accepted', reason: 'below_minimum' });
      else if (x.status === 'credited' && x.reversed === true) Object.assign(v, { status: 'taken_back', reason: 'not_on_chain' });
      else {
        const why = Object.hasOwn(REASON, String(x.status_reason)) ? REASON[x.status_reason] : null;
        if (FITS[v.status]?.includes(why)) v.reason = why;
        if (v.reason !== null && x.status_reason === 'waiting_for_second_provider') { // asked again every minute; its own words are not passed on
          const next = timeOf(x.next_check_at);
          if (next !== null && Math.abs(next - now()) < DAY) v.at = Math.max(next, now());
        }
        if (x.status === 'credited') waiting = true;
      }
      const steps = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
      const until = finalIn.get(x.network) ?? null; // finality, where the service credits sooner
      const moving = v.status === 'seen' || v.status === 'confirming';
      const worth = e ? e.amount : got ? null : dollars ?? (asset?.stable ? Number(BigInt(x.amount_atomic) * 1_000_000n / 10n ** BigInt(asset.decimals)) : null);
      if (moving && !e && worth !== null && early && x.final !== true && until > (steps(x.credit_expected_seconds) ?? Infinity)) v.wait = lane.wait(account, x.network, worth); // it will wait here: said from the start
      const usual = v.wait ? until : steps(x.credit_expected_seconds);
      out.push({
        id: x.id, network: x.network, asset: asset?.asset ?? null, amount: asset ? decimalOf(x.amount_atomic, asset.decimals) : null,
        txid: /^[A-Za-z0-9:_-]{1,128}$/.test(x.txid) ? x.txid : null,
        status: v.status, reason: v.reason, expected_at: v.at, expected_seconds: moving ? usual : null,
        confirmations: steps(x.confirmations), confirmations_required: (v.wait ? null : steps(x.credit_after_blocks)) ?? steps(x.confirmations_required), seen_at: timeOf(x.detected_at),
        credited_usd_micro: got ? net || got.sum : null, credited_at: got?.at ?? null, bonus_usd_micro: got?.bonus || null, total_usd_micro: (e?.t && e.due > net ? e.due : got ? net || got.sum : 0) || null,
        final: got ? !got.early && net > 0 : live?.tx.get(identity)?.final ?? x.final === true, waits_final: v.wait === 'always' ? null : v.wait,
        ...(sender ? { from_address: str(x.from_address, TXID) ? x.from_address : null } : {}),
      });
      if (moving && worth > 0) coming.push({ row: out.at(-1), identity, amount: worth, token: asset !== undefined && rules.isOwn({ network: x.network, contract: x.token_contract }) });
    }
    if (day && coming.length) { // the account's day keeps all or a part of one back for longer than the network does: said from the start too
      const { many, at } = day.until(coming.reverse());
      for (const { row, identity } of coming) {
        const all = at(identity);
        if (many) row.expected_seconds = null; // the network's time alone would be a promise that is not kept
        else if (all !== null && all > (row.seen_at ?? now()) + (row.expected_seconds ?? 0) * 1_000) row.expected_at = all;
      }
    }
    if (waiting) nudge();
    return { deposits: out, next: d.next_cursor ?? null };
  }

  const ops = {
    'topup.networks': async (account) => {
      const all = { paused: paused() !== null, at_once_usd_micro: config.limits.single_usd_micro === NO_CAP ? null : limits.single_usd_micro, min_usd_micro: limits.min_usd_micro, dust_usd_micro: limits.dust_usd_micro, before_final_usd_micro: early?.account_usd_micro ?? null, account_day_usd_micro: limits.account_day_usd_micro === Infinity ? null : limits.account_day_usd_micro };
      try {
        const list = await soon(networksNow(), t.NETWORKS_WAIT_MS);
        const lane = laneNow();
        return { enabled: true, up: true, ...all, networks: list.map((n) => ({ ...n, assets: assetsFor(account, n.assets), credit_tiers: cutToDay(cutTiers(n.credit_tiers, n.network, lane.room(null, n.network)), limits.account_day_usd_micro) })) };
      } catch {
        return { enabled: true, up: false, ...all, networks: [] };
      }
    },
    'topup.address': guarded(async (account, { network }, { peer = null } = {}) => {
      const n = networks.get(network);
      if (!n) throw refuse('bad_request');
      const key = pinKey(account, n.family);
      const answer = (pin) => {
        const day = dayOf(account);
        return { network, family: n.family, address: pin.address, credit_tiers: cutToDay(cutTiers(checkedAt.get(key)?.tiers.get(network) ?? [], network, laneNow().room(account, network)), day?.left ?? Infinity),
          day: day && { limit_usd_micro: limits.account_day_usd_micro, left_usd_micro: day.left, free_at: day.at() } };
      };
      const age = pins.has(key) ? mono() - (checkedAt.get(key)?.at ?? -Infinity) : Infinity;
      if (age < t.ADDRESS_FRESH_MS && !checkedAt.get(key)?.stale) return answer(current(key));
      try {
        return answer(await forPerson(() => askAddress(account, network, n.family, { peer })));
      } catch (e) {
        if (age < t.ADDRESS_RECHECK_MS && (e.code === 'down' || e.code === 'topup_unavailable')) return answer(current(key));
        throw e;
      }
    }),
    'topup.deposits': guarded((account, { cursor = null }) => depositsOf(account, cursor)),
    'topup.transfer': guarded(async (_account, { network }) => {
      if (!networks.has(network)) throw refuse('bad_request');
      if (config.environment !== 'mainnet') throw refuse('topup_unavailable'); // the page asks wallets for mainnet only
      return transferNow();
    }),
  };

  // ------------------------------------------------------------------------------------------ the operator (admin.js)
  /** An operator's step: the reading under way ends after its current event, then this runs. */
  const operator = (fn) => {
    operators++;
    return exclusive(async () => {
      operators--;
      return fn();
    });
  };
  function kindOf(e) {
    if (INCIDENTS.includes(e.reason)) return 'incident';
    if (e.reason === 'final') return now() - e.t.at >= t.STUCK_MS ? 'incident' : 'queue'; // no network takes a day
    if (e.reason === 'settle') return over.has(e.t.identity) ? 'incident' : 'queue';
    if (e.reason === 'doubted') return 'recheck';
    return checks.has(keyOf(e)) || e.n ? (stuck(e) ? 'incident' : 'recheck') : 'queue';
  }
  const reasonOf = (e) => (e.reason === 'limit' ? checks.get(keyOf(e))?.reason ?? 'limit' : e.reason === 'doubted' ? 'limit' : e.reason);
  /** Everything open, in the order of the stream. */
  const openList = () => (seen ? [...seen.open.credits, ...seen.open.takes, ...seen.open.incidents].sort((a, b) => (a.t ?? a.n).seq - (b.t ?? b.n).seq) : []);
  const idOf = (e) => e.t?.evt ?? e.n.id;
  const view = (e) => {
    const x = e.t ?? e.n;
    return { event_id: idOf(e), kind: kindOf(e), reason: reasonOf(e), at: x.at, account_id: x.account, amount: !e.t ? x.amount : e.due > e.net || e.reason === 'changed_event' ? e.due : e.due - e.net, credited: e.t ? e.net : 0, expected_at: e.reason === 'limit' ? creditedAt(x.identity) : null, network: x.network, txid: x.txid, deposit_id: x.deposit, ...(e.wait ? { waits_final: e.wait } : {}) };
  };
  /** Closes one for good. `amount`: what the ledger gave stays, nothing more is given; `keep`: nor is any of it taken back. */
  function dismiss(e) {
    const key = e.t ? `t:${e.t.identity}` : `e:${e.n.id}`;
    delete state.dismissed[key]; // closed again: it is the newest one
    state.dismissed[key] = e.t ? { at: now(), amount: e.net, keep: e.due <= e.net || e.reason === 'changed_event' } : { at: now(), digest: e.n.digest };
    if (e.n) live.notes.delete(e.n.id);
    const keys = Object.keys(state.dismissed); // in the order they were closed
    for (const old of keys.slice(0, Math.max(0, keys.length - t.CLOSED_MAX))) {
      delete state.dismissed[old]; // if the service still sends it, it is judged like a new one, within the limits
      once('topup_dismissals_dropped');
    }
  }
  const admin = {
    /** The first LIST_MAX open ones; the totals are of all. `read_to`: the newest event that was read and dealt with, 0 before the first reading is over. */
    topupHolds: async () => {
      const list = openList();
      const by_reason = {};
      for (const e of list) by_reason[reasonOf(e)] = (by_reason[reasonOf(e)] ?? 0) + 1;
      return { holds: list.slice(0, t.LIST_MAX).map(view), total: list.length, by_reason, paused: paused(), read_to: seen?.after ?? 0 };
    },
    /**
     * Every address of every account, as the payment service takes them back after a restore of its database (its contract, 7.1).
     * Read only, in parts: `from` is the `next` of the answer before.
     */
    topupAddresses: async ({ from = 0 } = {}) => {
      const all = [...pins].flatMap(([key, list]) => list.map((p, i) => ({
        customer_external_id: key.slice(0, 32), family: key.slice(33), address: p.address, assigned_at: new Date(p.since).toISOString(),
        ...(i < list.length - 1 ? { replaced_at: new Date(Math.max(p.since, list[i + 1].since)).toISOString() } : {}),
      })));
      const assignments = all.slice(from, from + t.EXPORT_MAX);
      const next = from + assignments.length;
      return { list: { format: 'cps-assignments-v1', environment: config.environment, project: null, assignments }, total: all.length, next: next < all.length ? next : null };
    },
    /** What was credited in the last 24 hours, largest first, with what is needed to look a payment up on its chain. */
    topupRecent: async () => {
      const list = recent.filter((e) => e.applied_at >= now() - DAY).sort((a, b) => b.amount - a.amount);
      const credits = list.slice(0, t.RECENT_MAX).map((e) => {
        const x = live?.tx.get(e.identity);
        const asset = x && rules.assetOf(x);
        return { at: e.applied_at, account_id: e.account_id, amount: e.amount, network: x?.network ?? null, txid: x?.txid ?? null, to_address: x?.to ?? null, asset: asset?.asset ?? null, token_contract: x?.contract ?? null, token_amount: asset ? decimalOf(String(x.atomic), x.decimals) : null, deposit_id: x?.deposit ?? null };
      });
      return { credits, total: list.length, credited_hour: day.hour, credited_day: day.credited };
    },
    /** One account's deposits with the sender's address, 25 at a time: `next` is the `cursor` for older ones. */
    topupDeposits: guarded(({ account_id, cursor = null }) => depositsOf(account_id, cursor, { sender: true })),
    /** The one switch, kept in the ledger: while it is on nothing is credited and nothing is taken back (it is also on after the ledger was restored from an older copy). Events are still read and queued. */
    topupPause: ({ paused: on }) => operator(async () => {
      const was = paused();
      const since = await ledger.pauseTopups(on);
      if (on !== (was !== null)) alert(on ? 'topup_paused' : 'topup_resumed');
      return { paused: since !== null, since };
    }),
    /** IDYL's own token: what the operator says of it (own-token.js). It counts at once, for the pages within one reading of the service's coins. */
    topupToken: (p) => operator(async () => {
      const was = own.now?.state ?? null;
      const first = await own.set(p);
      useOwn();
      for (const c of checks.values()) if (c.reason === 'price_out_of_range') c.next = mono(); // the highest price believed may be another now
      if (first) readAnew(); // payments in it that came before it was named were left out: the whole stream is read once more
      if (own.now.state !== was) alert(own.now.state === 'live' ? 'topup_token_live' : 'topup_token_off');
      networksNow(true).catch(() => {});
      look();
      return own.show();
    }),
    topupTokenShow: async () => {
      const day_ = recent.filter((e) => e.token && e.applied_at >= now() - DAY);
      return { ...own.show(), credited_day: day_.reduce((n, e) => n + e.amount, 0) };
    },
    /**
     * Closes one without crediting it (or what is still open of it), for good; or, by `reason`, all open ones with it. `count` repeats how many the
     * operator saw, so one that came in between is not closed unseen.
     */
    topupDismiss: ({ event_id, reason, count }) => operator(async () => {
      look();
      const list = openList().filter((e) => (event_id !== undefined ? idOf(e) === event_id : reasonOf(e) === reason));
      if (!list.length) throw refuse('no_such_hold');
      if (event_id === undefined && list.length !== count) throw refuse('amount_differs');
      for (const e of list) dismiss(e);
      save();
      look();
      return event_id !== undefined ? { event_id, dismissed: true } : { reason, dismissed: list.length };
    }),
  };

  function counts() {
    const n = { queue: 0, recheck: 0, incident: 0 };
    for (const e of openList()) n[kindOf(e)]++;
    return { holds: n.incident, queued: n.queue, rechecks: n.recheck, paused: paused() };
  }

  return {
    ops,
    admin,
    tick,
    start() {
      stopped = false;
      closing = false; // after a hand-over that did not take place (R-U9) it goes on
      client.open?.();
      stock(appliedNow()); // before the service has said a word
      plan(0);
    },
    async stop() {
      stopped = true;
      closing = true;
      clearTimeout(timer);
      client.close?.(); // a call under way ends now; a credit being anchored is waited for
      await chain;
    },
    /** Could somebody top up now? What the last readings say; asks nobody and waits for nothing. */
    takes() {
      networksNow().catch(() => {}); // for the next one who asks; at most one call per NETWORKS_TTL_MS
      return lastOk !== null && failures < t.DOWN_AFTER && badSince === null && mono() >= quietUntil && paused() === null && anyOpen !== false;
    },
    health: () => ({ state: badSince !== null ? 'bad_answer' : failures >= t.DOWN_AFTER ? 'down' : lastOk === null ? 'starting' : 'ok', since: badSince ?? (failures >= t.DOWN_AFTER ? downSince : null), last_ok_at: lastOk, full_since: next ? nextSince : null, credited_day: day.credited, credited_hour: day.hour, largest_day: day.largest, taken_back_day: day.taken, day_limit: config.limits.total_day_usd_micro === NO_CAP ? null : limits.total_day_usd_micro, take_back_limit: limits.take_back_day_usd_micro, not_final: seen?.not_final ?? null, ...counts() }),
  };
}
