// The provider API of the gateway enclave, exactly the shape the gateway's tests assume
// plus the ledger's two calls (usageRecord,
// routeParams) and operator calls (loadAcceptedList, clearReview, banKey):
//
//   routes()                      → [{ id, provider, upstream_model, grade, status, tools: 'native'|'text'|'none', reasoning_effort, context_window?, availability?, cost?,
//                                     tcb_grace?, tcb_grace_until?, needs_probe? (E5 half-open: the next request is the probe),
//                                     probing? (that request runs now), probe_failed_at? (ms) }]
//   verify(route)                 → [{ enclave_key, measurement, evidence, checked_at, accepted_list_version,
//                                     tcb_policy_version }]   G4 + R-P2 cache; [] when no machine passes (fail closed)
//   chat(route, request, signal, enclave, { account_id, key_id? } | { probe: true })  probe: the probe key only (but probeCandidates, 'balance')
//                                 → async iterable of { type: 'delta', text?, reasoning?, tool_calls?, tokens? } ...
//                                    then one { type: 'final', usage?, usage_stale?, usage_peak?, provider_request_id, key_id, proof, hashes }
//                                    throws ProviderError { code: 'rejected'|'rate_limited'|'error', usage?, key_id? }
//                                    rate_limited {0,0} before the POST while the key backs off (R-P7, rate-limits.js)
//                                    key_id given and no longer the account's key → 'rejected' {0,0} before the POST
//   ownFailures(route, account_id) → whether this account's own requests keep failing there: it takes another route, if one passes
//   retryAfterMs(route, account_id) → how long that account's next request there should wait after a provider's limit, or null (R-N18)
//   rateLimited(route, account_id?) → whether new requests should take another route now (R-P7); no account: the open catalog
//   countInput(route, request)    → integer upper bound (R-B1)
//   countInputAtLeast(request, enough) → integer lower bound, counted up to `enough` (synchronous)
//   countInputAbout(route, request) → integer, about the tokens the input is, a little high, never above the upper bound (synchronous)
//   supportsTools(route)          → boolean: native tools (R-A4); toolsMode(route) → 'native'|'text'|'none'
//   acceptedList()                → signed AcceptedList in force (served at /v1/accepted-list) | null
//   acceptedListVersion(), tcbPolicyVersion()
//   reportProof(route, proof)     → R-K1 bookkeeping (invalid → review + alert; missing → review above a rate)
//   usageRecord({ route_id, provider_request_id?, provider_key_id, forwarded_at }) → usage | null | 'unsupported'
//                                 (ledger, R-B4 b; Tinfoil: billing export matched by key + model + time with the ledger's matcher)
//   routeParams(route_id)         → { max_tps, abort_delay_ms, source } | null      (the ledger, R-B4 c; null = not measured: it takes a
//                                    generous default; { abort_bills_all: true } = no speed bounds it; route config values first, else src/route-params.js)
//   marksSend(route)              → chat calls opts.onSend() directly before the first byte (R-B4 a); else the caller marks first
//   keyIdFor(route, account_id)   → key id the account's requests use on that route (R-P4, R-B6, R-P5)
//   loadAcceptedList(doc), clearReview(route_id), banKey(provider, key_id) → { ok, moved?, unassigned?, reason? },
//   reportFirstTokenTimeout(route, { signal } | { source }) → { counted, down } (E5: the chat's signal, or an opaque
//                                 per-account tag; never an account id), probeCandidates() → [{ id, mode }] (E5), describe()
//                                 (routes[].last_failure: { term, reason, at } of the last failed check; routes[].last_refusal:
//                                 { reason, at } of the last verify() that answered no entry; enum strings)
//
// Rules applied here: G4 (via evaluateMachine, packages/idyl-provider-verify/src/g4.js, on each machine's facts), R-P1 (fail closed, one POST, no retry), R-P2 (cache per
// (route, enclave key), ≤ 1 h; a failure forces a full check; an answer signed outside the entries → invalid + drop),
// R-P3 (AcceptedList at runtime; quarantine per machine; route quarantined only when no accepted machine is left),
// R-P4 (key pool), R-K1 (proof values and route review), I2 (forward only to a key with a valid entry).
import { TINFOIL_ROUTER_IDENTITY } from '../../../packages/idyl-protocol/src/lists.js';
import { PHALA_COMPOSE, PHALA_STABLE_SINCE } from '../../../packages/idyl-protocol/src/phala-rule.js';
import { BUILD_RULE_KIND } from '../../../packages/idyl-protocol/src/build-rule.js';
import { isRouterRoute, isOpenRoute, GRADE, TOOLS_MODES, TOOLS_DEFAULT, EFFORT_FORWARDED, EFFORTS, TOOL_COVERAGE, REFUSED_PARAMS, PROVIDERS, routeIdOf, CACHE_AGE_MS, CACHE_MAX_AGE_MS, DOWN_RETRY_MS, RENEW_CHECK_MS, RENEW_CHECK_MIN_MS, RENEW_CHECK_EVERY_MS, RENEW_BEFORE_MS, RENEW_AFTER_MS, RENEW_SLACK_MS, RENEW_LOOK_MS, CONFIRM_MS, UNREACHED, QUARANTINE_RETRY_MS, MISSING_REVIEW, PROOF, MEASUREMENT_KINDS } from './constants.js';
import { ProviderError, CheckFailed } from './errors.js';
import { createAcceptedList } from './accepted-list.js';
import { MEASURED_ROUTE_PARAMS } from './route-params.js';
import { evaluateMachine } from '../../../packages/idyl-provider-verify/src/g4.js';
import { encodeEvidence } from '../../../packages/idyl-provider-verify/src/evidence.js';
import { countInputUpperBound, countInputAtLeast, countInputAbout } from './count.js';
import { createKeyPool, keyIdOf } from './key-pool.js';
import { createSlowRoutes, PROBE_SOURCE, SLOW_COOLDOWN_MS } from './slow-routes.js';
import { createOwnFailures } from './own-failures.js';
import { seesOk, sightMessages } from './sight.js';
import { createKeyLimits } from './rate-limits.js';
import { createCacheSalts } from './cache-salt.js';
import { createSightMarks, marksOk } from './sight-marks.js';
import { createBalances } from './balance.js';
import { createHash } from 'node:crypto';

const NOTHING_BILLED = Object.freeze({ input_tokens: 0, output_tokens: 0 });
const PROOFS = new Set(Object.values(PROOF));
/** Providers that came after the released state format: kept apart in it (saveState). */
const LATER = ['outside'];

/** Validate the measured route config (R-G5: routes live in the compose / measured config, never in env). */
/** True when every message content is a string or an array of { type: 'text' } parts. */
function textOnly(request) {
  const msgs = Array.isArray(request?.messages) ? request.messages : [];
  return msgs.every((m) => m?.content == null || typeof m.content === 'string' || (Array.isArray(m.content) && m.content.every((p) => p?.type === 'text' && typeof p.text === 'string')));
}

/** Any OpenAI native tool field: tools, tool_choice, functions, an assistant tool_calls or a tool-role message. */
function usesNativeTools(request) {
  if (request?.tools !== undefined || request?.parallel_tool_calls !== undefined) return true;
  if (request?.tool_choice != null || request?.functions != null || request?.function_call != null) return true;
  return Array.isArray(request?.messages) && request.messages.some((m) => m?.role === 'tool' || m?.role === 'function' || m?.tool_calls != null || m?.tool_call_id != null || m?.function_call != null);
}

/**
 * kind: what a route makes instead of a chat, always in a provider instance of its own (pictures, dictation). `speech` ends in
 * the provider's gateway enclave, so it is relay grade whatever the provider's text routes are; at Tinfoil that enclave is the
 * router, named by the route's project, and no other route may name it.
 */
const KINDS = Object.freeze({ image: ['near'], speech: ['near', 'tinfoil'] });
const gradeOf = (r) => (r.kind === 'speech' ? 'relay' : GRADE[r.provider]);
const kindOk = (r) => (r.kind === undefined || (Object.hasOwn(KINDS, r.kind) && KINDS[r.kind].includes(r.provider))) && isRouterRoute(r) === (r.project === TINFOIL_ROUTER_IDENTITY.project);

export function loadRoutes(list) {
  if (!Array.isArray(list)) throw new Error('provider-tee: routes must be an array');
  const out = new Map();
  for (const r of list) {
    const ok =
      r &&
      PROVIDERS.includes(r.provider) &&
      typeof r.upstream_model === 'string' &&
      r.upstream_model.length > 0 &&
      r.upstream_model.length <= 200 &&
      /^[\x21-\x7e]+$/.test(r.upstream_model) &&
      r.id === routeIdOf(r.provider, r.upstream_model) &&
      (r.grade === undefined || r.grade === gradeOf(r)) &&
      (r.tools === undefined || typeof r.tools === 'boolean' || TOOLS_MODES.includes(r.tools)) &&
      (r.reasoning_effort === undefined || typeof r.reasoning_effort === 'boolean') &&
      (r.reasoning_efforts === undefined || (r.reasoning_effort === undefined && Array.isArray(r.reasoning_efforts) && r.reasoning_efforts.length > 0 && EFFORTS.filter((x) => r.reasoning_efforts.includes(x)).join() === r.reasoning_efforts.join())) &&
      (r.context_window === undefined || (Number.isSafeInteger(r.context_window) && r.context_window >= 1 && r.context_window <= 16_777_216)) &&
      kindOk(r) &&
      seesOk(r) &&
      marksOk(r) &&
      (r.picture_marks === undefined || (isOpenRoute(r) && r.sees !== undefined)) &&
      (!isOpenRoute(r) || r.project === undefined) &&
      // the provider goes on writing, and bills it, after its connection was closed: the gateway reads such an answer to its end
      (r.abort_bills_all === undefined || (r.abort_bills_all === true && isOpenRoute(r) && r.max_tps === undefined && r.abort_delay_ms === undefined)) &&
      (r.project === undefined || (typeof r.project === 'string' && /^[\x21-\x7e]{1,200}$/.test(r.project)));
    if (!ok) throw new Error(`provider-tee: bad route ${typeof r?.id === 'string' ? r.id.slice(0, 80) : '?'}`);
    if (out.has(r.id)) throw new Error(`provider-tee: duplicate route ${r.id}`);
    // tools: route config ('native'|'text'|'none'; legacy true → native, false → none), else the provider default.
    const tools = r.tools === true ? 'native' : r.tools === false ? 'none' : (r.tools ?? TOOLS_DEFAULT[r.provider]);
    // reasoning_efforts: the levels this model takes (measured config; `reasoning_effort: true` is the older form: low,
    // medium, high). Only where the module forwards them (a claim it cannot keep is refused); none otherwise.
    const efforts = r.reasoning_efforts ?? (r.reasoning_effort === true ? ['low', 'medium', 'high'] : []);
    if (efforts.length && !EFFORT_FORWARDED[r.provider]) throw new Error(`provider-tee: route ${r.id}: reasoning_effort is not forwarded by this provider`);
    out.set(r.id, Object.freeze({ ...r, grade: gradeOf(r), tools, reasoning_effort: efforts.length > 0, reasoning_efforts: Object.freeze([...efforts]) }));
  }
  return out;
}

