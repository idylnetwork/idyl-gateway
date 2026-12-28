// Catalog and routing: R-C1, R-C2, R-C4, G3, I3.
//
// The catalog (offerings) comes from the measured config (R-G5: routes, prices and limits are in the compose or
// in a list signed by the release key), never from env or a request. Route status, provider and grade come from
// the provider module (`providers.routes()`); this file only decides.

import * as P from '../../../packages/idyl-protocol/src/index.js';

const TIERS = new Set(['standard', 'fast', 'unrestricted']);
const GRADES = { relay: 0, e2e: 1 };
/**
 * R-O3: `open` (the provider itself reads the text) is no step of that scale. An open route serves an open offering and
 * nothing else, and nothing else serves an open offering.
 */
const serves = (grade, min) => (grade === 'open' || min === 'open' ? grade === min : Object.hasOwn(GRADES, grade) && GRADES[grade] >= GRADES[min]);
/** The most output tokens one request to an open offering may ask for (R-B3, as for every other); an offering may set less (`max_tokens`). */
export const OPEN_MAX_TOKENS = P.LIMITS.ANSWER_MAX_TOKENS;
/**
 * R-B0: the most for an offering with a route whose provider bills to its end after a stop (`abort_bills_all`), which must be set.
 * Until 2026-12-27 it was 24,000, so that every answer ended before our own limit of 10 minutes. That limit is gone (R-B3). What
 * can still leave such a bill with somebody who did not get the answer:
 *   - the person left or pressed Stop: read to its end and paid by the person, so this number bounds what a runaway answer costs them;
 *   - no first token in 60 s: closed and free, the whole answer that follows is IDYL's bill;
 *   - a release: what still runs after 8.5 minutes (over 30,000 tokens at 66 a second, the slowest measured) is closed and paid by
 *     our count, the rest is IDYL's;
 *   - 5 minutes of silence: the model hangs, there is hardly a rest; a crash: the whole hold is charged (R-B4 d).
 * So it is about half of what the others may have: longer than any answer that is not a loop.
 */
export const TO_ITS_END_MAX_TOKENS = 131_072;

/**
 * R-C1 "a route is never sold below what it costs": what each route costs IDYL, per 1M tokens in micro-USD (the
 * catalog's unit), comes ONLY from the encrypted CVM secret IDYL_PROVIDER_PRICES (env.js parseProviderPrices →
 * Map(route id → { price_in, price_out })); policy 2026-12-16: no cost price in code or in the measured config.
 * Any price provider-tee's routes() may still carry (provider_price) is ignored. Checked at boot, before anything is
 * served: a catalog route without a price refuses boot (unpricedRoutes, main.js route_price_missing); a route sold below
 * its own cost is never used, and an offering left with no route is not published (neither the catalog op nor the ledger
 * knows it): counted as alert `offering_price_below_cost` and shown as a health warning (a count, never a price). The
 * gateway's old `route_costs` key and a route's `provider_price` in the measured config refuse boot (main.js).
 */
/**
 * main.js boot, before anything else is built: no cost price in the measured config (`route_costs`, a route's
 * `provider_price`) and every catalog route priced in routeCosts. Throws Error('<code>: ...') with ids only, never a
 * price; main.js turns it into BootRefused.
 */
export function bootPriceCheck(config, routeCosts) {
  if (Object.hasOwn(config ?? {}, 'route_costs')) throw new Error('route_costs is no longer read: R-C1 prices come from the IDYL_PROVIDER_PRICES secret');
  if ((Array.isArray(config?.routes) ? config.routes : []).some((r) => r && typeof r === 'object' && Object.hasOwn(r, 'provider_price'))) throw new Error('route_price_in_config: a route in the measured config carries provider_price; cost prices go in the IDYL_PROVIDER_PRICES secret only');
  const unpriced = unpricedRoutes(config?.catalog, routeCosts);
  if (unpriced.length) throw new Error(`route_price_missing: offering ${unpriced[0].offering.slice(0, 80)} route ${unpriced[0].route.slice(0, 80)} has no price in IDYL_PROVIDER_PRICES${unpriced.length > 1 ? ` (+${unpriced.length - 1} more)` : ''}`);
}

