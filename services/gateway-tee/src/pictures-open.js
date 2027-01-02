// The open way to draw (R-PQ1, protocol v0.37): pictures from a service that sees what is asked for. What the measured config allows, the operator's
// switches, the prices, the places and the counts. picture-service.js speaks with the service, gateway.js runOpenPicture carries a request through.
//
// Apart from the private way (pictures.js) on purpose: other offerings, other places, no provider-tee, no route of the models. Which offering a request
// names is which way it goes; nothing here or there hands one over. Whatever is wrong here turns only this off.
//   Config `pictures_open`: { host, files_host?, ways: [{ offering, name, model, at, price_image, price_most, hold_least, sizes, edits?, trial?, words_per_token?, read_per_token?,
//   studio?, supports_nsfw? }] }, best first.
//   price_most   the most one picture can cost the person; it must cover the most it can cost us, so that no picture is made at a loss
//   hold_least   held is what is free, up to price_most, and never less than this. As long as both are the same, IDYL can pay nothing of a picture
//                that came; below it, what a picture costs beyond the hold is IDYL's, and counted (health `beyond`)
//   edits        how many pictures of the person it may change (R-PQ12); trial: offered in the free allowance (R-PQ2b), one more switch of the operator's
//   words_per_token, read_per_token  for a way billed by the token: up to so many micro-USD for each one written, and for each one read, an answer without a picture is words,
//   however long (isWords). Bounds, no prices; the second only beside the first
//   studio       a picture model of Studio's (ST15), and its tier: only Studio names it. It stands in no list of the chat, Studio's switch opens it and not this one,
//                the free allowance never pays for it, and lost ones of it make nobody wait for another way
//   What one costs us stands in IDYL_PROVIDER_PRICES under the offering's name: out_usd_micro_per_m for one as a rule, in_usd_micro_per_m the most.
import { P } from './protocol.js';
import { createTurns } from './turns.js';
import { SHAPES } from './picture-service.js';
import { PICTURES_PER_MINUTE, PICTURES_CONCURRENT, PICTURES_OPEN_AT_ONCE, PICTURES_WAITING, PICTURES_OPEN_PAUSE_MS, PICTURES_OPEN_PAUSE_MAX_MS, PICTURES_OPEN_ASK_MS, PICTURES_OPEN_LOW, PICTURES_OPEN_FAILURES, PICTURES_OPEN_LOST_TRIES, PICTURES_LOST_IN_ROW, PICTURES_LOST_WAIT_MS, PICTURES_LOST_WAIT_MAX_MS, PICTURES_LOST_FORGET_MS, PICTURES_LOST_ALERT, PICTURES_EMPTY_ALERT } from './constants.js';
import { HOST_RE } from '../../provider-tee/src/providers/outside.js';

const only = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k));
const ID = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const PRICE_TOP = 1_000_000; // above it a unit of the ledger is more than a micro-dollar, and a charge no longer exact
const isPrice = (n) => Number.isSafeInteger(n) && n >= 1 && n <= PRICE_TOP;
const UNITS = P.PICTURE.UNITS;

