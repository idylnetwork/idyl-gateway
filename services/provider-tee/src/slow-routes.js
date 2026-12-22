// E5 "provider slow" (2026-12-15; one owner: route state is the provider module's, the gateway only
// reports). The rule is the gateway's earlier rule (services/gateway-tee/src/slow-routes.js),
// moved here unchanged in substance:
//
//   closed     every request may use the route; first-token timeouts are kept for SLOW_WINDOW_MS. SLOW_TIMEOUTS of them
//              inside the window, from at least SLOW_MIN_SOURCES distinct sources (one source counts at most
//              SLOW_TIMEOUTS − 1) → down for the cool-down (SLOW_COOLDOWN_MS), onDown. A first token does not clear
//              them (3 within 5 min, not 3 in a row).
//   down       routes() shows status 'down' until the cool-down ends.
//   half-open  after the cool-down exactly one request is let through as the probe (claim); the others see 'down'
//              while it runs. A first token on it (or a complete empty answer) → closed, history cleared (onClose).
//              A first-token timeout on it counts its source: once probes of SLOW_MIN_SOURCES distinct sources failed
//              → down again, cool-down doubled (at most SLOW_COOLDOWN_MAX_MS), onDown again; before that the slot is
//              freed and that source does not probe again for one cool-down. A probe that was forwarded and ended with
//              no verdict bars its source for one cool-down too (noVerdict), without counting toward the re-trip; one
//              refused before forwarding frees its slot with no bar. Only failures inside the current cool-down count.
// Sources: an opaque per-account tag (never an account id in logs or describe()), and PROBE_SOURCE for requests on
// the probe key (the gateway's probes): one more source, capped like any other, never barred, taking the same slot.
// At most SLOW_SOURCES_KEPT sources per route and per map (oldest evicted).
//
// Additions here: a claim carries the trip generation, so a timeout reported after its probe already ended (the
// gateway aborts, then reports) still counts as that probe's failure while the same cool-down runs; and the tripped
// state (end, cool-down) is exported for the provider state so a restart keeps a route down or half-open.

export const SLOW_TIMEOUTS = 3;
export const SLOW_WINDOW_MS = 5 * 60_000;
export const SLOW_MIN_SOURCES = 2;
export const SLOW_SOURCES_KEPT = 256;
export const SLOW_COOLDOWN_MS = 5 * 60_000;
export const SLOW_COOLDOWN_MAX_MS = 60 * 60_000;
export const PROBE_SOURCE = 'gateway-probe';
const PER_SOURCE = SLOW_TIMEOUTS - 1;