export function unpricedRoutes(list, routeCosts) {
  const out = [];
  for (const o of Array.isArray(list) ? list : []) for (const r of Array.isArray(o?.routes) ? o.routes : []) if (!routeCosts?.has(r)) out.push({ offering: String(o?.id), route: String(r) });
  return out;
}

/** `max_tokens` of an offering: open ones only, at most OPEN_MAX_TOKENS and not below the default. */
const mostOk = ({ min_grade, max_tokens: most, default_max_tokens }) => (min_grade === 'open' ? (most === undefined || Number.isSafeInteger(most)) && (most ?? 0) <= OPEN_MAX_TOKENS && default_max_tokens <= (most ?? OPEN_MAX_TOKENS) : most === undefined);
const isPrice = (v) => Number.isSafeInteger(v) && v >= 0;
const cachedOk = (p) => p.price_cached === undefined || (isPrice(p.price_cached) && p.price_cached <= p.price_in);

/** The selling price of one route of an offering: its own (`route_prices`) or the offering's. → { price_in, price_out, price_cached? } */
export function priceOf(offering, routeId) {
  const own = offering.route_prices;
  const p = own && Object.hasOwn(own, routeId) ? own[routeId] : offering;
  return { price_in: p.price_in, price_out: p.price_out, ...(p.price_cached !== undefined ? { price_cached: p.price_cached } : {}) };
}
/** What cached input costs at a price: its own price, or the input price when it has none. */
const cachedIn = (p) => p.price_cached ?? p.price_in;
/** Whether price `a` is above `b` for any kind of token (input, cached input, output). */
export const dearer = (a, b) => a.price_in > b.price_in || a.price_out > b.price_out || cachedIn(a) > cachedIn(b);
/** One number to order prices by: three input tokens for each output token, about what conversations use. */
const priceRank = (p) => 3 * p.price_in + p.price_out;

/**
 * R-C1: an offering is model + tier. Its price is that of the route in use now; `route_prices` (optional: route id →
 * { price_in, price_out, price_cached? }) gives a route a price of its own, every other route is sold at the offering's.
 * Validates the catalog at boot; throws on a bad entry (fail closed: the gateway does not boot with a catalog it cannot
 * read). With routeCosts (the IDYL_PROVIDER_PRICES map) a route sold below its own cost is taken out of the offering, and
 * an offering with no route left is not published; its id is in the returned map's `belowCost` either way (config ids,
 * not request data). Fail safe: an offering with a route of unknown cost (main.js refuses boot before that) is left out
 * too, listed in `costUnknown` (health warns); and with knownRoutes given (provider-tee's route ids), a catalog route
 * the provider module does not know refuses boot (a typo never goes unchecked). A Map (route id → grade) also checks R-O2:
 * an offering has only open routes or none, and the open offerings come last; anything else refuses boot.
 * price_cached (optional, whole, 0 to price_in): the price of input the provider read from its cache; absent = price_in.
 * One below the route's cached cost is dropped, not the route: cached input is then sold at the input price, so nothing
 * is sold at a loss; ids in `cachedBelowCost` (health warns, check-release refuses).
 * Without routeCosts (the boot's first shape check, tests) nothing is checked against costs and nothing left out.
 */
