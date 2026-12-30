// Billing's "Top up", one question on a screen: how much, which coin, which network (only where there are several), then this account's own
// address (text, QR code), and the payment until the balance has it. Markup only: data from account-api.js. The page only shows where to send:
// it never looks for a wallet in this browser and never calls one. Nothing is picked for the person where there is a choice, so nobody sends on a
// network they did not choose. Only what the ledger added is ever called credited; amounts, addresses and networks are shown as the gateway gave them.
import { h, fmtMicro } from './dom.js';
import * as W from './topup.js';
import { backMark, checkMark, coinMark, coinName, coinRank, copyMark, doneMark, formerName, networkMark, noticeMark, pairMark, setOwnLogo, symbolOf, tickerOf } from './topup-marks.js';
import { SUPPORT_MAIL, TOPUP_AWAY } from './text.js';
import { topupTerms } from './legal.js';

const POLL_MS = 10_000;
const LOOK_GAP_MS = 3_000; // coming back to the tab looks at once, but not again and again
const SLOW_MS = 4_000;
const LIVE_MAX = 3; // payments beside the address; all of them are in the list below
const ADDRESS_WAIT_MS = 25_000;
const TOKEN_PAGE = 'https://idylnetwork.com/token.html'; // where to buy IDYL's own token: our own page, never an address from an answer
const SVG = 'http://www.w3.org/2000/svg';