/** What is wrong with the measured config's `pictures_open` (check-release.mjs refuses the release), or null. Absent: no open way. */
export function picturesOpenProblem(config) {
  const c = config?.pictures_open;
  if (c === undefined) return null;
  const bad = (why) => `pictures_open_bad: ${why}`;
  if (!only(c, ['host', 'files_host', 'ways'])) return bad('{ host, files_host?, ways }, nothing else');
  if (![c.host, ...(c.files_host === undefined ? [] : [c.files_host])].every((h) => typeof h === 'string' && HOST_RE.test(h))) return bad('host, files_host: one plain DNS name each');
  if (!Array.isArray(c.ways) || c.ways.length < 1 || c.ways.length > 8) return bad('ways: 1 to 8');
  const taken = new Set([...(Array.isArray(config.catalog) ? config.catalog : []).map((o) => o?.id), config.pictures?.offering, config.pictures?.route?.id, config.dictation?.offering, config.captcha?.offering, 'web-search', 'captcha']);
  for (const w of c.ways) {
    if (!only(w, ['offering', 'name', 'model', 'at', 'price_image', 'price_most', 'hold_least', 'sizes', 'edits', 'trial', 'words_per_token', 'read_per_token', 'studio', 'supports_nsfw'])) return bad('a way has a field nobody knows');
    if (typeof w.offering !== 'string' || !ID.test(w.offering) || taken.has(w.offering)) return bad('offering: a name of its own');
    taken.add(w.offering);
    if (typeof w.name !== 'string' || !/^[\x21-\x7e]([\x20-\x7e]{0,62}[\x21-\x7e])?$/.test(w.name)) return bad(`${w.offering}: name`);
    if (![w.model, w.at].every((x) => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(x))) return bad(`${w.offering}: model, at: the service's names`);
    if (![w.price_image, w.price_most, w.hold_least].every(isPrice)) return bad(`${w.offering}: prices in micro-USD, up to ${PRICE_TOP}`);
    if (!(w.price_image <= w.price_most && w.hold_least <= w.price_most && w.hold_least >= w.price_image)) return bad(`${w.offering}: price_image, then hold_least, then price_most`);
    if (!Array.isArray(w.sizes) || w.sizes.length < 1 || new Set(w.sizes).size !== w.sizes.length || !w.sizes.every((s) => Object.hasOwn(SHAPES, s))) return bad(`${w.offering}: sizes, of ${Object.keys(SHAPES).join(', ')}`);
    if (w.edits !== undefined && !(Number.isSafeInteger(w.edits) && w.edits >= 1 && w.edits <= P.SIGHT.MAX_PICTURES)) return bad(`${w.offering}: edits: how many pictures`);
    if (w.trial !== undefined && w.trial !== true) return bad(`${w.offering}: trial: true, or left out`);
    if (w.studio !== undefined && !(['standard', 'unrestricted'].includes(w.studio) && w.trial === undefined)) return bad(`${w.offering}: studio: its tier, and no free allowance`);
    if (w.supports_nsfw !== undefined && !(w.supports_nsfw === true && w.studio)) return bad(`${w.offering}: supports_nsfw: true at one of Studio's, or left out`);
    for (const k of ['words_per_token', 'read_per_token']) if (w[k] !== undefined && !(Number.isSafeInteger(w[k]) && w[k] >= 1 && w[k] <= 1_000)) return bad(`${w.offering}: ${k}: micro-USD for one token, up to 1000`);
    if (w.read_per_token !== undefined && w.words_per_token === undefined) return bad(`${w.offering}: read_per_token: only beside words_per_token`);
  }
  return null;
}

/**
 * The measured block checked against the cost prices (R-C1). A way sold below its cost, or whose most does not cover ours, is not offered; none left: off.
 * → null (no block) | { off: why, unused } | { host, files, ways: [...], unused: [{ offering, why }] }
 */
export function picturesOpenOf(config, routeCosts) {
  if (config?.pictures_open === undefined) return null;
  if (picturesOpenProblem(config)) return { off: 'bad_config', unused: [] };
  const { host, files_host = null, ways: all } = config.pictures_open;
  const unused = [];
  const ways = [];
  for (const w of all) {
    const cost = routeCosts?.get(w.offering);
    const why = !cost ? 'no_cost_price' : w.price_image < cost.price_out ? 'below_cost' : cost.price_in < cost.price_out || w.price_most < cost.price_in ? 'most_below_cost' : null;
    if (why) {
      unused.push({ offering: w.offering, why });
      continue;
    }
    // for the ledger one picture is UNITS at price_most, and what it cost is so many of them
    const offering = Object.freeze({ id: w.offering, kind: 'image', min_grade: 'open', price_in: 0, price_out: w.price_most, default_max_tokens: UNITS, routes: Object.freeze([w.offering]) });
    ways.push(Object.freeze({ ...w, sizes: Object.freeze([...w.sizes]), offering, usual: cost.price_out, most: cost.price_in }));
  }
  return ways.length ? Object.freeze({ host, files: files_host, ways: Object.freeze(ways), unused }) : { off: unused[0].why, unused };
}

