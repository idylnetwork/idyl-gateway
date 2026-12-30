// Dictation (idyl-protocol v0.22, op `transcribe`): the measured config, the operator's switch, which of the two
// routes a recording goes to, and the limits. gateway.js runDictation carries one recording through.
//
// Apart from the text models and the pictures, as pictures.js is: a provider-tee instance, state, alerts and health of its own.
// Whatever is wrong with dictation turns only it off, and nothing of it pages.
//
//   The first route is the main one, the second the reserve. The main one takes a recording unless its check
//   does not pass, or it is paused: after it failed a recording it waits a minute, longer after each further failure, and is then
//   tried by the gateway itself with a second of silence. When it is only doubtful whose fault a failure was (its check took too
//   long, or the length of the recording is not proven), it is not paused: the gateway tries it at once and goes by that. So a person waits for a broken main route once at most, not again and again.
import { P } from './protocol.js';
import { RateLimiter } from './ratelimit.js';
import { DICTATIONS_PER_MINUTE, DICTATIONS_CONCURRENT, DICTATIONS_AT_ONCE, DICTATION_FREE_ENDINGS, DICTATION_WAIT_MS, DICTATION_WAIT_MAX_MS, DICTATION_FREE_FORGET_MS, DICTATION_PAUSE_MS, DICTATION_PAUSE_MAX_MS, DICTATION_FIRST_MS } from './constants.js';
import { loadRoutes } from '../../provider-tee/src/api.js';

const only = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k));

/** What is wrong with the measured config's `dictation` (check-release.mjs refuses the release), or null. Absent: no dictation. */
export function dictationConfigProblem(config) {
  const c = config?.dictation;
  if (c === undefined) return null;
  const bad = (why) => `dictation_bad: ${why}`;
  if (!only(c, ['offering', 'routes', 'price'])) return bad('{ offering, routes, price }, nothing else');
  if (typeof c.offering !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(c.offering)) return bad('offering');
  if ((Array.isArray(config.catalog) ? config.catalog : []).some((o) => o?.id === c.offering) || config.pictures?.offering === c.offering) return bad('offering has the name of another one');
  if (!Number.isSafeInteger(c.price) || c.price < 1) return bad('price: micro-USD for one recording');
  if (!Array.isArray(c.routes) || c.routes.length < 1 || c.routes.length > 2) return bad('routes: the main one, then the reserve');
  try {
    if (!c.routes.every((r) => only(r, ['id', 'provider', 'upstream_model', 'kind', 'project']))) return bad('routes: a field nobody knows');
    if ([...loadRoutes(c.routes).values()].some((r) => r.kind !== 'speech')) return bad("routes: of kind 'speech'");
  } catch {
    return bad('routes');
  }
  if (new Set(c.routes.map((r) => r.provider)).size !== c.routes.length) return bad('routes: the reserve is another provider');
  const others = [...(Array.isArray(config.routes) ? config.routes : []), ...(config.pictures?.route ? [config.pictures.route] : [])];
  if (others.some((r) => c.routes.some((x) => x.id === r?.id))) return bad('a route is also a text or picture route');
  return null;
}

/**
 * The measured block checked against the cost prices (R-C1; IDYL_PROVIDER_PRICES, one recording = 1M output units). A route
 * without a cost price, or sold below it, is not used; without any other one dictation is off.
 * → null (no block) | { off: why } | { offering (for the ledger), routes, unused: [{ id, why }], price }
 */
export function dictationOf(config, routeCosts) {
  if (config?.dictation === undefined) return null;
  if (dictationConfigProblem(config)) return { off: 'bad_config' };
  const { offering: id, routes: all, price } = config.dictation;
  const why = (r) => { const c = routeCosts?.get(r.id); return !c ? 'no_cost_price' : price < c.price_out ? 'below_cost' : null; };
  const unused = all.filter(why).map((r) => ({ id: r.id, why: why(r) }));
  const routes = all.filter((r) => !why(r));
  if (!routes.length) return { off: unused[0].why };
  const offering = Object.freeze({ id, kind: 'speech', price_in: 0, price_out: price, default_max_tokens: P.DICTATION.UNITS, routes: Object.freeze(routes.map((r) => r.id)) });
  return Object.freeze({ offering, routes: Object.freeze(routes), main: all[0].id, unused: Object.freeze(unused), price });
}

