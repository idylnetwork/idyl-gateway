// Studio's videos (ST15, protocol v0.38): what the measured config sells, the operator's switch, and every order from the app to its last question.
// studio-service.js speaks with the service; the ledger (orders.js there) keeps the orders, the money and the switch. Here in memory is only what may be
// lost: the request until it is sent, when an answer came last, and the files for a quarter of an hour.
//
// Every order that stands in the ledger is looked at by one timer of its own, and step() says what its state needs:
//   held     waits for one of the two places in which an order is sent; everything that stops new orders is looked at right before it goes out
//   doubt    nobody has its number: repeated with the same key if the service takes one key for one order, else it ends free
//   running  asked about until its bill is certain, and its file is here or is not to be had (ST15d, ST15k)
//   paid, billed   asked about a few times more: what the service pays back goes back (ST15e), and a file that is missing is tried again (ST15f)
//   free     only where nobody named a bill: asked about for a day more, and a bill that comes is ours (rows 15, 21)
// After the last version of a hand-over nothing is asked or charged here: the next machine does it (ST15b).
//
// Config `studio`: { host, files_hosts, keep_balance?, files_days, key_minutes?, offers: [{ id, name, tier, model, at, resolution, price_unit, durations, ratios,
//   reference?, frames?, supports_nsfw?, max_prompt?, off? }] }
//   price_unit    what a second costs the person, micro-USD. What it costs us stands in IDYL_PROVIDER_PRICES under `studio:<id>`, out_usd_micro_per_m (in_usd_micro_per_m is not read; the map takes no 0)
//   keep_balance  so much of our balance there is kept for the pictures, micro-USD; files_days: so long the service keeps a file, by its own word
//   key_minutes   so long it takes the same key for the same order, measured; left out: it was not, and nothing is repeated
//   off           listed and not sold, until a release says otherwise
import crypto from 'node:crypto';
import { P, ERR } from './protocol.js';
import { NoFile } from './studio-service.js';
import { usualOf as usualFor } from '../../ledger/src/orders.js';
import { HOST_RE } from '../../provider-tee/src/providers/outside.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Times and technical bounds, all of our own. */
export const STUDIO_BOUNDS = Object.freeze({
  poll: 5_000, // between two questions about an order that runs, growing up to
  pollMost: 30_000,
  settle: 10 * MIN, // ST15d: for a file after our first try, for a cost to be named or taken back after a failure
  day: DAY, // ST15k: an order ends by time a day after it was sent,
  answered: HOUR, //   and after an hour of answers
  silent: HOUR, // without one: an alert
  after: Object.freeze([MIN, 10 * MIN, HOUR, 6 * HOUR, DAY]), // ST15d, ST15e: asked again so long after the end, when the file is here, or when it ended free without a bill
  follow: 3 * DAY, // and while it is not: at growing distances, until then
  followFirst: MIN,
  followMost: 6 * HOUR,
  perAccount: 4, // ST15l: under way
  places: 64,
  placesKept: 16, // of them only for accounts that have none under way
  placeMost: 30 * MIN,
  sending: 2,
  files: 2, // fetched at once, one for an account
  filesKept: 128 * 1024 * 1024,
  filesKeptMs: 15 * MIN,
});

const only = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k));
const ID = /^[a-z0-9][a-z0-9_.-]{0,79}$/;
const NAME = /^[\x21-\x7e]([\x20-\x7e]{0,62}[\x21-\x7e])?$/;
const count = (n, most) => Number.isSafeInteger(n) && n >= 1 && n <= most;
const unique = (a) => new Set(a).size === a.length;
const costName = (id) => `studio:${id}`;