/** micro-USD → units of the ledger at price_most, so that they come to exactly this again (isPrice: up to PRICE_TOP). */
const unitsOf = (way, micro) => Math.max(1, Math.floor((micro * UNITS) / way.price_most));

/**
 * What a picture is charged, and an answer in words in its place (R-O9, R-O10, R-PQ10, R-PQ10b): what it cost us, in the proportion of our usual price to our usual cost; never below cost, never more than
 * price_most. No count in the answer: the usual price.
 */
export function chargeOf(way, cost) {
  if (cost === null) return way.price_image;
  return Math.min(way.price_most, Math.max(cost, Math.ceil((cost * way.price_image) / way.usual)));
}

/** What is charged of `cost`, held at `held` micro-USD: the units of the ledger, and what it cost us beyond all that was held. */
const billOf = (way, cost, held) => ({ units: unitsOf(way, Math.min(held, chargeOf(way, cost))), piece_loss: Math.max(0, (cost ?? 0) - held) });

/** The admin op's payload: {} shows; { on, free, without } sets what is given. */
export const picturesOpenPayloadOk = (p) => only(p, ['on', 'free', 'without']) && ['on', 'free'].every((k) => p[k] === undefined || typeof p[k] === 'boolean') &&
  (p.without === undefined || (Array.isArray(p.without) && p.without.length <= 8 && new Set(p.without).size === p.without.length && p.without.every((x) => typeof x === 'string' && ID.test(x))));

/**
 * @param {object} o
 * @param {object} o.spec     picturesOpenOf(...) with ways
 * @param {object|null} o.service  createPictureService(...); null without a key: then nothing is available
 * @param {object} o.ledger   keeps the operator's setting (anchored) and what went beyond a hold
 */
