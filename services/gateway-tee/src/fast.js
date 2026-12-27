// R-C3: whether a route counts as fast now. It does only while its median output speed beats that of the route the
// model's standard offering normally takes (its cheapest) by FAST_MARGIN. Otherwise the fast offering is unavailable:
// never served slower, never moved to another route.
//
// Speeds are route-speed.js's 7-day medians of real answers. A route without enough of them yet (a new offering has no
// traffic to measure) uses the speed measured for the release (measured config `route_speeds`), for RELEASE_SPEED_MAX_AGE_MS
// after its date and never once its own median exists. With no figure for either route the offering is unavailable.
//
// The way back: a withdrawn route gets no requests, so its median could not change until its slow answers are 7 days old.
// When its own median fails, no counted answer has come for RETRY_MS, and the release's figure would still qualify it, its
// answers stop counting and it is tried again; 20 slow ones from several accounts withdraw it again.
export const FAST_MARGIN = 1.25;
export const RETRY_MS = 24 * 3600_000;
export const RELEASE_SPEED_MAX_AGE_MS = 30 * 24 * 3600_000;

/** The measured config's `route_speeds`: { route id: { p50_tps, samples, measured_at: "YYYY-MM-DD" } } → Map(id → { p50_tps, at }). Throws on a bad one. */
export function routeSpeedsOf(config) {
  const out = new Map();
  const v = config?.route_speeds;
  if (v === undefined) return out;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('route_speeds_bad: route_speeds must be an object');
  const known = new Set((config.routes ?? []).map((r) => r?.id));
  for (const [id, s] of Object.entries(v)) {
    const at = /^\d{4}-\d{2}-\d{2}$/.test(s?.measured_at ?? '') ? Date.parse(`${s.measured_at}T00:00:00Z`) : NaN;
    if (!known.has(id) || !Number.isSafeInteger(s.p50_tps) || s.p50_tps < 1 || !Number.isSafeInteger(s.samples) || s.samples < 1 || !Number.isFinite(at)) throw new Error(`route_speeds_bad: ${id.slice(0, 80)}`);
    out.set(id, { p50_tps: s.p50_tps, at });
  }
  return out;
}

/** measured, idleMs, forget: route-speed.js p50, idleMs, forget; released: routeSpeedsOf. → { speedOf(route id) → tokens/s | null, qualifies(offering, route id) } */
export function createFastCheck({ catalog, measured, idleMs = () => 0, forget = () => {}, released = new Map(), now = Date.now }) {
  const speedOf = (id) => {
    const own = measured(id);
    return own !== null && own !== undefined ? own : releasedOf(id);
  };
  const releasedOf = (id) => {
    const r = released.get(id);
    return r && now() - r.at <= RELEASE_SPEED_MAX_AGE_MS ? r.p50_tps : null;
  };
  // The standard offering's cheapest route, other than the one judged (never an open one: another provider's machine). route_prices is complete after loadCatalog.
  const rank = (o, id) => 3 * o.route_prices[id].price_in + o.route_prices[id].price_out;
  const usual = (offering, id) => {
    const s = [...catalog.values()].find((o) => o.model === offering.model && o.tier === 'standard' && o.min_grade !== 'open');
    return s?.routes.filter((r) => r !== id).sort((a, b) => rank(s, a) - rank(s, b))[0] ?? null;
  };
  return {
    speedOf,
    qualifies(offering, id) {
      if (offering.tier !== 'fast') return true;
      const other = usual(offering, id);
      const a = speedOf(id);
      const b = other === null ? null : speedOf(other);
      const beats = (x) => x !== null && b !== null && x >= FAST_MARGIN * b;
      if (beats(a)) return true;
      if (measured(id) == null || idleMs(id) < RETRY_MS || !beats(releasedOf(id))) return false;
      forget(id);
      return true;
    },
  };
}