/** What is wrong with the measured config's `studio` (check-release.mjs refuses the release), or null. Absent: no Studio. */
export function studioProblem(config) {
  const c = config?.studio;
  if (c === undefined) return null;
  const bad = (why) => `studio_bad: ${why}`;
  if (!only(c, ['host', 'files_hosts', 'keep_balance', 'files_days', 'key_minutes', 'offers'])) return bad('a field nobody knows');
  if (!Array.isArray(c.files_hosts) || c.files_hosts.length > 8 || ![c.host, ...c.files_hosts].every((h) => typeof h === 'string' && HOST_RE.test(h))) return bad('host, files_hosts: plain DNS names');
  for (const [k, most] of [['keep_balance', 1e9], ['files_days', 365], ['key_minutes', 1440]]) if ((c[k] !== undefined || k === 'files_days') && !count(c[k], most)) return bad(k);
  if (!Array.isArray(c.offers) || c.offers.length < 1 || c.offers.length > P.STUDIO.MODELS_MAX) return bad('offers: 1 to 128');
  if (!unique(c.offers.map((o) => o?.id))) return bad('offers: the same id twice');
  const taken = new Set([...(Array.isArray(config.catalog) ? config.catalog : []).map((o) => o?.id), config.pictures?.offering, config.pictures?.route?.id, config.dictation?.offering, config.captcha?.offering, ...(config.pictures_open?.ways ?? []).map((w) => w?.offering), 'web-search', 'captcha']);
  for (const o of c.offers) {
    if (!only(o, ['id', 'name', 'tier', 'model', 'at', 'resolution', 'price_unit', 'durations', 'ratios', 'reference', 'frames', 'supports_nsfw', 'max_prompt', 'off'])) return bad('an offer has a field nobody knows');
    if (typeof o.id !== 'string' || !ID.test(o.id) || taken.has(o.id)) return bad('id: a name of its own');
    if (typeof o.name !== 'string' || !NAME.test(o.name)) return bad(`${o.id}: name`);
    if (!['standard', 'unrestricted'].includes(o.tier)) return bad(`${o.id}: tier`);
    if (![o.model, o.at, o.resolution].every((x) => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(x)) || o.resolution.length > 16) return bad(`${o.id}: model, at, resolution: the service's names`);
    if (!count(o.price_unit, 10_000_000)) return bad(`${o.id}: price_unit: micro-USD for a second`);
    if (!Array.isArray(o.durations) || !o.durations.length || !unique(o.durations) || !o.durations.every((s) => count(s, P.STUDIO.SECONDS_MAX))) return bad(`${o.id}: durations: seconds`);
    if (!Array.isArray(o.ratios) || !o.ratios.length || o.ratios.length > 16 || !unique(o.ratios) || !o.ratios.every((r) => /^\d{1,2}:\d{1,2}$/.test(r))) return bad(`${o.id}: ratios`);
    for (const k of ['reference', 'frames', 'supports_nsfw', 'off']) if (o[k] !== undefined && o[k] !== true) return bad(`${o.id}: ${k}: true, or left out`);
    if (o.frames && !o.reference) return bad(`${o.id}: frames: only beside reference`);
    if (o.max_prompt !== undefined && !count(o.max_prompt, P.STUDIO.PROMPT_MAX)) return bad(`${o.id}: max_prompt`);
  }
  return null;
}

/**
 * The measured block checked against the cost prices (R-C1). An offer without one, or sold at or below it, is not sold; the others are, and orders that
 * run are followed whatever is sold. → null (no block) | { off: 'bad_config' } | { host, files, keep, filesMs, keyMs, offers, unused: [{ id, why }] }
 */
export function studioOf(config, costs) {
  if (config?.studio === undefined) return null;
  if (studioProblem(config)) return { off: 'bad_config', offers: [], unused: [] };
  const c = config.studio;
  const unused = [];
  const offers = [];
  for (const o of c.offers) {
    const usual = costs?.get(costName(o.id))?.price_out;
    const why = !(usual > 0) ? 'no_cost_price' : o.price_unit <= usual ? 'below_cost' : null;
    if (why) unused.push({ id: o.id, why });
    else offers.push(Object.freeze({ ...o, usual, offering: Object.freeze({ id: o.id, kind: 'order', price_in: 0, price_out: o.price_unit, usual, default_max_tokens: 1, routes: Object.freeze([o.id]) }) }));
  }
  return Object.freeze({ host: c.host, files: Object.freeze([...c.files_hosts]), keep: c.keep_balance ?? 0, filesMs: c.files_days * DAY, keyMs: (c.key_minutes ?? 0) * MIN, offers: Object.freeze(offers), unused });
}

/** Nothing is sold: for a release whose block is gone or not right, while orders of an earlier one are open. The operator can list them and end them by hand. */
export const NO_STUDIO = Object.freeze({ host: null, files: Object.freeze([]), keep: 0, filesMs: 30 * DAY, keyMs: 0, offers: Object.freeze([]), unused: Object.freeze([]) });

/** The admin op's payload: {} shows; on: false, the accounts that may, or 'everybody'; without, with: offers taken off, and back on; orders: list the open ones; end: one by hand. */
export const studioPayloadOk = (p) => {
  const ids = (v, re, most) => Array.isArray(v) && v.length <= most && unique(v) && v.every((x) => typeof x === 'string' && re.test(x));
  const hex = /^[0-9a-f]{32}$/;
  return only(p, ['on', 'without', 'with', 'orders', 'end']) && (p.on === undefined || p.on === false || p.on === 'everybody' || (ids(p.on, hex, 1_000) && p.on.length > 0)) &&
    ['without', 'with'].every((k) => p[k] === undefined || ids(p[k], ID, P.STUDIO.MODELS_MAX)) && (p.orders === undefined || p.orders === true) &&
    (p.end === undefined || (only(p.end, ['request_id', 'cost']) && hex.test(p.end.request_id ?? '') && Number.isSafeInteger(p.end.cost) && p.end.cost >= 0));
};