export function loadCatalog(list, { routeCosts = null, knownRoutes = null } = {}) {
  if (!Array.isArray(list) || list.length === 0) throw new Error('catalog: empty');
  const byId = new Map();
  const belowCost = [];
  const costUnknown = [];
  const cachedBelowCost = [];
  const seen = new Set();
  let openSeen = false;
  for (const o of list) {
    const ok =
      o &&
      typeof o.id === 'string' &&
      typeof o.model === 'string' &&
      TIERS.has(o.tier) &&
      Number.isFinite(o.price_in) &&
      o.price_in >= 0 &&
      Number.isFinite(o.price_out) &&
      o.price_out >= 0 &&
      cachedOk(o) &&
      Number.isInteger(o.default_max_tokens) &&
      o.default_max_tokens > 0 &&
      (o.min_grade === 'open' ? o.tier !== 'fast' : Object.hasOwn(GRADES, o.min_grade)) && // `fast` is judged against a standard twin (fast.js)
      mostOk(o) &&
      Array.isArray(o.routes) &&
      o.routes.length > 0 &&
      o.routes.every((r) => typeof r === 'string');
    if (!ok) throw new Error(`catalog: bad offering ${typeof o?.id === 'string' ? o.id : '?'}`);
    if (seen.has(o.id)) throw new Error(`catalog: duplicate offering ${o.id}`);
    if (new Set(o.routes).size !== o.routes.length) throw new Error(`catalog: duplicate route in offering ${o.id}`);
    seen.add(o.id);
    const isOpen = o.min_grade === 'open';
    if (openSeen && !isOpen) throw new Error(`catalog: offering ${o.id} stands after an open one; open offerings come last`);
    openSeen ||= isOpen;
    if (o.route_prices !== undefined) {
      const rp = o.route_prices;
      if (!rp || typeof rp !== 'object' || Array.isArray(rp)) throw new Error(`catalog: bad route_prices in offering ${o.id}`);
      for (const [r, p] of Object.entries(rp)) if (!o.routes.includes(r) || !p || !isPrice(p.price_in) || !isPrice(p.price_out) || !cachedOk(p) || Object.keys(p).some((k) => !['price_in', 'price_out', 'price_cached'].includes(k))) throw new Error(`catalog: bad route_prices in offering ${o.id}`);
    }
    if (knownRoutes) for (const r of o.routes) if (!knownRoutes.has(r)) throw new Error(`catalog: offering ${o.id} names route ${r.slice(0, 80)}, unknown to the provider module`);
    // R-O2; a Set says nothing of the routes, so with one no offering is open (fail closed)
    const known = (r) => (knownRoutes instanceof Map ? knownRoutes.get(r) : null);
    if (knownRoutes && o.routes.some((r) => (known(r)?.grade === 'open') !== isOpen)) throw new Error(`catalog: offering ${o.id} mixes open routes with others`);
    if (o.routes.some((r) => known(r)?.abort_bills_all === true) && !(o.max_tokens <= TO_ITS_END_MAX_TOKENS)) throw new Error(`catalog: offering ${o.id} needs max_tokens of at most ${TO_ITS_END_MAX_TOKENS}: its provider bills to the end after a stop`);
    const kept = [];
    const prices = Object.create(null);
    let below = false;
    let unknown = false;
    let cachedBelow = false;
    for (const r of o.routes) {
      const p = priceOf(o, r);
      const c = routeCosts?.get(r);
      if (routeCosts && !c) unknown = true;
      else if (c && (p.price_in < c.price_in || p.price_out < c.price_out)) {
        below = true; // R-C1: this route is never used
        continue;
      } else if (c && p.price_cached !== undefined && p.price_cached < (c.price_cached ?? c.price_in)) {
        cachedBelow = true;
        delete p.price_cached;
      }
      kept.push(r);
      prices[r] = Object.freeze(p);
    }
    if (below) belowCost.push(o.id);
    if (unknown) costUnknown.push(o.id); // R-C1 cannot be checked: not published (fail safe)
    if (cachedBelow) cachedBelowCost.push(o.id);
    if (unknown || kept.length === 0) continue;
    byId.set(o.id, Object.freeze({ ...o, ...(isOpen ? { max_tokens: o.max_tokens ?? OPEN_MAX_TOKENS } : {}), route_prices: Object.freeze(prices), routes: Object.freeze(kept) }));
  }
  return Object.assign(byId, { belowCost: Object.freeze(belowCost), costUnknown: Object.freeze(costUnknown), cachedBelowCost: Object.freeze(cachedBelowCost) });
}

/**
 * The measured config's `route_preference`: which of an offering's usable routes serves.
 *   grade_first (default): an end-to-end route whenever one is up; a relay route only when none is.
 *   price_first: the cheapest route, whatever its grade.
 * Every route still has to pass all of G3 and G4 either way. Throws on any other value (boot refused).
 */