/**
 * createProviderApi({ routes, pools, modules, releaseKeys, acceptedList, now, onAlert, log })
 *   routes:  measured route config (loadRoutes)
 *   pools:   { provider: [key, ...] } from the gateway's validateEnv (CVM secrets); 'nearai' is read as 'near'
 *   modules: { provider: module } — module = { check(route, ctx) → { machines: [{ facts, data, handle }] },
 *            chat(handle, request, signal, ctx) → async iterable, usageRecord?(...) }; of a provider without a TEE (grade open):
 *            check → { handle }, no machines, as nothing is proven
 *   releaseKeys: release public key(s) that sign the AcceptedList (R-G7), from the measured config
 *   releaseThreshold: how many distinct release keys must have signed it (the measured config's release_threshold;
 *            default 1). Not an integer in 1..releaseKeys.length → every list is refused (fail closed).
 *   acceptedList: a signed AcceptedList doc to load at boot (optional; later ones via loadAcceptedList)
 *   stateStore: { load() → object|null, save(object) }, synchronous and durable on the gateway's encrypted disk:
 *            keeps the AcceptedList floor (highest version accepted) and the key-ban history across restarts
 *   probePools: { provider: [key] } a separate key for probes/measurements (chat opts { probe: true }); never a pool key
 *   nearBuilds: near-builds.js (R-P3 build rule): what is fetched and kept to judge new code of NEAR's; none: only listed values pass
 *   buildRule: () → false while the operator has switched that rule off (buildRuleSwitched tells this module at once)
 *   billing: { tinfoil: { adminKey, publicIds: { <key id>: <Tinfoil key public_id> }, match: the ledger's matchTinfoilRecord } }
 */