// ------------------------------------------------------------------------------------------------ words
const mins = (s) => Math.max(1, Math.round(s / 60));
const wait = (s) => (s < 60 ? 'under a minute' : s < 3600 ? `about ${mins(s)} minute${mins(s) === 1 ? '' : 's'}` : `about ${Math.round(s / 3600)} h`);
const dollars = (micro) => fmtMicro(micro).replace(/\.00$/, '');
/** A time of an answer, or null when it cannot be right: then none is said. */
const sane = (ms, now = Date.now()) => (Number.isFinite(ms) && ms > Date.UTC(2020, 0) && ms < now + 366 * 86_400_000 ? ms : null);
/** A moment as short as it can be said: the time alone when it is today. */
export function clock(ms, now = Date.now()) {
  const day = (x) => new Date(x).toDateString();
  return new Date(ms).toLocaleString('en-US', { ...(day(ms) === day(now) ? {} : { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit' });
}
const dated = (ms) => { const at = new Date(ms); const today = new Date(); return at.toDateString() === today.toDateString() ? `Today, ${clock(ms)}` : clock(ms) + (at.getFullYear() === today.getFullYear() ? '' : `, ${at.getFullYear()}`); };
/** status → [label, tone]: live = the network is at work on it, wait = it waits, ok = in the balance, bad = the person should look. */
const STATUS = {
  seen: ['Confirming', 'live'], confirming: ['Confirming', 'live'], processing: ['Confirming', 'live'], queued: ['Queued', 'wait'], checking: ['Being checked', 'wait'],
  credited: ['Credited', 'ok'], taken_back: ['Taken back', 'bad'], failed: ['Did not arrive', 'bad'], not_accepted: ['Not credited', 'bad'],
};
const WRITE = `write to ${SUPPORT_MAIL} with the transaction ID.`;
/** The gateway's reason codes in words: what happened, then what happens next or what to do. */
const REASON = {
  price: 'Waiting for a reliable exchange rate. It is credited automatically after that.',
  maturing: 'Newly mined coins need more time. They are credited automatically after that.',
  verification: 'It is being checked again and is credited automatically once everything agrees.',
  person: `IDYL is looking at it. Not settled within a day? Please ${WRITE}`,
  token_not_accepted: `This coin is not accepted on this network. For help, ${WRITE}`,
  below_minimum: 'Too small to be credited.',
  duplicate: 'The same payment is already counted. Nothing to do.',
  not_assigned: 'It was sent before this address was yours, or by IDYL itself.',
  nothing_received: 'The transaction did not bring the coins to your address. Check it in your wallet.',
  refused: `IDYL checked it and could not credit it. For help, ${WRITE}`,
  not_on_chain: 'The network dropped this payment. If the coins are still in your wallet, send them again.',
};
const DONE = new Set(['credited', 'taken_back', 'failed', 'not_accepted']);
const RETAKEN = 'It was credited early, then the network dropped the payment, so it left your balance again. If the coins are still in your wallet, send them again.';
const NOT_FINAL = 'You can use it now. The network is still making it final. Only if it drops the payment does the amount leave your balance again.';
/** Why a payment waits until its network makes it final. `early`: micro-USD of one account that may be credited before that. */
const UNTIL_FINAL = {
  amount: (early, full) => `${early ? `Payments the network has not made final yet are added at once up to ${dollars(early)} in total. ` : ''}This one goes above that, so it is added${full} once it is final.`,
  busy: (_, full) => `Many payments are arriving on this network, so this one is added${full} once the network has made it final.`,
  history: (_, full) => `The network dropped an earlier payment of yours, so this one is added${full} once the network has made it final.`,
};
const DAILY = (cap) => (cap ? `up to ${dollars(cap)} in any 24 hours` : 'in parts');
/**
 * What stands below a payment's status, or null. `smallest`: the least of its coin that is credited, in words; `early`: as UNTIL_FINAL has it;
 * `cap`: micro-USD one account is credited in 24 hours at most, null: no such limit.
 */
export function statusNote(d, { smallest = null, early = null, cap = null, now = Date.now() } = {}) {
  d = { ...d, expected_at: sane(d.expected_at, now), seen_at: sane(d.seen_at, now) };
  if (d.reason === 'below_minimum' && smallest) return `Too small to be credited: the smallest amount is ${smallest}. Small payments are not added together.`;
  if (d.status === 'seen' || d.status === 'confirming') {
    const later = d.expected_at !== null && d.expected_at > now; // the account's day holds back all or a part of it
    const why = UNTIL_FINAL[d.waits_final]?.(early, later ? '' : ' in full') ?? null;
    const rest = later ? ` Your balance gets ${DAILY(cap)}, so all of this payment is there by about ${clock(d.expected_at, now)}, by itself.` : '';
    const end = d.expected_seconds === null || d.seen_at === null ? null : sane(d.seen_at + d.expected_seconds * 1000, now);
    if (end === null) return (why ?? 'Credited automatically once the network confirms it.') + rest;
    if (later) return `${why ? `${why} ` : ''}${now < end ? `Confirmed around ${clock(end, now)}.` : 'The network takes longer than usual. Nothing is lost.'}${rest}`;
    return (why ? `${why} ` : '') + (now < end ? `Expected around ${clock(end, now)}, ${wait((end - now) / 1000)} from now.` : 'This one takes longer than usual. Nothing is lost: it is credited automatically.');
  }
  if (d.status === 'taken_back') return RETAKEN;
  if (d.status === 'credited') return d.final === false ? NOT_FINAL : null;
  if (d.status === 'processing' && !d.reason) return 'The network confirmed it. Your balance is next.';
  if (d.status === 'processing' && d.reason === 'verification' && d.expected_at !== null) {
    const left = Math.max(0, d.expected_at - now) / 1000;
    return `Your payment has arrived. A second independent source has to confirm it, then the full amount is credited automatically. Next check ${left < 90 ? 'within a minute or so' : `around ${clock(d.expected_at, now)}`}.`;
  }
  if (d.status !== 'queued') return REASON[d.reason] ?? null;
  const rest = d.credited_usd_micro ? `${fmtMicro(d.credited_usd_micro)}${d.total_usd_micro ? ` of ${fmtMicro(d.total_usd_micro)}` : ''} is in your balance. The rest is` : 'It is';
  if (d.reason === 'paused') return `Crediting is paused for the moment. ${rest} credited automatically when it resumes.`;
  if (d.expected_at === null) return `${rest} credited automatically${cap ? `, ${DAILY(cap)}` : ' as soon as possible'}.`;
  return `${rest} credited automatically${cap ? `, ${DAILY(cap)}: all of it` : ''} by about ${clock(d.expected_at, now)}.`;
}
/** The usual wait for `micro` by its size, in words; null: not known. */
export function usualWait(tiers, micro) {
  const tier = tiers.find(({ up_to_usd_micro: to }) => to === null || micro <= to);
  return tier ? wait(tier.expected_seconds) : null;
}

/** The amounts offered, in micro-USD; only those possible now are shown. */
const AMOUNTS = [10, 25, 50, 100, 500].map((n) => n * 1e6);
/** Dollars a person typed → micro-USD, or null. At most cents. */
export function dollarsTyped(text) {
  const t = String(text).trim().replace(/^\$\s*/, '');
  const cents = W.toAtomic(/^[1-9]\d{0,2}(,\d{3})+(\.\d*)?$/.test(t) ? t.replaceAll(',', '') : t, 2);
  return cents === null || cents > 10n ** 11n ? null : Number(cents) * 10_000;
}
/**
 * The most that can be chosen, in micro-USD: what the account's day still takes, in whole cents. `used`: not even the smallest amount
 * fits any more; one is still possible then and is added when the day has room again. `cap` null: no limit.
 */
export function mostNow({ cap, left = null, min = 0 }) {
  if (!cap) return { most: null, used: false };
  const rest = Math.floor(Math.min(cap, left ?? cap) / 10_000) * 10_000;
  return rest > 0 && rest >= min ? { most: rest, used: false } : { most: cap, used: true };
}
/** Why this amount cannot be chosen, or null. All in micro-USD. */
export function amountRefusal(micro, { min, most, cap }) {
  if (micro === null) return 'Type an amount in dollars, such as 75 or 75.50.';
  if (min && micro < min) return `The minimum is ${dollars(min)}.`;
  if (most !== null && micro > most) return most < cap ? `The most right now is ${dollars(most)}. Your balance gets up to ${dollars(cap)} in any 24 hours.` : `The most is ${dollars(cap)} in 24 hours.`;
  return null;
}
const PRICE_MAX_MS = 10 * 60_000; // an older price is none
const PRICE_POLL_MS = 60_000;
const HELD_MS = 5 * 60_000; // no longer than this under a resting pointer
const COPIED_MS = 2 * 60_000; // what was just copied stays on screen
/** A coin's price in 1e-8 dollars, IDYL's own token in its finer figure: { e8, at }, or null. */
const priceOf = (a) => (a.own?.price ? { e8: BigInt(a.own.price.usd_e8), at: a.own.price.at } : a.price ? { e8: BigInt(a.price.usd_micro) * 100n, at: a.price.at } : null);
const valueAt = (atomic, a) => Number((atomic * priceOf(a).e8) / 10n ** BigInt(a.decimals + 2));
/**
 * What to send for `micro` dollars, the one value everything on the address screen says: { micro, atomic, at, checked }. `atomic`: units of the coin, null
 * without a price of now; `at`: the time of the price they were worked out from; `checked`: of the last price they still fitted. A stablecoin: exactly
 * as many. Another one: rounded up to four digits (the price given is a little below the market already), but not above `most` by that rounding alone.
 * `shown`: the one on screen, kept while its coins still fit.
 */
export function quoteOf(micro, a, { most = null, shown = null, now = Date.now() } = {}) {
  const unit = 10n ** BigInt(a.decimals);
  if (a.stable) return { micro, atomic: (BigInt(micro) * unit) / 1_000_000n, at: null, checked: null };
  const known = priceOf(a);
  if (!known || sane(known.at, now) === null || now - known.at > PRICE_MAX_MS) return { micro, atomic: null, at: null, checked: null };
  const { at, e8: price } = known;
  const top = most !== null && micro <= most ? most : Infinity; // a larger sum is said to be larger, and is sent whole
  if (shown?.atomic && shown.micro === micro) {
    const value = valueAt(shown.atomic, a);
    if (value >= micro && value <= Math.min(top, micro * 1.02)) return { ...shown, checked: at };
  }
  const need = (BigInt(micro) * unit * 100n + price - 1n) / price;
  const step = 10n ** BigInt(Math.max(0, need.toString().length - 4));
  const up = ((need + step - 1n) / step) * step;
  return { micro, atomic: valueAt(up, a) <= top ? up : ((BigInt(top) * unit * 100n) / price / step) * step, at, checked: at };
}
/** `micro` for the waiting times: a coin's price may move a little before it is credited, but what fits the day still does. */
export const sizeOf = (micro, a, most) => (a.stable ? micro : most !== null && micro <= most ? Math.min(most, Math.round(micro * 1.01)) : Math.round(micro * 1.01));
/** What an amount of a stablecoin is worth in micro-USD; a coin's worth is not known here. */
const worth = (atomic, a) => (a.stable ? Number((atomic * 1_000_000n) / 10n ** BigInt(a.decimals)) : null);
/** The least that is credited at all: the gateway's own, or the payment service's for this coin where that is more. */
export function smallestOf(a, dust) {
  const own = BigInt(a.minimum_atomic);
  if (dust && a.stable && worth(own, a) <= dust) return dollars(dust);
  const least = `${W.fromAtomic(a.minimum_atomic, a.decimals)} ${tickerOf(a.asset)}`;
  return dust && !a.stable ? `${dollars(dust)}, and at least ${least}` : least;
}
// IDYL's own token (`own` on its asset): a bonus on top, and a day of its own.
const percent = (bps) => `${bps / 100}%`;
/** What `micro` dollars paid in it add on top, by the gateway's rule: the promo's rate as far as it goes for this account, then the ordinary one. */
export function bonusOn(own, micro) {
  const promo = own.promo ? Math.min(micro, own.promo.left_usd_micro) : 0;
  return Math.floor((promo * (own.promo?.bps ?? 0)) / 10_000) + Math.floor(((micro - promo) * own.bonus_bps) / 10_000);
}
/** The same in words, or null when there is none. */
export function bonusWords(own) {
  const usual = own.bonus_bps ? `+${percent(own.bonus_bps)} credit` : null;
  if (!own.promo) return usual && `${usual} on every top-up`;
  const { bps, left_usd_micro: left, per_account_usd_micro: all } = own.promo;
  return `+${percent(bps)} credit on your ${left < all ? 'next' : 'first'} ${dollars(left)}${usual ? `, then +${percent(own.bonus_bps)}` : ''}`;
}
/** Why nothing more can be added in it now, or null. */
export function ownFull(own, now = Date.now()) {
  const { used, account_day_usd_micro: cap } = own.day;
  const at = sane(own.day.free_at, now);
  if (!used) return null;
  return `${used === 'account' ? `Your ${dollars(cap)} in $IDYL for 24 hours are used or on their way` : used === 'any' ? 'What your account can add in 24 hours is used, in any coin' : '$IDYL top-ups are used up for everyone right now'}. ${at > now ? `Open again from about ${clock(at, now)}.` : 'It opens again by itself.'}`;
}

/** For our own tests with small payments: ?topup-test on the address lets this page choose less than the minimum. */
const testing = () => new URLSearchParams(globalThis.location?.search ?? '').has('topup-test');

/** What wallets and exchanges call a token on these networks. */
const ALIAS = { ethereum: 'ERC-20', bsc: 'BEP-20', tron: 'TRC-20' };
const aliasOf = (network, asset) => (asset.contract ? ALIAS[network.network] ?? null : null);
const listed = (words) => (words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0]);

/** A QR code as SVG nodes (dark on white, with its quiet zone), whatever the page's colours. */
export function qrCode(deps, text) {
  const rows = deps.encodeQR(text, 'raw', { border: 4 });
  const svg = document.createElementNS(SVG, 'svg');
  for (const [k, v] of Object.entries({ viewBox: `0 0 ${rows.length} ${rows.length}`, role: 'img', 'aria-label': 'QR code of the address', class: 'tu-qr', 'shape-rendering': 'crispEdges' })) svg.setAttribute(k, v);
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', rows.flatMap((row, y) => [...row].map((on, x) => (on ? `M${x} ${y}h1v1h-1z` : ''))).join(''));
  svg.append(path);
  return svg;
}
/** The address, its first and last characters brighter: those are the ones people compare. */
const addressParts = (a) => [h('b', { text: a.slice(0, 6) }), a.slice(6, -6), h('b', { text: a.slice(-6) })];
/** What a payment brought in all, its bonus included. */
const inBalance = (d) => (d.credited_usd_micro ?? 0) + (d.bonus_usd_micro ?? 0);
const cells = (rows) => h('dl', { class: 'tu-cells' }, rows.filter(Boolean).map(([k, v, sub]) => h('div', {}, h('dt', { text: k }), h('dd', {}, v, sub ? h('small', { text: sub }) : null))));
const outside = (url, text, label) => h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text, 'aria-label': label });
const offline = () => globalThis.navigator?.onLine === false;

/** What differs where the view is shown. */
const WORDS = { start: 'Start a chat', close: 'You can close this page', noCopy: (what) => `The browser did not allow copying. The ${what} is selected: copy it with your keyboard or menu.` };

/**
 * createTopupView({ api, terms, table, onCredited, signedOut, alive, again }) → { cards(topup) → nodes, idle() }
 *   terms: the account's, { version, top_up } or null (none in force); alive(): still on screen; onCredited(): the ledger added or took back something since the last look; again(): load
 *   Billing once more. IDYL Desktop shows this same view: copy(address, network), copyText(the amount) and words are its own.
 */
export function createTopupView({ api, terms, table, onCredited, signedOut, alive, again, loadDeps = () => import('../vendor/topup-deps.js'), copy: copyAddress = (address) => globalThis.navigator.clipboard.writeText(address), copyText = (text) => globalThis.navigator.clipboard.writeText(text), words = WORDS }) {
  let deps = null;
  const vendored = () => (deps ??= loadDeps().catch((e) => { deps = null; throw e; }));
  const ended = (r) => r.state === 'refused' && r.code === 'auth_failed' && (signedOut(), true);
  const estimate = h('p', { class: 'tu-estimate tu-lead muted' });
  const told = h('p', { class: 'sr', role: 'status' }); // what a screen reader hears; the same words stand on screen
  const say = (text) => { told.textContent = text; };
  const tryAgain = (fn) => h('button', { type: 'button', class: 'btn-ghost btn-sm', text: 'Try again', onclick: fn });

  // ---------------------------------------------------------------------------------------------- this account's payments
  /** Reads the newest payments again and again; `onChange` after every look: { rows, next, trouble, loaded }; `onMore`: something was credited. */
  function feed(onChange, onMore) {
    const seen = api.lastDeposits?.() ?? null; // on screen at once, then read anew
    const s = { rows: seen?.deposits ?? [], older: [], next: seen?.next ?? null, trouble: null, loaded: Boolean(seen) };
    let known = null; // payment id → [status, what was credited] at the last look
    let timer = null;
    let failed = 0;
    let at = 0;
    let looking = false;
    const all = () => [...s.rows, ...s.older.filter((d) => !s.rows.some((x) => x.id === d.id))];
    const tell = () => onChange({ ...s, rows: all() });
    async function look() {
      if (looking) return;
      clearTimeout(timer);
      if (!alive()) return stop();
      if (!document.hidden) {
        looking = true;
        at = Date.now();
        const r = await api.getDeposits();
        looking = false;
        if (!alive()) return stop();
        if (ended(r)) return;
        if (r.data) read(r.data);
        failed = r.data ? 0 : failed + 1;
        // one look that failed is not worth a word while the last answer is on screen
        s.trouble = r.data || (s.loaded && failed < 2) ? null : offline() ? 'You are offline.' : r.message;
        tell();
      }
      timer = setTimeout(look, POLL_MS);
    }
    function read(d) {
      s.rows = d.deposits;
      if (!s.older.length) s.next = d.next;
      s.loaded = true;
      if (known) {
        const more = s.rows.filter((x) => x.status !== 'taken_back').map((x) => inBalance(x) - (known.get(x.id)?.[1] ?? 0)).filter((n) => n > 0);
        const back = s.rows.some((x) => x.status === 'taken_back' && known.has(x.id) && known.get(x.id)[0] !== 'taken_back');
        const seen = s.rows.some((x) => !known.has(x.id) && !DONE.has(x.status));
        const words = [more.length ? `${more.map(fmtMicro).join(', ')} added to your balance.` : '', back ? 'A payment was taken back from your balance.' : '', seen ? 'Your payment was seen.' : ''].filter(Boolean).join(' ');
        if (words) say(words);
        if (more.length) onMore(); // so crediting goes on
        if (more.length || back) onCredited();
      }
      known = new Map(s.rows.map((x) => [x.id, [x.status, inBalance(x)]]));
    }
    async function more() {
      const r = await api.getDeposits({ cursor: s.next });
      if (!alive() || ended(r)) return;
      if (r.data) {
        s.older = s.older.concat(r.data.deposits);
        s.next = r.data.next;
      }
      s.trouble = r.data ? null : r.message;
      tell();
    }
    const back = () => { if (!document.hidden && Date.now() - at > LOOK_GAP_MS) look(); };
    function stop() {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', back);
      globalThis.removeEventListener('online', back);
    }
    document.addEventListener('visibilitychange', back);
    globalThis.addEventListener('online', back);
    return { look, more, now: () => ({ ...s, rows: all() }) };
  }

  /** Draws `nodes()` into `box` only when `key` changed, and leaves the focus where it was. */
  function redraw(box, key, nodes) {
    if (box.dataset.now === key) return;
    box.dataset.now = key;
    const at = box.contains(document.activeElement) ? [...box.querySelectorAll('a, button')].indexOf(document.activeElement) : -1;
    box.replaceChildren(...nodes().filter(Boolean));
    if (at >= 0) box.querySelectorAll('a, button')[at]?.focus();
  }

  function addFunds(topup) {
    const { networks, min_usd_micro: min, dust_usd_micro: dust, before_final_usd_micro: early = null, account_day_usd_micro: cap = null, paused: stopped = false } = topup;
    let paused = stopped;
    /** This account's day as topup.address said last: { left_usd_micro, free_at }; null: not known yet, or no limit. */
    let today = null;
    const times = new Map(); // network → its waiting times as topup.address said last: they follow this account's payments
    const timesOf = (n) => times.get(n.network) ?? n.credit_tiers;
    const least = testing() ? dust : min;
    const ownLimits = ({ day }) => ({ min: least, cap: day.account_day_usd_micro, ...mostNow({ cap: day.account_day_usd_micro, left: day.left_usd_micro, min: min ?? 0 }) });
    /** Of the coin that was chosen, else of any. */
    const limits = () => (chosenOwn() ? ownLimits(chosenOwn()) : { min: least, cap, ...mostNow({ cap, left: today?.left_usd_micro, min: min ?? 0 }) });
    const dayUsed = () => (chosenOwn() ? `${ownFull(chosenOwn()) ?? ''} What you send before that is safe and is added then.` : `Your ${dollars(cap)} for 24 hours are used. A new payment is safe and is added ${today?.free_at > Date.now() ? `from about ${clock(today.free_at)}` : 'as soon as there is room again'}.`);
    let amount = null; // micro-USD the person chose
    const usable = networks.filter((n) => n.assets.length);
    const away = networks.filter((n) => !n.assets.length).map((n) => n.name);
    const symbols = [...new Set(usable.flatMap((n) => n.assets.map((a) => a.asset)))].sort((a, b) => coinRank(a) - coinRank(b) || a.localeCompare(b));
    const ownAsset = usable.flatMap((n) => n.assets).find((a) => a.own) ?? null; // IDYL's own token; its `own` is kept up to date by freshen()
    if (ownAsset) setOwnLogo(ownAsset.own.logo);
    /** `own` of IDYL's token when that is the coin chosen, else null. */
    const chosenOwn = () => (ownAsset && answered.has('coin') && coin === ownAsset.asset ? ownAsset.own : null);
    /** Reads prices and what is left in IDYL's own token again. False: no answer. */
    async function freshen(anew = false) {
      const r = await api.getNetworks?.(anew ? { now: true } : undefined);
      if (!r?.data?.up) return false;
      let own = null;
      for (const n of r.data.networks) for (const a of n.assets) {
        const old = nameOf(n.network)?.assets.find((x) => x.asset === a.asset && x.contract === a.contract);
        if (old) old.price = a.price;
        if (old && old === ownAsset && a.own) old.own = own = a.own;
      }
      if (ownAsset && !own) ownAsset.own = { ...ownAsset.own, gone: true }; // switched off since
      return true;
    }
    const nameOf = (id) => networks.find((n) => n.network === id);
    const capOf = (d) => (ownAsset && d.asset === ownAsset.asset ? ownAsset.own.day.account_day_usd_micro : cap);
    const smallest = (d) => { const a = nameOf(d.network)?.assets.find((x) => x.asset === d.asset); return a ? smallestOf(a, dust) : null; };
    const what = (d) => [h('strong', { text: d.amount ? `${d.amount} ${tickerOf(d.asset)}` : 'Unknown coin' }), ` on ${nameOf(d.network)?.name ?? d.network}`];
    const linkOf = (d) => { const url = W.explorerUrl(nameOf(d.network), d.txid); return url ? outside(url, 'Transaction ↗', 'View this transaction in a public explorer') : null; };

    // -------------------------------------------------------------------------------------------- the history
    const history = h('div', { class: 'tu-history' }, h('p', { class: 'muted', role: 'status', text: 'Loading…' }));
    function historyRow(d) {
      const [label, tone] = STATUS[d.status];
      const part = d.credited_usd_micro && d.status !== 'taken_back' ? d.credited_usd_micro : null;
      const note = statusNote(d, { smallest: smallest(d), early, cap: capOf(d) });
      return h('li', { class: 'tu-row', dataset: { status: d.status } }, pairMark(d.asset ?? '', d.network),
        h('div', { class: 'tu-what' }, h('p', {}, what(d)), h('p', { class: 'tu-when' }, sane(d.seen_at) ? dated(d.seen_at) : null, sane(d.seen_at) && linkOf(d) ? ' · ' : null, linkOf(d))),
        h('div', { class: 'tu-worth' }, part ? h('p', { class: 'tnum', text: `+${fmtMicro(part)}${d.status === 'queued' && d.total_usd_micro ? ` of ${fmtMicro(d.total_usd_micro)}` : ''}` }) : null, part && d.bonus_usd_micro ? h('p', { class: 'tnum tu-extra', text: `+${fmtMicro(d.bonus_usd_micro)} bonus` }) : null,
          h('p', { class: `tu-status is-${tone}` }, tone === 'ok' ? doneMark() : null, d.status === 'queued' && part ? 'Partly credited' : label)),
        note ? h('p', { class: 'tu-why', text: note }) : null);
    }
    const drawHistory = ({ rows, next, trouble, loaded }) => redraw(history, JSON.stringify([rows, next, trouble, loaded, rows.map((d) => statusNote(d))]), () => [
      trouble ? h('div', { class: 'tu-note', role: 'alert' }, h('p', { text: `${trouble} A payment you already sent is not lost: it is credited all the same.` }), loaded ? null : tryAgain(() => list.look())) : null,
      rows.length ? h('ul', { class: 'tu-rows' }, rows.map(historyRow)) : loaded ? h('p', { class: 'muted', text: 'No payments yet. Yours shows up here by itself soon after you send it.' }) : null,
      next ? h('button', { type: 'button', class: 'btn-ghost btn-sm', text: 'Show older payments', onclick: (e) => { e.target.disabled = true; list.more(); } }) : null,
    ]);

    // -------------------------------------------------------------------------------------------- the payment being made
    let live = null; // { box, before: ids known when the address was opened, asked: ids known when the amount was chosen, none: no address to send to }
    function follow(d) {
      const note = statusNote(d, { smallest: smallest(d), early, cap: capOf(d) });
      const [label, tone] = STATUS[d.status];
      if (d.status === 'credited') {
        return h('div', { class: 'tu-live is-ok', dataset: { status: d.status } }, doneMark(),
          h('div', {}, h('p', { class: 'tu-live-title', text: label }), h('p', { class: 'muted' }, h('strong', { text: `${fmtMicro(inBalance(d))} added to your balance` }), d.bonus_usd_micro ? ` (${fmtMicro(d.credited_usd_micro)} + ${fmtMicro(d.bonus_usd_micro)} bonus)` : null, ' for ', what(d), note ? `. ${note}` : null)),
          h('a', { class: 'btn-ghost btn-sm', href: '#chat', text: words.start }));
      }
      if (tone === 'bad') return h('div', { class: 'tu-live is-bad', dataset: { status: d.status } }, noticeMark(), h('div', {}, h('p', { class: 'tu-live-title', text: label }), h('p', { class: 'muted' }, what(d)), note ? h('p', { text: note }) : null));
      return h('div', { class: `tu-live is-${tone}`, dataset: { status: d.status } }, h('span', { class: `tu-pulse is-${tone}` }),
        h('div', {}, h('p', { class: 'tu-live-title', text: d.status === 'queued' && d.credited_usd_micro ? 'Partly credited' : label }), h('p', { class: 'muted' }, what(d), note ? `. ${note}` : null)));
    }
    /** The payments that do not belong beside this address: over already, or on their way in another coin or network. */
    const old = (rows, network, asset) => new Set(rows.filter((d) => !['seen', 'confirming', 'processing'].includes(d.status) || d.network !== network.network || d.asset !== asset.asset).map((d) => d.id));
    function drawLive({ rows, loaded }) {
      if (!live) return;
      const { box, before } = live;
      if (before === null) live.before = old(rows, live.network, live.asset);
      const mine = rows.filter((d) => !live.before.has(d.id));
      if (loaded) live.asked ??= new Set(rows.map((d) => d.id));
      // the amount on screen is on its way: nothing more to say about it. Not another coin or network, nor a payment sent for the amount before this one.
      const forThis = (d) => d.network === live.network.network && d.asset === live.asset.asset && STATUS[d.status][1] !== 'bad' && live.asked && !live.asked.has(d.id);
      live.paid = mine.some(forThis);
      live.fits?.();
      redraw(box, JSON.stringify([live.none, mine, mine.map((d) => statusNote(d))]), () => [
        ...mine.slice(0, LIVE_MAX).map(follow),
        mine.some((d) => !DONE.has(d.status)) ? h('p', { class: 'muted tu-close', text: `${words.close}: it is credited all the same.` }) : null,
        mine.length || live.none ? null : h('div', { class: 'tu-live' }, h('span', { class: 'tu-pulse' }), h('div', {}, h('p', { class: 'tu-live-title', text: 'Waiting for your payment' }), live.soon, h('p', { class: 'muted', text: `It shows up here by itself. ${words.close}.` }))),
      ]);
    }
    const list = feed((s) => { drawHistory(s); drawLive(s); live?.times?.(s.rows); }, () => { paused = false; panel.querySelector('.is-paused')?.remove(); live?.facts?.(); });

    // -------------------------------------------------------------------------------------------- choose, then pay
    const panel = h('div', { class: 'tu-panel' });
    const pausedNote = () => (paused ? h('p', { class: 'tu-note is-paused', role: 'status', text: 'Crediting is paused for the moment. Payments are safe: they wait and are credited automatically when it resumes.' }) : null);
    let turn = 0;
    /** How much: fixed amounts, or an own one. `onPick(micro)`. */
    function amounts({ labelled, onPick }) {
      const lim = limits();
      const set = AMOUNTS.filter((x) => !amountRefusal(x, lim));
      const own = amount !== null && !set.includes(amount);
      const input = h('input', { id: 'tu-own-sum', type: 'text', inputmode: 'decimal', autocomplete: 'off', 'aria-describedby': 'tu-own-hint tu-own-why' });
      if (own) input.value = String(amount / 1e6);
      const why = h('p', { class: 'tu-note', role: 'alert', id: 'tu-own-why' });
      const typing = h('div', { class: 'tu-ownsum' }, h('label', { for: 'tu-own-sum', text: 'Amount in US dollars' }),
        h('div', { class: 'tu-ownrow' }, h('span', { class: 'tu-dollar' }, input), h('button', { type: 'button', class: 'btn-ghost', text: 'Continue', onclick: once(take) })),
        h('p', { class: 'muted', id: 'tu-own-hint', text: `From ${dollars(lim.min || 10_000)}${lim.most === null ? '' : ` to ${dollars(lim.most)}`}.` }), why);
      typing.hidden = !own;
      const tile = (value, text, onclick) => h('button', { type: 'button', class: 'tu-tile', dataset: { amount: value }, text, onclick: once(onclick) });
      const tiles = [...set.map((x) => tile(String(x / 1e6), dollars(x), () => { typing.hidden = true; mark(String(x / 1e6)); onPick(x); })),
        tile('other', 'Other amount', () => { typing.hidden = false; mark('other'); input.focus(); input.select(); })];
      const mark = (value) => { for (const b of tiles) b.setAttribute('aria-pressed', String(b.dataset.amount === value)); };
      mark(own ? 'other' : amount === null ? null : String(amount / 1e6));
      function take() {
        const micro = dollarsTyped(input.value);
        why.textContent = (chosenOwn() && micro > limits().most ? `In $IDYL the most right now is ${dollars(limits().most)}.` : amountRefusal(micro, limits())) ?? '';
        if (why.textContent) { input.setAttribute('aria-invalid', 'true'); return input.focus(); }
        onPick(micro);
      }
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); once(take)(); } });
      input.addEventListener('input', () => { why.textContent = ''; input.removeAttribute('aria-invalid'); });
      const less = lim.used ? dayUsed() : chosenOwn() ? `In $IDYL up to ${dollars(lim.cap)} in any 24 hours${lim.most < lim.cap ? `, ${dollars(lim.most)} of it right now` : ''}. For more, choose another coin.` : lim.most !== null && lim.most < cap ? `Your balance gets up to ${dollars(cap)} in any 24 hours, ${dollars(lim.most)} of it right now.` : null;
      return h('div', { class: 'tu-amounts' }, h('div', { class: 'tu-sums', role: 'group', 'aria-labelledby': labelled }, tiles), typing, less ? h('p', { class: 'muted tu-less', text: less }) : null);
    }
    /** Scrolls the account page itself and nothing around it: down to an element's end, or (start) to its beginning. */
    function reveal(el, start = false) {
      const view = panel.closest('.ac-view, .view'); // the page here, the window's part in IDYL Desktop
      if (!view) return;
      const [v, e] = [view.getBoundingClientRect(), el.getBoundingClientRect()];
      if (start ? e.top < v.top || e.top > v.top + v.height / 3 : e.bottom > v.bottom) view.scrollTop += start || e.height > v.height ? e.top - v.top - 16 : e.bottom - v.bottom + 16;
    }
    /** Brings the payment page up where its QR code or address would lie below the edge; on a very small screen as far as the QR code needs. */
    function inView() {
      const view = panel.closest('.ac-view, .view');
      const [sheet, qr] = [panel.querySelector('.tu-address'), panel.querySelector('.tu-qrframe')];
      if (!view || !qr) return;
      const v = view.getBoundingClientRect();
      if (sheet.getBoundingClientRect().bottom > v.bottom) view.scrollTop += panel.getBoundingClientRect().top - v.top - 12;
      view.scrollTop += Math.max(0, qr.getBoundingClientRect().bottom - v.bottom + 12);
    }
    // One question at a time: amount → coin → network → pay. Every step is an entry of the browser's history, so its Back goes back one question
    // too. A question left by Back is asked again; one opened from its chip at the top changes that one answer and returns.
    const STEPS = ['amount', 'coin', 'network', 'pay'];
    let run; // marks the history entries of this way through the questions, so `trail` is exactly what they are
    const trail = ['amount'];
    let at = 0;
    /** The history entry the browser is at becomes the first question's, whatever led there; nothing is known to be ahead of it. */
    function begin() {
      run = `${Date.now()}-${Math.random()}`;
      trail.length = 1;
      at = 0;
      globalThis.history.replaceState({ ...globalThis.history.state, funds: run, at }, '');
    }
    begin();
    let editing = false;
    let leaving = 0; // until when the browser is on its way to another step: a second click of a double one does not count
    const answered = new Set();
    let coin = null; // the gateway's symbol
    let net = null; // the network's id
    const offers = (symbol) => usable.filter((n) => n.assets.some((a) => a.asset === symbol)).map((network) => ({ network, asset: network.assets.find((a) => a.asset === symbol) }));
    function nextStep() {
      if (!answered.has('amount')) return 'amount';
      if (!answered.has('coin')) return 'coin';
      const on = offers(coin);
      if (on.length === 1) { net = on[0].network.network; answered.add('network'); } // no choice to make: the payment page names the network
      return answered.has('network') ? 'pay' : 'network';
    }
    /** The browser's history, `by` entries on; it answers with popstate a moment later. If it does not, `step` is opened as a new entry: a click always leads on. */
    let unanswered;
    function travel(by, step = null) {
      leaving = Date.now() + 500;
      clearTimeout(unanswered);
      if (step) unanswered = setTimeout(() => { if (alive()) go(step); }, 1000);
      globalThis.history.go(by);
    }
    /** What a click on a step does, once: not while the step is being left, nor as the second half of a double click that opened it. */
    const once = (fn) => (e) => { if (Date.now() >= leaving && !(e?.detail > 1)) fn(e); };
    function go(step) {
      clearTimeout(unanswered);
      trail.length = at + 1;
      trail.push(step);
      at++;
      globalThis.history.pushState({ funds: run, at }, '');
      show(step, 'next');
    }
    /**
     * On to the next open question. After a change that is the page it was made from, still ahead in the history, so Back goes the same way as before.
     * Not when the network is open again for another coin: the payment page behind it was the coin's before, so the browser's Forward must not lead there.
     */
    function forward() {
      editing = false;
      const step = nextStep();
      const path = coin && offers(coin).length === 1 ? ['amount', 'coin', 'pay'] : STEPS;
      const to = path.indexOf(step);
      if ((step !== 'network' || net) && path.slice(0, to + 1).every((s, i) => trail[i] === s)) travel(to - at, step);
      else go(step);
    }
    function change(step) {
      editing = true;
      travel(trail.indexOf(step) - at, step);
    }
    const onBack = () => {
      clearTimeout(unanswered);
      if (!alive()) return globalThis.removeEventListener('popstate', onBack);
      leaving = 0;
      const now = globalThis.history.state; // where the browser is; the event of a link to this very address has no state of its own, though its entry stays
      if (now?.funds !== run) { // a new entry for this page, or one left of an earlier way
        const open = at > 0;
        begin();
        editing = false;
        answered.clear();
        if (open) show('amount', 'back');
        return;
      }
      const to = now.at;
      if (to === at) return;
      const step = trail[to];
      if (to > at) for (const s of trail.slice(0, to)) answered.add(s);
      else if (!editing) for (const s of STEPS.slice(STEPS.indexOf(step))) answered.delete(s);
      const dir = to > at ? 'next' : 'back';
      at = to;
      editing = false;
      show(step, dir);
    };
    globalThis.addEventListener('popstate', onBack);

    /** What was chosen before this step, small; each leads back to its question. */
    function chips(step) {
      const chip = (id, label, ...inside) => h('button', { type: 'button', class: 'tu-chip', dataset: { change: id }, 'aria-label': `Change ${id}: ${label}`, title: `Change ${id}`, onclick: once(() => change(id)) }, ...inside);
      const before = STEPS.slice(0, STEPS.indexOf(step));
      return h('nav', { class: 'tu-chips', 'aria-label': 'Your choices' },
        h('button', { type: 'button', class: 'tu-back', 'aria-label': 'Back one step', onclick: once(() => travel(-1)) }, backMark()),
        before.includes('amount') ? chip('amount', dollars(amount), dollars(amount)) : null,
        before.includes('coin') ? chip('coin', symbolOf(coin), coinMark(coin), symbolOf(coin)) : null,
        before.includes('network') && offers(coin).length > 1 ? chip('network', nameOf(net).name, networkMark(net), nameOf(net).name) : null);
    }
    let kept = null; // the payment page left last: what was sent there still counts when it opens again
    /** Draws a step. `dir`: 'next' | 'back', the side it comes in from; null: the first look, which takes no focus. */
    function show(step, dir) {
      turn++;
      if (live) kept = live;
      live = null;
      if (step === 'coin' && kept) kept = { ...kept, before: null }; // a coin is chosen anew: what is over by then does not stand beside its address
      panel.dataset.step = step;
      const title = h('h3', { class: 'tu-title', id: `tu-title-${step}`, tabindex: '-1' });
      const body = h('div', { class: `tu-step${dir ? ` is-${dir}` : ''}` });
      if (step === 'pay') {
        const { network, asset } = offers(coin).find((x) => x.network.network === net);
        pay(network, asset, title, body);
      } else body.replaceChildren(...{ amount: askAmount, coin: askCoin, network: askNetwork }[step](title));
      panel.replaceChildren(...[step === 'amount' ? null : chips(step), pausedNote(), body].filter(Boolean));
      if (!dir) return;
      title.focus({ preventScroll: true });
      reveal(panel.closest('.ac-card'), true);
      inView();
    }
    function askAmount(title) {
      title.textContent = 'How much do you want to add?';
      return [title, estimate, amounts({ labelled: title.id, onPick: (micro) => { amount = micro; answered.add('amount'); forward(); } })];
    }
    const row = ({ data, mark, name, sub, side, current, onclick }) => h('li', {}, h('button', { type: 'button', class: 'tu-choice', dataset: data, 'aria-current': current ? 'true' : null, onclick: once(onclick) },
      mark, h('span', { class: 'tu-choice-name' }, h('b', { text: name }), sub ? h('small', { text: sub }) : null),
      h('span', { class: 'tu-choice-side' }, side)));
    const chooseCoin = (s) => { if (coin !== s) { coin = s; net = null; answered.delete('network'); } answered.add('coin'); forward(); };
    const buyOwn = () => outside(TOKEN_PAGE, 'Buy $IDYL ↗', 'Buy $IDYL: opens the token page of idylnetwork.com');
    /** IDYL's own token, first and marked, with what it adds on top. It can be chosen only for what its day still takes; anything else is said here, before an address. */
    function ownRow() {
      const li = h('li', { class: 'tu-own-coin' });
      const draw = () => {
        const { own, asset } = ownAsset;
        const lim = ownLimits(own);
        const full = own.gone ? '$IDYL cannot be used for top-ups right now.' : ownFull(own);
        const large = !full && amount > lim.most;
        const inside = [coinMark(asset), h('span', { class: 'tu-choice-name' }, h('b', { text: coinName(asset) }), h('small', { text: bonusWords(own) ?? 'on Solana' })),
          h('span', { class: 'tu-choice-side' }, bonusWords(own) ? h('span', { class: 'tu-plus', text: `+${percent(own.promo?.bps ?? own.bonus_bps)}` }) : null)];
        const upTo = `Up to ${dollars(lim.cap)} in any 24 hours${lim.most < lim.cap ? `, ${dollars(lim.most)} of it right now` : ''}`;
        li.replaceChildren(
          full || large ? h('div', { class: `tu-choice is-own${full ? ' is-full' : ''}` }, inside)
            : h('button', { type: 'button', class: 'tu-choice is-own', dataset: { token: asset }, 'aria-current': coin === asset ? 'true' : null, onclick: once(() => chooseCoin(asset)) }, inside),
          h('div', { class: 'tu-own-foot' }, h('p', { text: full ?? (large ? `${upTo}. You chose ${dollars(amount)}.` : `${upTo}.`) }),
            large ? h('button', { type: 'button', class: 'btn-ghost btn-sm', id: 'tu-own-fit', text: `Top up ${dollars(lim.most)} in $IDYL`, onclick: once(() => { amount = ownLimits(ownAsset.own).most; chooseCoin(asset); }) }) : null, full ? null : buyOwn()));
      };
      draw();
      const mine = turn;
      /** Read again while the row is looked at: it may fill up, and open again. */
      const follow = async (anew) => {
        const was = JSON.stringify(ownAsset.own);
        if (!document.hidden) await freshen(anew).catch(() => {});
        if (mine !== turn || !alive()) return;
        if (JSON.stringify(ownAsset.own) !== was) draw();
        setTimeout(follow, PRICE_POLL_MS, false);
      };
      follow(true);
      return li;
    }
    function askCoin(title) {
      title.textContent = 'Which coin do you send?';
      return [title,
        h('ul', { class: 'tu-choices', 'aria-labelledby': title.id }, symbols.map((s) => {
          if (s === ownAsset?.asset) return ownRow();
          const on = offers(s);
          return row({ data: { token: s }, mark: coinMark(s), name: coinName(s), sub: [tickerOf(s) === coinName(s) ? null : tickerOf(s), formerName(s) && `was ${formerName(s)}`].filter(Boolean).join(' · '), current: coin === s,
            side: on.length > 1 ? `${on.length} networks` : `on ${on[0].network.name}`,
            onclick: () => chooseCoin(s) });
        })),
        away.length ? h('p', { class: 'muted', text: `Not available right now: ${listed(away)}. Payments already sent there are not lost.` }) : null,
        h('details', { class: 'tu-all' }, h('summary', { text: 'All coins, networks and contracts' }),
          table('Accepted coins', ['Coin', 'Network', 'Contract'], usable.flatMap((n) => n.assets.map((a) => [symbolOf(a.asset), n.name, a.contract ? h('code', { class: 'tu-code', text: a.contract }) : 'The network’s own coin']))),
          h('p', { class: 'muted', text: 'Only these exact coins count. One with the same name but another contract is not credited. Logos are trademarks of their owners.' }))].filter(Boolean);
    }
    function askNetwork(title) {
      const t = symbolOf(coin);
      title.textContent = `Which network do you send ${t} on?`;
      return [title, h('p', { class: 'muted tu-lead', text: 'Your wallet or exchange asks the same question when you send. Choose the same network there and here.' }),
        h('ul', { class: 'tu-choices', 'aria-labelledby': title.id }, offers(coin).map(({ network, asset }) => {
          const time = limits().used ? null : usualWait(timesOf(network), sizeOf(amount, asset, limits().most)) ?? (network.expected_seconds === null ? null : wait(network.expected_seconds));
          return row({ data: { network: network.network }, mark: networkMark(network.network), name: network.name, sub: aliasOf(network, asset), current: net === network.network,
            side: network.state === 'delayed' ? 'slow right now' : time, onclick: () => { net = network.network; answered.add('network'); forward(); } });
        })),
        h('details', { class: 'tu-all' }, h('summary', { text: 'Not sure which one?' }),
          h('p', { class: 'muted', text: `Start sending ${t} in your wallet or exchange and look for “Network”. Take one that is in this list as well. If yours is not here, go back and choose another coin.` }))];
    }

    async function pay(network, asset, title, body) {
      const mine = turn;
      const here = () => mine === turn && alive();
      const ticker = tickerOf(asset.asset);
      const symbol = symbolOf(asset.asset);
      const alias = aliasOf(network, asset);
      const where = `${network.name}${alias ? ` (${alias})` : ''}`;
      let quote = null; // what to send, as it stands on screen: the amount, Copy and what is said of them come from it alone
      let copiedAt = -Infinity;
      let quotedAt = 0;
      let tiers = timesOf(network);
      const number = () => W.fromAtomic(quote.atomic, asset.decimals);
      const place = h('div', { class: 'tu-place' });
      const facts = h('div', { class: 'tu-facts' });
      const soon = h('p', { class: 'tu-soon' });
      const liveBox = h('div', { class: 'tu-livebox' });
      const same = kept?.network.network === network.network && kept.asset.asset === asset.asset ? kept : null;
      live = { box: liveBox, before: same?.before ?? (list.now().loaded ? old(list.now().rows, network, asset) : null), network, asset, soon, fits: () => drawFits(), facts: () => drawFacts() };
      const over = (micro, lim = limits()) => !lim.used && lim.most !== null && micro > lim.most;
      const usual = (micro) => (limits().used || over(micro) ? null : usualWait(tiers, sizeOf(micro, asset, limits().most)) ?? (network.expected_seconds === null ? null : wait(network.expected_seconds)));
      function drawFacts() {
        if (live.paid && facts.childElementCount && !asset.own) return; // what the next payment in our own token earns changes with this one
        const { micro } = quote;
        const time = usual(micro);
        const adds = `${asset.stable ? '' : 'about '}${dollars(micro)}${asset.own && bonusOn(asset.own, micro) ? ' and its bonus' : ''}`;
        soon.textContent = `${paused ? `Adds ${adds} to your balance when crediting resumes.` : over(micro) ? `Adds ${adds} to your balance, in parts.` : time ? `Adds ${adds} to your balance, usually ${time} after you send.`
          : limits().used && !asset.own && today?.free_at > Date.now() ? `Adds ${adds} to your balance from about ${clock(today.free_at)}.` : `Adds ${adds} to your balance once the network has confirmed it.`}${network.state === 'delayed' ? ` ${network.name} is slow right now, so it may take longer. Nothing is lost.` : ''}`;
        facts.replaceChildren(cells([
          ['What counts', 'The value when it is confirmed', asset.stable ? 'One dollar a coin, or its market value if that is lower.' : `The price of ${symbol} moves until then.`],
          ['Sent another amount?', 'Nearly any amount is credited', limits().cap ? `Up to ${dollars(limits().cap)} in any 24 hours, the rest later by itself.` : null],
          asset.own && bonusWords(asset.own) ? ['Bonus', bonusWords(asset.own), 'It comes with each payment. If a payment is taken back, so is its bonus.'] : null,
          ['This address', 'Yours alone, and it stays the same', 'Use it as often as you like.'],
        ]));
      }

      // the amount: what to type into the wallet or exchange, to copy, and to change without touching the address
      const value = h('p', { class: 'mono tu-value', id: 'tu-sum', 'aria-labelledby': 'tu-sum-label' });
      const under = h('p', { class: 'muted tu-under' });
      const extra = asset.own ? h('p', { class: 'tu-extra', id: 'tu-bonus' }) : null;
      const buy = asset.own ? h('p', { class: 'muted tu-buy' }, 'No $IDYL yet? ', buyOwn()) : null;
      /** What an amount of our own token brings in all, only while nothing was sent: another payment may take the promo's part first. */
      function drawOwn() {
        if (!asset.own) return;
        const more = live.paid || asset.own.gone ? 0 : bonusOn(asset.own, quote.micro);
        extra.textContent = more ? `You get about ${dollars(quote.micro + more)} in credit: ${dollars(quote.micro)} + ${dollars(more)} bonus${asset.own.promo ? ', if no other $IDYL payment of yours counts first' : ''}.` : '';
        buy.hidden = Boolean(asset.own.gone || ownFull(asset.own));
      }
      const fits = h('div', { class: 'tu-fits', role: 'status' });
      const copySum = h('button', { type: 'button', class: 'btn-ghost btn-sm tu-copy', id: 'tu-copy-sum', 'aria-label': 'Copy amount' }, copyMark(), 'Copy');
      const sumBox = h('div', { class: 'tu-sum' }, h('p', { class: 'tu-label', id: 'tu-sum-label', text: 'Amount' }), h('div', { class: 'tu-sumrow' }, value, copySum), extra, under, buy, fits);
      let undoSum;
      copySum.addEventListener('click', async () => {
        clearTimeout(undoSum);
        copiedAt = Date.now();
        try {
          await copyText(number());
          copySum.replaceChildren(checkMark(), 'Copied');
          say(`Amount copied: ${number()} ${ticker}.`);
        } catch {
          globalThis.getSelection()?.selectAllChildren(value.firstElementChild);
          copySum.textContent = 'Selected';
          say(words.noCopy('amount'));
        }
        undoSum = setTimeout(() => { copySum.replaceChildren(copyMark(), 'Copy'); }, 2500);
      });
      /** Another amount; the address stays. */
      function setAmount(micro) {
        amount = micro;
        copiedAt = -Infinity;
        live.asked = null;
        drawLive(list.now());
        drawSum(true);
        const chip = panel.querySelector('[data-change=amount]');
        chip.textContent = dollars(micro);
        chip.setAttribute('aria-label', `Change amount: ${dollars(micro)}`);
        say(`Send ${value.textContent} on ${network.name}.`);
      }
      /** The coins on screen stay while they are on their way, just copied or under the pointer, as long as their price is not too old. */
      function held() {
        if (quote.atomic === null || (!asset.stable && Date.now() - quote.checked > PRICE_MAX_MS)) return false;
        return live.paid || Date.now() - copiedAt < COPIED_MS || ((sumBox.matches(':hover') || sumBox.contains(document.activeElement)) && Date.now() - quotedAt < HELD_MS);
      }
      function drawSum(picked = false) {
        if (picked || !quote || !held()) {
          quote = quoteOf(amount, asset, { most: limits().most, shown: picked ? null : quote });
          quotedAt = Date.now();
        }
        const known = quote.atomic !== null;
        value.replaceChildren(...(known ? [h('b', { text: number() }), ` ${ticker}`] : [h('b', { text: `${dollars(quote.micro)} worth of ${symbol}` })]));
        copySum.hidden = !known; // "50" pasted where ETH is asked for would be 50 ETH
        const fee = 'If your exchange takes its fee out of this, less arrives.';
        under.textContent = asset.stable ? fee : known ? `About ${dollars(quote.micro)} at the price of ${clock(quote.at)}. ${fee}` : `Your wallet or exchange shows how much ${symbol} that is.`;
        drawFits();
        drawFacts();
      }
      /** Only when not all of the amount can be added now; nothing about a payment that is on its way already. */
      function drawFits() {
        const lim = limits();
        drawOwn();
        redraw(fits, live.paid ? '' : JSON.stringify([lim, today, quote.micro]), () => (live.paid ? [] : lim.used ? [h('p', { text: dayUsed() })] : !over(quote.micro, lim) ? [] : [
          h('p', { text: `Only ${dollars(lim.most)} of it can be added now: your balance gets up to ${dollars(lim.cap)}${asset.own ? ' in $IDYL' : ''} in any 24 hours. The rest follows by itself.` }),
          h('button', { type: 'button', class: 'btn-ghost btn-sm', id: 'tu-fit', text: `Send ${dollars(lim.most)} instead`, onclick: () => { setAmount(limits().most); title.focus({ preventScroll: true }); } })]));
      }
      /** A coin's price, read again while its address is open. The amount never changes under a finger or right after it was copied. */
      let priceTimer;
      async function readPrice() {
        clearTimeout(priceTimer);
        if (!here()) return document.removeEventListener('visibilitychange', readPrice);
        if (document.hidden) return; // read when the page is looked at again
        await freshen();
        if (!here()) return;
        clearTimeout(priceTimer);
        priceTimer = setTimeout(readPrice, PRICE_POLL_MS);
        const was = shut;
        if (closed()) return;
        drawSum();
        if (!was) return;
        say('You can send $IDYL again.');
        agreed();
      }
      let shut = false; // the notice of closed() stands there
      /** IDYL's own token has no room now, or was switched off: said in place of the address, unless a payment is on its way already; it goes when there is room again. → is it so */
      function closed() {
        const why = !asset.own || (live.paid && !shut) ? null : asset.own.gone ? '$IDYL cannot be used for top-ups right now.' : ownFull(asset.own);
        const stood = shut;
        shut = why !== null;
        if (!why) return false;
        if (stood && place.querySelector('#tu-own-closed p')?.dataset.why === why) return true;
        live.none = true;
        drawLive(list.now());
        place.replaceChildren(h('div', { class: 'ac-problem', id: 'tu-own-closed', role: 'alert' }, h('p', { dataset: { why }, text: `${why} Do not send any now. What was sent already is not lost: it is added when there is room again.` }),
          h('button', { type: 'button', class: 'btn-ghost btn-sm', text: 'Choose another coin', onclick: once(() => change('coin')) })));
        return true;
      }
      title.append('Send ', symbol, ' on ', network.name, ...(alias ? [' ', h('span', { class: 'muted', text: alias })] : []));
      drawSum();
      if (!asset.stable) { document.addEventListener('visibilitychange', readPrice); readPrice(); }
      const former = formerName(asset.asset);
      body.replaceChildren(
        h('header', { class: 'tu-head' }, pairMark(asset.asset, network.network), h('div', {}, title,
          h('p', { class: 'tu-warning', role: 'note' }, h('strong', { text: `Send only ${symbol}, only on ${network.name}.` }), ` Choose ${where} in your wallet or exchange too. Sent any other way, the money can be lost.${former ? ` ${coinName(asset.asset)} is the coin formerly called ${former}; some wallets still show the old name.` : ''}${network.family === 'ton' ? ' No memo or comment is needed.' : ''}`))),
        liveBox, place,
        h('details', { class: 'tu-all' }, h('summary', { text: 'Good to know' }), facts,
          asset.contract ? h('p', { class: 'muted' }, `Token contract of ${symbol}, only to check that yours is the right one. Never send to the contract itself.`, h('code', { class: 'tu-code', text: asset.contract })) : null));

      agreed();

      /** The address, or first the tick. `changed`: other Terms are in force than those this page asked for. */
      function agreed(changed = false) {
        const ask = topupTerms(terms, { acceptTerms: api.acceptTerms, ended, onNewer, changed, onAgreed: () => { terms = { ...terms, top_up: true }; if (!ask.isConnected) return; title.focus({ preventScroll: true }); start(); } });
        if (!ask) return start();
        live.none = true; // no address yet, so nothing to wait for
        drawLive(list.now());
        place.replaceChildren(ask);
      }

      /** The gateway refused by its Terms: reads what it asks of this account now and goes on with that. False: nothing new to go by. */
      async function onNewer() {
        const now = await api.getAccount();
        if (!here() || ended(now)) return true;
        const next = now.data?.terms;
        if (!now.data || (!next && !terms) || (next && next.version === terms?.version && next.top_up === terms.top_up)) return false;
        terms = next;
        title.focus({ preventScroll: true });
        agreed(true);
        return true;
      }

      /** The place of the QR code until it is drawn, as high as with it, so nothing moves then. */
      function qrPlace() { return h('div', { class: 'tu-qrbox' }, h('div', { class: 'tu-qrframe is-empty' }), h('p', { class: 'muted', 'aria-hidden': 'true', text: '\u00a0' })); }
      function start() {
        const code = vendored().catch(() => null);
        const load = async () => {
          if (asset.own) {
            await freshen(true);
            if (!here() || closed()) return;
            drawSum();
          }
          const label = () => h('p', { class: 'tu-label', id: 'tu-address-label', text: `Your ${network.name} address` });
          const slow = h('p', { class: 'tu-value', role: 'status', text: 'Getting your address…' });
          place.replaceChildren(h('div', { class: 'tu-address is-loading', 'aria-busy': 'true' }, qrPlace(), h('div', { class: 'tu-own' }, sumBox, label(), slow, h('span', { class: 'tu-ghost' }))));
          live.none = false;
          drawLive(list.now());
          inView();
          const later = setTimeout(() => { slow.textContent = offline() ? 'You are offline. It shows up when you are back.' : 'Still getting it. This takes longer than usual…'; }, SLOW_MS);
          let limit;
          const r = await Promise.race([api.getTopupAddress(network.network), new Promise((done) => { limit = setTimeout(() => done({ state: 'error' }), ADDRESS_WAIT_MS); })]);
          clearTimeout(later);
          clearTimeout(limit);
          if (!here() || ended(r)) return;
          if (r.code === 'terms_required' && await onNewer()) return; // newer Terms since this page read the account
          const address = r.data?.network === network.network ? r.data.address : null;
          if (!address) {
            live.none = true;
            drawLive(list.now());
            const full = r.code === 'topup_address_limit'; // no new address today: asking again soon does not help, another coin may have one already
            place.replaceChildren(h('div', { class: 'ac-problem', role: 'alert' },
              h('p', { text: `${offline() ? 'You are offline.' : r.data || !r.message ? 'Your address could not be shown.' : r.message} Do not send anything until you see your address.` }),
              full ? h('button', { type: 'button', class: 'btn-ghost btn-sm', text: 'Choose another coin', onclick: once(() => change('coin')) }) : tryAgain(load)));
            return;
          }
          const learn = (d) => {
            tiers = d.credit_tiers.length ? d.credit_tiers : network.credit_tiers;
            times.set(network.network, tiers);
            today = d.day ? { ...d.day, free_at: sane(d.day.free_at) } : null;
            drawSum();
          };
          learn(r.data);
          // what can be added at once changes with every payment and when one is final: the times on screen follow
          const open = (rows) => rows.map((d) => [d.id, d.status, d.final ?? null, d.waits_final ?? null, d.credited_usd_micro]).join();
          let was = open(list.now().rows);
          live.times = async (rows) => {
            const is = open(rows);
            if (is === was) return;
            was = is;
            if (asset.own && await freshen(true) && here()) drawSum(); // what is on its way has used its part of the promo and of the day
            const again = await api.getTopupAddress(network.network);
            if (here() && again.data?.credit_tiers.length && again.data.address === address) learn(again.data);
          };
          const qr = qrPlace();
          const text = h('p', { class: 'mono tu-value', id: 'tu-address', 'aria-labelledby': 'tu-address-label' }, addressParts(address));
          const copy = h('button', { type: 'button', class: 'btn-gold', id: 'tu-copy' }, copyMark(), 'Copy address');
          let undo;
          copy.addEventListener('click', async () => {
            clearTimeout(undo);
            try {
              await copyAddress(address, network.network);
              copy.replaceChildren(checkMark(), 'Copied');
              say(`Address copied. Send only ${symbol}, only on ${network.name}.`);
            } catch {
              globalThis.getSelection()?.selectAllChildren(text);
              copy.textContent = 'Selected: copy it now';
              say(words.noCopy('address'));
            }
            undo = setTimeout(() => { copy.replaceChildren(copyMark(), 'Copy address'); }, 2500);
          });
          place.replaceChildren(h('div', { class: 'tu-address' }, qr, h('div', { class: 'tu-own' },
            sumBox, label(), text, copy)));
          say(`Your ${network.name} address is ready.`);
          code.then((d) => { qr.replaceChildren(...(d ? [h('div', { class: 'tu-qrframe' }, qrCode(d, address)), h('p', { class: 'muted', text: 'Address only, without the amount' })] : [h('p', { class: 'muted', text: 'The QR code could not be loaded. Copy the address instead.' })])); });
        };
        load();
      }
    }

    show('amount', null);
    if (list.now().loaded) drawHistory(list.now());
    list.look();
    idle = () => !live && at === 0 && !panel.querySelector('[aria-pressed=true], details[open]') && !panel.contains(document.activeElement);
    return [
      h('section', { class: 'ac-card tu-card', id: 'add-balance' }, h('div', { class: 'ac-heading' }, h('h2', { text: 'Top up' }), min ? h('p', { class: 'muted', text: `Minimum ${dollars(min)}` }) : null), panel, told),
      h('section', { class: 'ac-card', id: 'payments' }, h('h2', { text: 'Your payments' }), history,
        h('details', { class: 'tu-all' }, h('summary', { text: 'A payment is missing?' }),
          h('p', { class: 'muted', text: `See in your wallet or exchange that it was sent and confirmed, and on which network. If it is not here an hour later, ${WRITE} Coins sent on a network that is not offered here cannot always be recovered.` }))),
    ];
  }

  let idle = () => true;
  return {
    /** Nobody is choosing or paying here right now. */
    idle: () => idle(),
    // Refresh just the example. Keep the amount, payment details and keyboard focus intact.
    setEverydayPrice(priceIn, priceOut, pro) {
      const n = W.everydayMessages(priceIn, priceOut);
      const headline = n && `$10 of credit ≈ ${n.toLocaleString('en-US')} Everyday ${n === 1 ? 'message' : 'messages'}`;
      const detail = 'Private · Standard. One question and reply per new chat. Length and rates vary.'
        + (pro ? ' Assumes 700 uncached input tokens and 1,000 output tokens per message, including reasoning.' : '');
      if (estimate.textContent === (n ? headline + ' ' + detail : '')) return;
      estimate.replaceChildren(...(n ? [h('strong', { text: headline }), ' ' + detail] : []));
    },
    cards(topup) {
      if (topup.up && topup.networks.some((n) => n.assets.length)) return addFunds(topup);
      return [h('section', { class: 'ac-card', id: 'add-balance' }, h('h2', { text: 'Top up' }),
        h('p', { role: 'status', text: TOPUP_AWAY }),
        topup.enabled ? h('p', { class: 'muted', text: 'A payment you already sent is not lost: it is credited when this works again.' }) : null, tryAgain(again))];
    },
  };
}