/** The admin op's payload: {} shows; { on } switches. */
export const dictationPayloadOk = (p) => only(p, ['on']) && (p.on === undefined || typeof p.on === 'boolean');

/** The recording in a payload as { bytes, type }, or null: not one of our types by its first bytes, or too large. */
export function recordingOf({ type, data }) {
  const bytes = Buffer.from(data, 'base64');
  return bytes.length <= P.DICTATION.MAX_BYTES && P.audioType(bytes) === type ? { bytes, type } : null;
}

/** At most one check ahead of a route in this time; provider-tee keeps its own waits after a failed one. */
const CHECK_MS = 20_000;
/** One second of silence (Ogg/Opus): what the gateway asks a paused route itself. Nobody's recording. */
const SILENCE = Buffer.from('T2dnUwACAAAAAAAAAAAAAAAAAAAAAEkq9qABE09wdXNIZWFkAQE4AYA+AAAAAABPZ2dTAAAAAAAAAAAAAAAAAAABAAAASZW+VAEuT3B1c1RhZ3MGAAAAZmZtcGVnAQAAABQAAABlbmNvZGVyPUxhdmMgbGlib3B1c09nZ1MAAIC7AAAAAAAAAAAAAAIAAAATMC4lMgcGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGCAvkuaC8hAgHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxggHxrMOxk9nZ1MABLi8AAAAAAAAAAAAAAMAAACh1leqAQYIB8azDsY=', 'base64');

/**
 * What a failed call says of the route: 'recording' (the file cannot be read: no other route can either), 'route' (it failed: the
 * other one is asked, and this one gets a pause), 'here' (never sent, for a reason of this moment: the other one is asked).
 */
export function blameOf(e) {
  if (e?.recording === true) return 'recording'; // speech.js: far more text than a recording of this length has
  if ([400, 413, 415, 422].includes(e?.http)) return 'recording';
  return Number.isInteger(e?.http) || e?.unreachable === true || e?.binding === true || !['rejected', 'rate_limited', 'unavailable'].includes(e?.code) ? 'route' : 'here';
}

/**
 * @param {object} o
 * @param {object} o.spec       dictationOf(...) result with an offering
 * @param {object} o.providers  a provider-tee API of its own that knows only the dictation routes
 * @param {object} o.ledger     keeps the operator's switch (anchored)
 * @param {object} o.checked    route id → whether its check passed before this machine took over (R-U7); without it each route waits for its first check
 */
