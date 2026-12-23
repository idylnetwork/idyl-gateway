// One account's own bad luck with a route. A route goes down for everyone only when several accounts, or the gateway's own
// probe, confirm it (slow-routes.js), so that no account can take it from the others. With one or two customers nobody
// can confirm it, and the 1-token probe does not see a route that fails only on long requests or tools. So an account
// whose own requests keep failing takes the offering's next route for a while, at that route's shown price, and then
// tries again. Nobody else's route or price changes, and where no other route passes it keeps this one.
//
// Counted: a provider error (5xx), a cut stream, an unreachable provider, a first-token timeout. Not: refusals (4xx), the client
// leaving. OWN_FAILURES among the account's newest OWN_RECENT answers on the route, within OWN_WINDOW_MS → away for
// OWN_AWAY_MS. Short answers in between do not clear it. Back on the route, one more failure is enough, for twice as long each
// time (at most OWN_AWAY_MAX_MS); after OWN_RECENT good answers in a row there, or OWN_AWAY_MAX_MS without a failure, it starts over. Memory only; sources are
// opaque tags, no account ids.
export const OWN_FAILURES = 2;
export const OWN_RECENT = 8;
export const OWN_WINDOW_MS = 10 * 60_000;
export const OWN_AWAY_MS = 5 * 60_000;
export const OWN_AWAY_MAX_MS = 60 * 60_000;
const KEPT = 10_000; // account and route pairs, those used last

export function createOwnFailures({ now = Date.now } = {}) {
  const m = new Map(); // `${route} ${source}` → { recent: [{ at, ok }], until, times }
  const known = (route, source) => m.get(`${route} ${source}`);
  function note(route, source, ok) {
    const t = now();
    const id = `${route} ${source}`;
    let s = m.get(id);
    if (!s) {
      if (ok) return; // only accounts that failed are kept
      s = { recent: [], until: 0, times: 0 };
    }
    if (t < s.until) return; // away: answers still running say nothing new
    m.delete(id);
    if (s.times > 0 && t - s.until > OWN_AWAY_MAX_MS) Object.assign(s, { times: 0, recent: [] });
    s.recent = [...s.recent, { at: t, ok }].filter((x) => t - x.at < OWN_WINDOW_MS).slice(-OWN_RECENT);
    const failed = s.recent.filter((x) => !x.ok).length;
    if (!ok && (s.times > 0 || failed >= OWN_FAILURES)) {
      s.until = t + Math.min(OWN_AWAY_MS * 2 ** Math.min(s.times, 10), OWN_AWAY_MAX_MS);
      s.times++;
      s.recent = [];
    }
    if (s.recent.length === OWN_RECENT && failed === 0) return; // a route that works again, with a failure now and then
    if (s.times === 0 && failed === 0) return; // all well again
    m.set(id, s);
    while (m.size > KEPT) m.delete(m.keys().next().value);
  }
  return {
    failed: (route, source) => note(route, source, false),
    answered: (route, source) => note(route, source, true),
    /** Whether this account should take another route now, if one passes. */
    away: (route, source) => (known(route, source)?.until ?? 0) > now(),
  };
}
