// R-C3: per-route output speed from real traffic, for the catalog's `p50_tps` (A v0.4 679c7c6) and the 7-day p50
// that decides `fast`. Content-free: per answer a route id, an opaque account tag, the hour and a speed (log-scaled, 8
// bins per doubling, 1..1e6 tokens/s; p50 within ~9%). Optionally saved to a file on the encrypted disk (tmp + rename) so
// a restart keeps the 7 days; a file that does not parse, or of the older format without tags, is ignored (speeds start
// over, never wrong).
//
// A sample: a complete answer (no cut, no provider error) with at least MIN_TOKENS output tokens: (tokens − 1) / seconds from
// first token to end. Which answers count never depends on how fast they were: one that ends within MIN_MS is too quick
// to time and is taken as MIN_MS long, so it counts as fast, never as faster than it was.
// Each account counts with its newest PER_ACCOUNT answers per route, so that MIN_SAMPLES takes three accounts and no
// account is more than about a third of them. Below MIN_SAMPLES p50 is null and the catalog omits `p50_tps` (the app shows
// "unknown"). The tag is an HMAC of the account id under a random key kept in the same file: it names nobody in a log.
//
// The token count (sampleTokens): the gateway's own count is of stream chunks (gateway.js counted
// output_tokens: one per chunk that carried a token), and a chunk may hold several tokens, so it is a lower bound. The
// provider's usage.output_tokens is the real count but the provider's word: it is used when present and at most
// SAMPLE_INFLATION_MAX × the chunk count (a plausibility bound, so a provider inflating its usage cannot inflate the
// speed shown); otherwise the chunk count.
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, openSync, fsyncSync, closeSync } from 'node:fs';

export const SPEED_WINDOW_MS = 7 * 24 * 3600_000;
export const SPEED_MIN_SAMPLES = 20;
export const SPEED_PER_ACCOUNT = 7;
export const SPEED_MIN_TOKENS = 200;
export const SPEED_MIN_MS = 500;
export const SAMPLE_INFLATION_MAX = 8;

/** The output tokens of one sample: provider usage within SAMPLE_INFLATION_MAX × our chunk count, else the chunks. */
export function sampleTokens(usageOutput, chunks) {
  return Number.isSafeInteger(usageOutput) && usageOutput >= 0 && usageOutput <= SAMPLE_INFLATION_MAX * chunks ? usageOutput : chunks;
}
const HOUR = 3600_000;
const PER_OCTAVE = 8;
const BINS = 20 * PER_OCTAVE; // 2^20 ≈ 1e6 tokens/s
const MAX_ROUTES = 1024;
const MAX_ACCOUNTS = 1000; // per route, those with the newest answers

const binOf = (tps) => Math.max(0, Math.min(BINS - 1, Math.floor(Math.log2(Math.max(1, tps)) * PER_OCTAVE)));
const valueOf = (bin) => Math.max(1, Math.round(2 ** ((bin + 0.5) / PER_OCTAVE))); // geometric middle of the bin

export function createRouteSpeed({ now = Date.now, path = null, minSamples = SPEED_MIN_SAMPLES, perAccount = SPEED_PER_ACCOUNT, minTokens = SPEED_MIN_TOKENS } = {}) {
  /** route id → Map(account tag → [[start of the hour, bin]], oldest first); accounts in the order of their newest answer */
  let routes = new Map();
  let key = randomBytes(32);
  if (path) {
    try {
      const doc = JSON.parse(readFileSync(path, 'utf8'));
      if (doc?.v === 2 && /^[0-9a-f]{64}$/.test(doc.key ?? '') && doc.routes && typeof doc.routes === 'object') {
        key = Buffer.from(doc.key, 'hex');
        for (const [id, accounts] of Object.entries(doc.routes).slice(0, MAX_ROUTES)) {
          const m = new Map();
          for (const [tag, list] of Object.entries(accounts ?? {}).slice(-MAX_ACCOUNTS)) {
            const ok = (Array.isArray(list) ? list : []).filter((x) => Array.isArray(x) && Number.isSafeInteger(x[0]) && x[0] <= now() && Number.isSafeInteger(x[1]) && x[1] >= 0 && x[1] < BINS);
            if (ok.length) m.set(tag, ok.slice(-perAccount));
          }
          if (m.size) routes.set(id, m);
        }
      }
    } catch {
      routes = new Map(); // absent or unreadable: start over
    }
  }
  const tagOf = (account) => createHmac('sha256', key).update(String(account)).digest('hex').slice(0, 24);
  const prune = (m) => {
    for (const [tag, list] of m) {
      const kept = list.filter(([at]) => now() - at < SPEED_WINDOW_MS);
      if (kept.length) m.set(tag, kept);
      else m.delete(tag);
    }
    return m;
  };
  return {
    /** One answer: output tokens, first-token and end times (ms), its account. Ignored unless it qualifies as a sample. */
    record(routeId, tokens, firstAt, endAt, account) {
      if (typeof routeId !== 'string' || !Number.isSafeInteger(tokens) || tokens < minTokens) return;
      const ms = endAt - firstAt;
      if (!Number.isFinite(ms) || ms < 0) return;
      let m = routes.get(routeId);
      if (!m) {
        if (routes.size >= MAX_ROUTES) return;
        routes.set(routeId, (m = new Map()));
      }
      const tag = tagOf(account);
      const list = [...(m.get(tag) ?? []), [Math.floor(now() / HOUR) * HOUR, binOf(((tokens - 1) * 1000) / Math.max(ms, SPEED_MIN_MS))]].slice(-perAccount);
      m.delete(tag);
      m.set(tag, list);
      while (m.size > MAX_ACCOUNTS) m.delete(m.keys().next().value);
    },
    /** The 7-day p50 tokens/s of a route, or null below minSamples. */
    p50(routeId) {
      const m = routes.get(routeId);
      if (!m) return null;
      const bins = [...prune(m).values()].flat().map(([, b]) => b).sort((x, y) => x - y);
      return bins.length < minSamples ? null : valueOf(bins[Math.ceil(bins.length / 2) - 1]);
    },
    /** How long ago the newest counted answer of a route was (ms), or Infinity. */
    idleMs(routeId) {
      const at = Math.max(...[...(routes.get(routeId)?.values() ?? [])].map((l) => l.at(-1)[0]), -Infinity);
      return now() - at;
    },
    /** Start over for one route (fast.js: a withdrawn route is tried again). */
    forget(routeId) {
      routes.delete(routeId);
    },
    /** Write the window to `path` (tmp + fsync + rename). Errors are the caller's to count. */
    save() {
      if (!path) return;
      const out = {};
      for (const [id, m] of routes) if (prune(m).size) out[id] = Object.fromEntries(m);
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify({ v: 2, key: key.toString('hex'), routes: out }), { mode: 0o600 });
      const fd = openSync(tmp, 'r');
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, path);
    },
  };
}