export function createDictation({ spec, providers, ledger, checked = {}, now = Date.now, firstMs = DICTATION_FIRST_MS }) {
  const minute = RateLimiter.perMinute(DICTATIONS_PER_MINUTE, undefined, { now });
  const running = new Map(); // account id → recordings on their way
  let all = 0;
  const free = new Map(); // account id → { n, at, until }: recordings in a row that ended without a charge, and when the next may come
  let outSince = null; // no route at all
  let reserveSince = null; // the main one takes nothing, the reserve does
  let switched = 0;
  /** passed: its last check left a machine to ask. until: paused until then; fails: failures in a row. */
  const state = new Map(spec.routes.map((r) => [r.id, { passed: checked[r.id] === true, until: 0, fails: 0, doubt: false, done: 0, checkedAt: -Infinity, checking: null, trying: false, last: { up: false, cause: 'not_checked' } }]));
  const onNow = () => ledger.dictation?.()?.on === true;
  const isPaused = (s) => s.fails > 0; // until an answer, the gateway's own try or, without a probe key, the end of the pause

  async function look() {
    const now_ = now();
    const known = new Map((await providers.routes()).map((r) => [r.id, r]));
    const said = new Map((providers.describe?.()?.routes ?? []).map((r) => [r.id, r]));
    const list = spec.routes.map((route) => {
      const s = state.get(route.id);
      const r = known.get(route.id);
      const up = r?.status === 'up' && s.passed && !r.shown_out;
      s.last = up ? { up } : { up, cause: said.get(route.id)?.down_cause ?? 'not_checked', reason: r?.shown_out ?? (['review', 'quarantined'].includes(r?.status) ? 'verification' : 'temporary') };
      return { route, r, up, paused: isPaused(s) };
    });
    const onMain = list.some((x) => x.up && !x.paused && x.route.id === spec.main);
    if (!onNow()) outSince = reserveSince = null;
    else {
      outSince = list.some((x) => x.up) ? null : outSince ?? now_;
      reserveSince = onMain || outSince !== null ? null : reserveSince ?? now_;
    }
    return list;
  }

  async function verify(route) {
    const s = state.get(route.id);
    let found = [];
    try {
      found = await providers.verify(route);
    } finally {
      s.passed = Array.isArray(found) && found.length > 0;
    }
    return found;
  }

  function failed(route) {
    const s = state.get(route.id);
    s.fails = Math.min(s.fails + 1, 16);
    s.doubt = false;
    s.until = now() + Math.min(DICTATION_PAUSE_MS * 2 ** (s.fails - 1), DICTATION_PAUSE_MAX_MS);
  }
  const well = (route) => Object.assign(state.get(route.id), { fails: 0, until: 0, doubt: false });
  const doubted = (route) => { state.get(route.id).doubt = true; };

  /** The end of a pause: a second of silence instead of a person's recording. Without a probe key the next recording is the try. */
  async function tryAgain(route) {
    const s = state.get(route.id);
    if (s.trying || !(isPaused(s) ? now() >= s.until : s.doubt)) return;
    s.doubt = false;
    s.trying = true;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), firstMs);
    const gone = new Promise((_, no) => ac.signal.addEventListener('abort', () => no(new Error('late')), { once: true }));
    gone.catch(() => {});
    let it = null;
    try {
      const enclave = (await Promise.race([verify(route), gone]))?.[0];
      if (!enclave) return; // its check says why it is out; the pause ends with the next try
      it = providers.chat(route, { kind: 'speech', audio: { bytes: SILENCE, type: 'audio/ogg' } }, ac.signal, enclave, { probe: true })[Symbol.asyncIterator]();
      for (;;) if ((await Promise.race([it.next(), gone])).done) break;
      well(route);
    } catch (e) {
      if (e?.why === 'key_gone') well(route);
      else failed(route);
    } finally {
      clearTimeout(timer);
      s.trying = false;
      Promise.resolve().then(() => it?.return?.()).catch(() => {});
    }
  }

  async function check(route, r) {
    const s = state.get(route.id);
    if (r?.status !== 'up' || (s.passed && !r.check_due) || (!s.checking && now() - s.checkedAt < CHECK_MS)) return;
    if (!s.checking) s.checkedAt = now();
    s.checking ??= verify(route).catch(() => {}).finally(() => (s.checking = null));
    await s.checking;
  }

  const relayOff = (account) => account.prefs?.allow_relay === false; // both routes are relay
  const open = (list, account) => list.filter((x) => x.up && !(account.blocked_providers ?? []).includes(x.route.provider));

  return {
    spec,
    providers,
    verify,
    failed,
    /** An answer: also one that says nobody spoke, or that the file cannot be read. */
    well,
    /** It failed a recording, and it may have been the recording: the gateway's own try, at the next tick, decides. */
    doubted,
    noteDone: (route) => { state.get(route.id).done++; },
    noteSwitch: () => { switched++; },
    takes: (p) => p.offering === spec.offering.id,
    /** The routes for one recording of this account, in the order they are asked: [] none now; never back from the reserve to the main one. */
    async routes(account) {
      if (!onNow() || relayOff(account)) return [];
      const may = open(await look(), account);
      const reserve = may.find((x) => x.route.id !== spec.main);
      return (may[0]?.route.id === spec.main && may[0].paused && reserve && !reserve.paused ? [reserve] : may).map((x) => x.route);
    },
    /**
     * One place, or null: too many at once or in this minute, or after free endings. The caller gives it back with how it ended:
     * 'paid', 'free' (no charge, and it was the recording, its length, or the person who left), or nothing (no fault of the account).
     */
    place(accountId) {
      const mine = running.get(accountId) ?? 0;
      let f = free.get(accountId);
      if (f && now() - f.at > DICTATION_FREE_FORGET_MS) f = void free.delete(accountId);
      if (mine >= DICTATIONS_CONCURRENT || all >= (f ? DICTATIONS_AT_ONCE / 2 : DICTATIONS_AT_ONCE) || now() < (f?.until ?? 0) || !minute.take(accountId).ok) return null;
      running.set(accountId, mine + 1);
      all++;
      return (how) => {
        all--;
        if (how === 'paid') free.delete(accountId);
        if (how === 'free') {
          const c = (free.get(accountId)?.n ?? 0) + 1;
          free.delete(accountId); // the newest last
          free.set(accountId, { n: c, at: now(), until: c < DICTATION_FREE_ENDINGS ? 0 : now() + Math.min(DICTATION_WAIT_MS * 2 ** (c - DICTATION_FREE_ENDINGS), DICTATION_WAIT_MAX_MS) });
        }
        const n = running.get(accountId) - 1;
        if (n > 0) running.set(accountId, n);
        else running.delete(accountId);
      };
    },
    /** catalog.dictation, or undefined while switched off. Not available and no reason: the account has relay routes off. */
    async catalog(account = {}) {
      if (!onNow()) return undefined;
      const list = await look();
      const available = !relayOff(account) && open(list, account).length > 0;
      const reason = list.some((x) => x.up) ? 'temporary' : state.get(spec.routes[0].id).last.reason;
      return { offering: spec.offering.id, price: spec.price, max_seconds: P.DICTATION.MAX_SECONDS, max_bytes: P.DICTATION.MAX_BYTES, available, ...(available || relayOff(account) ? {} : { unavailable_reason: reason }) };
    },
    /** main.js timer: while switched on, both routes are checked ahead of the first recording, and a paused one is tried. */
    async tick() {
      for (const [id, f] of free) { if (now() - f.at <= DICTATION_FREE_FORGET_MS) break; free.delete(id); }
      if (!onNow()) return void (outSince = reserveSince = null);
      await Promise.all((await look()).map(async ({ route, r }) => {
        await check(route, r);
        await tryAgain(route);
      }));
      await look();
    },
    /** The operator's admin op. */
    async admin(p) {
      if (p.on !== undefined) {
        await ledger.setDictation({ on: p.on });
        for (const s of state.values()) s.checkedAt = -Infinity;
        this.tick().catch(() => {}); // the first check takes seconds; the answer does not wait for it
      }
      return { offering: spec.offering.id, price: spec.price, ...this.health() };
    },
    /** For the operator only: words of provider-tee's enums and counts, content-free. */
    health() {
      const said = new Map((providers.describe?.()?.routes ?? []).map((r) => [r.id, r]));
      const on = onNow();
      const routes = spec.routes.map(({ id }) => {
        const s = state.get(id);
        const f = said.get(id)?.last_failure;
        return { id, up: s.last.up, ...(s.last.up ? {} : { cause: s.last.cause }), paused: isPaused(s), done: s.done, ...(f ? { last_failure: f } : {}) };
      });
      for (const { id, why } of spec.unused) routes.push({ id, up: false, cause: why, paused: false, done: 0 });
      return { on, available: on && routes.some((r) => r.up), out_since: outSince, reserve_since: reserveSince, in_flight: all, switched, routes };
    },
  };
}

/**
 * main.js: dictation at boot. Never throws and never stops one: whatever is wrong leaves dictation off, or one of its routes unused
 * (alert dictation_off; health says which), and everything else as it is. As bootPictures.
 * → null (none in the config) | { off: why } | { spec, providers }
 */
export async function bootDictation({ config, routeCosts, createProviders, options, alert }) {
  const spec = dictationOf(config, routeCosts);
  if (!spec) return null;
  if (spec.off || spec.unused.length) alert('dictation_off');
  if (spec.off) return spec;
  try {
    const providers = await createProviders({ ...options(), routes: [...spec.routes], onAlert: (what, fields) => COUNT_ONLY.has(what) || alert(what === 'measurement_admitted_by_rule' ? what : 'dictation_route', fields) });
    return { spec, providers };
  } catch {
    alert('dictation_off');
    return { off: 'provider_state' };
  }
}
const COUNT_ONLY = new Set(['route_probe_ok', 'provider_balance_back']);