export function createProviderApi({ routes: routeList = [], pools = {}, modules = {}, releaseKeys = [], releaseThreshold = 1, acceptedList: firstList = null, stateStore = null, probePools = {}, billing = {}, phalaRule = null, nearBuilds = null, buildRule = () => true, now = Date.now, onAlert = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log: logArg = () => {} } = {}) {
  const log = (what, fields) => {
    try {
      logArg(what, fields);
    } catch {
      /* logging must never break a request or leave state half-changed (an E5 probe slot) */
    }
  };
  const routes = loadRoutes(routeList);
  const alert = (what, fields = {}) => {
    try {
      onAlert(what, fields);
    } catch {
      /* monitoring must never break a request */
    }
  };

  // ---- per-route state ----
  const state = new Map(); // id → { status: 'up'|'down'|'quarantined'|'review', until, missing: [] }
  for (const id of routes.keys()) state.set(id, { status: 'up', until: 0, missing: [], check: null });
  const cache = new Map(); // route id → Map(enclave_key → entry)
  const quarantine = new Map(); // `${provider}|${machine}` → { route, measurement, since }
  const inflight = new Map(); // route id → Promise (single-flight full check)
  const graceAlerted = new Set(); // R-G6 grace alerts already raised
  const ruleAdmitted = new Map(); // R-P3: kind|value → { route, kind, project, version, measurement, at, seen_at } admitted by a release rule or the build rule
  const buildRefused = new Map(); // R-P3: route id → { kind, value, reason, about, more, since, at }: why the build rule did not admit what runs there now
  // Last failed check per route for health (describe().routes[].last_failure): term and reason are built only from
  // code constants (content-free); a value outside the enum charset or carrying a hex run or a long hex/dotted run (a key, machine id, UUID or address) is shown
  // as 'other'. Never cleared: `at` says how old it is.
  const lastFailure = new Map(); // route id → { term, reason, at }
  const enumOf = (v) => (/^[A-Za-z0-9_:.,-]{1,160}$/.test(String(v)) && !/[0-9a-fA-F]{8}|[0-9a-fA-F]+[.:-][0-9a-fA-F]+[.:-][0-9a-fA-F]+/.test(String(v)) ? String(v) : 'other');
  const recordFailure = (routeId, term, reason) => lastFailure.set(routeId, { term: enumOf(term), reason: enumOf(reason), at: now() });
  // Last time verify() answered no entry, and why (describe().routes[].last_refusal, same enum rules): a refusal that is
  // not a failed check (route down or in review, no key, E5 cool-down, entries dropped or no longer valid) shows here.
  const lastRefusal = new Map(); // route id → { reason, at }
  const lastDrop = new Map(); // route id → { why, at }: why its cached entries were last dropped or invalidated
  // Health: the last time something marked a route down and why (describe().routes[].last_down), and verify() calls
  // for a route id this module does not know (describe().unknown_route), which answer [] before any route state.
  const lastDown = new Map(); // route id → { cause, at }
  const noteDown = (id, cause) => lastDown.set(id, { cause: enumOf(cause), at: now() });
  const unknownRoute = { count: 0, at: null };
  const refused = (routeId, reason) => {
    lastRefusal.set(routeId, { reason: enumOf(reason), at: now() });
    return [];
  };
  const checkFailed = (routeId, term, reason) => {
    alert('provider_check_failure', { route: routeId, term, reason });
    recordFailure(routeId, term, reason);
  };

  // ---- persisted provider state (gateway's encrypted disk, via the gateway's store): AcceptedList floor and key-ban history ----
  // stateStore: { load() → object | null, save(object) } synchronous and durable (the gateway's writeDurable under /data). A store
  // that cannot be read, or holds a malformed state, stops the boot (never start without the floor or the bans).
  // v 2 adds `reviews` and `slow`: an older build refuses it (never silently drops a review on a rollback); v 1 loads.
  const persisted = { v: 2, accepted_list_highest: 0, accepted_list_highest_sha256: null, bans: {}, pools: {}, reviews: [], slow: {}, no_balance: [] };
  if (stateStore) {
    let got = stateStore.load();
    if (got != null) {
      if (got.later !== undefined) {
        const { pools: p = {}, bans: b = {} } = got.later ?? {};
        const ok = [p, b].every((m) => m && typeof m === 'object' && Object.keys(m).every((k) => LATER.includes(k))) && typeof got.later === 'object' && got.later !== null;
        if (!ok) throw new Error('provider-tee: provider state malformed');
        got = { ...got, pools: { ...got.pools, ...p }, bans: { ...got.bans, ...b } };
      }
      const okBans = got && typeof got.bans === 'object' && !Array.isArray(got.bans) && Object.entries(got.bans).every(([p, ids]) => PROVIDERS.includes(p) && Array.isArray(ids) && ids.every((x) => typeof x === 'string' && /^[0-9a-f]{16}$/.test(x)));
      const okHash = got?.accepted_list_highest_sha256 == null || /^[0-9a-f]{64}$/.test(got.accepted_list_highest_sha256);
      const okPools =
        got?.pools == null ||
        (typeof got.pools === 'object' && !Array.isArray(got.pools) &&
          Object.entries(got.pools).every(([p, l]) => PROVIDERS.includes(p) && Array.isArray(l?.order) && l.order.every((x) => typeof x === 'string' && /^[0-9a-f]{16}$/.test(x)) && new Set(l.order).size === l.order.length && Number.isSafeInteger(l.active) && l.active >= (l.order.length > 0 ? 1 : 0) && l.active <= l.order.length));
      const okReviews = got?.reviews == null || (Array.isArray(got.reviews) && got.reviews.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 256));
      // `slow`: route id → end (an integer, as every earlier build reads it); `slow_cooldown`: route id → cool-down ms, only
      // for a doubled one (an earlier build ignores it and keeps the end)
      const okMap = (m) => m == null || (typeof m === 'object' && !Array.isArray(m) && Object.entries(m).every(([k, v]) => k.length > 0 && k.length <= 256 && Number.isSafeInteger(v)));
      const okSlow = okMap(got?.slow) && okMap(got?.slow_cooldown) && Object.values(got?.slow_cooldown ?? {}).every((v) => v > 0);
      if ((got?.v !== 1 && got?.v !== 2) || !Number.isSafeInteger(got.accepted_list_highest) || got.accepted_list_highest < 0 || !okBans || !okHash || !okPools || !okReviews || !okSlow) throw new Error('provider-tee: provider state malformed');
      persisted.accepted_list_highest = got.accepted_list_highest;
      persisted.accepted_list_highest_sha256 = got.accepted_list_highest_sha256 ?? null;
      for (const [p, l] of Object.entries(got.pools ?? {})) persisted.pools[p] = { order: [...l.order], active: l.active };
      for (const [p, ids] of Object.entries(got.bans)) persisted.bans[p] = [...ids];
      persisted.reviews = [...new Set(got.reviews ?? [])];
      // what was out for lack of our balance (balance.js; an earlier build ignores it). Only a convenience: a bad entry is dropped
      persisted.no_balance = (Array.isArray(got.no_balance) ? got.no_balance : []).filter((b) => PROVIDERS.includes(b?.provider) && (b.key === null || /^[0-9a-f]{16}$/.test(b.key)) && Number.isSafeInteger(b.since) && (b.need === undefined || (routes.has(b.need?.route) && Number.isSafeInteger(b.need.max_tokens) && b.need.max_tokens > 0)));
      // E5: a cool-down of a route no longer configured is dropped (nothing would ever clear it; it would keep the state v 2)
      for (const [id, v] of Object.entries(got.slow ?? {})) {
        if (routes.has(id)) persisted.slow[id] = { until: v, cooldown_ms: got.slow_cooldown?.[id] ?? SLOW_COOLDOWN_MS };
        else log('slow_for_unconfigured_route_dropped', { route: id });
      }
    }
  }
  const saveState = (next) => {
    if (!stateStore) return;
    // `later`: an older build stops on a provider it does not know under `pools` or `bans`, and ignores this
    const apart = (m, keep) => Object.fromEntries(Object.entries(m).filter(([p]) => LATER.includes(p) === keep));
    const later = { pools: apart(next.pools, true), bans: apart(next.bans, true) };
    next = { ...next, pools: apart(next.pools, false), bans: apart(next.bans, false) };
    if (Object.keys(later.pools).length + Object.keys(later.bans).length > 0) next.later = later;
    if (next.no_balance.length === 0) {
      const { no_balance: _n, ...rest } = next;
      next = rest;
    }
    // v 2 only when it carries something an older build would drop (a review, a cool-down); else the v 1 shape
    const v2 = next.reviews.length > 0 || Object.keys(next.slow).length > 0;
    if (!v2) {
      const { reviews: _r, slow: _s, ...v1 } = next;
      next = { ...v1, v: 1 };
    } else {
      // E5 written in the shape earlier v 2 builds read (a rollback boots): ends as integers, doubled cool-downs apart
      const ends = Object.fromEntries(Object.entries(next.slow).map(([id, t]) => [id, t.until]));
      const longer = Object.fromEntries(Object.entries(next.slow).filter(([, t]) => t.cooldown_ms !== SLOW_COOLDOWN_MS).map(([id, t]) => [id, t.cooldown_ms]));
      next = { ...next, slow: ends, ...(Object.keys(longer).length > 0 ? { slow_cooldown: longer } : {}), v: 2 };
    }
    stateStore.save(next); // throws on failure: the caller decides (list: refused; ban: alert)
  };
  for (const id of persisted.reviews) if (state.has(id)) state.get(id).status = 'review'; // R-K1: a restart never clears review
  for (const id of persisted.reviews) if (!state.has(id)) log('review_for_unconfigured_route', { route: id }); // clearReview removes it
  // E5 (slow-routes.js): a tripped route survives a restart (down until its end, then half-open until a probe answers)
  const slow = createSlowRoutes({
    now,
    onDown: (id, { cooldown_ms, cause }) => {
      persistSlow();
      noteDown(id, cause);
      dropRoute(id, 'route_slow'); // back only through a fresh full check
      alert('route_down_slow', { route: id, cooldown_ms, cause });
    },
    onClose: (id) => {
      persistSlow();
      alert('route_probe_ok', { route: id });
    },
  });
  // R-V16: requests with pictures have a counter of their own, with the same numbers. It pauses pictures on the route, never text.
  // Memory only: after a restart they are simply tried again.
  const slowSight = createSlowRoutes({
    now,
    onDown: (id, { cooldown_ms, cause }) => alert('sight_paused', { route: id, cooldown_ms, cause }),
    onClose: (id) => alert('sight_resumed', { route: id }),
  });
  for (const [id, v] of Object.entries(persisted.slow)) slow.restore(id, v);
  if (Object.keys(persisted.slow).length > 0 && JSON.stringify(slow.exportTripped()) !== JSON.stringify(persisted.slow)) persistSlow(); // clamped ends written back
  function persistSlow() {
    persisted.slow = slow.exportTripped();
    try {
      saveState(persisted);
    } catch {
      alert('provider_state_write_failed', { what: 'route_slow' }); // retried by every later save
    }
  }
  /** An opaque per-account tag for E5 (memory only; the account id itself is never kept there). */
  const sourceOf = (accountId) => 'a:' + createHash('sha256').update(String(accountId)).digest('hex').slice(0, 32);

  const list = createAcceptedList({
    releaseKeys,
    threshold: releaseThreshold,
    highestSeen: persisted.accepted_list_highest,
    highestHash: persisted.accepted_list_highest_sha256,
    persistHighest: stateStore
      ? (version, sha256) => {
          saveState({ ...persisted, accepted_list_highest: version, accepted_list_highest_sha256: sha256 });
          Object.assign(persisted, { accepted_list_highest: version, accepted_list_highest_sha256: sha256 });
        }
      : null,
    buildRule,
    now,
    onAlert: alert,
    onChange: ({ version, previous }) => {
      // A new list: every cached check was made under the old one → full checks under the new one (R-P3); quarantined
      // routes are checked again at once.
      cache.clear();
      quarantine.clear();
      for (const s of state.values()) if (s.status === 'quarantined') Object.assign(s, { status: 'up', until: 0 });
      log('accepted_list_loaded', { version, previous });
    },
  });
  if (firstList) list.load(firstList);

  const keyLimits = createKeyLimits({ now, onAlert: alert }); // R-P7 per key (rate-limits.js)
  const own = createOwnFailures({ now });
  const ownSight = createOwnFailures({ now }); // R-V16: with pictures
  const cacheSalt = createCacheSalts({ now });
  const sightMarks = createSightMarks({ now, alert });
  const keyPools = new Map();
  // The gateway's validateEnv names the NEAR pool after its secret (IDYL_PROVIDER_KEYS_NEARAI → 'nearai'); the route prefix is 'near'.
  const poolOf = (p) => (Array.isArray(pools[p]) ? pools[p] : p === 'near' && Array.isArray(pools.nearai) ? pools.nearai : []);
  for (const p of PROVIDERS) {
    const onBan = stateStore
      ? (id) => {
          // In the state before the write: a failed save is retried by every later save (never lost for good).
          persisted.bans = { ...persisted.bans, [p]: [...(persisted.bans[p] ?? []), id] };
          saveState(persisted);
        }
      : null;
    const saved = persisted.pools[p];
    // a layout none of whose keys is in the secret (another provider's, or a wholesale swap): stop, never ban everything
    if (saved && saved.order.length > 0 && poolOf(p).length > 0 && !poolOf(p).some((k) => saved.order.includes(keyIdOf(k)))) throw new Error(`provider-tee: provider state pool layout for ${p} matches no key`);
    const pool = createKeyPool({ provider: p, keys: poolOf(p), onAlert: alert, bans: persisted.bans[p] ?? [], onBan, layout: poolOf(p).length > 0 ? persisted.pools[p] ?? null : null }); // empty secret: no pool now, state untouched
    keyPools.set(p, pool);
    const lay = pool.layout();
    if (stateStore && lay.order.length > 0 && JSON.stringify(lay) !== JSON.stringify(persisted.pools[p] ?? null)) {
      persisted.pools = { ...persisted.pools, [p]: lay };
      try {
        saveState(persisted);
      } catch {
        alert('provider_state_write_failed', { what: 'key_pool_layout', provider: p }); // retried by every later save
      }
    }
  }
  // Probe keys: one per provider (first given), never one of the pool's keys.
  const probeKeys = new Map();
  for (const p of PROVIDERS) {
    const list = Array.isArray(probePools[p]) ? probePools[p] : p === 'near' && Array.isArray(probePools.nearai) ? probePools.nearai : [];
    if (list.length === 0) continue;
    const k = String(list[0]);
    if (poolOf(p).map(String).includes(k)) throw new Error(`provider-tee: the ${p} probe key is also a pool key`);
    probeKeys.set(p, { id: keyIdOf(k), key: k });
  }

  // Our own balance at each provider (balance.js)
  let probeTurn = 0;
  const balances = createBalances({
    now,
    onAlert: alert,
    keysOf: (p) => keyPools.get(p).keysInUse(),
    probeKeyOf: (p) => probeKeys.get(p)?.id ?? null,
    restored: persisted.no_balance,
    onChange: (entries) => {
      persisted.no_balance = entries;
      try {
        saveState(persisted);
      } catch {
        alert('provider_state_write_failed', { what: 'no_balance' }); // retried by every later save
      }
    },
  });
  const NO_COUNT = { claim: () => ({ source: PROBE_SOURCE }), release() {}, firstToken: () => true, failed() {}, answered() {} }; // slow-routes.js for a balance try: it says nothing about speed

  // ---- what customers are shown (greyed models), apart from what a request may use ----
  // A request is refused whenever a check failed. A model is shown as unavailable only once that is confirmed: by a second
  // failed check, or CONFIRM_MS after the first without one that passed (the route takes no request for DOWN_RETRY_MS, then
  // the gateway's route tick checks it again). It is shown again only after a check passed. Values outside the
  // AcceptedList and a route in review need no second look.
  function noteCheck(id, passed, term = null, sure = false, since = now()) {
    const s = state.get(id);
    if (passed) return void (s.check = null);
    s.check = { fails: (s.check?.fails ?? 0) + 1, since: s.check?.since ?? since, why: UNREACHED.has(term) ? 'temporary' : 'verification', sure: sure || s.check?.sure === true };
  }
  /** Why the route is shown as out: 'verification' (its privacy could not be verified) | 'temporary' (anything else) | null. */
  function shownOut(id) {
    const s = state.get(id);
    const r = routes.get(id);
    if (!s || !r) return 'temporary';
    if (s.status === 'review') return 'verification';
    if (!modules[r.provider] || keyPools.get(r.provider).size === 0 || balances.state(r.provider) || slow.mode(id) === 'down') return 'temporary';
    const c = s.check;
    return c && (c.sure || c.fails > 1 || now() - c.since >= CONFIRM_MS) ? c.why : null;
  }

  /** The route's status for customers; `ownTry`: for the gateway's try of a provider that is out for lack of our balance. */
  function statusOf(id, ownTry = false) {
    const s = state.get(id);
    const r = routes.get(id);
    if (!s || !r) return 'down';
    if (s.status === 'review') return 'review'; // only IDYL clears it (R-K1)
    if (!modules[r.provider] || keyPools.get(r.provider).size === 0) return 'down'; // no module or no key: never up
    if ((s.status === 'down' || s.status === 'quarantined') && now() >= s.until) Object.assign(s, { status: 'up', until: 0 });
    // E5: a slow route is down while it cools down and while its one probe runs (slow-routes.js)
    if (s.status === 'up' && slow.status(id) === 'down') return 'down';
    if (s.status === 'up' && !ownTry && balances.state(r.provider)) return 'down';
    return s.status;
  }

  /** Why statusOf(id) is not 'up' (enum, for last_refusal). */
  function downCause(id) {
    const s = state.get(id);
    const r = routes.get(id);
    if (!s || !r) return 'route_unknown';
    if (s.status === 'review') return 'review';
    if (!modules[r.provider]) return 'no_module';
    if (keyPools.get(r.provider).size === 0) return 'no_key';
    if (s.status === 'down' || s.status === 'quarantined') return s.status;
    if (slow.status(id) === 'down') return 'slow';
    if (balances.state(r.provider)) return 'no_balance';
    return 'down';
  }

  // ---- an attested session that ended and is followed by a new one (constants.js RENEW_*) ----
  const sessions = new Map(); // route id → { end, usable_until, next, checked }: the session of the last check that passed
  /** Its record while the route has no valid entry only because that session ends or just ended; else null. */
  function renewing(route) {
    const s = sessions.get(route.id);
    const t = now();
    return s && t >= s.end - RENEW_BEFORE_MS && t < s.end + RENEW_AFTER_MS && statusOf(route.id, true) === 'up' && validEntries(route).length === 0 ? s : null;
  }
  /** Whether the result in use would grow too old in the last minutes of its session, when a check can no longer pass: check now. */
  function lastCheckDue(route) {
    const s = sessions.get(route.id);
    const t = now();
    if (!s || t < s.end - RENEW_CHECK_MS || t >= s.end - RENEW_CHECK_MIN_MS || t - s.checked < RENEW_CHECK_EVERY_MS) return false;
    const e = validEntries(route);
    return e.length > 0 && e.every((x) => x.checked_at + ageLimit(route.provider) < s.usable_until);
  }

  const minOrNull = (a, b) => (a == null ? b : b == null ? a : Math.min(a, b));

  function ageLimit(provider) {
    return Math.min(CACHE_AGE_MS[provider] ?? CACHE_MAX_AGE_MS, CACHE_MAX_AGE_MS);
  }

  /** R-P2: the valid entries of a route now (age, list version in force, route not in review). */
  function validEntries(route) {
    const m = cache.get(route.id);
    if (!m) return [];
    const v = list.version();
    const t = now();
    const out = [];
    for (const [k, e] of m) {
      const listed = isOpenRoute(route) ? null : v == null ? 'no_list' : e.accepted_list_version !== v ? 'list_version' : null; // R-O1: no list says anything about an open route
      const why = listed ? listed : e.stable && !phalaRule.allowed(e.stable,v) ? 'phala_rule' : t - e.checked_at > ageLimit(route.provider) ? 'age' : e.checked_at > t + 60_000 ? 'checked_in_future' : e.valid_until != null && t >= e.valid_until ? 'valid_until' : null;
      if (why) {
        m.delete(k);
        lastDrop.set(route.id, { why: `entry_invalid:${why}`, at: t });
      } else out.push(e);
    }
    return out;
  }

  // An attestation service (not the provider) was unavailable: NVIDIA NRAS or its JWKS, Intel collateral (PCCS).
  /** Keep only the cached entries of these enclave keys; false (nothing kept) → the caller applies the failure. */
  function softKept(route, keys) {
    const m = cache.get(route.id);
    if (!m) return false;
    for (const k of [...m.keys()]) if (!keys.has(k)) m.delete(k);
    validEntries(route); // also drops entries past their age, valid_until or list version
    if (m.size === 0) return false;
    alert('recheck_kept_cached', { route: route.id, kept: m.size });
    return true;
  }

  /** A failed check never lifts a route out of review (only IDYL clears it, R-K1). */
  function markDown(s, status, until, id, cause) {
    if (s.status === 'review') return;
    if (id) noteDown(id, cause);
    // never shortens a down/quarantine period already running; a running quarantine stays `quarantined` (R-P3: a new
    // list re-checks quarantined routes at once). An E5 cool-down is separate (slow-routes.js), never shortened here.
    const running = (s.status === 'down' || s.status === 'quarantined') && s.until > now() ? s.until : 0;
    const next = running && s.status === 'quarantined' ? 'quarantined' : status;
    Object.assign(s, { status: next, until: Math.max(running, until) });
  }
  function serviceDownFailure(term, reason) {
    const r = String(reason ?? '').replace(/^(shared_key|other_machine):/, ''); // NEAR: machines failed with another carry its reason
    if (term === 'gpu') return /^(nras_unreachable|nras_http_(5\d\d|429)|jwks_unreachable|jwks_http_(5\d\d|429))$/.test(r);
    if (term === 'cpu') return /^(collateral_unavailable|collateral_unreachable|collateral_http_(5\d\d|429))$/.test(r);
    return false;
  }

  const dropGen = new Map(); // route id → count of drops (a check running across a drop never writes its result)
  function dropRoute(id, reason) {
    dropGen.set(id, (dropGen.get(id) ?? 0) + 1);
    cache.delete(id);
    sessions.delete(id);
    lastDrop.set(id, { why: `dropped:${reason}`, at: now() });
    log('route_entries_dropped', { route: id, reason });
  }

  const publicEntry = (e) => ({
    enclave_key: e.enclave_key,
    measurement: e.measurement,
    evidence: e.evidence,
    checked_at: e.checked_at,
    accepted_list_version: e.accepted_list_version,
    tcb_policy_version: e.tcb_policy_version,
    ...(e.tcb_grace_until != null ? { tcb_grace: true, tcb_grace_until: e.tcb_grace_until } : {}), // R-G6 (the gateway alerts)
    ...(e.stable ? { by_phala_rule: true, phala_stable:e.stable.hash } : {}),
    ...(e.by_build_rule ? { by_build_rule: true } : {}), // R-P3: only the build rule admits it (the gateway keeps its evidence from apps that do not know the rule)
  });

  function checkThrew(route, e) {
    const term = e instanceof CheckFailed ? e.term : 'fetch';
    const reason = e instanceof CheckFailed ? e.reason : e?.code || 'error';
    checkFailed(route.id, term, reason);
    dropRoute(route.id, 'check_failed'); // a failure is never answered from an older result (R-P2)
    noteCheck(route.id, false, term);
    markDown(state.get(route.id), 'down', now() + DOWN_RETRY_MS, route.id, 'check_failed');
    return [];
  }

  /**
   * R-O1: the check of a route of grade open. There is no machine to verify: it says that the provider's host answers under its
   * certificate, and its entry names no key, no measurement and no evidence. Only fullCheck calls it, for such a route.
   */
  async function openCheck(route) {
    const gen = dropGen.get(route.id) ?? 0;
    let handle;
    try {
      ({ handle } = await modules[route.provider].check(route, { now }));
    } catch (e) {
      return checkThrew(route, e);
    }
    if ((dropGen.get(route.id) ?? 0) !== gen) return [];
    cache.set(route.id, new Map([[null, { provider: route.provider, route: route.id, enclave_key: null, machine: null, measurement: null, checked_at: now(), accepted_list_version: null, tcb_policy_version: null, handle, valid_until: null, tcb_grace_until: null, evidence: null }]]));
    noteCheck(route.id, true);
    lastDrop.delete(route.id);
    return validEntries(route);
  }

  /**
   * soft (a forced re-check while valid entries are cached): when every machine failed ONLY because an attestation
   * service is unavailable AND showed measurements all in the list, the cached entries of exactly those enclave keys are
   * kept until their own expiry (section 7) and the rest are dropped; nothing else changes. Any other outcome (success,
   * quarantine, a module-level failure, any other machine failure) applies as usual. A route in review stays in review.
   */
  async function fullCheck(route, { soft = false } = {}) {
    recheckDue.delete(route.id); // any full check satisfies a due re-check
    if (isOpenRoute(route)) return openCheck(route);
    const gen = dropGen.get(route.id) ?? 0;
    const mod = modules[route.provider];
    const policyVersion = list.tcbPolicy()?.version ?? null;
    const listVersion = list.version();
    if (listVersion == null || policyVersion == null) {
      checkFailed(route.id, 'measurement', 'no_accepted_list');
      noteCheck(route.id, false, 'measurement');
      return [];
    }
    let result;
    try {
      const entries = list.current()?.body.entries ?? [];
      result = await mod.check(route, { now, tcbPolicy: list.tcbPolicy(), ...(route.provider === 'near' && nearBuilds ? { builds: nearBuilds, later: () => judgedNow(route.id), entries: buildRule() ? entries : entries.filter((e) => e.kind !== BUILD_RULE_KIND) } : {}) });
    } catch (e) {
      return checkThrew(route, e);
    }
    if (phalaRule && route.provider === 'phala') {
      const current = list.current();
      if (current?.body.version !== listVersion) return [];
      for (const m of result?.machines ?? []) {
        if (!m.error && !m.pending && !list.accepts('phala', PHALA_COMPOSE, m.facts?.measurements?.[PHALA_COMPOSE]))
          await phalaRule.prepare(m, current.body);
      }
      if (list.version() !== listVersion) return [];
    }
    const last = sessions.get(route.id);
    const noSession = result?.machines?.length === 1 && result.machines[0]?.error instanceof CheckFailed && result.machines[0].error.reason === 'no_live_session';
    if (noSession && last && now() >= last.end - RENEW_BEFORE_MS && now() < last.end + RENEW_AFTER_MS) {
      // Between two sessions: no failure of the route, but nothing to send on either. What a re-check leaves is dropped as always (R-P2).
      cache.delete(route.id);
      last.next = Math.max(now() + RENEW_LOOK_MS, last.end + RENEW_SLACK_MS);
      log('session_renewal', { route: route.id });
      return [];
    }
    let accepted = [];
    let quarantined = 0;
    let failed = 0;
    let allService = true; // every machine failure was an attestation service being unavailable, measurements in the list
    const serviceKeys = new Set(); // enclave keys of such machines
    const failedKeys = new Set(); // enclave keys reported by a machine that failed or was quarantined
    const failures = []; // [term, reason] of machines that failed a check (health: the root one is recorded)
    const t = now();
    const no = (result?.machines ?? []).map((m) => m?.facts?.refused).find(Boolean); // why the build rule did not admit a value here
    if (no && (dropGen.get(route.id) ?? 0) === gen) {
      const was = buildRefused.get(route.id);
      buildRefused.set(route.id, { ...no, since: was && was.value === no.value && was.reason === no.reason && was.about === no.about ? was.since : t, at: t });
    }
    else if (!(result?.machines ?? []).some((m) => m?.error || m?.pending)) buildRefused.delete(route.id);
    const pending = (result?.machines ?? []).filter((m) => m?.pending); // R-P3: still being judged: not used, and no failure either
    for (const m of pending) failedKeys.add(m.facts.enclave_key); // I2: nor is any machine with the same key
    if (pending.length > 0) allService = false; // and no earlier entry is kept: such a machine may hold its key
    for (const m of result?.machines ?? []) {
      if (m?.pending) continue;
      try {
        if (m?.error) throw m.error; // a machine whose cryptographic check failed in the module
        const ev = evaluateMachine(route.provider, m.facts, { acceptedList: list, now: t, router: isRouterRoute(route) });
        const stable = ev.admitted_by_rule.includes(PHALA_COMPOSE) ? m.facts.releases[PHALA_COMPOSE] : null;
        if (stable && (!phalaRule || !(await phalaRule.admit(stable,listVersion)) || list.version() !== listVersion ||
            !phalaRule.allowed(stable,listVersion))) throw new CheckFailed('measurement','not_accepted:phala-gateway-compose',{quarantine:true});
        if (ev.tcb_grace_until != null) {
          // R-G6 / section 13: OutOfDate accepted for the grace period "with an alert" (once per machine and grace end)
          const gk = `${route.id}|${m.facts.machine ?? m.facts.enclave_key}|${ev.tcb_grace_until}`;
          if (!graceAlerted.has(gk)) {
            if (graceAlerted.size >= 4096) graceAlerted.clear();
            graceAlerted.add(gk);
            alert('tcb_grace_in_use', { route: route.id, machine: m.facts.machine ?? null, grace_until: ev.tcb_grace_until });
          }
        }
        for (const kind of ev.admitted_by_rule) {
          // R-P3: "Each newly admitted measurement is logged and alerted" (once per value and process)
          const measurement = m.facts.measurements[kind];
          const before = ruleAdmitted.get(`${kind}|${measurement}`);
          if (before) {
            before.seen_at = t;
            continue;
          }
          if (ruleAdmitted.size >= 256) ruleAdmitted.delete(ruleAdmitted.keys().next().value);
          const { project, version } = m.facts.releases[kind];
          ruleAdmitted.set(`${kind}|${measurement}`, { route: route.id, kind, project, version, measurement, at: t, seen_at: t });
          alert('measurement_admitted_by_rule', { route: route.id, kind, project, version, measurement });
        }
        const checkedAt = m.facts.nonce.at;
        const entry = {
          provider: route.provider,
          route: route.id,
          enclave_key: m.facts.enclave_key,
          machine: m.facts.machine,
          measurement: ev.measurement,
          stable,
          by_build_rule: route.provider === 'near' && ev.admitted_by_rule.length > 0,
          checked_at: checkedAt,
          accepted_list_version: listVersion,
          tcb_policy_version: policyVersion,
          handle: m.handle,
          // A module may name an earlier end for its result (Phala: session or keyset expiry); never later than the age.
          // R-G6: an entry accepted inside the TCB grace is never served past the grace end
          valid_until: minOrNull(Number.isSafeInteger(m.facts.valid_until) ? m.facts.valid_until : null, ev.tcb_grace_until ?? null),
          tcb_grace_until: ev.tcb_grace_until ?? null,
          evidence: encodeEvidence({
            provider: route.provider,
            route: route.id,
            enclave_key: m.facts.enclave_key,
            machine: m.facts.machine ?? null,
            checked_at: checkedAt,
            nonce: m.facts.nonce.sent,
            accepted_list_version: listVersion,
            tcb_policy_version: policyVersion,
            measurements: m.facts.measurements,
            data: m.data ?? null,
          }),
        };
        accepted.push(entry);
        quarantine.delete(`${route.provider}|${m.facts.machine}`);
      } catch (e) {
        const term = e instanceof CheckFailed ? e.term : 'internal';
        const reason = e instanceof CheckFailed ? e.reason : 'error';
        if (typeof m?.facts?.enclave_key === 'string') failedKeys.add(m.facts.enclave_key);
        failed++;
        // a service failure still shows its measurements: one outside the list is never a "service" failure (R-P3)
        const ms = m?.facts?.measurements;
        const inList = ms && typeof ms === 'object' && !isRouterRoute(route) && (MEASUREMENT_KINDS[route.provider] ?? []).length > 0 && MEASUREMENT_KINDS[route.provider].every((k) => list.accepts(route.provider, k, ms[k])); // every kind G4 needs
        if (serviceDownFailure(term, reason) && inList && typeof m.facts.enclave_key === 'string') serviceKeys.add(m.facts.enclave_key);
        else allService = false;
        if (e instanceof CheckFailed && e.quarantine) {
          quarantined++;
          const key = `${route.provider}|${m?.facts?.machine ?? m?.facts?.enclave_key ?? '?'}`;
          if (!quarantine.has(key)) alert('machine_quarantined', { route: route.id, machine: m?.facts?.machine ?? null, reason });
          quarantine.set(key, { route: route.id, measurements: m?.facts?.measurements ?? null, since: t });
          failures.push([term, reason]);
        } else {
          alert('provider_check_failure', { route: route.id, term, reason });
          failures.push([term, reason]);
        }
      }
    }
    if (failures.length > 0) {
      // the root failure, not a copy carried to another machine (NEAR shared_key: / other_machine:)
      const copy = /^(shared_key|other_machine):/;
      const [term, reason] = failures.find(([, r]) => !copy.test(String(r))) ?? failures[0];
      recordFailure(route.id, term, String(reason).replace(copy, ''));
    }
    // I2 per enclave key: a request encrypted to a key may be served by any machine holding it (NEAR shares one model
    // key across an app's machines), so a key is accepted only when every machine reporting it passed.
    if (failedKeys.size > 0) {
      for (const e of accepted) if (failedKeys.has(e.enclave_key)) log('key_refused_shared_with_failed_machine', { route: route.id, machine: e.machine });
      accepted = accepted.filter((e) => !failedKeys.has(e.enclave_key));
    }
    const s = state.get(route.id);
    if (accepted.length === 0 && failures.length === 0 && pending.length > 0) {
      // Nothing to use until that is known (seconds): the route steps aside, and judgedNow brings it back. Nobody is alerted for it.
      dropRoute(route.id, 'being_judged');
      noteCheck(route.id, false, 'fetch');
      const wasUp = s.status === 'up';
      markDown(s, 'down', t + DOWN_RETRY_MS, route.id, 'being_judged');
      if (wasUp) beingJudged.set(route.id, s.until);
      return [];
    }
    if (accepted.length === 0) {
      if (failures.length === 0) recordFailure(route.id, 'check', 'no_machine_passed'); // no machine, or only keys shared with a failed one
      if (soft && failed > 0 && allService && quarantined === 0 && softKept(route, serviceKeys)) return [];
      dropRoute(route.id, 'no_machine_passed'); // a failure is never answered from an older result (R-P2)
      const outside = quarantined > 0 && quarantined === (result?.machines?.length ?? 0);
      noteCheck(route.id, false, failures.length > 0 ? lastFailure.get(route.id).term : 'check', outside, noSession && last && last.usable_until < t ? last.usable_until : t); // out since the old session ended
      if (outside) {
        markDown(s, 'quarantined', t + QUARANTINE_RETRY_MS, route.id, 'quarantined');
        alert('route_quarantined', { route: route.id });
      } else markDown(s, 'down', t + DOWN_RETRY_MS, route.id, 'no_machine_passed');
      return [];
    }
    const m = new Map();
    for (const e of accepted) {
      // one entry per enclave key, the same on every verify; machines sharing a key (NEAR) → the earliest end of any
      // of them (an R-G6 grace on one machine bounds the key)
      const prev = m.get(e.enclave_key);
      if (prev) e.valid_until = minOrNull(prev.valid_until, e.valid_until);
      if (prev) e.tcb_grace_until = minOrNull(prev.tcb_grace_until, e.tcb_grace_until);
      m.set(e.enclave_key, e);
    }
    if ((dropGen.get(route.id) ?? 0) !== gen) {
      // review, strike, binding while it ran: not written (the drop itself already named its reason)
      if (!lastDrop.get(route.id)?.why?.startsWith('dropped:')) lastDrop.set(route.id, { why: 'dropped_during_check', at: now() });
      return [];
    }
    cache.set(route.id, m);
    const ends = [...m.values()].map((e) => e.handle?.session_expires_at).filter(Number.isSafeInteger);
    if (ends.length > 0) {
      const end = Math.max(...ends) * 1000;
      sessions.set(route.id, { end, usable_until: Math.max(...[...m.values()].map((e) => e.valid_until ?? end)), next: 0, checked: t });
    } else sessions.delete(route.id);
    noteCheck(route.id, true);
    lastDrop.delete(route.id);
    return [...m.values()];
  }

  /** Wait for a check, then for the re-check chained after it (recheckNow), if one is pending. */
  async function settle(route, p) {
    await p;
    if (recheckPending.has(route.id)) recheckNow(route.id); // starts it now if the chained callback has not yet
    const q = inflight.get(route.id);
    if (q && q !== p && q.forced) await q; // the chained check (started here or by its callback)
  }

  /** verify() as exported: a throw is recorded in last_refusal (`threw:<error class>`) and passed on unchanged. */
  async function verifyRecorded(routeArg, { waitMs = 0, balance = false, clientProto = 0 } = {}) {
    try {
      // waitMs (a request that waits to be sent): between two sessions, look again until the new one is there and checked
      const until = now() + waitMs;
      for (;;) {
        const asked = now();
        const found = (await verify(routeArg, balance)).filter(e => !e.by_phala_rule || clientProto >= PHALA_STABLE_SINCE);
        const route = routes.get(routeArg?.id);
        const r = found.length === 0 && route && waitMs > 0 ? renewing(route) : null;
        // a look that found no session sets the next one: none set, something else is missing (a list, say), and waiting does not help
        if (!r || r.next <= asked || Math.max(r.next, now()) > until) return found;
        await sleep(Math.max(50, r.next - now()));
      }
    } catch (e) {
      try {
        const id = routes.get(routeArg?.id)?.id;
        if (id) refused(id, `threw:${e instanceof CheckFailed ? `check_failed:${e.term}` : e?.constructor?.name ?? typeof e}`);
      } catch {
        /* recording must never replace the original error */
      }
      throw e;
    }
  }

  async function verify(routeArg, ownTry = false) {
    retryReviews(); // R-K1: a review whose write failed is made durable as soon as the disk takes it
    const route = routes.get(routeArg?.id);
    if (!route) {
      unknownRoute.count++;
      unknownRoute.at = now();
      return [];
    }
    const notOpen = () => refused(route.id, `not_up:${downCause(route.id)}`);
    const open = () => statusOf(route.id, ownTry) === 'up';
    if (!open()) return notOpen();
    let entries = validEntries(route);
    // a due re-check, or the forced one already running (recheckNow): wait for it rather than serve the cached entries
    if ((recheckDue.has(route.id) || recheckPending.has(route.id) || inflight.get(route.id)?.forced || lastCheckDue(route)) && entries.length > 0) {
      recheckDue.delete(route.id);
      if (sessions.has(route.id)) sessions.get(route.id).checked = now();
      // one full check per route at a time; a soft one changes nothing when only an attestation service failed
      let p = inflight.get(route.id);
      if (!p) {
        p = Object.assign(fullCheck(route, { soft: true }).finally(() => inflight.delete(route.id)), { soft: true });
        inflight.set(route.id, p);
      }
      await settle(route, p);
      if (!open()) return notOpen();
      entries = validEntries(route); // whatever stands now: the fresh result, or the cached one if nothing changed
    }
    if (entries.length === 0) {
      if (!inflight.has(route.id) && now() < (renewing(route)?.next ?? 0)) return refused(route.id, 'session_renewal');
      let p = inflight.get(route.id);
      if (p?.soft) {
        await settle(route, p); // a soft check returns [] when it kept nothing new: look again, then run a normal check if still empty
        if (!open()) return notOpen();
        entries = validEntries(route);
        p = entries.length ? null : inflight.get(route.id);
      }
      if (entries.length === 0) {
        if (!p) {
          p = fullCheck(route).finally(() => inflight.delete(route.id));
          inflight.set(route.id, p);
        }
        await settle(route, p);
        if (!open()) return notOpen();
        entries = validEntries(route); // never an entry made under a list replaced during the check
      }
    }
    if (entries.length === 0 && renewing(route)) return refused(route.id, 'session_renewal');
    if (entries.length === 0) {
      // the check ran and left no valid entry: the failure (last_failure) or the drop/invalidation that emptied it
      // whichever happened last (an older drop never names a later failed check)
      const drop = lastDrop.get(route.id);
      const lf = lastFailure.get(route.id);
      if (drop && (!lf || drop.at > lf.at)) return refused(route.id, drop.why);
      return refused(route.id, lf ? `check_failed:${lf.term}` : drop?.why ?? 'no_entry');
    }
    return entries.sort((a, b) => b.checked_at - a.checked_at).map(publicEntry);
  }

  function chat(routeArg, request, signal, enclave, opts = {}) {
    const route = routes.get(routeArg?.id);
    return (async function* () {
      // I2: forwarded ⇒ G4 for the enclave key used, result age ≤ 1 h. Re-checked here, right before the one POST.
      const ownTry = opts.probe === true && opts.balance === true; // balance.js
      const sight = !textOnly(request);
      const slowly = ownTry ? NO_COUNT : sight ? slowSight : slow;
      const mine = sight ? ownSight : own;
      if (!route || statusOf(route.id, ownTry) !== 'up') throw new ProviderError('rejected', NOTHING_BILLED, 'route_down');
      const entries = validEntries(route);
      const compatible = e => !e.stable || opts.clientProto >= PHALA_STABLE_SINCE;
      const entry = entries.find(e => e.enclave_key === enclave?.enclave_key && compatible(e) &&
        (!(e.stable || enclave?.by_phala_rule) || (e.evidence === enclave.evidence && e.accepted_list_version === enclave.accepted_list_version)));
      if (!entry) throw new ProviderError('rejected', NOTHING_BILLED, 'check_gone');
      // R-B1/I4: the input bound counts text only, so a non-text content part (image, audio, file) is refused before
      // any POST. R-A4: tools are forwarded only on a route measured to pass them.
      if (route.kind !== (request?.kind ?? undefined)) throw new ProviderError('rejected', NOTHING_BILLED, 'field');
      if (sight) sightMessages(request, route); // R-V1: pictures only on a route that sees; what is neither text nor a picture on none
      if (sight && slow.mode(route.id)) throw new ProviderError('rejected', NOTHING_BILLED, 'probe_slot'); // R-V16: a route that was down is tried out with text
      // On a 'text' or 'none' route every native tool field is refused (the app carries tool calls in the message text there).
      if (route.tools !== 'native' && usesNativeTools(request)) throw new ProviderError('rejected', NOTHING_BILLED, 'tools_mode');
      if (request?.tools !== undefined && !Array.isArray(request.tools)) throw new ProviderError('rejected', NOTHING_BILLED, 'tools'); // R-B1 counts arrays
      // Probes and measurements run on a separate probe key (a user pool key carries only ledger traffic, so a probe's
      // billing row can never be matched to a user's request, R-B4 b / R-B6). No probe key → refused. The one exception: a try
      // on a pool key that is out, or whose provider is (balance.js); it is billed only when it brings the key back, and no
      // user's request is sent on that key while it is out.
      let key;
      if (opts.probe === true) {
        // a probe is never an account's request: no account id, no recorded key id
        if (opts.account_id !== undefined || (opts.key_id !== undefined && !ownTry)) throw new ProviderError('rejected', NOTHING_BILLED, 'account');
        key = probeKeys.get(route.provider) ?? null;
        if (ownTry && opts.key_id !== undefined && opts.key_id !== key?.id) key = balances.state(route.provider) || balances.keyState(route.provider, opts.key_id) ? keyPools.get(route.provider).keyById(opts.key_id) : null;
        if (!key) throw new ProviderError('rejected', NOTHING_BILLED, 'key_gone');
      } else {
        // R-P4: the key comes from the account's slot. No account id → fail closed (never one shared key for everyone).
        if (typeof opts.account_id !== 'string' || opts.account_id.length === 0) throw new ProviderError('rejected', NOTHING_BILLED, 'account');
        key = keyPools.get(route.provider).keyFor(opts.account_id);
        if (!key) throw new ProviderError('rejected', NOTHING_BILLED, 'key_gone');
      }
      // R-B6: the caller should pass the key id it recorded (keyIdFor at forward time). A key banned or moved since then
      // → refused before the POST, so the recorded provider_key_id is always the key the request used. The key id is
      // also returned on the final event and on a ProviderError thrown after this point (key_id).
      if (opts.key_id !== undefined && opts.key_id !== key.id) throw new ProviderError('rejected', NOTHING_BILLED, 'key_moved');
      // R-P2: the signer is judged against the entries in force when the request was sent (a long answer or a list
      // reload during it must not turn a valid proof invalid).
      const known = new Set(entries.map((e) => e.enclave_key));
      const mod = modules[route.provider];
      const ask = mod[route.kind ?? 'chat'];
      let final = null;
      // R-P7: a key backing off after a 429 (or with nothing left until its reset) → Refused before any POST, nothing
      // billed, route up; the account keeps its key (R-P4: only a ban moves accounts)
      const payer = opts.probe === true ? undefined : opts.account_id;
      if (keyLimits.blockedUntil(route.provider, key.id, route.id) || (payer !== undefined && keyLimits.ownWaitUntil(route.provider, key.id, route.id, payer))) throw Object.assign(new ProviderError('rate_limited', NOTHING_BILLED, 'own_wait'), { key_id: key.id });
      // E5: a half-open route lets one request through as its probe; the others are refused before forwarding
      const claim = slowly.claim(route.id, opts.probe === true ? PROBE_SOURCE : sourceOf(opts.account_id));
      if (!claim) throw Object.assign(new ProviderError('rejected', NOTHING_BILLED, 'probe_slot'), { key_id: key.id });
      // Our balance there ran out: only the gateway's own try goes there, one at a time (balance.js)
      const pay = balances.claim(route.provider, key.id, { probe: opts.probe === true });
      if (!pay.ok) {
        slowly.release(claim, { forwarded: false });
        throw Object.assign(new ProviderError('unavailable', NOTHING_BILLED), { key_id: key.id });
      }
      let ended = null; // R-N18: says that this request runs no more
      const rec = { claim, slowly, own: mine, settled: false }; // the gateway reports a first-token timeout by this request's signal
      const verdict = () => {
        if (rec.settled) return;
        rec.settled = rec.answered = true;
        if (!slowly.firstToken(claim) && opts.probe === true && !claim.probe) slow.gatewayPass(route.id);
      };
      // E5: an abort before any verdict frees the probe slot at once (a later timeout report still counts, gen path);
      // and the finally frees it on every other exit (a consumer that stops iterating, a module that never ends)
      let choosing = false; // our own checks before the person's request: nothing of it has left
      const onAbort = () => {
        if (!rec.settled) ((rec.settled = true), slowly.release(claim, { forwarded: !choosing }));
      };
      try {
        try {
          if (signal && typeof signal === 'object') liveReqs.set(signal, rec);
          if (signal?.aborted) onAbort();
          else signal?.addEventListener?.('abort', onAbort, { once: true });
        } catch {
          // a malformed signal: refused before forwarding, the slot freed with no bar
          if (!rec.settled) ((rec.settled = true), slowly.release(claim, { forwarded: false }));
          throw Object.assign(new ProviderError('rejected', NOTHING_BILLED, 'signal'), { key_id: key.id });
        }
        const sent = { seq: ++authSeq, at: now() }; // an answer counts from when its request was sent (keyAuthFailed)
        let responded = false;
        if (payer !== undefined) ended = keyLimits.sent(route.provider, key.id, route.id, payer, opts.input_tokens);
        /**
         * The one POST, on this session, or on the next one when this one was over before a byte was sent (connecting took too long,
         * or a long request needs more time than was left). R-P1 holds: what was refused here never left.
         */
        // Re-evaluate the exact entry after TLS / encryption, even on a replacement session.
        const guarded = (e, how) => !e.stable ? how : { ...how, onSend: () => {
          if (!compatible(e) || !validEntries(route).includes(e)) throw new ProviderError('rejected', NOTHING_BILLED, 'check_gone');
          how.onSend?.();
        } };
        const sendOn = async function* (first, how) {
          try {
            return yield* ask(first.handle, request, signal, guarded(first, how));
          } catch (e) {
            if (!(e?.session_ended === true && e.nothing_sent === true && opts.waitMs > 0) || signal?.aborted) throw e;
            const until = now() + opts.waitMs;
            const rest = Math.max(0, (first.valid_until ?? 0) - now());
            if (rest > opts.waitMs) throw e;
            yield { type: 'waiting' };
            // the account's place is free as soon as the client is gone: the look for the session goes on without the request
            let gone;
            const left = new Promise((r) => signal?.addEventListener?.('abort', (gone = r), { once: true }));
            const look = (async () => {
              if (rest > 0) await sleep(rest);
              if (!signal?.aborted) await verifyRecorded(route, { waitMs: until - now(), balance: ownTry });
            })();
            look.catch(() => {});
            try {
              await Promise.race([look, left]);
            } finally {
              signal?.removeEventListener?.('abort', gone);
            }
            if (signal?.aborted) throw e;
            const next = statusOf(route.id, ownTry) === 'up' ? validEntries(route).find((x) => compatible(x) && x.handle?.session_expires_at > first.handle.session_expires_at) : null;
            const sameKey = opts.probe === true || keyPools.get(route.provider).keyIdFor(opts.account_id) === key.id;
            if (!next || !sameKey || signal?.aborted) throw e;
            known.add(next.enclave_key);
            yield { type: 'enclave', enclave: publicEntry(next) }; // the evidence of this answer is that of the check it was sent under
            yield* ask(next.handle, request, signal, guarded(next, how));
          }
        };
        const who = cacheSalt(route.provider, opts.probe === true ? PROBE_SOURCE : `a:${opts.account_id}`);
        choosing = Boolean(sight && route.picture_marks);
        const mark = choosing ? await sightMarks.choose(route, who, (m, s) => mod.countOwnPicture(entry.handle, m, { key: key.key, signal: s }), signal, key.id) : null; // R-O5
        choosing = false;
        const onResponse = (res) => {
          responded = true;
          keyLimits.observe(route.provider, key.id, res, { route: route.id, sentAt: sent.at });
        };
        try {
          for await (const ev of sendOn(entry, { route, key: key.key, now, onResponse, onSend: opts.onSend, ...(isOpenRoute(route) ? { mark } : { cacheSalt: who }) })) {
            if (ev?.type === 'enclave' || ev?.type === 'waiting') {
              yield ev;
              continue;
            }
            // only an answer says that it took the request: a request cut before one can end with a `final` of the module's own
            if (ev?.type === 'delta' || (ev?.type === 'final' && !signal?.aborted)) balances.answered(pay);
            if (ev?.type === 'final') {
              final = ev;
              continue;
            }
            if (ev?.type === 'delta') {
              if (!signal?.aborted && (ev.text || ev.reasoning || ev.tool_calls?.length || ev.image)) verdict(); // E5: a first token with content (one after the gateway's cut is no verdict)
              yield ev;
            }
          }
        } catch (e) {
          // A 5xx or a cut stream counts against the route; not our own abort, a refusal, a failed binding, or an
          // unreachable provider (its forced re-check below marks the route down).
          if (e?.balance) balances.refused(e.balance, route.provider, key.id, pay, claim.source, { route: route.id, max_tokens: request.max_tokens });
          else if (e?.http === 400 || e?.http === 422) balances.malformed(pay);
          const failing = !signal?.aborted && e?.binding !== true && e?.unreachable !== true && (Number.isInteger(e?.http) ? e.http >= 500 : e?.code === 'error');
          if (failing) {
            rec.settled = true;
            slowly.failed(claim);
          }
          if (payer !== undefined && (failing || (e?.unreachable === true && !signal?.aborted))) mine.failed(route.id, claim.source);
          // E5: no verdict. Refused before any write (unreachable, a local refusal) → the probe slot is freed with no bar. First, so
          // nothing below can leave the slot held.
          if (!rec.settled) {
            rec.settled = true;
            // a 4xx (incl. 429) is refused before inference: no verdict and no bar either (differs from the gateway's rule on purpose)
            slowly.release(claim, { forwarded: !(e?.unreachable === true || (e?.code === 'rejected' && !Number.isInteger(e?.http)) || (Number.isInteger(e?.http) && e.http >= 400 && e.http < 500)) });
          }
          // G4 binding failed at request time (pin or attested key mismatch): the cached result no longer holds → drop
          // the route's entries so the next request forces a full check.
          if (e?.binding === true) dropRoute(route.id, 'binding_failed_at_request');
          // Provider down (section 7): see routeFailed. One request, one route: never retried here (section 5.4); the
          // gateway's next route choice skips a route the fresh check marks down (G3, R-C2).
          if (opts.probe !== true && (e?.unreachable === true || (Number.isInteger(e?.http) && e.http >= 500))) routeFailed(route.id, e, opts.account_id, sight);
          // A key the provider no longer accepts (R-P4): see keyAuthFailed.
          if (e?.http === 401 && opts.probe !== true) keyAuthFailed(route.provider, key.id, opts.account_id);
          // R-P7: a 429 from a module that did not hand over its headers still starts the key's back-off
          if (e?.http === 429 && !responded && !e.balance) keyLimits.observe(route.provider, key.id, { status: 429, headers: {} }, { route: route.id, sentAt: sent.at });
          const pe = e instanceof ProviderError ? e : new ProviderError('error'); // usage unknown: the body may have been sent
          pe.key_id = key.id;
          throw pe;
        }
        if (!final) {
          rec.settled = true;
          if (signal?.aborted) slowly.release(claim, { forwarded: true });
          else {
            slowly.failed(claim); // the stream ended with no final event: a cut answer
            if (payer !== undefined) mine.failed(route.id, claim.source);
          }
          throw Object.assign(new ProviderError('error'), { key_id: key.id });
        }
        if (!rec.settled) {
          if (signal?.aborted) ((rec.settled = true), slowly.release(claim, { forwarded: true })); // cut before a first token
          else verdict(); // a complete empty answer is a verdict too
        }
        if (!signal?.aborted) {
          slowly.answered(route.id);
          if (payer !== undefined) mine.answered(route.id, claim.source);
        }
        if (opts.probe !== true) {
          keyAnswered(route.provider, key.id, sent);
          if (!sight) fails5xx.delete(route.id);
        }
        let proof = isOpenRoute(route) ? PROOF.NONE : PROOFS.has(final.proof) && final.proof !== PROOF.NONE ? final.proof : PROOF.MISSING; // R-O7
        if (signal?.aborted) proof = PROOF.NONE_PARTIAL;
        // R-P2: a valid proof must name its signer, and the signer must be one of the route's entries.
        if (proof === PROOF.VALID && (typeof final.signer !== 'string' || !known.has(final.signer))) {
          proof = PROOF.INVALID;
          dropRoute(route.id, typeof final.signer === 'string' ? 'signer_outside_entries' : 'valid_without_signer');
        }
        if (proof === PROOF.INVALID) dropRoute(route.id, 'proof_invalid');
        yield {
          type: 'final',
          usage: final.usage ?? undefined,
          ...(final.usage_peak ? { usage_peak: final.usage_peak } : {}),
          ...(final.usage_stale === true ? { usage_stale: true } : {}), // more output after the last count (R-FC4)
          provider_request_id: typeof final.provider_request_id === 'string' ? final.provider_request_id : null,
          key_id: key.id,
          ...(usesNativeTools(request) && TOOL_COVERAGE[route.provider] ? { tool_coverage: TOOL_COVERAGE[route.provider] } : {}),
          ...(typeof final.finish_reason === 'string' ? { finish_reason: final.finish_reason } : {}), // as the provider gave it; the gateway passes only known words
          proof,
          hashes: final.hashes ?? {},
        };
      } finally {
        try {
          signal?.removeEventListener?.('abort', onAbort);
        } catch {
          // a malformed signal: nothing to remove
        }
        if (!rec.settled) ((rec.settled = true), slowly.release(claim, { forwarded: true }));
        balances.release(pay);
        ended?.();
      }
    })();
  }

  // ---- keys the provider stopped accepting (R-P4) ----
  // Only a 401 counts (a 403 can be a content or policy refusal an account provokes on purpose). A key is banned
  // automatically only when all hold: KEY_AUTH_FAILS 401s in a row on it, from at least 2 accounts; another unbanned
  // key of the provider answered AFTER this key's first failure of the run (so a provider-wide auth outage bans
  // nothing); a spare is left; and no other automatic ban of that provider in the last KEY_AUTH_WINDOW_MS.
  const KEY_AUTH_FAILS = 3;
  const KEY_AUTH_WINDOW_MS = 10 * 60_000;
  const authFails = new Map(); // key id → { n, since, accounts: Set }
  const lastOk = new Map(); // provider → Map(key id → { seq, at } of its last answer)
  let authSeq = 0; // orders answers and failures (several can share one clock tick)
  const lastAutoBan = new Map(); // provider → time
  function keyAnswered(provider, keyId, sent) {
    // resets the key's run only when this request was sent after the run began (a long stream finishing late does not)
    if ((authFails.get(keyId)?.sinceSeq ?? Infinity) < sent.seq) authFails.delete(keyId);
    if (!lastOk.has(provider)) lastOk.set(provider, new Map());
    const prev = lastOk.get(provider).get(keyId);
    if (!prev || prev.seq < sent.seq) lastOk.get(provider).set(keyId, sent); // the latest request that was answered
  }
  function keyAuthFailed(provider, keyId, accountId) {
    const old = authFails.get(keyId);
    const f = old && now() - old.at < KEY_AUTH_WINDOW_MS ? old : { n: 0, sinceSeq: ++authSeq, at: now(), accounts: new Set() }; // a run older than the window starts over
    f.n++;
    if (f.accounts.size < 2) f.accounts.add(accountId); // nothing reads more than two
    authFails.set(keyId, f);
    alert('key_unauthorized', { provider, key_id: keyId, count: f.n });
    const pool = keyPools.get(provider);
    if (!pool) return;
    const othersOk = [...(lastOk.get(provider) ?? new Map())].some(([id, o]) => id !== keyId && o.seq > f.sinceSeq && now() - o.at < KEY_AUTH_WINDOW_MS && !pool.isBanned(id));
    const recentBan = now() - (lastAutoBan.get(provider) ?? -Infinity) < KEY_AUTH_WINDOW_MS;
    if (f.n >= KEY_AUTH_FAILS && f.accounts.size >= 2 && othersOk && !recentBan && pool.spareFor(keyId)) {
      authFails.delete(keyId);
      lastAutoBan.set(provider, now());
      pool.ban(keyId); // alert key_banned; persisted; its accounts move to a spare
    }
  }

  // ---- provider failures that force a fresh check (section 7 "Provider down") ----
  // Unreachable → a re-check is due at once. A 5xx can be caused by the request itself, so only after ROUTE_5XX_FAILS in
  // a row from at least 2 accounts. Either way at most one forced re-check per route per FORCED_RECHECK_MS, so no account
  // can make every request run a full G4 check (NRAS, Intel collateral). The cached entries stay until the re-check
  // runs (verify): if it fails at an attestation service (NRAS, NVIDIA JWKS, Intel collateral), they are kept until
  // their own expiry (section 7 "Intel/NVIDIA/registry service down"); any other failure drops them, route down (G3).
  const ROUTE_5XX_FAILS = 3;
  const ROUTE_5XX_WINDOW_MS = 5 * 60_000; // a run of 5xx older than this starts over
  const FORCED_RECHECK_MS = 60_000;
  const fails5xx = new Map(); // route id → { n, accounts: Set }
  const lastForced = new Map(); // route id → time
  const recheckDue = new Set(); // route ids
  function routeFailed(routeId, e, accountId, sight = false) {
    if (sight && e.unreachable !== true) return; // R-V16: an error with pictures says nothing about the route's text
    let force = false;
    if (e.unreachable === true) force = true;
    else {
      const old = fails5xx.get(routeId);
      const f = old && now() - old.at < ROUTE_5XX_WINDOW_MS ? old : { n: 0, at: now(), accounts: new Set() }; // a run older than the window starts over
      f.n++;
      if (f.accounts.size < 2) f.accounts.add(accountId);
      fails5xx.set(routeId, f);
      force = f.n >= ROUTE_5XX_FAILS && f.accounts.size >= 2;
    }
    alert('provider_request_failed', { route: routeId, status: e.unreachable ? 'unreachable' : e.http });
    if (force && now() - (lastForced.get(routeId) ?? -Infinity) >= FORCED_RECHECK_MS) {
      lastForced.set(routeId, now());
      fails5xx.delete(routeId);
      recheckDue.add(routeId);
      log('route_recheck_due', { route: routeId, reason: e.unreachable ? 'provider_unreachable' : 'provider_5xx' });
      recheckNow(routeId);
    }
  }
  const beingJudged = new Map(); // route id → until: down only because a machine of theirs is being judged (another cause sets another end)
  /** R-P3: what a check did not wait for is known now: checked again at once, behind a check that runs. */
  function judgedNow(id) {
    Promise.resolve(inflight.get(id)).catch(() => {}).then(() => {
      const s = state.get(id);
      if (s.status === 'down' && s.until === beingJudged.get(id)) Object.assign(s, { status: 'up', until: 0 });
      beingJudged.delete(id);
      recheckNow(id);
    });
  }
  // The due re-check starts at once in the background (single-flight with verify), so a provider that went down is
  // marked down (G3) before the next request picks its route, instead of failing that request's verify too (drill).
  // A check already running began before the failure (or under the old list): its result must not stand for the
  // fresh one (R-P2), so one more check is chained after it (at most one pending per route); verify waits for it too.
  const recheckPending = new Set(); // route ids
  function recheckNow(routeId) {
    const route = routes.get(routeId);
    if (!route || statusOf(routeId) !== 'up') {
      recheckPending.delete(routeId); // a route out of service gets its full check from verify when it is back
      return;
    }
    const running = inflight.get(routeId);
    if (running) {
      if (!recheckPending.has(routeId)) {
        recheckPending.add(routeId);
        running.finally(() => recheckPending.has(routeId) && recheckNow(routeId)).catch(() => {}); // settle may have started it
      }
      return;
    }
    recheckPending.delete(routeId);
    recheckDue.delete(routeId);
    const soft = validEntries(route).length > 0; // as verify: a soft check while valid entries are cached
    const p = Object.assign(fullCheck(route, { soft }).finally(() => inflight.delete(routeId)), { soft, forced: true });
    inflight.set(routeId, p);
    p.catch(() => {});
  }

  // ---- review state (R-K1): survives a restart; only IDYL clears it (clearReview) ----
  let reviewsDirty = false; // a review not yet durable: retried on every verify until the write succeeds
  function persistReviews(next) {
    const prev = persisted.reviews;
    persisted.reviews = next; // in the state before the write: a failed save is retried by every later save
    try {
      saveState(persisted);
      reviewsDirty = false;
      return true;
    } catch {
      reviewsDirty = true;
      alert('provider_state_write_failed', { what: 'route_review' });
      return { prev };
    }
  }
  let lastReviewRetry = -Infinity;
  function retryReviews() {
    if (!reviewsDirty || now() - lastReviewRetry < 10_000) return; // at most one durable write attempt per 10 s
    lastReviewRetry = now();
    try {
      saveState(persisted);
      reviewsDirty = false;
    } catch {
      // still failing: alerted when it first failed; retried on the next verify
    }
  }
  function setReview(id) {
    state.get(id).status = 'review';
    noteDown(id, 'review');
    if (!persisted.reviews.includes(id)) persistReviews([...persisted.reviews, id]);
  }

  // ---- slow provider (E5): slow-routes.js holds the rule; requests in flight by signal, for the gateway's reports ----
  const liveReqs = new WeakMap(); // AbortSignal → { claim, settled }

  /** R-G6: the earliest grace end among the route's valid cached entries, or null. */
  function graceOf(id) {
    const r = routes.get(id);
    if (!r) return null;
    let g = null;
    for (const e of validEntries(r)) g = minOrNull(g, e.tcb_grace_until ?? null);
    return g;
  }

  function reportProof(routeArg, proof) {
    const s = state.get(routeArg?.id);
    if (!s) return;
    if (proof === PROOF.INVALID) {
      setReview(routeArg.id);
      dropRoute(routeArg.id, 'proof_invalid');
      alert('proof_invalid', { route: routeArg.id });
      return;
    }
    if (proof !== PROOF.VALID && proof !== PROOF.MISSING && proof !== PROOF.CHANNEL_ONLY) return; // cut answers do not count
    s.missing.push(proof === PROOF.MISSING ? 1 : 0);
    if (s.missing.length > MISSING_REVIEW.WINDOW) s.missing.shift();
    const n = s.missing.reduce((a, b) => a + b, 0);
    if (proof === PROOF.MISSING) alert('proof_missing', { route: routeArg.id, count: n });
    if (n >= MISSING_REVIEW.MIN_COUNT && n / s.missing.length > MISSING_REVIEW.RATE) {
      setReview(routeArg.id);
      alert('route_review_missing_rate', { route: routeArg.id, count: n, window: s.missing.length });
    }
  }

  return {
    async routes() {
      return [...routes.values()].map((r) => ({
        id: r.id,
        provider: r.provider,
        upstream_model: r.upstream_model,
        grade: r.grade,
        status: statusOf(r.id),
        ...(r.provider==='phala' && validEntries(r).length && validEntries(r).every(e=>e.stable) ? { stable_only:true } : {}),
        ...(slow.mode(r.id) === 'half_open' && statusOf(r.id) === 'up' ? { needs_probe: true } : {}), // E5: the next request is the route's one probe
        ...(shownOut(r.id) ? { shown_out: shownOut(r.id) } : statusOf(r.id) === 'down' ? { shown_up: true } : {}), // what customers see: out, and why; or not yet out
        ...(renewing(r) ? { renewing: true } : {}), // between two attested sessions: another route first; a request may wait for it (verify waitMs)
        ...(statusOf(r.id) === 'up' && (validEntries(r).length === 0 ? now() >= (renewing(r)?.next ?? 0) : lastCheckDue(r)) ? { check_due: true } : {}), // the next request would wait for a full check
        ...(slow.mode(r.id) === 'probing' ? { probing: true } : {}), // status is down only while that one request runs
        ...(slow.probeFailedAt(r.id) !== null ? { probe_failed_at: slow.probeFailedAt(r.id) } : {}),
        tools: r.tools,
        reasoning_effort: r.reasoning_effort, // the upstream model honours the request's reasoning_effort (constants.js)
        reasoning_efforts: r.reasoning_efforts, // the levels it takes; [] when none
        ...(REFUSED_PARAMS[r.provider] ? { refused_params: REFUSED_PARAMS[r.provider] } : {}), // request fields it refuses
        ...(r.abort_bills_all ? { abort_bills_all: true } : {}),
        ...(r.sees ? { sees: r.sees } : {}), // takes pictures: the bound of one (sight.js)
        ...(r.sees_max_side ? { sees_max_side: r.sees_max_side } : {}), // and only up to this side
        ...(r.sees && slowSight.status(r.id) === 'down' ? { sight_paused: true } : {}), // R-V16: not now, or its one try is running
        ...(r.context_window !== undefined ? { context_window: r.context_window } : {}), // tokens, from the route config (provider's figure)
        ...(r.availability !== undefined ? { availability: r.availability } : {}),
        ...(r.cost !== undefined ? { cost: r.cost } : {}),
        ...(graceOf(r.id) != null ? { tcb_grace: true, tcb_grace_until: graceOf(r.id) } : {}), // R-G6 (B alerts)
      }));
    },
    verify: verifyRecorded,
    chat,
    /** Whether the key of this account (none given: every key in use) has nothing left of a limit of its own (balance.js). */
    keySpent(routeArg, accountId) {
      const r = routes.get(routeArg?.id);
      const pool = r && keyPools.get(r.provider);
      if (!pool) return false;
      const ids = typeof accountId === 'string' ? [pool.keyIdFor(accountId)] : pool.describe().key_ids.filter((k) => k.in_use && !k.banned && !k.gone).map((k) => k.id);
      return ids.length > 0 && ids.every((id) => id && balances.keyState(r.provider, id));
    },
    async countInput(routeArg, request) {
      return countInputUpperBound(request, routes.get(routeArg?.id)?.sees);
    },
    countInputAtLeast,
    countInputAbout: (routeArg, request) => countInputAbout(request, routes.get(routeArg?.id)?.sees),
    /**
     * R-P7: whether new requests of this account should take another route now, because its key for this one backs off
     * after a 429, or it waits there for its own ones (rate-limits.js; nobody else is moved). No account (the open catalog): whether any key in use does, so nobody pays more than it shows.
     */
    rateLimited(routeArg, accountId, { every = false } = {}) {
      const r = routes.get(routeArg?.id);
      const pool = r && keyPools.get(r.provider);
      if (!pool) return false;
      const ids = typeof accountId === 'string' ? [pool.keyIdFor(accountId)] : pool.describe().key_ids.filter((k) => k.in_use && !k.banned && !k.gone).map((k) => k.id);
      if (every) return ids.length > 0 && ids.every((id) => keyLimits.blockedUntil(r.provider, id, r.id) > 0); // the public status: is anybody served?
      return ids.some((id) => id && (keyLimits.blockedUntil(r.provider, id, r.id) > 0 || (typeof accountId === 'string' && keyLimits.ownWaitUntil(r.provider, id, r.id, accountId) > 0)));
    },
    /** R-N18: how long this account's next request to this route should wait after a provider's limit, ms, or null: nothing is known. */
    retryAfterMs(routeArg, accountId) {
      const r = routes.get(routeArg?.id);
      const id = r && typeof accountId === 'string' ? keyPools.get(r.provider)?.keyIdFor(accountId) : null;
      return id ? keyLimits.retryAfterMs(r.provider, id, r.id, accountId) : null;
    },
    /** Whether this account's own requests keep failing on this route (own-failures.js): it takes another one, if one passes. */
    ownFailures: (routeArg, accountId, { sight = false } = {}) => typeof accountId === 'string' && routes.has(routeArg?.id) && (sight ? ownSight : own).away(routeArg.id, sourceOf(accountId)),
    supportsTools(routeArg) {
      return routes.get(routeArg?.id)?.tools === 'native';
    },
    /** R-A4 for the app and the agent: 'native' | 'text' | 'none' (also published as `tools` in routes()). */
    toolsMode(routeArg) {
      return routes.get(routeArg?.id)?.tools ?? 'none';
    },
    acceptedList: () => list.signed(),
    acceptedListVersion: () => list.version(),
    tcbPolicyVersion: () => list.tcbPolicy()?.version ?? null,
    reportProof,
    async usageRecord({ route_id, provider_request_id = null, provider_key_id = null, forwarded_at = null } = {}) {
      const r = routes.get(route_id);
      const mod = r && modules[r.provider];
      if (!mod?.usageRecord) return 'unsupported';
      try {
        return await mod.usageRecord({ route: r, provider_request_id, provider_key_id, forwarded_at, billing: billing[r.provider] ?? null, alert, keys: keyPools.get(r.provider) });
      } catch {
        return null;
      }
    },
    routeParams(route_id) {
      const r = routes.get(route_id);
      if (!r) return null;
      if (Number.isSafeInteger(r.max_tps) && r.max_tps > 0 && Number.isSafeInteger(r.abort_delay_ms) && r.abort_delay_ms >= 0) return { max_tps: r.max_tps, abort_delay_ms: r.abort_delay_ms, source: 'route_config' };
      const m = MEASURED_ROUTE_PARAMS[r.id];
      if (r.abort_bills_all) return { abort_bills_all: true }; // it writes to its end: no speed says how much
      return m ? { max_tps: m.max_tps, abort_delay_ms: m.abort_delay_ms, source: m.source } : null;
    },
    /** Whether chat calls opts.onSend() itself, directly before the first byte leaves (else the caller marks before chat). */
    marksSend: (routeArg) => modules[routes.get(routeArg?.id)?.provider]?.marksSend === true,
    keyIdFor(routeArg, accountId) {
      const r = routes.get(routeArg?.id);
      return r ? keyPools.get(r.provider).keyIdFor(accountId) : null;
    },
    loadAcceptedList: (doc) => {
      const r = list.load(doc);
      // A new list makes every cached entry stale (validEntries): re-check the routes that are up at once, in the
      // background, so a route whose measurement left the list is quarantined before a request picks it (drill).
      if (r?.ok && !r.unchanged) for (const id of routes.keys()) recheckNow(id); // the same list again: nothing to do
      return r;
    },
    /** The operator switched NEAR's build rule on or off. Off: what it let in is dropped, and those routes are checked again at once. On: the
     *  quarantined ones are. A check that runs now is judged by the switch as it stands at its end (accepted-list.js admits). */
    buildRuleSwitched() {
      const on = buildRule();
      if (!on) for (const [k, x] of ruleAdmitted) if (x.kind.startsWith('near-')) ruleAdmitted.delete(k);
      buildRefused.clear();
      for (const { id, provider } of routes.values()) {
        if (provider !== 'near') continue;
        const s = state.get(id);
        if (on && s.status === 'quarantined') Object.assign(s, { status: 'up', until: 0 });
        else if (on || ![...(cache.get(id)?.values() ?? [])].some((e) => e.by_build_rule)) continue;
        if (!on) dropRoute(id, 'build_rule_off');
        recheckNow(id);
      }
    },
    /** The entries of the signed list in force (near-builds.js: which configurations it names). */
    // R-U7: the receiver has no anchored writer yet. Run the real provider
    // check without adding to cache or making a handle available for a send.
    async phalaPreflight(id, preview) {
      const route=routes.get(id);
      if (!phalaRule || route?.provider!=='phala') return null;
      const body=list.current()?.body;
      if (!body || statusOf(id)!=='up') return false;
      const result=await modules.phala.check(route,{now,tcbPolicy:list.tcbPolicy()});
      for (const m of result?.machines ?? []) {
        if (m?.error || m?.pending) continue;
        try {
          if (!list.accepts('phala', PHALA_COMPOSE, m.facts?.measurements?.[PHALA_COMPOSE]))
            await phalaRule.prepare(m,body);
          const ev=evaluateMachine('phala',m.facts,{acceptedList:list,now:now()});
          if (body.version!==list.version()) return false;
          if (!ev.admitted_by_rule.includes(PHALA_COMPOSE) ||
            phalaRule.preview(m.facts.releases[PHALA_COMPOSE],body,preview)) return true;
        } catch { /* a bad machine does not hide a good one */ }
      }
      return false;
    },
    phalaChanged() {
      for (const r of routes.values()) if (r.provider === 'phala') {
        const s = state.get(r.id);
        if (validEntries(r).length) continue;
        if (s.status === 'quarantined') Object.assign(s,{status:'up',until:0});
        recheckNow(r.id);
      }
    },
    acceptedEntries: () => list.current()?.body.entries ?? [],
    clearReview(route_id) {
      const s = state.get(route_id);
      if (!s) {
        // a persisted review of a route no longer configured: IDYL may still clear it (it would return with the route)
        if (!persisted.reviews.includes(route_id)) return false;
        const w0 = persistReviews(persisted.reviews.filter((x) => x !== route_id));
        if (w0 !== true) persisted.reviews = w0.prev; // not cleared: never written later behind the operator's back
        return w0 === true;
      }
      if (s.status !== 'review') return false;
      const w = persistReviews(persisted.reviews.filter((x) => x !== route_id));
      if (w !== true) {
        persisted.reviews = w.prev; // never lifted in memory only: the review would come back after a restart
        return false;
      }
      Object.assign(s, { status: 'up', until: 0, missing: [] }); // an E5 cool-down still running stays (slow-routes.js)
      return true;
    },
    /** E6 operator op (the gateway's admin): ban a key by its id (from describe().key_pools[].key_ids). Persisted, alerted. */
    banKey(provider, keyId) {
      if (!PROVIDERS.includes(provider) || typeof keyId !== 'string' || !/^[0-9a-f]{16}$/.test(keyId)) return { ok: false, reason: 'bad_request' };
      const pool = keyPools.get(provider);
      if (!pool.layout().order.includes(keyId)) return { ok: false, reason: 'unknown_key' };
      if (pool.isBanned(keyId)) {
        // already banned: make sure it is durable (a first write may have failed)
        let ok = true;
        try {
          saveState(persisted);
        } catch {
          ok = false;
        }
        return { ok: true, already: true, moved: 0, unassigned: 0, persisted: ok };
      }
      return { ok: true, ...pool.ban(keyId) };
    },
    /**
     * E5: the gateway reports an R-B3 first-token timeout. Pass the signal given to chat (that request: its source, and
     * whether it was the route's probe), before or after aborting it; or, for no such request, an opaque per-account
     * tag as `source` (never an account id; never for a request that had a signal, or that account would count as two
     * sources). → { counted, down }
     */
    reportFirstTokenTimeout(routeArg, { signal, source } = {}) {
      const id = routeArg?.id;
      if (!routes.has(id)) return { counted: false, down: false };
      const rec = signal && typeof signal === 'object' ? liveReqs.get(signal) : undefined;
      if (rec && rec.claim.id === id) {
        if (rec.reported || rec.answered) return { counted: false, down: false }; // once per request; a first token came
        rec.reported = true;
        rec.settled = true; // a first token after this is too late to be a verdict
        if (rec.claim.source !== PROBE_SOURCE) rec.own.failed(id, rec.claim.source);
        return (rec.slowly === slowSight ? slowSight : slow).firstTokenTimeout(rec.claim);
      }
      if (rec || typeof source !== 'string' || source.length === 0 || source.length > 256 || source === PROBE_SOURCE) return { counted: false, down: false };
      return slow.firstTokenTimeout({ id, probe: 0, gen: 0, source: 'b:' + source });
    },
    /**
     * For the gateway's probes (chat with { probe: true }): routes to test now → [{ id, mode: 'closed'|'half_open' }] (E5), and
     * { id, mode: 'balance', key_id?, max_tokens }: the try of a provider or key that is out (balance.js; chat with { balance: true, key_id }).
     */
    // a provider without a probe key is never probed (a probe could not run; it must never count against the route)
    probeCandidates() {
      const due = slow.probeCandidates().filter((c) => routes.has(c.id) && statusOf(c.id) === 'up' && probeKeys.has(routes.get(c.id).provider) && !balances.state(routes.get(c.id).provider));
      // out for lack of our balance: one route of the provider per try, the next one each time (one whose own check fails cannot tell)
      const open = (r, p) => r.provider === p && statusOf(r.id, true) === 'up';
      for (const { provider, key, probe_key, route, max_tokens } of balances.due((p) => [...routes.values()].some((r) => open(r, p)))) {
        const mine = [...routes.values()].filter((r) => open(r, provider));
        due.push({ id: mine.find((r) => r.id === route)?.id ?? mine[probeTurn++ % mine.length].id, mode: 'balance', ...(probe_key ? {} : { key_id: key }), max_tokens });
      }
      return due;
    },
    describe() {
      return {
        accepted_list_version: list.version(),
        accepted_list_expires_at: list.expiresAt(),
        routes: [...routes.keys()].map((id) => [id, statusOf(id)]).map(([id, status]) => ({ id, status, entries: cache.get(id)?.size ?? 0, ...(lastFailure.has(id) ? { last_failure: { ...lastFailure.get(id) } } : {}), ...(lastRefusal.has(id) ? { last_refusal: { ...lastRefusal.get(id) } } : {}), ...(lastDown.has(id) ? { last_down: { ...lastDown.get(id) } } : {}), ...(status !== 'up' ? { down_cause: downCause(id) } : {}), ...(state.get(id).check ? { failing_since: state.get(id).check.since } : {}), ...(buildRefused.has(id) ? { build_refused: { ...buildRefused.get(id) } } : {}) })),
        unknown_route: { ...unknownRoute }, // verify() for a route id not configured here (answered [])
        probe_keys_missing: PROVIDERS.filter((p) => [...routes.values()].some((r) => r.provider === p) && !probeKeys.has(p)), // E5 probes skip these
        quarantined_machines: quarantine.size,
        admitted_by_rule: [...ruleAdmitted.values()].map((x) => ({ ...x })), // R-P3: accepted by a release rule or the build rule, not listed
        slow_routes: slow.describe(),
        ...(slowSight.describe().length > 0 ? { sight_paused: slowSight.describe() } : {}),
        no_balance: balances.describe(),
        // R-P7: what each provider last said about each key (B sets its per-account limits below these), and back-offs
        key_pools: PROVIDERS.map((p) => {
          const d = keyPools.get(p).describe();
          return { ...d, key_ids: (d.key_ids ?? []).map((k) => ({ ...k, limits: keyLimits.describe(p, k.id) })) };
        }),
        probe_keys: [...probeKeys].map(([p, k]) => ({ provider: p, limits: keyLimits.describe(p, k.id) })),
      };
    },
  };
}