export function createSlowRoutes({ now = Date.now, onDown = () => {}, onClose = () => {} } = {}) {
  // route id → { timeouts: Map(source → [at]), downUntil, cooldown, gen, probing: ticket | 0, probeFails, noVerdict, gwPassAt }
  const st = new Map();
  let tickets = 0;
  let gens = 0;
  const get = (id) => {
    let s = st.get(id);
    if (!s) st.set(id, (s = { timeouts: new Map(), downUntil: 0, cooldown: 0, gen: 0, probing: 0, probeFails: new Map(), noVerdict: new Map() }));
    return s;
  };
  const isTripped = (s) => s && s.cooldown > 0;
  const prune = (m, s, t) => {
    for (const [a, at] of m) if (t - at >= s.cooldown) m.delete(a);
    return m;
  };
  const mark = (m, a, t) => {
    m.delete(a);
    m.set(a, t);
    while (m.size > SLOW_SOURCES_KEPT) m.delete(m.keys().next().value);
  };
  const tidy = (id, s, t) => {
    for (const [k, times] of s.timeouts) if (!times.some((at) => at > t - SLOW_WINDOW_MS)) s.timeouts.delete(k);
    if (s.timeouts.size === 0) st.delete(id);
  };
  const safe = (f, ...a) => {
    try {
      f(...a);
    } catch {
      /* monitoring and persistence never break a request */
    }
  };
  const goDown = (id, s, cooldown) => {
    s.cooldown = Math.min(cooldown, SLOW_COOLDOWN_MAX_MS);
    s.downUntil = now() + s.cooldown;
    s.gen = ++gens;
    s.probing = 0;
    s.probeFails = new Map();
    s.noVerdict = new Map();
    s.timeouts = new Map();
    safe(onDown, id, { until: s.downUntil, cooldown_ms: s.cooldown });
    return true;
  };
  const probeFailed = (id, s, source) => {
    const t = now();
    mark(prune(s.probeFails, s, t), source, t);
    s.noVerdict.delete(source); // a no-verdict end later reported as a timeout is a failure
    if (s.probeFails.size >= SLOW_MIN_SOURCES) return { counted: true, down: goDown(id, s, s.cooldown * 2) };
    return { counted: true, down: false };
  };

  return {
    /** 'down' while cooling down or while the probe runs; else null (the route's own status stands). */
    status(id) {
      const s = st.get(id);
      if (!s) return null;
      if (!isTripped(s)) return tidy(id, s, now()), null;
      return now() < s.downUntil || s.probing ? 'down' : null;
    },
    /** 'down' | 'probing' | 'half_open' | null (closed). */
    mode(id) {
      const s = st.get(id);
      if (!isTripped(s)) return null;
      return now() < s.downUntil ? 'down' : s.probing ? 'probing' : 'half_open';
    },
    /** Before forwarding → a claim, or null: the route is down meanwhile (slot taken, or this source barred). */
    claim(id, source) {
      const s = st.get(id);
      if (!isTripped(s)) return { id, probe: 0, gen: 0, source };
      const t = now();
      if (t < s.downUntil || s.probing) return null;
      if (source !== PROBE_SOURCE && (prune(s.probeFails, s, t).has(source) || prune(s.noVerdict, s, t).has(source))) return null;
      s.probing = ++tickets;
      return { id, probe: s.probing, gen: s.gen, source };
    },
    /** A first token (or a complete answer) on the route. A probe holding the slot → closed. → true when it closed. */
    firstToken(c) {
      const s = c?.probe ? st.get(c.id) : null;
      if (!s || s.probing !== c.probe) return false;
      st.delete(c.id);
      safe(onClose, c.id);
      return true;
    },
    /** A first-token timeout on the claim's request. → { counted, down } */
    firstTokenTimeout(c) {
      const id = c.id;
      const s = get(id);
      if (c.probe && s.probing === c.probe) {
        s.probing = 0; // freed whatever the outcome; the source cannot take it again this cool-down
        return probeFailed(id, s, c.source);
      }
      // a probe whose slot was already released (aborted, then reported) still counts, in the same cool-down only. Another
      // source may have claimed the freed slot meanwhile: if this report re-trips the route, that probe's verdict is then
      // ignored (its ticket no longer holds the slot); harmless, the route is down again either way.
      if (c.probe && isTripped(s) && c.gen === s.gen) return probeFailed(id, s, c.source);
      if (isTripped(s)) return { counted: false, down: false }; // a request that started before the route went down
      const t = now();
      const a = c.source;
      const mine = (s.timeouts.get(a) ?? []).filter((at) => at > t - SLOW_WINDOW_MS);
      mine.push(t);
      s.timeouts.delete(a);
      s.timeouts.set(a, mine.slice(-PER_SOURCE));
      let total = 0;
      for (const [k, times] of s.timeouts) {
        const live = times.filter((at) => at > t - SLOW_WINDOW_MS);
        if (live.length === 0) s.timeouts.delete(k);
        else total += live.length;
      }
      while (s.timeouts.size > SLOW_SOURCES_KEPT) s.timeouts.delete(s.timeouts.keys().next().value);
      if (s.timeouts.size === 0) return st.delete(id), { counted: true, down: false };
      if (total >= SLOW_TIMEOUTS && s.timeouts.size >= SLOW_MIN_SOURCES) return { counted: true, down: goDown(id, s, SLOW_COOLDOWN_MS) };
      return { counted: true, down: false };
    },
    /** The request ended without a verdict: a probe frees its slot; forwarded → its source waits one cool-down. */
    release(c, { forwarded = false } = {}) {
      const s = c?.probe ? st.get(c.id) : null;
      if (!s || s.probing !== c.probe) return;
      s.probing = 0;
      if (forwarded && c.source !== PROBE_SOURCE) mark(prune(s.noVerdict, s, now()), c.source, now());
    },
    /** Routes a gateway probe may test now: closed with a user's timeout in the window not yet answered by a gateway
     *  probe, or half-open with the slot free. → [{ id, mode }] */
    probeCandidates() {
      const t = now();
      const out = [];
      for (const [id, s] of st) {
        if (isTripped(s)) {
          if (t >= s.downUntil && !s.probing) out.push({ id, mode: 'half_open' });
        } else if ([...s.timeouts].some(([a, times]) => a !== PROBE_SOURCE && times.some((at) => at > t - SLOW_WINDOW_MS && at > (s.gwPassAt ?? -Infinity)))) out.push({ id, mode: 'closed' });
      }
      return out;
    },
    /** A gateway probe passed on a closed route: probed again only after a newer user timeout. */
    gatewayPass(id) {
      const s = st.get(id);
      if (s && !isTripped(s)) s.gwPassAt = now();
    },
    /** Tripped routes for the provider state: { id: { until, cooldown_ms } }. */
    exportTripped() {
      const out = {};
      for (const [id, s] of st) if (isTripped(s)) out[id] = { until: s.downUntil, cooldown_ms: s.cooldown };
      return out;
    },
    /** Restore a tripped route (boot). The end is clamped to now + its cool-down (a clock that ran ahead). */
    restore(id, { until, cooldown_ms }) {
      const s = get(id);
      s.cooldown = Math.min(Math.max(cooldown_ms, SLOW_COOLDOWN_MS), SLOW_COOLDOWN_MAX_MS);
      s.downUntil = Math.min(until, now() + s.cooldown);
      s.gen = ++gens;
    },
    describe() {
      const t = now();
      return [...st].filter(([, s]) => isTripped(s)).map(([id, s]) => ({ id, state: t < s.downUntil ? 'down' : s.probing ? 'probing' : 'half_open', until: s.downUntil, cooldown_ms: s.cooldown }));
    },
    pending(id) {
      const s = st.get(id);
      if (!s || isTripped(s)) return { timeouts: 0, sources: 0 };
      const t = now();
      let n = 0;
      let sources = 0;
      for (const times of s.timeouts.values()) {
        const live = times.filter((at) => at > t - SLOW_WINDOW_MS).length;
        n += live;
        if (live) sources++;
      }
      return { timeouts: n, sources };
    },
  };
}