export function createPicturesOpen({ spec, service, ledger, now = Date.now }) {
  const turns = createTurns({ perAccount: PICTURES_CONCURRENT, atOnce: PICTURES_OPEN_AT_ONCE, waitingMost: PICTURES_WAITING, perMinute: PICTURES_PER_MINUTE, now });
  // Of a way, since the last picture that came. row: the accounts whose picture failed; losing: whether one was lost; pauses: how many. After a pause, trying: one
  // picture is under way; tries: the accounts whose try was lost; aside: until when an account whose try brought no picture leaves the next one to somebody else.
  const fresh = () => ({ row: new Set(), losing: false, until: 0, pauses: 0, tries: new Set(), aside: new Map() });
  const unheld = new Map(); // account id → its pictures here for which nothing is held yet: they share what is free
  const state = new Map(spec.ways.map((w) => [w.offering.id, { made: 0, declined: 0, empty: 0, failed: 0, lost: 0, uncounted: 0, odd: 0, ...fresh(), trying: false }]));
  // Who waits after lost ones: the account, for every way of the chat; at a model of Studio's for that model alone.
  const waiter = (accountId, way) => (way?.studio ? `${accountId} ${way.offering.id}` : accountId);
  const losses = new Map(); // waiter → { n, at, until }: its pictures in a row that were lost, billed to us and to nobody else, and when it may ask for the next; the newest last
  const single = new Set(); // the waiters that lost so many in a row: one under way at a time, until a picture of theirs comes
  const going = new Map(); // waiter → how many of its pictures are under way
  /** Called for each of a kind, of everybody → whether this one and the `most` - 1 before it lie within an hour: then the operator is told. */
  const lately = (most) => {
    let at = [];
    return () => {
      at = [...at, now()].slice(-most);
      return at.length === most && now() - at[0] < 3_600_000;
    };
  };
  const manyLost = lately(PICTURES_LOST_ALERT);
  const manyEmpty = lately(PICTURES_EMPTY_ALERT);
  let outSince = null;
  // The service refused our key or our balance: no way is open until it says that the key works and one picture of any way can be paid.
  let refused = false;
  let wait = PICTURES_OPEN_PAUSE_MS;
  let askAt = 0;
  let asking = false;
  let low = false;
  let lowSaid = -Infinity;
  const enough = Math.max(...spec.ways.map((w) => w.most));
  const lowAt = PICTURES_OPEN_LOW * Math.max(...spec.ways.map((w) => w.usual));
  /** Every way is closed, and asked is later. → true when they were open until now */
  function close() {
    const first = !refused;
    refused = true;
    outSince ??= now();
    askAt = now() + wait;
    wait = Math.min(2 * wait, PICTURES_OPEN_ASK_MS);
    return first;
  }

  /** What is in force. Never set: off; the free allowance as the config says. */
  function setting() {
    const s = ledger.picturesOpen?.() ?? {};
    return { on: s.on === true, free: s.free !== false, without: (s.without ?? []).filter((id) => state.has(id)) };
  }
  let studio = () => false; // (account id) → whether Studio is switched on for it; without one: for anybody
  const available = (way, accountId, s = setting()) => (way.studio ? studio(accountId) : s.on) && service !== null && !refused && !s.without.includes(way.offering.id) && now() >= state.get(way.offering.id).until && !state.get(way.offering.id).trying;
  /** How long this account still has to wait for this way; 0: not at all. For the end of its one under way nobody knows the time: the first wait. */
  const waitMs = (accountId, way, { aside = true } = {}) => {
    const who = waiter(accountId, way);
    return Math.max(single.has(who) && going.has(who) ? PICTURES_LOST_WAIT_MS : 0, (losses.get(who)?.until ?? 0) - now(), ((aside && state.get(way.offering.id).aside.get(accountId)) || 0) - now());
  };
  const pauseOf = (s) => Math.min(PICTURES_OPEN_PAUSE_MS * 2 ** s.pauses, PICTURES_OPEN_PAUSE_MAX_MS);
  function rest(s) {
    s.until = now() + pauseOf(s);
    s.pauses++;
    s.row.clear();
    s.tries.clear();
    s.aside.clear();
    outSince ??= now();
  }
  function works(s) {
    Object.assign(s, fresh());
    if (refused) return; // one ordered before that may still come
    outSince = null;
    wait = PICTURES_OPEN_PAUSE_MS;
  }
  function unpaid(who) {
    for (const [id, f] of losses) { if (now() - f.at <= PICTURES_LOST_FORGET_MS) break; losses.delete(id); }
    const n = (losses.get(who)?.n ?? 0) + 1;
    losses.delete(who);
    losses.set(who, { n, at: now(), until: n < PICTURES_LOST_IN_ROW ? 0 : now() + Math.min(PICTURES_LOST_WAIT_MS * 2 ** (n - PICTURES_LOST_IN_ROW), PICTURES_LOST_WAIT_MAX_MS) });
    if (n >= PICTURES_LOST_IN_ROW) single.add(who);
  }
  const wayOf = (p) => spec.ways.find((w) => w.offering.id === p.offering);
  const count = (of, id, by) => {
    const n = (of.get(id) ?? 0) + by;
    if (n > 0) of.set(id, n);
    else of.delete(id);
  };

  return {
    spec,
    setting,
    wayOf,
    /** studio.js says for whom its picture models are open. */
    serveStudio(f) { studio = f; },
    waitMs,
    /** The offering of the ledger when this request is one of ours, with a shape this way has. */
    takes: (p) => {
      const way = wayOf(p);
      return way?.sizes.includes(p.size) ? way.offering : undefined;
    },
    free: (way) => way.trial === true && setting().free,
    /** As turns.js, null also while the account waits after lost ones. takes(): asked when it is ready, before anything is held: whether it may go. `held()`: from now on this one has its own; among(): how many of the account share what is free, this one with them. */
    turn(accountId, way, opts) {
      const t = waitMs(accountId, way, { aside: false }) > 0 ? null : turns.turn(accountId, opts);
      if (!t) return null;
      let open = true;
      let tried = null;
      let goes = false;
      count(unheld, accountId, 1);
      const held = () => {
        if (open) count(unheld, accountId, -1);
        open = false;
      };
      return { get ready() { return t.ready; }, held, among: () => Math.max(1, unheld.get(accountId) ?? 1),
        /** → null, or why not: 'waits' (this account), 'closed' (the way) */
        takes() {
          if (waitMs(accountId, way) > 0) return 'waits';
          if (!available(way, accountId)) return 'closed';
          const s = state.get(way.offering.id);
          if (s.pauses > 0) (tried = s).trying = true;
          goes = true;
          count(going, waiter(accountId, way), 1);
          return null;
        },
        leave() {
          if (tried) tried.trying = false;
          tried = null;
          if (goes) count(going, waiter(accountId, way), -1);
          goes = false;
          held();
          t.leave();
        } };
    },
    draw: (way, order, signal) => service.draw({ ...order, model: way.model, at: way.at }, signal),
    /** What is reserved for one. */
    hold: (way, among) => ({ max_tokens: UNITS, prices: { price_in: 0, price_out: way.price_most }, piece_fit: { least: unitsOf(way, way.hold_least), among } }),
    /** The settlement of a picture of the account `who` that came: billOf(). */
    settle(way, cost, held, who) {
      const s = state.get(way.offering.id);
      s.made++;
      works(s);
      losses.delete(waiter(who, way));
      single.delete(waiter(who, way));
      if (cost === null) s.uncounted++;
      else if (cost > 2 * way.usual || 2 * cost < way.usual) s.odd++; // the sign that another model or host drew it: the answer does not say
      return billOf(way, cost, held);
    },
    /** The bill of an answer in words, which failed() has counted (R-PQ10b): as a picture's, and never without a cost. */
    words: billOf,
    /**
     * Whether a whole answer without a picture is billed as words (`empty` of picture-service.js): under half of what a picture costs as a rule, or, for words
     * as long as somebody likes and about as many pictures as are sent along, at no more than words cost there for what was read and written. What is billed like a picture and holds none is a lost one: nobody pays us for it.
     */
    isWords: (way, { cost, named, tokens, read }) => cost > 0 && (2 * cost < way.usual || (way.words_per_token !== undefined && tokens > 0 && named <= way.words_per_token * tokens + (way.read_per_token ?? 0) * (read ?? 0))),
    /**
     * A picture of the account `who` that did not come. One request never closes a way for the others: what was declined counts for nothing here, and only
     * failures of several people in a row leave this way alone for a moment, longer each time until a picture comes. `out`, our key or balance, closes every
     * way at once. A lost one is ours to pay: the account waits after several in a row. After a pause of the way the lost tries of different accounts are the
     * next pause; one whose try was lost leaves the next to somebody else for as long. `empty`, words instead of a picture, is the request's doing, and
     * the person pays for it (R-PQ10b): nobody waits for it. It says that the service works; that a picture arrives it does not say, so it ends no row of lost ones,
     * and in a try after a pause the next one is left to somebody else, as after a lost one.
     * → the alert to give, or null
     */
    failed(way, code, who) {
      const s = state.get(way.offering.id);
      if (code === 'declined') s.declined++;
      if (code === 'declined' || code === 'busy') return null;
      if (code === 'empty') {
        s.empty++;
        if (!s.losing) works(s);
        else if (s.pauses > 0 && now() >= s.until) s.aside.set(who, now() + pauseOf(s));
        return manyEmpty() ? 'pictures_open_empty' : null;
      }
      s.failed++;
      if (code === 'out') return !refused && close() ? 'pictures_open_out' : null;
      if (code !== 'refused' && now() >= s.until) { // what was under way when the pause began says nothing new
        s.row.add(who);
        if (code === 'lost' && s.pauses > 0) {
          s.tries.add(who);
          s.aside.set(who, now() + pauseOf(s));
        }
        if (s.row.size >= PICTURES_OPEN_FAILURES || s.tries.size >= PICTURES_OPEN_LOST_TRIES) rest(s);
      }
      if (code !== 'lost') return null;
      s.lost++;
      s.losing = true;
      unpaid(waiter(who, way));
      return manyLost() ? 'pictures_open_lost' : null;
    },
    /** main.js timer: asks the service about our key and balance when it is time. → the alerts to give */
    async tick() {
      if (asking || service === null || !(setting().on || studio()) || now() < askAt) return [];
      asking = true;
      const before = askAt;
      const has = await service.balance().catch(() => null);
      asking = false;
      if (askAt !== before) return []; // refused, or switched by the operator, in the meantime
      const alerts = [];
      if (has === 'refused' || (has !== null && has <= 0)) {
        if (close()) alerts.push('pictures_open_out');
      } else if (refused && !(has >= enough)) close(); // no answer is no yes
      else {
        if (refused) [refused, outSince] = [false, null];
        askAt = now() + PICTURES_OPEN_ASK_MS;
      }
      if (typeof has === 'number') low = has < lowAt;
      if (typeof has === 'number' && low && now() - lowSaid >= 86_400_000) {
        lowSaid = now();
        alerts.push('pictures_open_low');
      }
      return alerts;
    },
    /** catalog.images_open, or undefined while switched off. */
    catalog() {
      const s = setting();
      if (!s.on || service === null) return undefined;
      const ways = spec.ways.filter((w) => !w.studio && !s.without.includes(w.offering.id));
      return ways.length === 0 ? undefined : ways.map((w) => ({
        offering: w.offering.id, name: w.name, price_image: w.price_image, price_most: w.price_most, needs: w.hold_least, sizes: [...w.sizes],
        ...(w.edits ? { edits: { max: w.edits, max_bytes: P.SIGHT.MAX_BYTES, max_side: P.SIGHT.MAX_SIDE } } : {}), ...(w.trial && s.free ? { trial: true } : {}),
        available: available(w, null, s), ...(available(w, null, s) ? {} : { unavailable_reason: 'temporary' }),
      }));
    },
    /** studio.catalog: its picture models, for this account. */
    models: (accountId) => spec.ways.filter((w) => w.studio).map((w) => ({
      id: w.offering.id, name: w.name, kind: 'image', tier: w.studio, min_grade: 'open', available: available(w, accountId), maxPrompt: P.STUDIO.PROMPT_MAX, price_basis: 'output', price_unit: w.price_image,
      price_most: w.price_most, needs: w.hold_least, sizes: [...w.sizes], ...(w.supports_nsfw ? { supports_nsfw: true } : {}),
    })),
    /** The operator's admin op. */
    async admin(p) {
      if (Object.keys(p).length > 0) {
        if (p.without?.some((id) => !state.has(id))) throw Object.assign(new Error('pictures_open_way'), { code: 'pictures_open_way' });
        const hidden = (ledger.picturesOpen?.()?.without ?? []).filter((id) => !state.has(id)); // not in this release, nor shown: it stays off for a later one
        const next = { ...setting(), ...p };
        await ledger.setPicturesOpen({ ...next, without: [...next.without, ...hidden] });
        if (p.on === true) { // everything is tried anew
          for (const s of state.values()) Object.assign(s, fresh());
          losses.clear();
          single.clear();
          [refused, outSince, wait, askAt] = [false, null, PICTURES_OPEN_PAUSE_MS, now()];
        }
      }
      return this.health();
    },
    /** For the operator only, content-free. beyond: what pictures cost IDYL beyond their holds, since ever; the other counts since the start. */
    health() {
      const s = setting();
      return {
        ...s, key_set: service !== null, key_refused: refused, balance_low: low, in_flight: turns.running, out_since: outSince,
        ways: spec.ways.map((w) => {
          const { made, declined, empty, failed, lost, uncounted, odd } = state.get(w.offering.id);
          return { offering: w.offering.id, ...(w.studio ? { studio: true } : {}), available: w.studio ? available(w, undefined, s) : available(w, null, s), made, declined, empty, failed, lost, uncounted, odd };
        }),
        beyond: ledger.pieceLosses?.(spec.ways.map((w) => w.offering.id)) ?? { times: 0, usd_micro: 0 },
      };
    },
  };
}
