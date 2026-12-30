// R-P7 provider limits, per provider key (provider side; the gateway keeps IDYL's own per-account limits below them).
//
// What the providers send (live 2026-12-15, one tiny answer each, header names only): Tinfoil, NEAR AI and Phala send
// no rate-limit or quota header on a 200. A 429 could not be provoked cheaply; its headers are read when present.
// So this reads every common shape and falls back to a back-off of its own:
//   Retry-After (seconds or HTTP date), retry-after-ms; x-ratelimit-{limit,remaining,reset}-{requests,tokens}
//   (OpenAI style, reset "1s" / "6m0s" / "20ms" / seconds); x-ratelimit-{limit,remaining,reset} and the IETF draft
//   ratelimit-{limit,remaining,reset} (read as requests). Not read: the structured `RateLimit:` header of the later
//   IETF drafts (none of the three providers sends any limit header today).
//
// 429 → the key backs off for the model it was asked for (a route: providers throttle per model, and one busy model must
//   not move the others). Until then no request is sent there: the gateway takes the offering's next route (blockedUntil,
//   providers.rateLimited), and chat refuses before any POST as rate_limited {0,0}. The route stays up.
//   How long: Retry-After when given, else the reset of a kind with nothing left, else BACKOFF_MIN_MS, doubling with
//   each back-off of the same run up to BACKOFF_DEFAULT_MAX_MS. Never under BACKOFF_MIN_MS, at most BACKOFF_MAX_MS. A
//   given time shorter than the step the run has reached gives way to it, so a price never moves every few seconds. A run
//   ends after RUN_QUIET_MS without a back-off; an answer in between does not end it. Alert `provider_rate_limited`.
// One account should not move a model's price for the others. On any 429, whoever received it, the key's use of that model
//   in the last minute is looked at, and what still runs there (R-N18, 2026-12-29: a provider may limit either, and long requests
//   run on for minutes): an account with more than half of the one (requests or input tokens, from HEAVY_REQUESTS or
//   HEAVY_INPUT_TOKENS up) or of the other (from HEAVY_REQUESTS up) is heavy, and stays so for RUN_QUIET_MS after its last 429 whenever
//   it sent anything in that minute. Then only that account waits: it takes the offering's next route at its
//   shown price meanwhile (api.js rateLimited), and nobody else's price moves. While it waits, a 429 to a request sent before
//   its wait began is part of the same burst; one to a later request means that nobody gets through for now, and the key backs
//   off. So this makes it harder for one account to move a price, not impossible. It sits under the gateway's own
//   per-account limits (requests a minute, at once).
// Sub-agents run into a limit per minute all day (R-N18): a time the provider named is then kept to and does not grow with the
//   run, for the heavy account and, while that one waits, for the key. The heavy account goes OTHERS_FIRST_MS behind it, so that the
//   others take their part of the new minute before it. retryAfterMs is that time for one account, as its app is told it.
// remaining = 0   → the same: a heavy account waits until the given reset (capped likewise); with none, or when it comes
//   again while that one waits, the key backs off for every model until the reset.
// remaining ≤ 10 % of the limit → alert `provider_quota_low` {provider, key_id, kind, remaining, limit, reset_ms},
//   once until it is back above 20 %.
// Accounts never move between keys for load (R-P4: only a ban moves a group; R-B6 records the key used): the pool's
// hash spread is the load spread. Memory only; key ids (hash prefixes), account ids, counts and times, no content.

export const BACKOFF_MIN_MS = 10_000;
export const BACKOFF_DEFAULT_MAX_MS = 2 * 60_000;
export const BACKOFF_MAX_MS = 10 * 60_000; // a Retry-After longer than this is capped (never a key out for hours)
export const RUN_QUIET_MS = 10 * 60_000;
export const HEAVY_WINDOW_MS = 60_000;
export const HEAVY_REQUESTS = 10;
export const HEAVY_INPUT_TOKENS = 500_000;
export const OTHERS_FIRST_MS = 5_000;
const SENT_MAX = 20_000; // requests remembered per key and model
export const QUOTA_LOW_RATIO = 0.1;
export const QUOTA_OK_RATIO = 0.2;

