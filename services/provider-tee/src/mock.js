// Mock provider (used by the gateway, the ledger and the end-to-end test):
// the same API as createProviders (src/api.js header) with scripted answers and no network. Scenario fields match the
// gateway's own mock (services/gateway-tee/test/mocks/mock-provider.js), so the gateway can swap it in unchanged.
// Route ids follow the format `<provider>:<upstream model>`. TEST AND INTEGRATION ONLY: it verifies nothing.
//
// createMockProvider({ routes, scenarios, acceptedListVersion, tcbPolicyVersion, acceptedList })
//   scenarios: route id → { deltas: string[], firstDelayMs, gapMs, proof, usage (or 'none'), rejectWith: code,
//              errorAfter: n, errorUsage, verifyFails, neverClose, toolCalls, usageRecord, routeParams }
import { ProviderError } from './errors.js';
import { countInputAtLeast, countInputAbout } from './count.js';

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

export const MOCK_ROUTES = Object.freeze([
  Object.freeze({ id: 'tinfoil:mock-model-1', provider: 'tinfoil', upstream_model: 'mock-model-1', grade: 'e2e', status: 'up', tools: 'native' }),
  Object.freeze({ id: 'near:mock/model-2', provider: 'near', upstream_model: 'mock/model-2', grade: 'e2e', status: 'up', tools: 'native' }),
  Object.freeze({ id: 'phala:mock/model-1', provider: 'phala', upstream_model: 'mock/model-1', grade: 'relay', status: 'up', tools: 'text' }),
]);

export function createMockProvider({ routes: given = MOCK_ROUTES, scenarios = {}, acceptedListVersion = 7, tcbPolicyVersion = 1, acceptedList = null } = {}) {
  const routes = given.map((r) => ({ ...r }));
  const calls = [];
  const state = { lastUpstream: null, aborted: 0 };
  const byId = (id) => routes.find((r) => r.id === id);
  return {
    calls,
    state,
    async routes() {
      return routes.map((r) => ({ ...r }));
    },
    async verify(route) {
      calls.push(['verify', route.id]);
      const sc = scenarios[route.id] || {};
      if (sc.verifyFails || byId(route.id)?.status !== 'up') return [];
      return [{ enclave_key: `ek-${route.id}`, measurement: 'mock', evidence: Buffer.from(`mock-evidence-${route.id}`), checked_at: 1_700_000_000_000, accepted_list_version: acceptedListVersion, tcb_policy_version: tcbPolicyVersion }];
    },
    countInputAtLeast,
    countInputAbout: (route, request) => countInputAbout(request, byId(route?.id)?.sees),
    async countInput(_route, request) {
      return Math.ceil(Buffer.byteLength(JSON.stringify(request.messages ?? [])) + 64);
    },
    toolsMode(route) {
      return byId(route?.id)?.tools ?? 'none';
    },
    rateLimited: () => false,
    retryAfterMs: () => null,
    keySpent: () => false,
    ownFailures: () => false,
    supportsTools(route) {
      return byId(route?.id)?.tools === 'native';
    },
    acceptedList: () => acceptedList,
    acceptedListVersion: () => acceptedListVersion,
    tcbPolicyVersion: () => tcbPolicyVersion,
    reportProof(route, proof) {
      calls.push(['reportProof', route.id, proof]);
      if (proof === 'invalid') {
        const r = byId(route.id);
        if (r) r.status = 'review';
      }
    },
    async usageRecord({ route_id } = {}) {
      return scenarios[route_id]?.usageRecord ?? 'unsupported';
    },
    routeParams(route_id) {
      return scenarios[route_id]?.routeParams ?? null;
    },
    keyIdFor(route) {
      return byId(route?.id) ? `mockkey-${route.id.split(':')[0]}` : null;
    },
    loadAcceptedList: () => ({ ok: false, reason: 'mock' }),
    buildRuleSwitched() {},
    async phalaPreflight() { return null; },
    phalaChanged() {},
    acceptedEntries: () => [],
    clearReview(id) {
      const r = byId(id);
      if (!r || r.status !== 'review') return false;
      r.status = 'up';
      return true;
    },
    banKey: () => ({ ok: true, moved: 0, unassigned: 0 }),
    reportFirstTokenTimeout(route) {
      calls.push(['reportFirstTokenTimeout', route?.id]);
      return { counted: false, down: false };
    },
    probeCandidates: () => [],
    describe: () => ({ mock: true }),
    marksSend: () => false, // the caller marks before chat, as with every provider that does not say when it sends
    chat(route, request, signal) {
      calls.push(['chat', route.id]);
      state.lastUpstream = request;
      const sc = scenarios[route.id] || {};
      signal?.addEventListener('abort', () => state.aborted++, { once: true });
      return (async function* () {
        if (sc.rejectWith) throw new ProviderError(sc.rejectWith, 'errorUsage' in sc ? sc.errorUsage : { input_tokens: 0, output_tokens: 0 });
        await sleep(sc.firstDelayMs ?? 0, signal);
        let sent = 0;
        for (const text of sc.deltas ?? ['Hello', ' world']) {
          if (signal?.aborted) break;
          if (sc.errorAfter !== undefined && sent === sc.errorAfter) throw new ProviderError('error', sc.errorUsage);
          yield { type: 'delta', text, tokens: 1 };
          sent++;
          await sleep(sc.gapMs ?? 0, signal);
        }
        if (sc.toolCalls && !signal?.aborted) yield { type: 'delta', tool_calls: sc.toolCalls, tokens: 1 };
        if (signal?.aborted && sc.neverClose) await new Promise(() => {});
        const usage = sc.usage === 'none' ? undefined : (sc.usage ?? { input_tokens: 10, output_tokens: sent });
        yield { type: 'final', usage, provider_request_id: `prq-${route.id}`, key_id: `mockkey-${route.id.split(':')[0]}`, proof: signal?.aborted ? 'none_partial' : (sc.proof ?? 'valid'), hashes: {} };
      })();
    },
  };
}