const hash = (...parts) => crypto.createHash('sha256').update(parts.join('\n')).digest('hex');
/** The order in the ledger: of this account and the app's own id, neither of which can be read from it. */
const requestOf = (accountId, id) => hash('idyl-studio-order', accountId, id).slice(0, 32);
/** One order's key at the service. It comes from the app's id alone, so the app can have the same request repeated after a start; the id itself is not sent. */
const keyOf = (id) => hash('idyl-studio-key', id);
const printOf = (p) => hash('idyl-studio-print', p.id, JSON.stringify([p.model, p.prompt, p.duration, p.ratio ?? null, p.reference ?? null, p.lastFrame ?? null])).slice(0, 32);

const isOpen = (o) => ['held', 'sent', 'doubt', 'running'].includes(o.state);
/** refuse: the code the app gets. */
const no = (refuse) => Object.assign(new Error(refuse), { refuse });

/** Why an order ended free, for the person. `again`: nothing was ordered or billed, so a new one is no second one. */
const NOW_NOT = 'Videos are not available right now. Nothing was ordered, and you were not charged.';
const ENDS = Object.freeze({
  declined: { again: true, error: 'The service declined this request. You were not charged.' },
  refused: { again: true, error: 'The service does not take these settings. You were not charged.' },
  busy: { again: true, error: 'The service is busy. Nothing was ordered, and you were not charged.' },
  stopped: { again: true, error: 'This model was switched off before your video was ordered. You were not charged.' },
  restart: { again: true, error: 'IDYL was updated before your video was ordered. You were not charged.' },
  made_nothing: { again: true, error: 'The service could not make this video. You were not charged.' },
  in_doubt: { error: 'We could not learn whether the service took this order. You were not charged.' },
  no_bill: { error: 'The service named no bill for this video within a day. You were not charged, and it can no longer be fetched.' },
  by_hand: { error: 'This order was ended. You were not charged.' },
});
/** Billed, and no file that we could hand out will ever come: what such an end is called in the ledger → what the person reads. */
const AS_IF_NONE = 'You paid what the service billed, without a share for us. If it pays something back, you get it back.';
const NEVER = Object.freeze({
  file_large: `This video is larger than ${P.STUDIO.FILE_BYTES / 1024 / 1024} MiB, so IDYL cannot hand it out. ${AS_IF_NONE}`,
  file_kind: `What the service made is not a video that IDYL can hand out. ${AS_IF_NONE}`,
});
const BILLED_FOR_NOTHING = 'The service could not make this video and billed it all the same. You paid its bill, without a share for us. If it pays something back, you get it back.';

/** So many at once, in the order they came. */
function createPlaces(most) {
  const waiting = [];
  let used = 0;
  const next = () => {
    while (used < most && waiting.length) {
      used++;
      waiting.shift()();
    }
  };
  return {
    /** → leave() */
    take: () => new Promise((r) => { waiting.push(r); next(); }).then(() => {
      let here = true;
      return () => { if (here) used--; here = false; next(); };
    }),
  };
}

/**
 * @param {object} o
 * @param {object} o.spec     studioOf(...), without `off`
 * @param {object|null} o.service  createStudioService(...); null without a key: then nothing is sold or asked
 * @param {object} o.ledger   keeps the orders and the operator's setting
 * @param {object|null} o.pictures  createPicturesOpen(...): Studio's picture models are drawn there, by op `image`, and are no orders; the switch here opens them
 * timing: tests only
 */