const lower = (h) => {
  const o = {};
  if (!h) return o;
  const entries = typeof h.entries === 'function' && !(h instanceof Map) && typeof h.get === 'function' ? [...h.entries()] : h instanceof Map ? [...h] : Object.entries(h);
  for (const [k, v] of entries) o[String(k).toLowerCase()] = Array.isArray(v) ? String(v[0]) : String(v);
  return o;
};
const int = (v) => (v != null && /^\s*\d{1,15}\s*$/.test(v) ? Number(v) : null);

/** A reset or delay: "1s", "6m0s", "1h2m", "20ms", "1.5s" or plain seconds → ms; null when unreadable. */
export function durationMs(v, now = null) {
  if (v == null) return null;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    // a plain number that is an epoch time (milliseconds above 1e12, seconds above 1e9) is a reset time, not a delay
    if (now != null && n > 1e12) return Math.max(0, Math.round(n - now));
    if (now != null && n > 1e9) return Math.max(0, Math.round(n * 1000 - now));
    return Math.round(n * 1000);
  }
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/gy;
  let total = 0;
  let m;
  let at = 0;
  while ((m = re.exec(s))) {
    total += Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2]];
    at = re.lastIndex;
  }
  return at > 0 && at === s.length && Number.isFinite(total) ? Math.round(total) : null;
}

/** Retry-After: delay-seconds or an HTTP date (relative to `now`). → ms ≥ 0 or null. */
export function retryAfterMs(h, now) {
  const ms = int(h['retry-after-ms']);
  if (ms != null) return ms;
  const v = h['retry-after'];
  if (v == null) return null;
  if (/^\s*\d+(\.\d+)?\s*$/.test(v)) return Math.round(Number(v) * 1000); // delay-seconds (a decimal read as seconds too)
  if (!/[A-Za-z]/.test(v)) return null; // an HTTP date has letters: "-5", "3, 3" (joined duplicates) are not dates
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - now) : null;
}

/** → { retry_after_ms, requests: { limit, remaining, reset_ms } | null, tokens: … | null } */
export function readLimits(headers, now = Date.now()) {
  const h = lower(headers);
  const kind = (suffix, ...prefixes) => {
    for (const p of prefixes) {
      const limit = int(h[`${p}limit${suffix}`]);
      const remaining = int(h[`${p}remaining${suffix}`]);
      if (limit == null && remaining == null) continue;
      return { limit, remaining, reset_ms: durationMs(h[`${p}reset${suffix}`], now) };
    }
    return null;
  };
  return {
    retry_after_ms: retryAfterMs(h, now),
    requests: kind('-requests', 'x-ratelimit-') ?? kind('', 'x-ratelimit-', 'ratelimit-'),
    tokens: kind('-tokens', 'x-ratelimit-'),
  };
}

