import { PROTOCOL_MINOR } from '../../../packages/idyl-protocol/src/constants.js';
// Which route of an offering is in use, over time (R-C2): the routing options every choice is made with, and the memory
// that keeps prices from jumping back and forth. A route seen down counts as settled again only after it has stayed up for
// RETURN_STABLE_MS; until then it serves only when no other route passes (routing.js pickRoute `settled`).
//
// Status comes from the provider module (routes(), the E5 slow-route state). A route that failed its attestation check
// is shown up again there after a short wait without a new check, and no request reaches it while another route serves; so
// tick() checks it again (verify: attestation only, free, no model call) while it waits. A half-open route of a provider
// with a probe key is brought back by the gateway's own probe (gateway-probe.js). Memory only: after a restart every
// route that is up counts as settled.

// One short outage is no reason to wait: a provider that renews its attested session only when the old one ends (seen
// live 2026-12-22: about 2 minutes, once an hour) would otherwise change the price for 10 minutes every hour. A route
// down for at most BRIEF_MS, for the first time in BRIEF_APART_MS, is settled as soon as tick()'s check passes.

export const BRIEF_MS = 3 * 60_000;
export const BRIEF_APART_MS = 30 * 60_000;
const BRIEF_CHECK_MS = 30_000;
export const RETURN_STABLE_MS = 10 * 60_000;
export const RETURN_CHECK_MS = 2 * 60_000;

// What customers are shown must not wait for a customer to run into it: a route without a valid check (its last one ended,
// or failed and its short wait is over) is checked here, whether or not anybody uses it. So a model whose privacy cannot be
// verified turns grey, and comes back, by itself. At most once in DUE_CHECK_MS per route, DUE_AT_ONCE at a time.
export const DUE_CHECK_MS = 20_000;
export const DUE_AT_ONCE = 6;
// Between two attested sessions of a provider (`renewing`) the module itself says when to look (check_due): every tick may.
export const RENEWING_CHECK_MS = 5_000;

export function createRouteChoice({ catalog, providers, preference = 'grade_first', avoidProbe = null, now = Date.now, stableMs = RETURN_STABLE_MS, checkMs = RETURN_CHECK_MS, fast = null, sightOff = null, bounded = (fn) => fn() }) {
  const lastDown = new Map(); // route id → when it was last seen not usable (only routes not settled yet)
  const lastCheck = new Map();
  const since = new Map(); // route id → when the outage it is coming back from began
  const lastOutage = new Map(); // route id → when its last outage ended
  const probeFailed = new Map(); // route id → the last failed half-open probe already taken in
  const watched = new Set([...catalog.values()].filter((o) => o.routes.length > 1).flatMap((o) => o.routes)); // a single route has no other to give way to
  let running = null;
  const inOffers = new Set([...catalog.values()].flatMap((o) => o.routes));
  const lastDue = new Map(); // route id → when it was last checked here
  const checking = new Set();

  function checkDue(routes) {
    const t = now();
    const due = [...inOffers].filter((id) => routes.get(id)?.check_due === true && !checking.has(id) && t - (lastDue.get(id) ?? -Infinity) >= (routes.get(id).renewing === true ? RENEWING_CHECK_MS : DUE_CHECK_MS));
    due.sort((a, b) => (lastDue.get(a) ?? 0) - (lastDue.get(b) ?? 0)); // the one that waited longest first
    for (const id of due.slice(0, Math.max(0, DUE_AT_ONCE - checking.size))) {
      lastDue.set(id, t);
      checking.add(id);
      Promise.resolve().then(() => bounded(() => providers.verify(routes.get(id), { clientProto: PROTOCOL_MINOR }))).catch(() => {}).finally(() => checking.delete(id));
    }
  }

  const usable = (r) => r.status === 'up' && !(r.needs_probe === true && avoidProbe?.has(r.provider));

  /** Takes the statuses just read (Map id → route), before any choice made with them. Returns the same map. */
  function observe(routes) {
    const t = now();
    for (const id of watched) {
      const r = routes.get(id);
      const failed = r?.probe_failed_at;
      if (failed !== undefined && failed > (probeFailed.get(id) ?? -Infinity)) (probeFailed.set(id, failed), sawDown(id, failed)); // also when no one read the status meanwhile
      if (r?.probing === true) continue; // its one request runs: shown down to others, but no new outage
      if (!r || !usable(r)) sawDown(id, t);
      else if (lastDown.has(id) && t - lastDown.get(id) >= stableMs) settle(id);
    }
    return routes;
  }
  function sawDown(id, t) {
    if (!lastDown.has(id)) since.set(id, t);
    lastDown.set(id, Math.max(t, lastDown.get(id) ?? -Infinity));
  }
  function settle(id) {
    lastOutage.set(id, lastDown.get(id));
    for (const m of [lastDown, lastCheck, since]) m.delete(id);
  }
  const brief = (id) => now() - since.get(id) <= BRIEF_MS && since.get(id) - (lastOutage.get(id) ?? -Infinity) >= BRIEF_APART_MS;

  async function run(readRoutes) {
    const routes = observe(await readRoutes());
    checkDue(routes);
    const due = [...lastDown.keys()].filter((id) => routes.has(id) && usable(routes.get(id)) && now() - (lastCheck.get(id) ?? -Infinity) >= (brief(id) ? Math.min(BRIEF_CHECK_MS, checkMs) : checkMs));
    if (due.length === 0) return;
    await Promise.all(due.map(async (id) => {
      lastCheck.set(id, now());
      try {
        const found = await bounded(() => providers.verify(routes.get(id), { clientProto: PROTOCOL_MINOR }));
        if (!Array.isArray(found) || found.length === 0) sawDown(id, now());
        else if (lastDown.has(id) && brief(id)) settle(id);
      } catch {
        sawDown(id, now());
      }
    }));
    observe(await readRoutes());
  }

  return {
    preference,
    avoidProbe,
    settled: (id) => !lastDown.has(id),
    observe,
    /**
     * Why a route that is up takes no new request of this account now: 'not_fast' (R-C3, fast.js) or 'rate_limited' (R-P7: its
     * key backs off after a 429, or this account waits for its own ones; the offering's next route serves at its own price until that ends),
     * 'key_spent' (the account's key there has used up a limit of its own, provider-tee balance.js), else null.
     */
    blocked(offering, route, account) {
      if (fast && !fast.qualifies(offering, route.id)) return 'not_fast';
      if (providers.keySpent?.(route, account?.id)) return 'key_spent';
      return providers.rateLimited?.(route, account?.id) ? 'rate_limited' : null;
    },
    /** The same for the public status, which is about no account: only what keeps every account out. */
    blockedForAll(offering, route) {
      if (fast && !fast.qualifies(offering, route.id)) return 'not_fast';
      if (providers.keySpent?.(route)) return 'key_spent';
      return providers.rateLimited?.(route, null, { every: true }) ? 'rate_limited' : null;
    },
    /** Whether this account's own requests keep failing on this route (provider-tee own-failures.js): used only when no other passes. */
    failing: (route, account, sight = false) => account?.id !== undefined && providers.ownFailures?.(route, account.id, { sight }) === true,
    /** R-V6a, R-V15: whether pictures are switched off on this route, for everybody or for this account (the ledger's). */
    sightOff,
    /** One round of status reading and re-checks; one at a time. */
    tick(readRoutes) {
      running ??= run(readRoutes).finally(() => (running = null));
      return running;
    },
  };
}
