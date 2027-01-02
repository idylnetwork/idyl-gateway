import { PROTOCOL_MINOR } from '../../../packages/idyl-protocol/src/constants.js';
// E5 gateway probes (2026-12-15; E5 owned by the provider module): the gateway tests a suspect route itself, on
// the provider module's probe key, so a route used by one account can still be judged (it counts the probe key's
// requests as one more source, never barred).
//
//   when      providers.probeCandidates() → [{ id, mode: 'closed'|'half_open' }]: a closed route with a user's
//             first-token timeout inside the window, or a half-open route whose probe slot is free. At most one probe in
//             flight per route, and none sooner than PROBE_MIN_INTERVAL_MS after the last one on that route; half-open:
//             after a probe that timed out while the route stayed half-open, the gap doubles up to the route's cool-down
//             (provider-tee's describe().slow_routes), and a pass or a re-trip resets it. 'balance' (balance.js): the
//             try of a provider that refused for lack of our balance, whose routes are shown down until one is answered;
//             provider-tee says when, with which key and how long an answer, reads the result, and spaces the tries itself.
//   request   a fixed, content-free prompt (PROBE_PROMPT), max_tokens 1, through provider-tee's chat(route, req,
//             signal, enclave, { probe: true }): provider-tee's separate probe key, no account id; a pool key only for a balance try.
//             provider-tee takes the half-open slot itself. No ledger reservation, no charge and no record: nothing
//             here touches the ledger.
//   verdict   a first token (or a complete empty answer) is recorded by D. No first token within the users' first-token
//             time → providers.reportFirstTokenTimeout(route, { signal }) with this chat's signal. provider-tee
//             refusing (no probe key, slot taken, route not up), a provider error or a failed G4 check → no verdict,
//             counted as gateway_probe_failed{reason}.
//   stop      stop() aborts every probe in flight and runs no new one (SIGTERM, main.js).
// Content-free: route ids, a fixed prompt, counters by reason.

export const PROBE_MIN_INTERVAL_MS = 60_000;
export const PROBE_PROMPT = 'ping';
export const PROBE_REASONS = Object.freeze(['rejected', 'rate_limited', 'error', 'unavailable', 'check_failed']);
const PROVIDER_CODES = new Set(['rejected', 'rate_limited', 'error', 'unavailable']);

const withTimeout = (p, ms) => {
  let timer;
  return Promise.race([p, new Promise((_, rej) => (timer = setTimeout(() => rej(new Error('timeout')), ms)))]).finally(() => clearTimeout(timer));
};

export function createGatewayProbe({ providers, counters, now = Date.now, firstTokenMs, providerCallMs, abortReadMs = 30_000 }) {
  const running = new Map(); // route id → AbortController
  const lastAt = new Map(); // route id → time of the last probe started
  const gap = new Map(); // route id → current gap between half-open gateway probes
  let stopped = false;
  const slowState = (id) => {
    try {
      return (providers.describe?.()?.slow_routes ?? []).find((r) => r?.id === id) ?? null;
    } catch {
      return null;
    }
  };

  async function probe({ id, mode, key_id, max_tokens = 1 }) {
    const balance = mode === 'balance';
    const ac = new AbortController();
    running.set(id, ac);
    if (!balance) lastAt.set(id, now());
    try {
      const list = await withTimeout(Promise.resolve(providers.routes()), providerCallMs);
      const route = (list instanceof Map ? [...list.values()] : list).find((r) => r?.id === id);
      if (!route || (route.status !== 'up' && !balance) || stopped) return;
      let enclave = null;
      try {
        enclave = (await withTimeout(Promise.resolve(providers.verify(route, { clientProto: PROTOCOL_MINOR, ...(balance ? { balance } : {}) })), providerCallMs))?.[0] ?? null;
      } catch {
        enclave = null;
      }
      if (!enclave) return fail('check_failed');
      if (stopped || ac.signal.aborted) return;
      const request = { messages: [{ role: 'user', content: PROBE_PROMPT }], max_tokens, stream: true };
      let timedOut = false;
      let onTimeout;
      const timeoutP = new Promise((r) => (onTimeout = r));
      const timer = setTimeout(() => ((timedOut = true), ac.abort(), onTimeout({ timedOut: true })), firstTokenMs);
      let iter = null;
      let verdict = null; // 'pass' | 'timeout' | reason
      try {
        iter = providers.chat(route, request, ac.signal, enclave, { probe: true, clientProto: PROTOCOL_MINOR, ...(balance ? { balance, ...(key_id ? { key_id } : {}) } : {}) })[Symbol.asyncIterator]();
        for (;;) {
          if (timedOut) {
            verdict = 'timeout';
            break;
          }
          const step = await withTimeout(Promise.race([iter.next(), timeoutP]), firstTokenMs + abortReadMs);
          if (step.timedOut) {
            verdict = 'timeout';
            break;
          }
          if (step.done) break;
          const ev = step.value;
          if (ev?.type === 'final' || (ev?.type === 'delta' && (ev.text || ev.reasoning || ev.tool_calls?.length))) {
            verdict = timedOut ? 'timeout' : 'pass'; // a token, or a complete (empty) answer: provider-tee records it
            break;
          }
        }
        if (!verdict) verdict = timedOut ? 'timeout' : 'error';
      } catch (e) {
        verdict = timedOut ? 'timeout' : PROVIDER_CODES.has(e?.code) ? e.code : 'error';
      } finally {
        clearTimeout(timer);
        ac.abort(); // R-B3: never leave the provider generating
        Promise.resolve()
          .then(() => iter?.return?.())
          .catch(() => {});
      }
      if (stopped) return; // aborted by stop(): no verdict
      if (balance) return verdict === 'pass' ? undefined : fail(verdict === 'timeout' ? 'error' : verdict); // nothing about the route's speed
      if (verdict === 'pass') return void gap.delete(id);
      if (verdict === 'timeout') {
        try {
          providers.reportFirstTokenTimeout(route, { signal: ac.signal }); // provider-tee: this probe's source and slot
        } catch {
          /* provider-tee's state only */
        }
        const d = slowState(id);
        if (mode === 'half_open' && d && d.state !== 'down') gap.set(id, Math.min(2 * (gap.get(id) ?? PROBE_MIN_INTERVAL_MS), d.cooldown_ms));
        else gap.delete(id);
        return;
      }
      return fail(verdict);
    } catch {
      return fail('error');
    } finally {
      running.delete(id);
    }

    function fail(reason) {
      counters?.inc('gateway_probe_failed', PROBE_REASONS.includes(reason) ? reason : 'error');
    }
  }

  return {
    /** Start the probes due now (one per route at most); resolves when they ended (tests await it). */
    async tick() {
      if (stopped) return;
      const started = [];
      try {
        const t = now();
        const candidates = typeof providers.probeCandidates === 'function' ? providers.probeCandidates() : [];
        for (const c of candidates) {
          const { id, mode } = c;
          const wait = mode === 'balance' ? 0 : mode === 'half_open' ? (gap.get(id) ?? PROBE_MIN_INTERVAL_MS) : PROBE_MIN_INTERVAL_MS;
          if (running.has(id) || (wait > 0 && t - (lastAt.get(id) ?? -Infinity) < wait)) continue;
          started.push(probe(c));
        }
      } catch {
        counters?.inc('gateway_probe_failed', 'error'); // never an uncaught exception from the timer
      }
      await Promise.allSettled(started);
    },
    stop() {
      stopped = true;
      for (const ac of running.values()) ac.abort();
    },
    get inflight() {
      return running.size;
    },
  };
}