export function createStudio({ spec, service, ledger, pictures = null, now = Date.now, timing = {} }) {
  const T = { ...STUDIO_BOUNDS, keyLife: spec.keyMs, ...timing };
  const offers = new Map(spec.offers.map((o) => [o.id, o]));
  const counts = { ordered: 0, ready: 0, billed: 0, free: 0, doubt: 0 };
  const memos = new Map(); // order → what is known of it here: see step()
  const timers = new Map();
  const busy = new Set();
  const opening = new Map(); // order → until it is written down
  const checking = new Set(); // orders that are about to go out, the first of them first
  const places = createPlaces(T.sending);
  let scanner = null;
  let began = 0; // this start
  let stopping = false;
  let holding = false; // before the last version for a release without orders
  let listener = { alert: () => {} };
  const said = new Map();
  /** An alert, once an hour each. */
  function tell(what) {
    if (now() - (said.get(what) ?? -Infinity) < HOUR) return;
    said.set(what, now());
    listener.alert(what);
  }

  /**
   * on: who may order; let_in: who ever might: Studio stays there for them, whatever is switched off later (S1). without: also what this release does not have:
   * a later one may have it again, and it comes back by its name only (S17).
   */
  const setting = (s = ledger.studio()) => {
    s ??= {};
    const who = (v) => (v === 'everybody' || Array.isArray(v) ? v : false);
    return { on: who(s.on), without: s.without ?? [], let_in: who(s.let_in) || who(s.on) || [] };
  };
  const both = (a, b) => (a === 'everybody' || b === 'everybody' ? 'everybody' : [...new Set([...a, ...(b || [])])]);
  const switchedOn = (accountId, s = setting()) => service !== null && (s.on === 'everybody' || (s.on !== false && (accountId === undefined || s.on.includes(accountId))));
  const allows = (accountId, s = setting()) => ledger.ordersPaused() === null && switchedOn(accountId, s);
  pictures?.serveStudio((accountId) => switchedOn(accountId)); // no order, so what stops orders does not stop them
  const sold = (offer, s = setting()) => offer.off !== true && !s.without.includes(offer.id);
  const find = (id) => ledger.ordersOpen().find((o) => o.request_id === id);
  const memoOf = (id) => memos.get(id) ?? memos.set(id, {}).get(id);
  /** Nothing of an order may be changed here: after the last version, or without the epoch. */
  const idle = () => stopping || ledger.handing || ledger.fenced || ledger.halted;
  const inPlace = (o) => isOpen(o) && !memos.get(o.request_id)?.made && now() < (o.sent_at ?? o.at) + T.placeMost;

  // ---------------------------------------------------------------- the money (ST15d)

  /** The real bill with our share, in the proportion of our price to our usual cost; never below the bill, never more than was held. */
  function withShare(o, cost) {
    const offer = offers.get(o.offering_id);
    return Math.min(o.held, Math.max(cost, offer ? Math.ceil((cost * offer.price_unit) / offer.usual) : cost));
  }
  /** What one like this costs us as a rule: what we may lose by one in doubt. */
  const usualOf = (o) => usualFor(o, offers.get(o.offering_id)?.offering);
  /** cost: what it may have cost us; follow: nobody has named a bill yet, so it is asked about for a day more. */
  async function free(o, reason, { cost = null, follow = false } = {}) {
    counts.free++;
    if (reason === 'in_doubt') counts.doubt++;
    await ledger.endOrder(o.request_id, { outcome: 'free', reason, cost, follow });
  }
  /** Row 16: a bill above what was held: this model is not sold until somebody has looked. Before the order ends: if it can't be written, both are tried again. */
  async function tooDear(o, cost) {
    if (!(cost > o.held)) return;
    tell('studio_price');
    if (!setting().without.includes(o.offering_id)) await ledger.setStudio((now) => ({ ...setting(now), without: [...setting(now).without, o.offering_id] }), { looked: false });
  }
  /** Billed, and no file: the bill without our share. reason: 'no_file', one of NEVER, or 'failed' when nothing was made. */
  async function bill(o, cost, reason) {
    await tooDear(o, cost);
    if (reason !== 'failed') tell('studio_no_file');
    counts.billed++;
    await ledger.endOrder(o.request_id, { outcome: 'billed', cost, charge: Math.min(cost, o.held), reason });
  }

  // ---------------------------------------------------------------- held, doubt: an order goes out (ST15g, ST15h)

  const stoppedFor = (o) => {
    const offer = offers.get(o.offering_id);
    return !offer || !allows(o.account_id) || !sold(offer) || ledger.account(o.account_id)?.status !== 'active';
  };
  /** Right before the first sending. → why it does not go out, or null */
  async function notNow(o, order) {
    if (stoppedFor(o)) return 'stopped';
    const has = await service.balance();
    if (has === 'refused') return tell('studio_out'), 'out';
    const cost = await service.estimate(order);
    if (cost === 'declined') return 'refused';
    if (has === null || cost === null) return 'failed';
    if (cost > o.held) return tell('studio_price'), 'price';
    const before = [...checking].slice(0, [...checking].indexOf(o.request_id));
    const underWay = ledger.ordersOpen().filter((x) => x.request_id !== o.request_id && isOpen(x) && (x.state !== 'held' || before.includes(x.request_id))).reduce((n, x) => n + x.held, 0);
    if (has - underWay - cost < spec.keep) return tell('studio_low'), 'low';
    return stoppedFor(o) ? 'stopped' : null;
  }

  async function send(o, memo) {
    const leave = await places.take();
    checking.add(o.request_id);
    try {
      const over = () => stopping || ledger.handing;
      let why = over() ? 'restart' : holding ? null : await notNow(o, memo.order).catch(() => 'failed');
      if (over()) why = 'restart';
      else if (holding) return; // it stays held; the last version ends it, or it goes on
      // whatever fails here, nothing has gone out: also after the last version of a hand-over
      if (why === null) await ledger.orderSent(o.request_id, { route_id: o.offering_id, provider: 'studio' }).catch((e) => { why = e?.code === 'handed_over' ? 'restart' : 'failed'; });
      checking.delete(o.request_id);
      if (why !== null) {
        memo.order = null;
        return await free(o, why);
      }
      await goesOut({ ...o, sent_at: now() }, memo, false);
    } finally {
      checking.delete(o.request_id);
      leave(); // only now: its number is on the disk, or it has ended
    }
  }
  const keyLives = (o) => now() < o.sent_at + T.keyLife;
  async function goesOut(o, memo, again) {
    let number;
    try {
      number = await service.order(memo.order, { idempotencyKey: memo.key, again });
    } catch (e) {
      if (e?.nothing === true) {
        memo.order = null;
        if (e.code === 'out') tell('studio_out');
        return free(o, e.code);
      }
      if (keyLives(o)) return ledger.orderDoubt(o.request_id);
      memo.order = null;
      return free(o, 'in_doubt', { cost: usualOf(o) });
    }
    counts.ordered++;
    memo.order = null;
    return ledger.orderNumbered(o.request_id, number);
  }
  /** Nobody has its number. With a key that still counts the same request goes out again, if we still have it. */
  async function inDoubt(o, memo) {
    if (!keyLives(o)) {
      memo.order = null;
      return void (await free(o, 'in_doubt', { cost: usualOf(o) }));
    }
    const left = o.sent_at + T.keyLife - now();
    if (!memo.order || stoppedFor(o)) return Math.min(left, T.pollMost);
    const leave = await places.take();
    try {
      if (!keyLives(o) || stoppedFor(o) || idle() || holding) return T.poll;
      try {
        await ledger.orderSent(o.request_id, { route_id: o.offering_id, provider: 'studio', again: true });
      } catch { // nothing went out this time; what the first sending did nobody knows still
        if (find(o.request_id)?.state === 'sent') await ledger.orderDoubt(o.request_id);
        return T.pollMost;
      }
      await goesOut(o, memo, true);
    } finally {
      leave();
    }
    return slower(memo);
  }

  // ---------------------------------------------------------------- running: until the bill is certain (ST15d, ST15k)

  const slower = (memo) => Math.min(T.poll * 1.5 ** (memo.n = (memo.n ?? -1) + 1), T.pollMost);
  function silence(memo) {
    memo.answered = null;
    memo.silent ??= memo.last ?? now();
    if (now() - memo.silent >= T.silent) tell('studio_silent');
  }
  const heard = (memo) => {
    memo.silent = null;
    memo.last = now();
    memo.answered ??= now();
  };
  /** Row 15: right after an answer that names no bill, a day after the sending and after an hour of answers. */
  const noBill = (o, memo) => now() >= o.sent_at + T.day && now() >= memo.answered + T.answered;

  async function ask(o, memo) {
    memo.last ??= Math.max(o.sent_at, began);
    const seen = await service.look(o.number);
    if (idle()) return T.pollMost;
    if (find(o.request_id)?.state !== 'running') return T.poll; // its file came meanwhile, or a person ended it
    if (seen === null) return silence(memo), T.pollMost;
    heard(memo);
    if (seen.state === 'runs') return noBill(o, memo) ? void (await free(o, 'no_bill', { cost: usualOf(o), follow: true })) : slower(memo);
    if (seen.state === 'failed') {
      const why = seen.declined ? 'declined' : 'made_nothing';
      if (seen.cost === 0) return void (await free(o, why, { cost: 0 }));
      memo.made = true; // it works on it no longer
      memo.failed ??= now();
      if (now() < memo.failed + T.settle) return slower(memo);
      if (seen.cost !== null) return await bill(o, seen.cost, 'failed'), T.poll;
      return void (await free(o, why, { follow: true }));
    }
    memo.made = true;
    if ((memo.final || (memo.tried !== undefined && now() >= memo.tried + T.settle)) && !files.fetching(o.request_id)) {
      if (seen.cost !== null) return await bill(o, seen.cost, memo.final ? `file_${memo.final}` : 'no_file'), T.poll;
      if (noBill(o, memo)) return void (await free(o, 'no_bill', { cost: usualOf(o), follow: true }));
    }
    if (!memo.final) files.get(o).catch(() => {});
    return slower(memo);
  }

  // ---------------------------------------------------------------- paid, billed, free: a few times more (ST15d, ST15e, ST15f)

  function agesOf(o) {
    if (o.file || o.state === 'free') return T.after;
    const ages = [];
    for (let age = T.followFirst, step = age; age < T.follow; age += step) {
      ages.push(age);
      step = Math.min(2 * step, T.followMost);
    }
    return [...ages, T.follow];
  }
  async function after(o, memo) {
    if (o.number === null) return void (await ledger.orderNews(o.request_id, { last: true })); // row 19: nobody can be asked about it
    const age = now() - o.ended_at;
    memo.asked ??= age; // what an earlier start asked is not known: from here on
    const ages = agesOf(o);
    const due = ages.find((a) => a > memo.asked) ?? age; // none left: once more, if nobody has said that it was the last time
    if (age < due) return Math.min(due - age, HOUR);
    const seen = await service.look(o.number);
    if (idle()) return T.pollMost;
    if (seen === null) return silence(memo), T.settle;
    heard(memo);
    memo.asked = age;
    const last = !ages.some((a) => a > age);
    if (o.state === 'free' && seen.cost > 0) tell('studio_late_bill'); // ours
    const charge = seen.cost === null || o.state === 'free' ? 0 : o.state === 'paid' ? withShare(o, seen.cost) : Math.min(seen.cost, o.held);
    if (seen.cost > (o.cost ?? 0)) await tooDear(o, seen.cost); // the bill that is known has taken it off once: who put it back has looked at that one
    await ledger.orderNews(o.request_id, { cost: seen.cost, charge, last });
    if (!last && !o.file && o.state !== 'free' && seen.state === 'made' && !NEVER[ledger.orderOf(o.request_id, o.account_id)?.reason]) files.get(o).catch(() => {});
    return last ? undefined : T.poll;
  }

  // ---------------------------------------------------------------- the files (ST15f)

  /** Fetched files, for a while, and those on their way: one for an account and two for all, and what was never tried goes first. */
  const files = (() => {
    const here = new Map(); // order → { bytes, at }, the oldest first
    const jobs = new Map(); // order → { o, first, runs, promise }
    const prune = () => {
      let size = [...here.values()].reduce((n, x) => n + x.bytes.length, 0);
      for (const [id, x] of here) {
        if (now() - x.at < T.filesKeptMs && size <= T.filesKept) break;
        here.delete(id);
        size -= x.bytes.length;
      }
    };
    async function fetchNow(o) {
      const memo = memoOf(o.request_id);
      memo.tried ??= now(); // its turn has come: the time without a file begins
      try {
        const seen = await service.look(o.number);
        if (!seen?.file) throw new NoFile('later');
        const bytes = await service.file(seen.file);
        here.delete(o.request_id); // the oldest first
        here.set(o.request_id, { bytes, at: now() });
        prune();
        setTimeout(prune, T.filesKeptMs + 1).unref?.(); // ST15f: no longer than that, also when nobody asks for another
        await arrived(o, seen.cost);
        return bytes;
      } catch (e) {
        if (e?.final || e?.code === 'address') tell('studio_no_file');
        if (e?.final) {
          memo.final = e.code;
          wake(o.request_id);
        }
        throw e;
      } finally {
        if (!find(o.request_id)) memos.delete(o.request_id);
      }
    }
    function next() {
      const runs = [...jobs.values()].filter((j) => j.runs);
      const may = [...jobs.values()].filter((j) => !j.runs && !runs.some((r) => r.o.account_id === j.o.account_id));
      const job = runs.length < T.files && (may.find((j) => j.first) ?? may[0]);
      if (!job) return;
      job.runs = true;
      fetchNow(job.o).finally(() => {
        jobs.delete(job.o.request_id);
        next();
      }).then(job.resolve, job.reject);
      next();
    }
    return {
      fetching: (id) => jobs.has(id),
      get size() { return here.size; },
      kept(id) {
        prune();
        return here.get(id)?.bytes ?? null;
      },
      /** asked: by the person, who waits for it. */
      get(o, { asked = false } = {}) {
        const known = jobs.get(o.request_id);
        if (known) {
          known.first ||= asked;
          return known.promise;
        }
        const job = { o, first: asked || memos.get(o.request_id)?.tried === undefined, runs: false };
        job.promise = new Promise((resolve, reject) => Object.assign(job, { resolve, reject }));
        job.promise.catch(() => {});
        jobs.set(o.request_id, job);
        next();
        return job.promise;
      },
    };
  })();
  /** The file is here. Row 8: what was written first stands, and the other changes nothing. */
  async function arrived({ request_id }, cost) {
    const o = find(request_id);
    if (!o || idle()) return; // followed no longer: the file is handed out all the same
    if (o.state === 'running') {
      await tooDear(o, cost);
      counts.ready++;
      await ledger.endOrder(request_id, { outcome: 'paid', cost, charge: cost === null ? o.held : withShare(o, cost), file: true });
    }
    const ended = find(request_id);
    if (ended?.state === 'billed' && !ended.file) await ledger.orderNews(request_id, { file: true });
  }

  // ---------------------------------------------------------------- the timers

  /**
   * memo: { order, key: the request, until it is sent or given up; n: questions so far; last: when it answered last, or we began to ask; answered, silent: since when; made: the service is done with it; failed,
   * tried: when first; final: why it is none that we could take ('large', 'kind'); asked: how old its end was at the last question }
   * → ms until the next step; undefined: nothing more now, scan() comes by
   */
  async function step(o, memo) {
    if (o.elsewhere) return T.pollMost; // another machine sends it
    if (ledger.handing && o.state === 'held') return await free(o, 'restart'), T.pollMost; // ST15c: what this machine has to say of it after the last version
    if (idle()) return T.pollMost;
    if (holding && (o.state === 'held' || o.state === 'doubt')) return T.poll;
    if (o.state === 'held') {
      if (memo.order) await send(o, memo);
      return T.poll;
    }
    if (o.state === 'doubt') return inDoubt(o, memo);
    if (o.state === 'running') return ask(o, memo);
    return o.state === 'sent' ? T.poll : after(o, memo);
  }
  function wake(id, wait = 0) {
    if (stopping || busy.has(id)) return;
    clearTimeout(timers.get(id));
    const timer = setTimeout(async () => {
      timers.delete(id);
      const o = find(id);
      if (!o) return void memos.delete(id);
      busy.add(id);
      const next = await step(o, memoOf(id)).catch(() => T.pollMost); // the ledger or the anchor does not take it now
      busy.delete(id);
      if (!find(id)) memos.delete(id);
      else wake(id, next ?? T.poll);
    }, wait);
    timer.unref?.();
    timers.set(id, timer);
  }
  /** Every order that nobody looks after yet: after a start, and those another machine has said something about. */
  function scan() {
    for (const { request_id: id } of ledger.ordersOpen()) if (!timers.has(id) && !busy.has(id)) wake(id);
  }

  // ---------------------------------------------------------------- what the app asks for

  function view(id, o) {
    const ended = !isOpen(o);
    const nothing = o.state === 'free' || (o.state === 'billed' && o.reason === 'failed');
    const never = o.state === 'billed' && !o.file ? NEVER[o.reason] : undefined;
    const state = o.state === 'doubt' ? 'in_doubt' : !ended ? 'pending' : nothing ? 'failed' : o.state === 'paid' || o.file ? 'ready' : 'billed';
    const why = ENDS[o.reason] ?? { again: true, error: NOW_NOT };
    return {
      id, state, ...(ended ? { charge: o.charge ?? 0 } : {}),
      ...(never ? { error: never } : ended && !nothing ? { file_until: o.started_at + spec.filesMs } : {}),
      ...(o.state === 'free' ? { error: why.error, ...(why.again ? { retryable: true } : {}) } : nothing ? { error: BILLED_FOR_NOTHING } : {}),
    };
  }

  /** The same order again. In doubt, with a key that still counts, the app has what we lost in a start: with its yes and at the same price it goes out again. */
  function again(p, o, request_id) {
    if (o.print && o.print !== printOf(p)) throw no(ERR.BAD_REQUEST);
    const memo = memoOf(request_id);
    if (o.state === 'doubt' && T.keyLife > 0 && !memo.order) {
      if (p.open_yes !== true) throw no(ERR.CONSENT_REQUIRED);
      const offer = offers.get(p.model);
      const price = offer && offer.price_unit * p.duration;
      if (offer && (price !== find(request_id)?.held || price > p.max_price)) throw no(ERR.PRICE_CHANGED);
      if (offer) Object.assign(memo, { order: wordsOf(offer, p), key: keyOf(p.id) });
      wake(request_id);
    }
    return view(p.id, o);
  }
  const wordsOf = (offer, p) => ({ model: offer.model, at: offer.at, prompt: p.prompt, seconds: p.duration, resolution: offer.resolution, ratio: p.ratio ?? offer.ratios[0], reference: p.reference, lastFrame: p.lastFrame });

  const ops = {
    'studio.catalog': (accountId) => {
      const s = setting();
      const open = allows(accountId, s);
      return { models: spec.offers.map((o) => ({
        id: o.id, name: o.name, kind: 'video', tier: o.tier, min_grade: 'open', available: open && sold(o, s), maxPrompt: o.max_prompt ?? P.STUDIO.PROMPT_MAX, price_basis: 'second', price_unit: o.price_unit,
        ...(o.supports_nsfw ? { supports_nsfw: true } : {}), durations: [...o.durations], ratios: [...o.ratios], resolution: o.resolution, reference: o.reference === true, frames: o.frames === true,
      })).concat(pictures?.models(accountId) ?? []) };
    },

    async 'studio.submit'(accountId, p) {
      const request_id = requestOf(accountId, p.id);
      if (opening.has(request_id)) await opening.get(request_id); // no await without one: until it is in `opening` nobody else may come in between
      const known = ledger.orderOf(request_id, accountId);
      if (known) return again(p, known, request_id);
      const offer = offers.get(p.model);
      if (!offer || !allows(accountId) || !sold(offer)) throw no(ERR.NO_ROUTE);
      if (!offer.durations.includes(p.duration) || (p.ratio !== undefined && !offer.ratios.includes(p.ratio)) || (p.reference && !offer.reference) || (p.lastFrame && !offer.frames) ||
        p.prompt.length > (offer.max_prompt ?? P.STUDIO.PROMPT_MAX)) throw no(ERR.BAD_REQUEST);
      if (p.open_yes !== true) throw no(ERR.CONSENT_REQUIRED);
      const price = offer.price_unit * p.duration;
      if (price > p.max_price) throw no(ERR.PRICE_CHANGED);
      const all = ledger.ordersOpen().filter(inPlace);
      const mine = all.filter((o) => o.account_id === accountId).length;
      if (mine >= T.perAccount || all.length >= T.places - (mine ? T.placesKept : 0)) throw no(ERR.RATE_LIMITED);
      const written = ledger.openOrder({ request_id, account_id: accountId, offering_id: offer.id, price, print: printOf(p) }); // in the state before anything else runs
      opening.set(request_id, written.catch(() => {}));
      try {
        await written;
      } catch (e) {
        throw ['orders_paused', 'unknown_offering'].includes(e?.code) ? no(ERR.NO_ROUTE) : e;
      } finally {
        opening.delete(request_id);
      }
      Object.assign(memoOf(request_id), { order: wordsOf(offer, p), key: keyOf(p.id) });
      if (stopping) await free({ request_id }, 'restart');
      wake(request_id);
      return { id: p.id, state: 'pending' };
    },

    'studio.status': (accountId, { id }) => {
      const o = ledger.orderOf(requestOf(accountId, id), accountId);
      if (!o) throw no(ERR.UNKNOWN_REQUEST);
      return view(id, o);
    },

    /** One part. A file that is not here any more, or came too late, is fetched now. */
    async 'studio.file'(accountId, { id, index }) {
      const request_id = requestOf(accountId, id);
      const o = ledger.orderOf(request_id, accountId);
      if (!o) throw no(ERR.UNKNOWN_REQUEST);
      if (o.state === 'free' || o.reason === 'failed' || (NEVER[o.reason] && !o.file)) throw no(ERR.BAD_REQUEST); // it has none, and never will
      if (isOpen(o) || o.number === null || !service) return { later: true };
      const bytes = files.kept(request_id) ?? (await files.get({ request_id, account_id: accountId, number: o.number }, { asked: true }).catch(() => null));
      if (!bytes) return { later: true };
      const size = Math.ceil(bytes.length / P.STUDIO.PART_BYTES);
      if (index >= size) throw no(ERR.BAD_REQUEST);
      return { mime: 'video/mp4', count: size, data: bytes.subarray(index * P.STUDIO.PART_BYTES, (index + 1) * P.STUDIO.PART_BYTES).toString('base64') };
    },
  };

  return {
    spec,
    ops,
    /** catalog.studio: Studio is there for this account; whether it may order now stands at each model. */
    open: (accountId) => service !== null && (setting().let_in === 'everybody' || setting().let_in.includes(accountId)),
    /** How many orders are going out at this moment. */
    get sending() { return ledger.ordersOpen().filter((o) => o.state === 'sent' && !o.elsewhere).length; },
    listen(l) { listener = l; },
    start() {
      if (service === null || scanner) return;
      stopping = false;
      began = now();
      scanner = setInterval(scan, T.poll);
      scanner.unref?.();
      scan();
    },
    /** Row 18: nothing new goes out, and what is held stays so, until false. What is being sent comes to its end (`sending`). */
    hold(on) { holding = on; },
    /** Nothing new goes out and nobody is asked any more. What is being sent comes to its end; what only waited for its place ends free. */
    async stop() {
      stopping = true;
      clearInterval(scanner);
      scanner = null;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      await Promise.allSettled(ledger.ordersOpen().filter((o) => o.state === 'held' && !o.elsewhere && !busy.has(o.request_id)).map((o) => free(o, 'restart')));
    },
    /** The operator's admin op. */
    async admin(p) {
      if (p.end) await ledger.orderByHand(p.end.request_id, { cost: p.end.cost });
      if (['on', 'without', 'with'].some((k) => p[k] !== undefined)) {
        const named = [...(p.without ?? []), ...(p.with ?? [])];
        if (named.some((id) => !offers.has(id))) throw Object.assign(new Error('studio_offer'), { code: 'studio_offer' });
        await ledger.setStudio((now) => {
          const s = setting(now);
          return { on: p.on ?? s.on, without: [...new Set([...s.without, ...(p.without ?? [])])].filter((id) => !p.with?.includes(id)), let_in: both(s.let_in, p.on) };
        }, { looked: p.on !== undefined && p.on !== false }); // ST15h: only switching it on says that somebody has looked
        said.clear();
      }
      const list = () => ledger.ordersOpen().filter(isOpen).map(({ request_id, account_id, offering_id, state, number, held, at }) => ({ request_id, account_id, offering_id, state, number, held, at }));
      return { ...this.health(), ...(p.orders ? { orders: list() } : {}) };
    },
    /** For the operator only, content-free; the counts since the start. */
    health() {
      const s = setting();
      const all = ledger.ordersOpen();
      const n = (...states) => all.filter((o) => states.includes(o.state)).length;
      const silent = [...memos.values()].map((m) => m.silent).filter((x) => typeof x === 'number');
      return {
        on: Array.isArray(s.on) ? s.on.length : s.on, without: s.without.filter((id) => offers.has(id)), paused_since: ledger.ordersPaused(), key_set: service !== null,
        under_way: n('held', 'sent', 'running'), in_doubt: n('doubt'), followed: n('paid', 'billed', 'free'), silent_since: silent.length ? Math.min(...silent) : null, files_kept: files.size, ...counts,
      };
    },
  };
}
