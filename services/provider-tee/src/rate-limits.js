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
// Per key:
//   429             → the key backs off: Retry-After when given, else the reset of a kind with nothing left (capped at
//                     BACKOFF_MAX_MS, at least BACKOFF_MIN_MS), else 1 s, 2 s, 4 s … up to
//                     BACKOFF_DEFAULT_MAX_MS; alert `provider_rate_limited` once per back-off. While it runs, requests on
//                     that key are refused before any POST as rate_limited {0,0} (R-P7: Refused for that request, the
//                     route stays up) instead of each one earning its own 429. A success ends the 429 run.
//   remaining = 0   → the key backs off until the given reset (capped likewise).
//   remaining ≤ 10 % of the limit → alert `provider_quota_low` {provider, key_id, kind, remaining, limit, reset_ms},
//                     once until it is back above 20 %.
// Accounts never move between keys for load (R-P4: only a ban moves a group; R-B6 records the key used): the pool's
// hash spread is the load spread. Content-free: key ids (hash prefixes), counts and times only.

export const BACKOFF_MAX_MS = 10 * 60_000; // a Retry-After longer than this is capped (never a key out for hours)
export const BACKOFF_DEFAULT_MAX_MS = 60_000;
export const BACKOFF_MIN_MS = 1000;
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
  const st = new Map(); // `${provider}|${keyId}` → { fails, backoffUntil, requests, tokens, low: Set(kind) }
  const get = (p, k) => {
    const id = `${p}|${k}`;
    let s = st.get(id);
    if (!s) st.set(id, (s = { fails: 0, backoffUntil: 0, requests: null, tokens: null, low: new Set() }));
    return s;
  };
  const alert = (what, f) => {
    try {
      onAlert(what, f);
    } catch {
      /* monitoring never breaks a request */
    }
  };
  return {
    /** A provider answered a request on this key (any status) with these headers. */
    observe(provider, keyId, { status, headers } = {}) {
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
        const fresh = s.backoffUntil <= t;
        if (fresh && t - s.backoffUntil > BACKOFF_DEFAULT_MAX_MS) s.fails = 0; // long quiet since the last back-off: a new run
        if (fresh) s.fails++; // concurrent 429s of one back-off count once
        // Retry-After first; else the latest reset of a kind with nothing left; else 1 s doubling. At least BACKOFF_MIN_MS
        // (a Retry-After of 0 or a past date never means "send again at once", and never one alert per request).
        const resets = ['requests', 'tokens'].map((k) => lim[k]).filter((q) => q?.remaining === 0 && q.reset_ms != null).map((q) => q.reset_ms);
        const given = lim.retry_after_ms ?? (resets.length > 0 ? Math.max(...resets) : null);
        const from = lim.retry_after_ms != null ? 'retry_after' : given != null ? 'reset' : 'default';
        const wait = Math.max(BACKOFF_MIN_MS, given != null ? Math.min(given, BACKOFF_MAX_MS) : Math.min(1000 * 2 ** Math.min(s.fails - 1, 20), BACKOFF_DEFAULT_MAX_MS));
        s.backoffUntil = Math.max(s.backoffUntil, t + wait);
        // once when a run starts, then at most once per BACKOFF_MAX_MS while it lasts (a key answering 429 with
        // Retry-After 0 for an hour is a few alerts, not one per second)
        if (fresh && (s.fails === 1 || t - (s.alertedAt ?? -Infinity) >= BACKOFF_MAX_MS)) {
          s.alertedAt = t;
          alert('provider_rate_limited', { provider, key_id: keyId, backoff_ms: wait, from });
        }
        return;
      }
      if (status >= 200 && status < 300) s.fails = 0;
      // a key with nothing left until its reset: wait for the reset rather than spend a 429 per request
      for (const kind of ['requests', 'tokens']) {
        const q = lim[kind];
        if (q?.remaining === 0 && q.reset_ms != null && q.reset_ms > 0) s.backoffUntil = Math.max(s.backoffUntil, t + Math.min(q.reset_ms, BACKOFF_MAX_MS));
      }
    },
    /** The time until which requests on this key are refused before the POST, or 0. */
    blockedUntil(provider, keyId) {
      const s = st.get(`${provider}|${keyId}`);
      return s && s.backoffUntil > now() ? s.backoffUntil : 0;
    },
    /** Health / the gateway's per-account limits: what the provider last said about this key. */
    describe(provider, keyId) {
      const s = st.get(`${provider}|${keyId}`);
      if (!s) return null;
      const until = s.backoffUntil > now() ? s.backoffUntil : null;
      return { backoff_until: until, requests: s.requests, tokens: s.tokens };
    },
  };
}