export function createKeyLimits({ now = Date.now, onAlert = () => {} } = {}) {
  const keys = new Map(); // `${provider}|${keyId}` → { until, requests, tokens, low: Set(kind), routes: Map(route → run), sent: Map(route → [{ at, account, tokens }]), running: Map(route → Map(account → n)) }
  const newRun = () => ({ fails: 0, until: 0, named: 0, alertedAt: null, own: new Map() }); // named: when the provider takes requests again; own: account → run (and `from`, when its wait began), for a heavy account
  const get = (p, k) => {
    const id = `${p}|${k}`;
    let s = keys.get(id);
    if (!s) keys.set(id, (s = { until: 0, requests: null, tokens: null, low: new Set(), routes: new Map(), sent: new Map(), running: new Map() }));
    return s;
  };
  const runOf = (map, id) => {
    let r = map.get(id);
    if (!r) map.set(id, (r = newRun()));
    return r;
  };
  const alert = (what, f) => {
    try {
      onAlert(what, f);
    } catch {
      /* monitoring never breaks a request */
    }
  };
  /** The account more than half of what runs there now belongs to, or null. */
  function mostRunning(s, route) {
    const running = s.running.get(route) ?? new Map();
    let all = 0;
    for (const n of running.values()) all += n;
    for (const [account, n] of running) if (n >= HEAVY_REQUESTS && n * 2 > all) return { account, n };
    return null;
  }
  /** The account that fills this key's use of the model now (see the header), or null. */
  function heavyOf(s, route, t) {
    const use = new Map(); // account → { n, tokens }
    let n = 0;
    let tokens = 0;
    for (const x of s.sent.get(route) ?? []) {
      if (t - x.at >= HEAVY_WINDOW_MS) continue;
      const u = use.get(x.account) ?? { n: 0, tokens: 0 };
      use.set(x.account, { n: u.n + 1, tokens: u.tokens + x.tokens });
      n++;
      tokens += x.tokens;
    }
    const long = mostRunning(s, route);
    for (const [a, u] of use) if ((u.n >= HEAVY_REQUESTS && u.n * 2 > n) || (u.tokens >= HEAVY_INPUT_TOKENS && u.tokens * 2 > tokens)) return long && long.n > u.n ? long.account : a;
    if (long) return long.account;
    const own = s.routes.get(route)?.own ?? new Map();
    const known = [...own].filter(([a, r]) => use.has(a) && t - r.until <= RUN_QUIET_MS); // heavy a moment ago
    return known.sort((x, y) => use.get(y[0]).n - use.get(x[0]).n)[0]?.[0] ?? null;
  }
  /** The key hit a limit: → true when that is put on a heavy account, which now waits, and the key goes on. */
  function putOnHeavy(s, route, given, t, sentAt) {
    const run = runOf(s.routes, route);
    if (run.until > t) return false; // the key backs off already
    const waiting = [...run.own.values()].filter((r) => r.until > t);
    if (waiting.length > 0) return sentAt !== undefined && waiting.some((r) => sentAt <= r.from);
    const account = heavyOf(s, route, t);
    if (account === null) return false;
    for (const [a, r] of run.own) if (t - r.until > RUN_QUIET_MS) run.own.delete(a);
    const own = runOf(run.own, account);
    own.from = t;
    backOff(own, given, t, { kept: true, behind: OTHERS_FIRST_MS });
    return true;
  }
  /** One back-off of a run. → its length, or null when one was running already (concurrent 429s count once). kept: a given time is not outgrown by the run. */
  function backOff(run, given, t, { kept = false, behind = 0 } = {}) {
    const fresh = run.until <= t;
    const exact = kept && given !== null;
    if (fresh && t - run.until > RUN_QUIET_MS) run.fails = 0;
    if (fresh && !exact) run.fails++;
    const step = exact ? BACKOFF_MIN_MS : Math.min(BACKOFF_MIN_MS * 2 ** Math.min(Math.max(run.fails, 1) - 1, 20), BACKOFF_DEFAULT_MAX_MS);
    const wait = (given === null ? step : Math.min(Math.max(given, step), BACKOFF_MAX_MS)) + behind;
    run.until = Math.max(run.until, t + wait);
    return fresh ? wait : null;
  }
  return {
    /** A request goes to the provider on this key. → to be called when it has ended, in whatever way (R-N18). */
    sent(provider, keyId, route, account, tokens = 0) {
      const s = get(provider, keyId);
      const t = now();
      let list = s.sent.get(route);
      if (!list) s.sent.set(route, (list = []));
      while (list.length > 0 && (t - list[0].at >= HEAVY_WINDOW_MS || list.length >= SENT_MAX)) list.shift();
      list.push({ at: t, account, tokens: Number.isSafeInteger(tokens) && tokens > 0 ? tokens : 0 });
      let running = s.running.get(route);
      if (!running) s.running.set(route, (running = new Map()));
      running.set(account, (running.get(account) ?? 0) + 1);
      let runs = true;
      return () => {
        if (!runs) return;
        runs = false;
        const n = running.get(account) - 1;
        if (n > 0) running.set(account, n);
        else running.delete(account);
      };
    },
    /** The provider answered a request on this key (any status) with these headers. sentAt: when that request was sent. */
    observe(provider, keyId, { status, headers } = {}, { route = '', sentAt } = {}) {
      const t = now();
      const s = get(provider, keyId);
      const lim = readLimits(headers, t);
      for (const kind of ['requests', 'tokens']) {
        const q = lim[kind];
        if (!q) continue;
        s[kind] = { ...q, at: t };
        if (q.limit > 0 && q.remaining != null) {
          const r = q.remaining / q.limit;
          if (r <= QUOTA_LOW_RATIO && !s.low.has(kind)) {
            s.low.add(kind);
            alert('provider_quota_low', { provider, key_id: keyId, kind, remaining: q.remaining, limit: q.limit, reset_ms: q.reset_ms });
          } else if (r > QUOTA_OK_RATIO) s.low.delete(kind);
        }
      }
      if (status === 429) {
        const resets = ['requests', 'tokens'].map((k) => lim[k]).filter((q) => q?.remaining === 0 && q.reset_ms != null).map((q) => q.reset_ms);
        const given = lim.retry_after_ms ?? (resets.length > 0 ? Math.max(...resets) : null);
        const run = runOf(s.routes, route);
        run.named = Math.max(run.named, t + Math.min(Math.max(given ?? 0, BACKOFF_MIN_MS), BACKOFF_MAX_MS));
        if (putOnHeavy(s, route, given, t, sentAt)) return;
        const wait = backOff(run, given, t, { kept: [...run.own.values()].some((r) => r.until > t) });
        // once when a run starts, then at most once per BACKOFF_MAX_MS while it lasts
        if (wait !== null && (run.fails === 1 || t - (run.alertedAt ?? -Infinity) >= BACKOFF_MAX_MS)) {
          run.alertedAt = t;
          alert('provider_rate_limited', { provider, key_id: keyId, backoff_ms: wait, from: lim.retry_after_ms != null ? 'retry_after' : given != null ? 'reset' : 'default' });
        }
        return;
      }
      // a key with nothing left until its reset: wait for the reset rather than spend a 429 per request
      const resets = ['requests', 'tokens'].map((k) => lim[k]).filter((q) => q?.remaining === 0 && q.reset_ms > 0).map((q) => Math.min(q.reset_ms, BACKOFF_MAX_MS));
      if (resets.length > 0 && !putOnHeavy(s, route, Math.max(...resets), t, sentAt)) s.until = Math.max(s.until, t + Math.max(...resets));
    },
    /** The time until which this key takes no request for this model, or 0. */
    blockedUntil(provider, keyId, route = '') {
      const s = keys.get(`${provider}|${keyId}`);
      const until = s ? Math.max(s.until, s.routes.get(route)?.until ?? 0) : 0;
      return until > now() ? until : 0;
    },
    /** The time until which this one account has to wait for its own 429s, or 0. */
    ownWaitUntil(provider, keyId, route, account) {
      const until = keys.get(`${provider}|${keyId}`)?.routes.get(route)?.own.get(account)?.until ?? 0;
      return until > now() ? until : 0;
    },
    /** How long this account's next request should wait (R-N18), or null when nothing is known that speaks against sending it now. */
    retryAfterMs(provider, keyId, route, account) {
      const s = keys.get(`${provider}|${keyId}`);
      const run = s?.routes.get(route);
      const t = now();
      const until = Math.max(s?.until ?? 0, run?.until ?? 0, run?.own.get(account)?.until ?? 0);
      return until > t ? until - t : run?.named > t ? run.named - t : null;
    },
    /** Health: what the provider last said about this key, and the longest back-off running on it. */
    describe(provider, keyId) {
      const s = keys.get(`${provider}|${keyId}`);
      if (!s) return null;
      const until = Math.max(s.until, ...[...s.routes.values()].map((r) => r.until));
      return { backoff_until: until > now() ? until : null, requests: s.requests, tokens: s.tokens };
    },
  };
}
