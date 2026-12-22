// R-C3: per-route output speed from real traffic, for the catalog's `p50_tps` (A v0.4 679c7c6) and the 7-day p50
// that decides `fast`. Content-free: a route id, a token count and two times per answer, kept as counts in
// log-scaled bins per hour (8 bins per doubling, 1..1e6 tokens/s; p50 within ~9%), 7 days of hours per route.
// Memory: routes × 168 hours × only the bins used. Optionally saved to a file on the encrypted disk (tmp + rename) so
// a restart keeps the 7 days; a file that does not parse is ignored (speeds start over, never wrong).
//
// A sample: a complete answer (no cut, no provider error) with at least MIN_TOKENS output tokens over at least
// MIN_MS from first token to end: (tokens − 1) / seconds. Until a route has MIN_SAMPLES samples in the window, p50 is
// null and the catalog omits `p50_tps` (the app shows "unknown").
//
// The token count (sampleTokens): the gateway's own count is of stream chunks (gateway.js counted
// output_tokens: one per chunk that carried a token), and a chunk may hold several tokens, so it is a lower bound. The
// provider's usage.output_tokens is the real count but the provider's word: it is used when present and at most
// SAMPLE_INFLATION_MAX × the chunk count (a plausibility bound, so a provider inflating its usage cannot inflate the
// speed shown); otherwise the chunk count.
import { readFileSync, writeFileSync, renameSync, openSync, fsyncSync, closeSync } from 'node:fs';

export const SPEED_WINDOW_MS = 7 * 24 * 3600_000;
export const SPEED_MIN_SAMPLES = 20;
export const SPEED_MIN_TOKENS = 16;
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

const binOf = (tps) => Math.max(0, Math.min(BINS - 1, Math.floor(Math.log2(Math.max(1, tps)) * PER_OCTAVE)));
const valueOf = (bin) => Math.max(1, Math.round(2 ** ((bin + 0.5) / PER_OCTAVE))); // geometric middle of the bin

export function createRouteSpeed({ now = Date.now, path = null, minSamples = SPEED_MIN_SAMPLES } = {}) {
  /** route id → Map(hour index → Map(bin → count)) */
  let routes = new Map();
  if (path) {
    try {
      const doc = JSON.parse(readFileSync(path, 'utf8'));
      if (doc?.v === 1 && doc.routes && typeof doc.routes === 'object') {
        for (const [id, hours] of Object.entries(doc.routes).slice(0, MAX_ROUTES)) {
          const hm = new Map();
          for (const [h, bins] of Object.entries(hours ?? {})) {
            const bm = new Map();
            for (const [b, c] of Object.entries(bins ?? {})) if (Number.isSafeInteger(+b) && +b >= 0 && +b < BINS && Number.isSafeInteger(c) && c > 0) bm.set(+b, c);
            if (Number.isSafeInteger(+h) && bm.size) hm.set(+h, bm);
          }
          if (hm.size) routes.set(String(id), hm);
        }
      }
    } catch {
      routes = new Map(); // absent or unreadable: start over
    }
  }
  const prune = (hm) => {
    const oldest = Math.floor((now() - SPEED_WINDOW_MS) / HOUR);
    for (const h of hm.keys()) if (h < oldest) hm.delete(h);
  };
  return {
    /** One answer: output tokens, first-token and end times (ms). Ignored unless it qualifies as a sample. */
    record(routeId, tokens, firstAt, endAt) {
      if (typeof routeId !== 'string' || !Number.isSafeInteger(tokens) || tokens < SPEED_MIN_TOKENS) return;
      const ms = endAt - firstAt;
      if (!Number.isFinite(ms) || ms < SPEED_MIN_MS) return;
      let hm = routes.get(routeId);
      if (!hm) {
        if (routes.size >= MAX_ROUTES) return;
        routes.set(routeId, (hm = new Map()));
      }
      const h = Math.floor(now() / HOUR);
      let bm = hm.get(h);
      if (!bm) hm.set(h, (bm = new Map()));
      const b = binOf(((tokens - 1) * 1000) / ms);
      bm.set(b, (bm.get(b) ?? 0) + 1);
      prune(hm);
    },
    /** The 7-day p50 tokens/s of a route, or null below minSamples. */
    p50(routeId) {
      const hm = routes.get(routeId);
      if (!hm) return null;
      prune(hm);
      const all = new Map();
      let n = 0;
      for (const bm of hm.values()) for (const [b, c] of bm) (all.set(b, (all.get(b) ?? 0) + c), (n += c));
      if (n < minSamples) return null;
      let seen = 0;
      for (const b of [...all.keys()].sort((x, y) => x - y)) {
        seen += all.get(b);
        if (seen * 2 >= n) return valueOf(b);
      }
      return null;
    },
    /** Write the window to `path` (tmp + fsync + rename). Errors are the caller's to count. */
    save() {
      if (!path) return;
      const out = {};
      for (const [id, hm] of routes) {
        prune(hm);
        if (!hm.size) continue;
        out[id] = Object.fromEntries([...hm].map(([h, bm]) => [h, Object.fromEntries(bm)]));
      }
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify({ v: 1, routes: out }), { mode: 0o600 });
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