export const ROUTE_PREFERENCES = Object.freeze(['grade_first', 'price_first']);
export function routePreferenceOf(config) {
  const v = config?.route_preference ?? 'grade_first';
  if (!ROUTE_PREFERENCES.includes(v)) throw new Error('route_preference_bad: route_preference must be "grade_first" or "price_first"');
  return v;
}

/**
 * G3 for one route; `offeringRoutes` are the route objects of the same offering (for the relay clause, which holds only
 * under grade_first). allow_relay false means end-to-end only under either preference.
 */
export function passesG3(r, offering, account, offeringRoutes, preference = 'grade_first') {
  if (!r || r.status !== 'up') return false;
  if (!offering.routes.includes(r.id)) return false; // I3: never another offering's route
  if ((account.blocked_providers || []).includes(r.provider)) return false; // R-P5
  if (!serves(r.grade, offering.min_grade)) return false;
  if (r.grade === 'relay') {
    const e2eUp = preference !== 'price_first' && offeringRoutes.some(
      (o) => o.grade === 'e2e' && o.status === 'up' && !(account.blocked_providers || []).includes(o.provider),
    );
    if (e2eUp) return false;
    if (account.prefs?.allow_relay === false) return false;
  }
  return true;
}

/**
 * A request that carries OpenAI native tool fields (tools, tool_choice, parallel_tool_calls, functions, a tool-role
 * message or an assistant tool_calls). Same test as provider-tee, which refuses such a request on a route
 * whose tools mode is not 'native'. Every route of the released config is 'native', and all routes of one offering must
 * share a mode (route-price.test.js), so a dearer route is never the only one that takes a native request.
 */
export function usesNativeTools(request) {
  if (request?.tools !== undefined || request?.parallel_tool_calls !== undefined) return true;
  if (request?.tool_choice != null || request?.functions != null || request?.function_call != null) return true;
  return Array.isArray(request?.messages) && request.messages.some((m) => m?.role === 'tool' || m?.role === 'function' || m?.tool_calls != null || m?.tool_call_id != null || m?.function_call != null);
}

/** provider-tee's per-route tools mode ('native' | 'text' | 'none'; routes() field `tools`). */
export const toolsModeOf = (r) => (r?.tools === 'native' || r?.tools === 'text' ? r.tools : 'none');

/**
 * R-C2: among routes passing G3, grade_first prefers e2e, then a route that takes the effort asked for, then availability,
 * then the lowest cost; price_first the lowest selling price, then the same order. Never outside the offering.
 * Returns the one route to try or null → Refused (R-C4: no switch to another tier, charge 0). A request its provider refused
 * unbilled is chosen for once more, without that route (R-P7, gateway.js moveOn).
 *
 * G3's relay clause reads "no e2e route of the offering is up". We read "up" as G3's own first term for that
 * route, including the account's blocked providers: an e2e route the account may not use does not hide a relay
 * route from it (R-P5 keeps access to the other providers' routes).
 *
 * nativeTools: only routes whose tools mode is 'native' qualify (provider-tee refuses native tool fields on the
 * others).
 */
/**
 * `avoidProbe` (E5, reviews 62/63): a Set of providers that have a probe key. Among the routes that pass G3 on the real
 * status list, a half-open one (provider-tee: needs_probe, status up) of such a provider is taken only when no other
 * passes (the gateway's probe brings it back); a half-open route of a provider without a probe key is not avoided, or
 * nothing would ever probe it. G3 itself (with its relay clause) always sees the real statuses.
 *
 * `params`: request fields the route must take (provider-tee's refused_params names the ones it refuses).
 *
 * `effort` (the request sets reasoning_effort): among routes of the same grade, one that takes it (effortOf true) is
 * preferred over availability and cost; a route that does not take it is still picked when no such route passes (the
 * effort is then dropped, never refused for that). The grade order (e2e first) is never traded for it, and the choice
 * is still one route. Under price_first the price comes before both.
 *
 * `settled` (route-choice.js): (route id) → false while a route that was down is not yet stable again. Such a route
 * serves only when no other passes, so prices do not jump back and forth.
 * `blocked` (route-choice.js): (offering, route, account) → why a route that is up takes no new request now (its key backs
 * off after a 429, R-P7; or it does not count as fast, R-C3), or null. Never picked, also when it is the only one.
 * `failing` (route-choice.js): (route, account) → this account's own requests keep failing there; for it that route serves only
 * when no other passes.
 * `ceiling`: a price; only routes that are not dearer for any kind of token qualify (a request never costs more than the
 * price shown, whatever it asks for).
 * `sight`: the request has pictures: only a route that takes this account's pictures now (takesPictures; `sightOff`: (route, account) →
 * whether they are switched off there).
 * `avoidRenewing`: a route between two attested sessions (provider-tee: renewing) serves only when no other passes; the price
 * shown is still its own, so it does not change for those seconds.
 */
