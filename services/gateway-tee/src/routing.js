// Catalog and routing: R-C1, R-C2, R-C4, G3, I3.
//
// The catalog (offerings) comes from the measured config (R-G5: routes, prices and limits are in the compose or
// in a list signed by the release key), never from env or a request. Route status, provider and grade come from
// the provider module (`providers.routes()`); this file only decides.

const TIERS = new Set(['standard', 'fast', 'unrestricted']);
import * as P from '../../../packages/idyl-protocol/src/index.js';
const GRADES = { relay: 0, e2e: 1 };

/**
 * R-C1 "the price covers the most expensive route in it": what each route costs IDYL, per 1M tokens in micro-USD (the
 * catalog's unit), comes ONLY from the encrypted CVM secret IDYL_PROVIDER_PRICES (env.js parseProviderPrices →
 * Map(route id → { price_in, price_out })); policy 2026-12-16: no cost price in code or in the measured config.
 * Any price provider-tee's routes() may still carry (provider_price) is ignored. Checked at boot, before anything is
 * served: a catalog route without a price refuses boot (unpricedRoutes, main.js route_price_missing); an offering
 * priced below its dearest route is never published (left out of the catalog, so neither the catalog op nor the ledger
 * knows it), counted as alert `offering_price_below_cost` and shown as a health warning (a count, never a price). The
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

/** R-C1: the dearest known cost among an offering's routes ({ price_in, price_out } maxima), and whether any is unknown. */
export function dearestRoute(o, routeCosts) {
  let price_in = 0;
  let price_out = 0;
  let unknown = 0;
  for (const id of o.routes) {
    const c = routeCosts.get(id);
    if (!c) unknown++;
    else (price_in = Math.max(price_in, c.price_in)), (price_out = Math.max(price_out, c.price_out));
  }
  return { price_in, price_out, unknown };
}

/**
 * R-C1: an offering is model + tier with its own fixed price. Validates the catalog at boot; throws on a bad
 * entry (fail closed: the gateway does not boot with a catalog it cannot read). An offering whose price_in or
 * price_out is below its dearest route's (routeCosts: the IDYL_PROVIDER_PRICES map) is left out; its id is listed in the returned
 * map's `belowCost` (config ids, not request data). Fail safe: with routeCosts given, an offering with a
 * route of unknown cost (no price in routeCosts; main.js refuses boot before that) is left out too, listed in `costUnknown` (health warns); and
 * with knownRoutes given (provider-tee's route ids), a catalog route the provider module does not know refuses boot (a
 * typo never goes unchecked).
 * Without routeCosts (the boot's first shape check, tests) nothing is priced and nothing left out.
 */
export function loadCatalog(list, { routeCosts = null, knownRoutes = null } = {}) {
  if (!Array.isArray(list) || list.length === 0) throw new Error('catalog: empty');
  const byId = new Map();
  const belowCost = [];
  const costUnknown = [];
  const seen = new Set();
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
      Number.isInteger(o.default_max_tokens) &&
      o.default_max_tokens > 0 &&
      o.min_grade in GRADES &&
      Array.isArray(o.routes) &&
      o.routes.length > 0 &&
      o.routes.every((r) => typeof r === 'string');
    if (!ok) throw new Error(`catalog: bad offering ${typeof o?.id === 'string' ? o.id : '?'}`);
    if (seen.has(o.id)) throw new Error(`catalog: duplicate offering ${o.id}`);
    if (new Set(o.routes).size !== o.routes.length) throw new Error(`catalog: duplicate route in offering ${o.id}`);
    seen.add(o.id);
    if (knownRoutes) for (const r of o.routes) if (!knownRoutes.has(r)) throw new Error(`catalog: offering ${o.id} names route ${r.slice(0, 80)}, unknown to the provider module`);
    if (routeCosts) {
      const dear = dearestRoute(o, routeCosts);
      if (o.price_in < dear.price_in || o.price_out < dear.price_out) {
        belowCost.push(o.id); // R-C1: not published
        continue;
      }
      if (dear.unknown) {
        costUnknown.push(o.id); // R-C1 cannot be checked: not published either (fail safe)
        continue;
      }
    }
    byId.set(o.id, Object.freeze({ ...o, routes: Object.freeze([...o.routes]) }));
  }
  return Object.assign(byId, { belowCost: Object.freeze(belowCost), costUnknown: Object.freeze(costUnknown) });
}