export function pickRoute(offering, allRoutes, account, { nativeTools = false, params = [], avoidProbe = null, effort = false, preference = 'grade_first', settled: isSettled = null, blocked = null, failing = null, ceiling = null, avoidRenewing = false, sight = false, sightOff = null } = {}) {
  const own = offering.routes.map((id) => allRoutes.get(id)).filter(Boolean);
  let ok = own.filter((r) => passesG3(r, offering, account, own, preference) && (!nativeTools || toolsModeOf(r) === 'native') && !params.some((p) => r.refused_params?.includes(p)) && !blocked?.(offering, r, account) && (!ceiling || !dearer(priceOf(offering, r.id), ceiling)) && (!sight || takesPictures(r, account, sightOff)));
  if (failing) {
    const good = ok.filter((r) => !failing(r, account, sight));
    if (good.length > 0) ok = good;
  }
  if (avoidProbe instanceof Set && avoidProbe.size > 0) {
    const settled = ok.filter((r) => !(r.needs_probe === true && r.status === 'up' && avoidProbe.has(r.provider)));
    if (settled.length > 0) ok = settled;
  }
  if (avoidRenewing) {
    const ready = ok.filter((r) => r.renewing !== true);
    if (ready.length > 0) ok = ready;
  }
  if (isSettled) {
    const stable = ok.filter((r) => isSettled(r.id));
    if (stable.length > 0) ok = stable;
  }
  if (ok.length === 0) return null;
  ok.sort(
    (a, b) =>
      (preference === 'price_first' ? priceRank(priceOf(offering, a.id)) - priceRank(priceOf(offering, b.id)) : 0) ||
      (GRADES[b.grade] ?? 0) - (GRADES[a.grade] ?? 0) ||
      (effort ? (effortOf(b) === true) - (effortOf(a) === true) : 0) ||
      (b.availability ?? 1) - (a.availability ?? 1) ||
      (a.cost ?? 0) - (b.cost ?? 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return ok[0];
}

/**
 * The price an account is shown for an offering now, and is charged at most: that of the route in use for a plain
 * request. No route up: the price of the one that would serve if all were (the offering is then shown as unavailable).
 */
export function shownPrice(offering, allRoutes, account, choice = {}) {
  const r = pickRoute(offering, allRoutes, account, { avoidProbe: choice.avoidProbe, preference: choice.preference, settled: choice.settled, blocked: choice.blocked, failing: choice.failing }) ?? pickRoute(offering, new Map([...allRoutes].map(([id, x]) => [id, { ...x, status: 'up' }])), account, { preference: choice.preference });
  return priceOf(offering, r?.id ?? offering.routes[0]);
}

/** The first protocol minor whose clients can send max_price. */
export const MAX_PRICE_SINCE = 13;
/**
 * The price shown to a client that cannot send max_price: for each kind of token the dearest among the routes this account
 * may use, up or not. Such a client may read the catalog rarely and has no way to refuse a price that rose since, so what
 * it shows is never less than what it is charged; the charge is that of the route that serves (priceOf), often lower.
 */
function dearestPrice(offering, allRoutes, account, floor) {
  const own = offering.routes.map((id) => allRoutes.get(id)).filter(Boolean).map((r) => ({ ...r, status: 'up' }));
  const prices = [floor, ...own.filter((r) => passesG3(r, offering, account, own, 'price_first')).map((r) => priceOf(offering, r.id))];
  return { price_in: Math.max(...prices.map((p) => p.price_in)), price_out: Math.max(...prices.map((p) => p.price_out)) }; // price_cached came with v0.13 too
}

/**
 * v0.4 catalog `routes` (A 679c7c6): `{ id, proof_grade, p50_tps? }`, no provider. Provider names are internal
 * (system logic "names internal only", policy 2026-12-14) and the catalog op is anonymous; provider-tee's route ids
 * embed the provider (`<provider>:<model>`), so the served id is a per-offering position alias: `r1`..`rn`, the route's
 * place in the offering's measured-config `routes` (an unsalted hash of the internal id could be reversed
 * from the provider and model names). Stable for a given config; it says nothing about the route beyond its place.
 * `p50_tps` (R-C3's shown speed, the 7-day p50 of real answers) is served from route-speed.js once a route has enough
 * samples (absent before: the app shows "unknown"). Never max_tps (a peak, the ledger's billing bound).
 */
export const SERVE_ROUTES = true;
export const publicRouteId = (offering, id) => `r${offering.routes.indexOf(id) + 1}`;

/** Whether a route could serve but for a provider's rate limit (R-P7): the request is then refused as rate_limited. */
export function rateLimitedOnly(offering, allRoutes, account, choice) {
  const own = offering.routes.map((id) => allRoutes.get(id)).filter(Boolean);
  return own.some((r) => passesG3(r, offering, account, own, choice.preference) && choice.blocked?.(offering, r, account) === 'rate_limited');
}

/** The catalog as shown to clients (catalog op, idyl-protocol's RESULTS.catalog). */
const NEUTRAL_ACCOUNT = Object.freeze({ blocked_providers: [], prefs: {} });
const bestMode = (routes) => (routes.some((r) => toolsModeOf(r) === 'native') ? 'native' : routes.some((r) => toolsModeOf(r) === 'text') ? 'text' : 'none');
/**
 * Whether a route takes a reasoning effort: provider-tee's route field `reasoning_effort` (true only when the measured
 * route config says the upstream model honours it and the provider module forwards it). No field: null (unknown).
 */
const effortOf = (r) => (typeof r?.reasoning_effort === 'boolean' ? r.reasoning_effort : null);
/**
 * v0.5 catalog `reasoning_effort` among the routes G3 would use now (as tools_mode): true when one takes it, false only
 * when every one is known not to, else undefined (omitted: unknown, never a wrong false; also when none is usable).
 */
function offeringEffort(routes) {
  const e = routes.map(effortOf);
  if (e.includes(true)) return true;
  return e.length > 0 && e.every((x) => x === false) ? false : undefined;
}
/** v0.8 catalog `reasoning_efforts`: the levels of the routes G3 would use now, together, in order; undefined when none. */
function offeringEfforts(routes) {
  const own = P.REASONING_EFFORTS.filter((x) => routes.some((r) => r.reasoning_effort === true && r.reasoning_efforts?.includes(x)));
  return own.length > 0 ? own : undefined;
}
/**
 * Catalog `context_window` (tokens): the smallest context window among the routes G3 would use now, from the route
 * field `context_window` (measured route config, passed on by provider-tee routes()). Undefined (omitted) when no route
 * is usable or one of them has no valid value: never a window larger than the route that serves the request.
 */
export function offeringContextWindow(routes) {
  const c = routes.map((r) => r?.context_window);
  return c.length > 0 && c.every((x) => Number.isSafeInteger(x) && x > 0) ? Math.min(...c) : undefined;
}
/**
 * Whether this idyl-protocol knows the catalog field (version-gated like reasoning_effort: resultFor strips it for
 * older clients). Until the protocol declares it, the gateway never sends it: a client's strict schema would refuse
 * the whole catalog.
 */
export const PROTOCOL_HAS_CONTEXT_WINDOW = (P.RESULT_FIELDS_SINCE?.catalog ?? []).some((f) => f.path.join('/') === 'offerings/*/context_window');
/**
 * The OpenAI request fields that depend on the route (`stop`, `response_format`) and that a request for this offering may
 * use now: those one usable route takes at the price shown.
 */
const supportedRouteParams = (now) => P.ROUTE_PARAMS.filter((p) => now.some((r) => !r.refused_params?.includes(p)));

/**
 * R-V1, R-V12: whether a route takes this account's pictures now. Its model sees and the provider may get a picture (`sees`, measured
 * config; an open one too, R-O6), nothing switched pictures off there (`off`: losses or the operator, the ledger's), and they do not
 * pause after failures (R-V16). A route that was down is tried out with text first.
 */
const takesPictures = (r, account, off) => !!r.sees && r.sight_paused !== true && r.needs_probe !== true && !off?.(r, account);
/** R-V4: the longest side of a picture for this offering: the protocol's, or the least that a route of it takes (measured config). */
export const largestSide = (o, allRoutes) => Math.min(P.SIGHT.MAX_SIDE, ...o.routes.map((id) => allRoutes.get(id)?.sees_max_side ?? P.SIGHT.MAX_SIDE));
/** Catalog `sees` (v0.25): the bound of a picture over these routes, and the limits of a request; undefined when there is none. */
function offeringSees(routes, max_side) {
  const most = (k) => Math.max(...routes.map((r) => r.sees[k]));
  return routes.length === 0 ? undefined : { cell: Math.min(...routes.map((r) => r.sees.cell)), least: most('least'), most: most('most'), extra: most('extra'), max_side, max_pictures: P.SIGHT.MAX_PICTURES, max_bytes: P.SIGHT.MAX_BYTES };
}

/** The offering's routes routing may choose from now for this account at the price shown (G3, never a dearer one). */
function usable(o, allRoutes, account, choice, price) {
  const own = o.routes.map((id) => allRoutes.get(id)).filter(Boolean);
  return own.filter((r) => passesG3(r, o, account, own, choice.preference) && !choice.blocked?.(o, r, account) && !dearer(priceOf(o, r.id), price));
}

/**
 * The catalog for a client of protocol minor version `proto` (requestProto; v0.3 when the request has none):
 * built in the newest shape, then idyl-protocol's resultFor strips what that version does not know (Compatibility
 * rule). One price per offering: that of the route in use now (shownPrice) for `account`, the one asking when the request
 * was signed in, else an account with no blocks. A client before MAX_PRICE_SINCE: dearestPrice instead. `choice`: { preference, settled, avoidProbe } as routing uses them.
 */
export function publicCatalog(catalog, allRoutes, { proto = P.PROTO_ASSUMED_WHEN_ABSENT, serveRoutes = SERVE_ROUTES, speedOf = () => null, account = NEUTRAL_ACCOUNT, choice = {} } = {}) {
  // A route whose one failed check is not confirmed yet takes no request, but its models are not shown as unavailable: the
  // second check may pass (provider-tee shownOut). One that is confirmed stays out here until a check passed.
  const held = new Map([...allRoutes].map(([id, r]) => [id, r.shown_out ? { ...r, status: 'down' } : r.shown_up ? { ...r, status: 'up' } : r]));
  const offerings = [...catalog.values()].map((o) => {
    const price = shownPrice(o, allRoutes, account, choice);
    let now = usable(o, allRoutes, account, choice, price).filter((r) => !r.shown_out);
    if (now.length === 0) now = usable(o, held, account, choice, price);
    const reason = now.length > 0 ? undefined : unavailableReason(o, allRoutes, account, choice);
    const shown = proto >= MAX_PRICE_SINCE ? price : dearestPrice(o, allRoutes, account, price);
    const m = bestMode(now);
    const effort = offeringEffort(now);
    const efforts = offeringEfforts(now);
    const sees = offeringSees(now.filter((r) => takesPictures(r, account, choice.sightOff)), largestSide(o, allRoutes));
    const contextWindow = PROTOCOL_HAS_CONTEXT_WINDOW ? offeringContextWindow(now) : undefined;
    return {
      id: o.id,
      model: o.model,
      tier: o.tier,
      price_in: shown.price_in,
      price_out: shown.price_out,
      ...(shown.price_cached !== undefined ? { price_cached: shown.price_cached } : {}), // v0.13: absent = cached input costs price_in
      default_max_tokens: o.default_max_tokens,
      min_grade: o.min_grade,
      available: now.length > 0, // G3 for this account (status up, grade ≥ min_grade, relay rule)
      ...(reason ? { unavailable_reason: reason } : {}), // v0.16
      // R-A4 (provider-tee), v0.4: the best tool mode among the routes G3 would use now (native > text > none); `tools`
      // = tools_mode === 'native' (what v0.3 clients get). A native-tools request on a text offering would
      // get no_route; no released offering is one (route-price.test.js).
      tools: m === 'native',
      tools_mode: m,
      ...(effort !== undefined ? { reasoning_effort: effort } : {}), // v0.5: false greys out the app's effort control
      ...(efforts !== undefined ? { reasoning_efforts: efforts } : {}), // v0.8: the levels the app offers
      ...(sees ? { sees } : {}), // v0.25: takes pictures now, at the price shown (R-V12)
      ...(now.length ? { route_params: supportedRouteParams(now) } : {}), // v0.14
      ...(o.routes.some((id) => allRoutes.get(id)?.abort_bills_all) ? { charged_after_stop: true } : {}), // v0.23: gateway.js runChat `leave`
      ...(contextWindow !== undefined ? { context_window: contextWindow } : {}), // the smallest window the offering may be served with
      // v0.4: the routes that may serve it (grade ≥ min_grade, G3), opaque ids and their grade (SERVE_ROUTES above)
      ...(serveRoutes ? { routes: routesFor(o, allRoutes, speedOf) } : {}),
    };
  });
  return P.resultFor('catalog', { offerings }, proto).offerings;
}

/**
 * Why no route of the offering serves now (v0.16): 'verification' only when every route this account may use is out because
 * its privacy could not be verified; 'temporary' when any is out for something else (P.UNAVAILABLE_REASONS). Undefined when
 * the account's own settings leave it no route: neither would be true.
 */
function unavailableReason(o, allRoutes, account, choice) {
  const own = o.routes.map((id) => allRoutes.get(id)).filter(Boolean).map((r) => ({ ...r, status: 'up' }));
  const may = own.filter((r) => passesG3(r, o, account, own, 'price_first'));
  if (may.length === 0) return undefined;
  return may.every((r) => r.shown_out === 'verification') ? 'verification' : 'temporary';
}

/**
 * The public status of a catalog: a model's name, its kind and whether it can be used now. Nothing else. The open ones
 * (R-O2) stand apart, so a page that knows only `models` never shows them among the private ones.
 */
export function publicStatusOf(offerings) {
  const of = (list) => list.map((o) => ({ id: o.id, model: o.model, tier: o.tier, available: o.available, ...(o.available ? {} : { reason: o.unavailable_reason ?? 'temporary' }) }));
  const open = offerings.filter((o) => o.min_grade === 'open');
  return { models: of(offerings.filter((o) => o.min_grade !== 'open')), ...(open.length ? { open: of(open) } : {}) };
}

/** An offering's routes as v0.4 shows them: static G3 (grade ≥ min_grade), known grades, one per id, ≤ 64; no provider. */
function routesFor(o, allRoutes, speedOf = () => null) {
  return [...new Set(o.routes)]
    .map((id) => allRoutes.get(id))
    .filter((r) => r && serves(r.grade, o.min_grade) && P.GRADES.includes(r.grade))
    .slice(0, 64)
    .map((r) => {
      const p50 = speedOf(r.id); // R-C3: 7-day p50 from real traffic (route-speed.js), absent until enough samples
      return { id: publicRouteId(o, r.id), proof_grade: r.grade, ...(Number.isSafeInteger(p50) && p50 >= 1 && p50 <= 1_000_000 ? { p50_tps: p50 } : {}) };
    });
}