/** G3 for one route; `offeringRoutes` are the route objects of the same offering (for the relay clause). */
export function passesG3(r, offering, account, offeringRoutes) {
  if (!r || r.status !== 'up') return false;
  if (!offering.routes.includes(r.id)) return false; // I3: never another offering's route
  if ((account.blocked_providers || []).includes(r.provider)) return false; // R-P5
  if (!(r.grade in GRADES) || GRADES[r.grade] < GRADES[offering.min_grade]) return false;
  if (r.grade === 'relay') {
    const e2eUp = offeringRoutes.some(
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
 * whose tools mode is not 'native' (policy 2026-12-15: Phala is 'text', F carries tool calls in message text).
 */
export function usesNativeTools(request) {
  if (request?.tools !== undefined || request?.parallel_tool_calls !== undefined) return true;
  if (request?.tool_choice != null || request?.functions != null || request?.function_call != null) return true;
  return Array.isArray(request?.messages) && request.messages.some((m) => m?.role === 'tool' || m?.role === 'function' || m?.tool_calls != null || m?.tool_call_id != null || m?.function_call != null);
}

/** provider-tee's per-route tools mode ('native' | 'text' | 'none'; routes() field `tools`). */
export const toolsModeOf = (r) => (r?.tools === 'native' || r?.tools === 'text' ? r.tools : 'none');

/**
 * R-C2: among routes passing G3, prefer e2e, then availability, then lowest cost; never outside the offering.
 * Returns the one route to try (5.4: exactly one route per request, no retry) or null → Refused (R-C4: no switch
 * to another tier, charge 0).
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
 * `effort` (the request sets reasoning_effort): among routes of the same grade, one that takes it (effortOf true) is
 * preferred over availability and cost; a route that does not take it is still picked when no such route passes (the
 * effort is then dropped, never refused for that). The grade order (e2e first) is never traded for it, and the choice
 * is still one route, made once (5.4).
 */
export function pickRoute(offering, allRoutes, account, { nativeTools = false, avoidProbe = null, effort = false } = {}) {
  const own = offering.routes.map((id) => allRoutes.get(id)).filter(Boolean);
  let ok = own.filter((r) => passesG3(r, offering, account, own) && (!nativeTools || toolsModeOf(r) === 'native'));
  if (avoidProbe instanceof Set && avoidProbe.size > 0) {
    const settled = ok.filter((r) => !(r.needs_probe === true && r.status === 'up' && avoidProbe.has(r.provider)));
    if (settled.length > 0) ok = settled;
  }
  if (ok.length === 0) return null;
  ok.sort(
    (a, b) =>
      GRADES[b.grade] - GRADES[a.grade] ||
      (effort ? (effortOf(b) === true) - (effortOf(a) === true) : 0) ||
      (b.availability ?? 1) - (a.availability ?? 1) ||
      (a.cost ?? 0) - (b.cost ?? 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return ok[0];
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
/** The offering's routes that pass G3 now for an account with no blocks (what routing would choose from). */
function usable(o, allRoutes) {
  const own = o.routes.map((id) => allRoutes.get(id)).filter(Boolean);
  return own.filter((r) => passesG3(r, o, NEUTRAL_ACCOUNT, own));
}

/**
 * The catalog for a client of protocol minor version `proto` (requestProto; v0.3 when the request has none):
 * built in the newest shape, then idyl-protocol's resultFor strips what that version does not know (Compatibility
 * rule).
 */
export function publicCatalog(catalog, allRoutes, { proto = P.PROTO_ASSUMED_WHEN_ABSENT, serveRoutes = SERVE_ROUTES, speedOf = () => null } = {}) {
  const offerings = [...catalog.values()].map((o) => {
    const now = usable(o, allRoutes);
    const m = bestMode(now);
    const effort = offeringEffort(now);
    const efforts = offeringEfforts(now);
    const contextWindow = PROTOCOL_HAS_CONTEXT_WINDOW ? offeringContextWindow(now) : undefined;
    return {
      id: o.id,
      model: o.model,
      tier: o.tier,
      price_in: o.price_in,
      price_out: o.price_out,
      default_max_tokens: o.default_max_tokens,
      min_grade: o.min_grade,
      available: now.length > 0, // G3 for an account with no blocks (status up, grade ≥ min_grade, relay rule)
      // R-A4 (provider-tee), v0.4: the best tool mode among the routes G3 would use now (native > text > none); `tools`
      // = tools_mode === 'native' (what v0.3 clients get). A native-tools request on a text offering gets no_route.
      tools: m === 'native',
      tools_mode: m,
      ...(effort !== undefined ? { reasoning_effort: effort } : {}), // v0.5: false greys out the app's effort control
      ...(efforts !== undefined ? { reasoning_efforts: efforts } : {}), // v0.8: the levels the app offers
      ...(contextWindow !== undefined ? { context_window: contextWindow } : {}), // the smallest window the offering may be served with
      // v0.4: the routes that may serve it (grade ≥ min_grade, G3), opaque ids and their grade (SERVE_ROUTES above)
      ...(serveRoutes ? { routes: routesFor(o, allRoutes, speedOf) } : {}),
    };
  });
  return P.resultFor('catalog', { offerings }, proto).offerings;
}

/** An offering's routes as v0.4 shows them: static G3 (grade ≥ min_grade), known grades, one per id, ≤ 64; no provider. */
function routesFor(o, allRoutes, speedOf = () => null) {
  return [...new Set(o.routes)]
    .map((id) => allRoutes.get(id))
    .filter((r) => r && r.grade in GRADES && GRADES[r.grade] >= GRADES[o.min_grade] && P.PROOF_GRADES.includes(r.grade))
    .slice(0, 64)
    .map((r) => {
      const p50 = speedOf(r.id); // R-C3: 7-day p50 from real traffic (route-speed.js), absent until enough samples
      return { id: publicRouteId(o, r.id), proof_grade: r.grade, ...(Number.isSafeInteger(p50) && p50 >= 1 && p50 <= 1_000_000 ? { p50_tps: p50 } : {}) };
    });
}
