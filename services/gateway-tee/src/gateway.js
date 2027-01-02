// The request pipeline: section 4 of the system logic, gateway side.
//
// createGateway() wires the pieces; handleSealed() takes one sealed request through the state machine and
// writes sealed answer frames (idyl-protocol v0 frame grammar) to a sink. It owns:
// section 4 incl. Draining; G3, G5, G7; R-C1, R-C2, R-C4; R-G8, R-G10; R-P7; R-B3; R-B7; R-K2 (server half); I1, I3;
// section 10 counters. It consumes, never re-implements: the ledger (G1, G2, G6, R-B1
// max_cost, R-B2 charge, I14, R-G3 anchoring), the provider modules (G4, R-P1..R-P3, R-K1 proof values and route
// review) and the protocol package.
//
// Content rule (G5, I1): prompt, answer and upstream error text live only in local variables of one call and in
// sealed frames. Nothing here passes them to the logger, the counters, an Error message or the ledger.

import { ERR, P, openEnvelope, plainError, signEvidence, settlementFields } from './protocol.js';
import { RequestFsm, S } from './state.js';
import { pickRoute, publicCatalog, publicStatusOf, usesNativeTools, shownPrice, largestSide, priceOf, dearer, rateLimitedOnly, publicRouteId } from './routing.js';
import { audioLength } from './audio-length.js';
import { createCounters, createLogger, chatRefusal, OWN_REFUSALS, PICTURE_OPEN_FAILURES } from './observe.js';
import {
  REPLAY_WINDOW_MS,
  FIRST_TOKEN_TIMEOUT_MS,
  TOTAL_TIMEOUT_MS,
  SILENCE_TIMEOUT_MS,
  ALIVE_INTERVAL_MS,
  DRAIN_MAX_MS,
  ABORT_READ_MAX_MS,
  PROVIDER_CALL_MAX_MS,
  DICTATION_FIRST_MS,
  DICTATION_TOTAL_MS,
  RENEWAL_WAIT_MS,
  JOURNAL_INTERVAL_MS,
  FRAME_BATCH_MS,
  ACCOUNT_REQUESTS_PER_MINUTE,
  ACCOUNT_CONCURRENT_REQUESTS,
  ANSWERS_SHARING_A_BALANCE,
  DICTATION_LENGTH_MAX_S,
  REPLAY_CACHE_MAX,
  REPLAY_CACHE_MAX_BYTES,
  ACCOUNT_OPS_PER_MINUTE,
  STUDIO_ASKS_PER_MINUTE,
  STUDIO_PARTS_PER_MINUTE,
  API_KEYS_REQUESTS_PER_MINUTE,
  API_KEYS_CONCURRENT_REQUESTS,
  PLAIN_TOTAL_TIMEOUT_MS,
  OPS_SEEN_MAX,
  OPS_SEEN_PER_ACCOUNT,
  EVIDENCE_STORE_MAX_BYTES,
  DRAIN_PAUSE_MS,
  DOOR_CUT_MS,
  DOOR_OPENS_MS,
  SWITCH_WAIT_MS,
  FREE_LEFT_WAIT_MS,
  PICTURE_WAIT_MS,
  PICTURE_AGAIN_MS,
  CAPTCHA_WAIT_MS,
  OPEN_ADDED_INPUT,
  PROVIDER_EVIDENCE_MAX_B64,
  EVIDENCE_GETS_PER_MINUTE,
  ACCOUNT_READS_PER_MINUTE,
  TOPUP_OPS_PER_MINUTE,
  LOGIN_SEEN_MAX,
  OWN_REFUSALS_MAX,
  OWN_REFUSALS_PER_ACCOUNT,
} from './constants.js';
import { createLogin } from './login.js';
import { COVERS_SINCE, FREE_REMAINING, trialOffering, trialCovers, pieceCost, captchaCostId, firstChatText, firstChatFloor } from './first-chat.js';
import { wantedLength, fitWindow } from './answer-length.js';
import { SESSION_TTL_MS, API_KEYS_ACTIVE_MAX } from '../../ledger/src/constants.js';
import { RateLimiter } from './ratelimit.js';
import { createHash } from 'node:crypto';
import { createGatewayProbe } from './gateway-probe.js';
import { createRouteChoice } from './route-choice.js';
import { createRouteSpeed, sampleTokens } from './route-speed.js';
import { createFastCheck } from './fast.js';
import { blameOf, recordingOf } from './dictation.js';
import { acceptedOf } from './terms.js';
import { pictureIn } from './open.js';
import { createErrorCounts } from './error-counts.js';

const PROOFS = new Set(['valid', 'invalid', 'missing', 'channel_only']); // values a complete answer may carry (R-K1)
const sha256hex = (b) => createHash('sha256').update(b).digest('hex');

/** provider-tee's provider evidence as the bytes the evidence frame carries (base64), or null. */
function providerEvidenceB64(e) {
  if (e == null) return null;
  if (Buffer.isBuffer(e) || e instanceof Uint8Array) return Buffer.from(e).toString('base64');
  return Buffer.from(typeof e === 'string' ? e : JSON.stringify(e)).toString('base64');
}

/**
 * Upstream request fields the gateway forwards from payload.params; everything else is stripped (R-G10).
 * reasoning_effort: routes that take it (provider-tee) refuse a bad value before any provider call, charge 0; a route
 * that does not take it drops it silently. The catalog's `reasoning_effort` is true when one route of the offering
 * takes it; a request that sets it prefers such a route within the same grade (routing.js pickRoute `effort`), so the
 * effort is dropped only when no route that takes it passes G3 and the request's other filters (native tools, E5's
 * probe avoidance). A level the route's model does not have is read as the nearest one (idyl-protocol nearestEffort).
 */
const FORWARD_PARAMS = Object.freeze(['reasoning_effort', 'temperature', 'top_p', 'stop', 'tools', 'tool_choice', 'parallel_tool_calls', 'response_format', 'seed', 'presence_penalty', 'frequency_penalty']);

/** Errors from the provider module carry one of these codes (interface with provider-tee); anything else = 'error'. */
const PROVIDER_CODES = new Set(['rejected', 'rate_limited', 'error', 'unavailable']);

/** LedgerError codes → what the gateway does before admission. */
const PRE_LEDGER = Object.freeze({
  unauthenticated: ERR.AUTH,
  revoked: ERR.AUTH,
  suspended: ERR.SUSPENDED,
  unknown_task: ERR.UNKNOWN_TASK, // v0.5 code; bad_request for an older client (refuseEarly)
  unknown_offering: ERR.BAD_REQUEST,
  bad_request: ERR.BAD_REQUEST,
  request_id_conflict: ERR.BAD_REQUEST, // another account's request_id: never revealed, never reserved (I14)
  anchor_unavailable: ERR.ANCHOR, // R-G3.5: admits nothing new
  no_service: ERR.ANCHOR,
  fenced: ERR.ANCHOR, // R-G9: this VM lost the writer epoch; it stops admitting
  halted: ERR.ANCHOR,
  draining: ERR.ANCHOR, // the ledger drains with the gateway; "retry later" (the plain 503 is sent before this)
  handed_over: ERR.ANCHOR, // R-U8: the last version is written; the apps ask again by themselves and reach the next machine
  rate_limited: ERR.RATE_LIMITED,
  cap_below_used: ERR.CAP_BELOW_USED, // task.update below what is spent and held
  unknown_key: ERR.UNKNOWN_KEY,
  key_limit: ERR.KEY_LIMIT,
  topup_address_limit: ERR.TOPUP_ADDRESS_LIMIT, // no new deposit address today for this account or network
  terms_required: ERR.TERMS_REQUIRED,
  topup_unavailable: ERR.TOPUP_UNAVAILABLE, // crypto top-ups off, or the payment service cannot be used now
  task_closed: ERR.TASK_CLOSED, // 2026-12-15: pre-admission like an unknown task (no reservation, no record)
});

/** Billed usage for a refusal after forwarding: what the provider reported, else nothing billed (the ledger, R-B0). */
const NOTHING_BILLED = Object.freeze({ input_tokens: 0, output_tokens: 0 });
/**
 * U1 (threat model): a provider's usage is used only when both counts are safe non-negative
 * integers; anything else is treated as absent (our own count then applies, R-B2), so the ledger never refuses the end
 * and the reservation always reaches a settlement (R-B7, section 4). Only the two counts pass on, and the cached part
 * of the input when it is one (1 to input_tokens); a bad cached count is dropped, not the usage.
 */
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
export const safeUsage = (u) => (u && typeof u === 'object' && isCount(u.input_tokens) && isCount(u.output_tokens) ? { input_tokens: u.input_tokens, output_tokens: u.output_tokens, ...(isCount(u.cached_input_tokens) && u.cached_input_tokens > 0 && u.cached_input_tokens <= u.input_tokens ? { cached_input_tokens: u.cached_input_tokens } : {}) } : null);
/** LedgerError codes after admission (refused at reserve: error + settlement, charge 0). */
const POST_LEDGER = Object.freeze({ no_funds: ERR.NO_FUNDS, cap_reached: ERR.AGENT_CAP, key_limit_reached: ERR.KEY_LIMIT_REACHED });
/** A recorded refusal's reason (the ledger's lookup) → the error code its replay shows: the ledger's codes mapped, the gateway's own as given. */
const ERR_VALUES = new Set(Object.values(ERR));
// Codes that tell the client to resend the same request later (idyl-protocol's errors.js retry 'later') are never
// replayed: the recorded refusal is final, so a resend would get the same answer for ever. They show as internal (retry
// new_id).
const NOT_REPLAYED = new Set([ERR.ANCHOR, ERR.DRAINING, ERR.IN_PROGRESS]);
const replayCode = (reason) => POST_LEDGER[reason] ?? (ERR_VALUES.has(reason) && !NOT_REPLAYED.has(reason) ? reason : null);

class Timeout extends Error {}
/** Run a provider call with a time limit and an abort signal; throws Timeout or the signal's reason. */
function bounded(promiseFn, ms, signal) {
  return new Promise((resolve, reject) => {
    const done = (fn) => (v) => {
      clearTimeout(t);
      signal?.removeEventListener('abort', onAbort);
      fn(v);
    };
    const onAbort = done(() => reject(new Timeout()));
    const t = setTimeout(onAbort, ms);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(promiseFn).then(done(resolve), done(reject)); // a call that never settles is left behind
  });
}

/**
 * @param {object} o
 * @param {object} o.keys        createBootKeys() result (R-G2)
 * @param {string} o.release     the running release hash, hex32 (P.releaseHash of this release's entry) (G7)
 * @param {Map}    o.catalog     loadCatalog() result (R-C1)
 * @param {object} o.ledger      the ledger's in-process API (or test/mocks/mock-ledger.js)
 * @param {object} o.providers   the provider module's API (or test/mocks/mock-provider.js)
 * @param {Function} [o.now]
 * @param {Function} [o.logWrite] log sink (G5 tests capture it)
 * @param {object} [o.timing]    overrides of the timeouts, tests only
 * @param {Function} [o.onEnd]   (request_id, state, path, sink) after each request ends; tests only, content-free
 * @param {object} [o.mailer]    delivers login.email.start codes (login.js); none → email login answers internal
 * @param {object} [o.google]    google.js verifier (protocol v0.9 login.google.*); none → Google sign-in is off
 * @param {object} [o.replayStore] replay-store.js on the encrypted volume: recorded outcomes of chats (R-G8, R-B7)
 * @param {object} [o.ownStore]  a second replay-store.js (own dir and budget): the gateway's own refusals, so a
 *                               refusal flood never evicts chat records
 * @param {object} [o.pictures]  pictures.js: protocol v0.21 op image; none → unknown_op
 * @param {object} [o.picturesOpen]  pictures-open.js: the same op for an offering of the open way (v0.37); none → there is no such offering
 * @param {object} [o.dictation]  dictation.js: protocol v0.22 op transcribe; none → unknown_op
 * @param {object} [o.reader]   reader.js: protocol v0.36 op page.read; none → unknown_op
 * @param {object} [o.studio]   studio.js: the ops studio.* of protocol v0.38; none → unknown_op, and no toggle in the apps
 * @param {string|null} [o.openConsentVersion] R-O4: the warning in force (open.js); null → no open offering can be used
 * @param {string|null} [o.openConsentOldest] a yes to a warning before this one counts no more; null → every yes counts
 * @param {object} [o.topup]     topup/topup.js: crypto top-ups (protocol v0.12); none → topup.networks says enabled false
 */
export function createGateway({ keys, release, catalog, trialCosts = null, trialsPerDay = Infinity, knownRoutes = null, ledger, providers, now = Date.now, logWrite, timing = {}, onEnd = () => {}, counters: given, mailer = null, google = null, webSigninDomain = null, replayStore = null, ownStore = null, routeSpeed = createRouteSpeed({ now }), probeProviders = null, topup = null, pictures = null, picturesOpen = null, dictation = null, captcha = null, search = null, reader = null, studio = null, routePreference = 'grade_first', releasedSpeeds = new Map(), apiUrl = () => null, termsVersion = null, openConsentVersion = null, openConsentOldest = null }) {
  const t = {
    firstToken: FIRST_TOKEN_TIMEOUT_MS,
    total: TOTAL_TIMEOUT_MS, // pictures only
    silence: SILENCE_TIMEOUT_MS,
    alive: ALIVE_INTERVAL_MS,
    drainMax: DRAIN_MAX_MS,
    abortRead: ABORT_READ_MAX_MS,
    plainTotal: PLAIN_TOTAL_TIMEOUT_MS,
    providerCall: PROVIDER_CALL_MAX_MS,
    dictationFirst: DICTATION_FIRST_MS,
    dictationTotal: DICTATION_TOTAL_MS,
    journal: JOURNAL_INTERVAL_MS,
    batch: FRAME_BATCH_MS,
    drainPause: DRAIN_PAUSE_MS,
    doorCut: DOOR_CUT_MS,
    studioAsks: STUDIO_ASKS_PER_MINUTE,
    doorOpens: DOOR_OPENS_MS,
    switchWait: SWITCH_WAIT_MS,
    freeLeft: FREE_LEFT_WAIT_MS,
    pictureWait: PICTURE_WAIT_MS,
    pictureAgain: PICTURE_AGAIN_MS,
    captchaWait: CAPTCHA_WAIT_MS,
    opsSeenMax: OPS_SEEN_MAX,
    loginSeenMax: LOGIN_SEEN_MAX,
    ownRefusalsMax: OWN_REFUSALS_MAX,
    ownRefusalsPerAccount: OWN_REFUSALS_PER_ACCOUNT,
    requestsPerMinute: ACCOUNT_REQUESTS_PER_MINUTE,
    keysRequestsPerMinute: API_KEYS_REQUESTS_PER_MINUTE,
    replayCacheMax: REPLAY_CACHE_MAX,
    ...timing,
  };
  const counters = given ?? createCounters();
  const log = createLogger(logWrite, { offerings: [...catalog.keys()] });
  const errorCounts = createErrorCounts({ ledger, offers: (id) => catalog.has(id), now }); // R-E3
  const limiter = RateLimiter.perMinute(t.requestsPerMinute, undefined, { now });
  const opsLimiter = RateLimiter.perMinute(ACCOUNT_OPS_PER_MINUTE, undefined, { now });
  const concurrent = new Map(); // account id → in-flight count (R-P7)
  // R-P7: what an account's API keys may take together of those two (constants.js), and their own share of the rest
  const keysLimiter = RateLimiter.perMinute(t.keysRequestsPerMinute, undefined, { now });
  const keysConcurrent = new Map();
  const studioAsks = RateLimiter.perMinute(t.studioAsks, undefined, { now });
  const studioFiles = RateLimiter.perMinute(STUDIO_PARTS_PER_MINUTE, undefined, { now });
  const shareOf = (account) => (account.via === 'api_key' ? `${account.id}/keys` : account.id);
  const count = (map, id, by) => {
    const n = (map.get(id) || 0) + by;
    if (n > 0) map.set(id, n);
    else map.delete(id);
  };
  const inflight = new Set(); // admitted-or-about-to-be requests (Draining waits for these)
  // R-G8 replays and the result op: for each ended request, its refusal code or its signed evidence frame. Content-
  // free (codes, hashes, ids). Also kept on the encrypted volume (replay-store.js) when main.js gives a replayStore,
  // so a resend after a restart gets the original boot's evidence bundle (the client checks it against that boot).
  // Bounded by count and by bytes (an evidence frame carries the provider's evidence, capped in buildEvidence).
  const recorded = new Map();
  let recordedBytes = 0;
  // G7 / R-G8 for ops the ledger does not record (task.*, account, result): request_ids seen in the replay window,
  // memory only (an envelope from an earlier boot cannot be opened). id → { account, at, frames | null (running) }.
  const opsSeen = new Map();
  let opsClock = -Infinity;
  const opsPerAccount = new Map(); // account → entries in opsSeen (R-P7: one account cannot fill the table)
  // account → highest issued_at refused without being recorded. A client clock up to +5 min ahead can hold its own
  // account's later ops for at most that long (G7's window); pruned once it can no longer block anything.
  const opsWatermark = new Map();
  // health: how answers that had begun ended, per offering (its public id), counted since the start. Content-free: names and numbers.
  const answerEnds = new Map();
  const countEnd = (id, how) => {
    const n = answerEnds.get(id) ?? {};
    n[how] = (n[how] ?? 0) + 1;
    answerEnds.set(id, n);
  };
  const cutters = new Map(); // abort(reason) of each running answer (Draining bound) → may the closed door cut it: () => boolean
  // alert is defined below; the all-addresses day cap is the one email cap worth a look
  let newAccountsFullAt = -Infinity; // said once an hour
  const login = createLogin({ ledger, trial: trialCosts != null, trialsPerDay, mailer, google, now, webSigninDomain, termsVersion, timing: { mailer: timing.mailer }, onMailCap: () => alert('mail_day_cap'), onNewAccountsFull: () => { if (now() - newAccountsFullAt >= 3_600_000) { newAccountsFullAt = now(); alert('new_accounts_full'); } } }); // once per 24 h at most (login.js)
  // G7 / R-G8 for login.* (anonymous): request_id → { at, frames | null (running) } for the replay window, so a
  // resend gets the recorded answer (sealed to the sender's answer key) instead of a second run.
  const loginSeen = new Map();
  // Refusals B ends itself before any reservation (own R-P7 limit): not in the ledger, so kept here for R-G8/R-B7, and
  // on the encrypted volume in their own store (ownStore: records { own: { a, at, code, s } }, loaded at boot), so a
  // resend or `result` after a restart still gets the recorded refusal and settlement. request_id → { account (ownKey of
  // the account id), at, code, settlement }; its own bounds (keepOwnRefusal), apart from `recorded`.
  const ownRefusals = new Map();
  const ownPerAccount = new Map();
  // account (ownKey) → highest issued_at of an own refusal that could not be kept (share or cap full): no chat of that
  // account issued at or before it is admitted, so a replay of the refused envelope never runs (pruned after G7's window).
  // Memory only, on purpose: the boot keys (createBootKeys, R-G2) are new at every boot, so an envelope of an
  // earlier boot cannot be opened at all (plain `reverify`) and nobody can replay one across a restart; only this boot's
  // envelopes need the watermark. Pruned by a timer, not on the request path.
  const ownWatermark = new Map();
  const OWN_WATERMARK_PRUNE_MS = 30_000;
  const watermarkPruner = setInterval(() => {
    const t1 = Math.max(opsClock, now());
    for (const [a, w] of ownWatermark) if (w < t1 - REPLAY_WINDOW_MS) ownWatermark.delete(a);
  }, OWN_WATERMARK_PRUNE_MS);
  watermarkPruner.unref?.();
  const chatInFlight = new Map(); // request_id → account, chats between lookup and their end (R-G8 "in progress")
  const freeLeft = new Map(); // request_id → account: free calls whose person has left, still running to their end (R-FC4)
  let draining = false;
  let fenced = false;
  let doorClosed = false; // by the operator, before an update; opens by itself
  let doorTimers = [];
  let answers = 0; // chats, pictures and dictations among `inflight`: what a person would lose
  // R-U8 (1), (7): the hand-over to the next machine. New requests wait here, unopened, until it is known who goes on.
  let waiting = null; // { promise, resolve(gone) } while it is not decided
  const pagesRead = new Map(); // R-WL5: request id of a page read → { account, at, running }
  let elsewhere = false; // another machine serves: everything new is sent there
  const atWork = new Set(); // the requests that are being worked on
  const shut = () => draining || fenced || doorClosed || waiting !== null || elsewhere;
  const alert = (what) => {
    counters.inc('alert', what);
    log('alert', { alert: what });
  };
  studio?.listen({ alert });
  // E5 has one owner, the provider module (2026-12-15): it keeps the slow-route state, takes the half-open probe slot
  // in chat and shows a tripped route as down in routes(); the gateway reports each R-B3 first-token timeout by the
  // chat's signal. Gateway probes on the probe key (gateway-probe.js): no ledger, no account; main.js ticks them,
  // drain stops them
  // providers with a probe key (main.js: env; else provider-tee's describe().probe_keys); only their
  // half-open routes are avoided by user traffic, since only they are probed by the gateway
  const probeKeyProviders = (() => {
    if (probeProviders) return new Set(probeProviders);
    try {
      return new Set((providers.describe?.()?.probe_keys ?? []).map((k) => k?.provider).filter((p) => typeof p === 'string'));
    } catch {
      return new Set();
    }
  })();
  const gwProbe = createGatewayProbe({ providers, counters, now, firstTokenMs: t.firstToken, providerCallMs: t.providerCall, abortReadMs: t.abortRead });
  // R-C2: the preference of the measured config, and which routes are settled after an outage (route-choice.js)
  const fast = createFastCheck({ catalog, measured: (id) => routeSpeed.p50(id), idleMs: (id) => routeSpeed.idleMs?.(id) ?? 0, forget: (id) => routeSpeed.forget?.(id), released: releasedSpeeds, now });
  const choice = createRouteChoice({ catalog, providers, preference: routePreference, avoidProbe: probeKeyProviders, now, fast, sightOff: (route, account) => !ledger.sightOff || !!ledger.sightOff({ route_id: route.id, account_id: account?.id ?? null }), bounded: (fn) => bounded(fn, t.providerCall) });
  // R-G6: when an answer last used a provider machine accepted in its TCB grace (OutOfDate after an Intel TCB recovery)
  let tcbGraceAt = null;
  let tcbGraceUntil = null; // the earliest grace end provider-tee reported for a machine an answer used (provider-tee: tcb_grace_until)
  // R-C1: offerings with a route sold below its cost, which is therefore never used (routing.js)
  for (let i = 0; i < (catalog.belowCost?.length ?? 0); i++) alert('offering_price_below_cost');
  for (let i = 0; i < (catalog.cachedBelowCost?.length ?? 0); i++) alert('cached_price_below_cost');

  // One copy of each provider evidence (per enclave check), shared by the requests that cite it.
  const evidenceStore = new Map(); // provider_attestation_hash → base64, own byte budget
  let evidenceBytes = 0;
  const decodedEvidence = new Map(); // provider_attestation_hash → raw bytes, for evidence.get parts
  const DECODED_EVIDENCE_KEPT = 8;
  const evidenceLimiter = RateLimiter.perMinute(EVIDENCE_GETS_PER_MINUTE, undefined, { now }); // per account
  const taskGetLimiter = RateLimiter.perMinute(ACCOUNT_OPS_PER_MINUTE, undefined, { now }); // per account (task.get)
  const accountReadLimiter = RateLimiter.perMinute(ACCOUNT_READS_PER_MINUTE, undefined, { now }); // per account (v0.11 reads)
  const topupLimiter = RateLimiter.perMinute(TOPUP_OPS_PER_MINUTE, undefined, { now }); // per account (v0.12 topup.*)
  const durably = (what, fn) => {
    try {
      fn();
    } catch {
      // the answer still goes out; only a replay after a restart loses it (an own refusal stays in memory: counted apart)
      const name = what === 'own' ? 'own_refusal_store_failed' : 'replay_store_failed';
      counters.inc('alert', name);
      log('alert', { alert: name });
    }
  };
  /** Provider evidence by hash: memory, else the volume (an answer of an earlier boot), else undefined. */
  const evidenceOf = (h) => {
    let b64 = evidenceStore.get(h);
    if (b64 === undefined && replayStore) {
      b64 = replayStore.getEvidence(h);
      if (b64 !== undefined) storeEvidence(h, b64, false);
    }
    return b64;
  };
  const storeEvidence = (h, b64, persist = true) => {
    if (persist && replayStore) durably('evidence', () => replayStore.putEvidence(h, b64));
    if (evidenceStore.has(h)) evidenceStore.delete(h);
    else evidenceBytes += b64.length;
    evidenceStore.set(h, b64); // most recently used last
    while (evidenceStore.size > 1 && evidenceBytes > EVIDENCE_STORE_MAX_BYTES) {
      const [k, old] = evidenceStore.entries().next().value;
      evidenceStore.delete(k);
      decodedEvidence.delete(k);
      evidenceBytes -= old.length;
    }
  };
  // large: provider evidence too big for the evidence frame (sent with provider_evidence null); kept here and served
  // in parts by op evidence.get (protocol v0.2), never put back into a replayed frame.
  const remember = (requestId, v0, large = null, persist = true) => {
    let v = v0;
    if (v0.evidence?.provider_evidence) {
      const h = v0.evidence.bundle.body.provider_attestation_hash;
      storeEvidence(h, v0.evidence.provider_evidence);
      v = { ...v0, evidence: { ...v0.evidence, provider_evidence: null }, evidenceRef: h };
    } else if (large && v0.evidence) {
      const h = v0.evidence.bundle.body.provider_attestation_hash;
      storeEvidence(h, large);
      v = { ...v0, evidenceRef: h, evidenceParted: true };
    }
    if (persist && replayStore) durably('record', () => replayStore.append(requestId, v));
    keep(requestId, v);
  };
  const keep = (requestId, v) => {
    const size = v.evidence ? JSON.stringify(v.evidence).length : 64;
    const prev = recorded.get(requestId);
    if (prev) {
      recorded.delete(requestId);
      recordedBytes -= prev.size;
    }
    recorded.set(requestId, { ...v, size });
    recordedBytes += size;
    while (recorded.size > 0 && (recorded.size > t.replayCacheMax || recordedBytes > REPLAY_CACHE_MAX_BYTES)) {
      const [k, old] = recorded.entries().next().value;
      recorded.delete(k);
      recordedBytes -= old.size;
    }
  };

  // Records of earlier boots (oldest first), back into the bounded map; their evidence is read from the volume on use.
  // Own refusals go back to their own table (pruned by age at the next refusal or check).
  if (replayStore) {
    try {
      for (const [id, v] of replayStore.load()) keep(id, v);
    } catch {
      counters.inc('alert', 'replay_store_failed');
    }
  }
  // Own refusals of earlier boots, from their own store (pruned by age at the next refusal).
  if (ownStore) {
    try {
      for (const [id, v] of ownStore.load()) if (v.own) loadOwnRefusal(id, v.own);
    } catch {
      counters.inc('alert', 'replay_store_failed');
    }
  }

  /** R-O4: whether an account's yes stands, by the version of the warning it was to (null: no yes). Asked once: a later text does not ask again. */
  const saidYes = (version) => openConsentVersion !== null && !!version && (openConsentOldest === null || version >= openConsentOldest);

  // ------------------------------------------------------------------------------------------------------
  // One request

  async function handleSealed(bytes, sink) {
    if (waiting && (await atDoor()) === 'late') return sink.plain(plainError(ERR.DRAINING));
    if (elsewhere) return sink.plain(plainError(ERR.REVERIFY)); // the app checks the gateway again, finds the next machine and sends the same request
    const fsm = new RequestFsm();
    const opened = openEnvelope(keys, bytes);
    if (opened.plain) {
      // Cannot seal an answer without the envelope's keys: a plain, content-free error (R-G2 "re-verify").
      fsm.to(S.Refused);
      counters.inc('refused', opened.plain);
      if (opened.plain === ERR.REVERIFY) counters.inc('replays_refused', opened.plain);
      counters.inc('ended', S.Refused);
      // R-E3; not REVERIFY: after every restart an app checks the gateway again and sends the same request, and nobody notices
      if (opened.plain !== ERR.REVERIFY) errorCounts.saw({ kind: opened.plain, op: 'none', where: sink.where });
      onEnd(null, fsm.state, fsm.path, sink);
      return sink.plain(plainError(opened.plain));
    }
    const ctx = {
      fsm,
      out: frameWriter(opened.writer, sink, t.batch, opened.nonce),
      sink,
      request: opened.request,
      requestHash: opened.requestHash,
      requestId: opened.request?.request_id ?? null,
      reserved: false, // the ledger holds a reservation for this request
      forwarded: false, // markForwarded done
      ledgerEnded: false, // settle/refuse recorded
      counted: { input_tokens: 0, output_tokens: 0 },
    };
    if (opened.refuse) {
      refuseEarly(ctx, opened.refuse);
      return onEnd(ctx.requestId, fsm.state, fsm.path, sink);
    }
    return runRequest(ctx);
  }

  /**
   * One chat of the OpenAI-compatible API (plain-api.js): the same pipeline, limits, reservation, settlement and records
   * as a sealed chat, with an API key as its credential. The request came over TLS that ends in this enclave, so there is
   * no envelope: request_id and issued_at are made here, and `sink.write` gets the protocol's frames as objects.
   * `whole`: the answer is sent in one piece at its end (not streamed), so it has PLAIN_TOTAL_TIMEOUT_MS.
   * `info` is filled for the caller: { request_id, rate, param, grade }; nothing of it is logged or stored.
   * `idempotencyKey`: the caller's name for this request. A request of the same API key and name that is running or was
   * charged → { running } or { charged } ({ usedUp } after too many free tries) instead of a second one, and nothing is written to `sink`.
   */
  async function handlePlain({ cred, payload, sink, info = {}, idempotencyKey = null, whole = false }) {
    if (cred?.kind !== 'api_key') throw new P.ProtocolError(ERR.AUTH);
    if ((waiting && (await atDoor()) !== 'open') || elsewhere) { // "try again": the caller's next connection is to the next machine
      sink.plain(plainError(ERR.DRAINING));
      return {};
    }
    let request_id = P.newRequestId();
    if (idempotencyKey !== null) {
      const known = await plainId(cred, idempotencyKey);
      if (!known.id) return known;
      request_id = known.id;
    }
    const request = P.checkRequest({ v: 1, cred, request_id, issued_at: now(), release_hash: release, op: 'chat', payload, proto: P.PROTOCOL_MINOR });
    info.request_id = request.request_id;
    await runRequest({
      plain: true,
      whole,
      fsm: new RequestFsm(),
      out: frameWriter({ write: (frame) => frame }, sink, t.batch),
      sink,
      request,
      requestHash: null, // chatSteps: only for a request that is let in
      requestId: request.request_id,
      reserved: false,
      forwarded: false,
      ledgerEnded: false,
      counted: { input_tokens: 0, output_tokens: 0 },
      info,
    });
    return {};
  }

  /**
   * The request_id of an Idempotency-Key: a hash of the API key and the name, so the ledger's rule of one reservation and
   * one charge per request_id (R-G8, I14) covers repeats, also at the same moment and after a restart. A try that cost
   * nothing (refused, or refunded) does not use the name up: the next one gets the next id of the row.
   */
  async function plainId(cred, name) {
    let auth;
    try {
      auth = await ledger.authenticate(cred);
    } catch {
      return { id: P.newRequestId() }; // refused by the pipeline
    }
    const h = createHash('sha256').update('idyl-gw-idempotency\0').update(createHash('sha256').update(cred.value).digest()).update(name).digest();
    for (let i = 0; i < 100; i++) {
      const id = createHash('sha256').update(h).update(String(i)).digest('hex').slice(0, 32);
      if (chatInFlight.has(id)) return { running: { request_id: id } };
      const k = await ledger.lookup(id, auth.account_id);
      if (!k) return { id };
      if (k.status !== 'done') return { running: { request_id: id } };
      if (k.settlement.charge > 0) return { charged: { request_id: id, charge: k.settlement.charge } };
    }
    return { usedUp: { request_id: P.newRequestId() } }; // a hundred free tries: a new name, not an endless search
  }

  /** The models the OpenAI-compatible API lists, for the key's account when one is given (as the catalog op). */
  async function plainCatalog(cred = null) {
    const { account = { blocked_providers: [], prefs: {} } } = await catalogAccount(cred);
    const routes = await routesMap();
    return publicCatalog(catalog, routes, { proto: P.PROTOCOL_MINOR, speedOf: fast.speedOf, choice, account });
  }

  // The public status page's answer: which models can be used now, and why not. For anyone and cacheable, so it says nothing
  // about routes, prices or accounts. Built at most once in STATUS_BUILD_MS, however often it is asked for.
  const STATUS_BUILD_MS = 5_000;
  let statusKept = null;
  async function publicStatus() {
    if (statusKept && now() - statusKept.at < STATUS_BUILD_MS) return statusKept.body;
    const body = { v: 1, at: now(), ...publicStatusOf(publicCatalog(catalog, await bounded(() => routesMap(), t.providerCall), { proto: P.PROTOCOL_MINOR, serveRoutes: false, choice: { ...choice, blocked: choice.blockedForAll } })) };
    statusKept = { at: body.at, body };
    return body;
  }

  /** null when the API key may be used now, else the refusal's code. Checked again in the pipeline (G1). */
  async function plainAuth(cred) {
    if (cred?.kind !== 'api_key') return ERR.AUTH;
    try {
      await ledger.authenticate(cred);
      return null;
    } catch (e) {
      return PRE_LEDGER[e?.code] ?? ERR.AUTH;
    }
  }

  async function runRequest(ctx) {
    const { fsm, sink } = ctx;
    // Draining (section 4): no new chat is admitted; it is answered before it joins the requests the drain
    // waits for, so steady traffic cannot keep a drain from ending. Other ops (result, account...) still answer.
    const answer = P.ANSWER_OPS.includes(ctx.request.op);
    if (shut() && answer) {
      counters.inc('draining_refused');
      met(ctx, ERR.DRAINING);
      fsm.to(S.Refused);
      counters.inc('ended', S.Refused);
      sink.plain(plainError(ERR.DRAINING));
      return onEnd(ctx.requestId, fsm.state, fsm.path, sink);
    }
    const p = handle(ctx).catch((e) => (e?.code === 'handed_over' && ctx.reserved && !ctx.ledgerEnded && !fsm.path.includes(S.Streaming) ? notSent(ctx) : internalEnd(ctx)));
    inflight.add(p);
    atWork.add(ctx);
    if (answer) {
      answers++;
      sink.answers?.(() => ctx.forwarded === true && atWork.has(ctx)); // crowd.js; an answer that has ended is none, also with the next request begun behind it
    }
    try {
      await p;
    } finally {
      inflight.delete(p);
      atWork.delete(ctx);
      if (answer) answers--;
      onEnd(ctx.requestId, fsm.state, fsm.path, sink);
    }
  }

  async function handle(ctx) {
    const { request } = ctx;

    // G7: release hash = running release; issued_at inside the replay window. (Sealed to this boot's key was
    // checked by openEnvelope; request_id shape by the protocol.) request_id known → R-G8, after authentication.
    if (request.release_hash !== release) return refuseEarly(ctx, ERR.OTHER_RELEASE, true);
    if (Math.abs(now() - request.issued_at) > REPLAY_WINDOW_MS) return refuseEarly(ctx, ERR.EXPIRED, true);

    // Compatibility rule (idyl-protocol, v0.4): an op the client's version does not have is unknown to it
    if (!P.opAllowed(request.op, P.requestProto(request))) return refuseEarly(ctx, ERR.UNKNOWN_OP);
    if (request.op === 'catalog') {
      const who = await catalogAccount(request.cred);
      const images = pictures ? await bounded(() => pictures.catalog(who.account), t.providerCall).catch(() => undefined) : undefined; // whatever is wrong with pictures: the models stay
      const openWays = images && picturesOpen ? picturesOpen.catalog() : undefined; // the tool, its tiers and counts are those of `images`
      const speech = dictation ? await bounded(() => dictation.catalog(who.account), t.providerCall).catch(() => undefined) : undefined;
      const puzzles = captcha ? captcha.catalog(who.account) : undefined;
      return opResultFrame(ctx, { offerings: publicCatalog(catalog, await routesMap(P.requestProto(request)), { proto: P.requestProto(request), speedOf: fast.speedOf, choice, ...who }), ...(images ? { images } : {}), ...(openWays ? { images_open: openWays } : {}), ...(speech ? { dictation: speech } : {}), ...(puzzles ? { captcha: puzzles } : {}), ...(search ? { search: search.catalog } : {}), ...(reader ? { pages: true } : {}), ...(request.cred?.kind === 'session' && who.account && studio?.open(who.account.id) ? { studio: true } : {}) });
    }
    if (request.op.startsWith('login.')) return loginOnce(ctx);

    if (request.op === 'session.end') return opEndSession(ctx);

    // G1 (owned by the ledger): account active, key not revoked.
    let auth;
    try {
      auth = await ledger.authenticate(request.cred);
    } catch (e) {
      return refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.AUTH);
    }
    const account = { id: auth.account_id, api_key_id: auth.api_key_id ?? null, via: request.cred?.kind, ...routingOf(auth) };
    ctx.accountId = account.id;

    if (request.op === 'page.read') return opRead(ctx, account);
    if (P.STUDIO_OPS.includes(request.op)) return opStudio(ctx, account);

    // a picture or a recording: { of: its module, run }, only in our own apps, never with an API key
    const piece = { image: picturesOpen?.wayOf(request.payload ?? {}) ? { of: picturesOpen, run: runOpenPicture } : { of: pictures, run: runPicture }, transcribe: { of: dictation, run: runDictation }, captcha: { of: captcha, run: runCaptcha }, search: { of: search, run: runSearch } }[request.op] ?? null;
    if (piece && account.via !== 'session') return refuseEarly(ctx, ERR.SESSION_REQUIRED);
    if (piece && !piece.of) return refuseEarly(ctx, ERR.UNKNOWN_OP);
    if (!piece && request.op !== 'chat') return opOnce(ctx, account);

    // R-G8: request_id already known → the recorded outcome and charge; nothing reserved or forwarded.
    const known = await ledger.lookup(ctx.requestId, account.id);
    if (known) return replayed(ctx, known);
    const own = ownRefusal(ctx.requestId, account.id);
    if (own === 'other') return refuseEarly(ctx, ERR.BAD_REQUEST, true); // another account's id: never revealed
    if (own) return replayed(ctx, own);

    // R-FC4: after a stop the next free message waits for the end of the answer that was stopped. Not in time: the ledger says busy, as ever.
    if (request.payload.trial === true && isLeft(account.id)) await waitFor(ctx, () => !isLeft(account.id), t.freeLeft);

    // Checked again after the awaits above (and once more right before the reservation): a drain that began
    // meanwhile admits nothing new.
    if (shut()) {
      counters.inc('draining_refused');
      return refuseEarly(ctx, ERR.ANCHOR);
    }

    const offering = piece ? piece.of.takes(request.payload) : catalog.get(request.payload.offering);
    if (!offering) return refuseEarly(ctx, ERR.BAD_REQUEST);
    if (request.payload.trial === true) {
      if (ctx.plain || account.via !== 'session') return refuseEarly(ctx, ERR.SESSION_REQUIRED);
      const proto = P.requestProto(request);
      if (proto < 29 || (proto < COVERS_SINCE && (request.op !== 'chat' || !firstChatText(request.payload)))) return refuseEarly(ctx, ERR.BAD_REQUEST);
    }
    if (offering.min_grade === 'open') {
      if (P.requestProto(request) < P.OPEN_SINCE) return refuseEarly(ctx, ERR.BAD_REQUEST); // R-O12: to this client there is no such model
      // R-O4: the account's yes is one to models. A picture brings its own with every request, and neither counts for the other (R-PQ7b).
      if (piece ? request.payload.open_yes !== true : !saidYes(auth.open_consent)) return refuseEarly(ctx, ERR.CONSENT_REQUIRED);
    } else if (request.payload.open_yes !== undefined) return refuseEarly(ctx, ERR.BAD_REQUEST); // only a picture of the open way has it

    // R-G8: the same id while in flight → in progress (no await since the lookup and ownRefusal checks above)
    // (another account's id: bad_request, never revealed, as everywhere else)
    const flying = chatInFlight.get(ctx.requestId);
    if (flying !== undefined) return refuseEarly(ctx, flying === account.id ? ERR.IN_PROGRESS : ERR.BAD_REQUEST, flying === account.id);
    chatInFlight.set(ctx.requestId, account.id);
    if (request.payload.trial === true) ctx.sink.onClose(() => chatInFlight.has(ctx.requestId) && freeLeft.set(ctx.requestId, account.id));
    const over = () => {
      chatInFlight.delete(ctx.requestId);
      freeLeft.delete(ctx.requestId);
    };
    if (piece) {
      try {
        return await piece.run(ctx, account);
      } finally {
        over();
      }
    }
    // a key's request past the keys' places is refused without ever taking one
    const viaKey = account.via === 'api_key';
    ctx.noPlace = viaKey && (keysConcurrent.get(account.id) || 0) >= API_KEYS_CONCURRENT_REQUESTS;
    const counted = !ctx.noPlace;
    if (counted) {
      count(concurrent, account.id, 1);
      if (viaKey) count(keysConcurrent, account.id, 1);
    }
    try {
      return await runChat(ctx, account, offering);
    } finally {
      over();
      if (counted) {
        count(concurrent, account.id, -1);
        if (viaKey) count(keysConcurrent, account.id, -1);
      }
    }
  }

  const isLeft = (accountId) => [...freeLeft.values()].includes(accountId);

  /** Waits until done(), at most ms; the app hears that its request goes on. → false: not in time, the person has left, or nothing new is let in. */
  async function waitFor(ctx, done, ms) {
    if (done()) return true;
    const until = performance.now() + ms;
    let told = performance.now();
    do {
      if (ctx.sink.closed || shut() || performance.now() >= until) return false;
      if (performance.now() - told >= t.alive) {
        told = performance.now();
        ctx.out.waiting();
      }
      await new Promise((r) => setTimeout(r, 20));
    } while (!done());
    ctx.out.waiting(); // the app hears something now: what comes next may take as long as if it had not waited
    return true;
  }

  /** Nothing was held for it: what waited ends as if it had never been asked for. */
  function waitedInVain(ctx, account, retryAfterMs = null) {
    if (ctx.sink.closed) return refuseEarly(ctx, ERR.INTERNAL); // nobody reads it, and a resend is decided afresh
    if (shut()) {
      counters.inc('draining_refused');
      return refuseEarly(ctx, ERR.ANCHOR);
    }
    ctx.retryAfterMs = retryAfterMs;
    return refuseUnreserved(ctx, account, ERR.RATE_LIMITED);
  }

  /** R-V2, R-V3: looks at every picture of a request; a part of an unknown kind is refused here too. side: the longest this model takes. → the refusal, or null. */
  function look(ctx, side) {
    try {
      ctx.pictures = P.checkSight(ctx.request.payload.messages);
      return null;
    } catch (e) {
      if (ctx.info) Object.assign(ctx.info, { param: e.param, why: e.why, side });
      return refuseEarly(ctx, ERR.PICTURE_REFUSED);
    }
  }

  /** R-V7: the model takes no pictures, or not now. The first of them is named (the API's `param`). */
  function cannotSee(ctx) {
    if (ctx.info) ctx.info.param = pictureIn(ctx.request.payload.messages);
    return refuseEarly(ctx, ERR.NO_SIGHT);
  }

  /** What routing needs to know of an account. */
  function routingOf(auth) {
    return { blocked_providers: auth.blocked_providers ?? [], prefs: { allow_relay: auth.allow_relay !== false } };
  }

  /**
   * The catalog is open to anyone; a request that carries a credential sees the prices of the routes its account may use.
   * One that no longer signs in gets the open catalog, never a refusal.
   */
  async function catalogAccount(cred) {
    if (!cred) return {};
    try {
      const auth = await ledger.authenticate(cred);
      return { account: { id: auth.account_id, ...routingOf(auth) } };
    } catch {
      return {};
    }
  }

  async function runChat(ctx, account, offering) {
    const { fsm, out, sink, request, requestId } = ctx;
    const payload = request.payload;
    const ac = new AbortController();
    let cutReason = null; // why the gateway aborted upstream
    const abort = (why) => {
      if (!cutReason) cutReason = why;
      ac.abort();
    };
    const wholeTimer = ctx.whole ? setTimeout(() => abort(ERR.TOTAL_TIMEOUT), t.plainTotal) : null; // else no limit of time in all (R-B3)
    const readOn = () => ctx.forwarded && (ctx.route.abort_bills_all === true || payload.trial === true);
    cutters.set(abort, () => !readOn());
    /**
     * Nothing more can go to the person: gone (Stop, or a lost connection), or a piece fits no frame. A provider that goes on
     * writing, and bills it, after its connection was closed (route field abort_bills_all) is read to its end instead, and so is every
     * free answer: only its end says what it cost, and without that all that is left of the allowance would go (R-FC4). Within the
     * same limits: the request keeps its place and its money, and it is charged by the provider's count. Closing there would
     * leave the bill with IDYL (R-B0). Known limits: no first token in FIRST_TOKEN_TIMEOUT_MS still closes it, free for the person; so do
     * 5 minutes of silence and a release, charged for what came until then. Counted as `closed_maybe_billed`.
     */
    const leave = (why) => {
      if (ctx.gone) return;
      if (readOn() && !cutReason) {
        cutReason = why;
        ctx.gone = true;
      } else abort(why);
    };
    const onClose = () => leave('client_disconnected');
    sink.onClose(onClose);
    out.onBroken = (why) => leave(why === 'internal' ? ERR.INTERNAL : 'client_disconnected');
    try {
      return await chatSteps();
    } finally {
      clearTimeout(wholeTimer);
      cutters.delete(abort);
      sink.offClose?.(onClose);
    }

    async function chatSteps() {
      // R-P7: IDYL's own per-account limits, below the provider's per-key limits (Admitted → Refused, charge 0).
      // R-G8 fail closed: while the account's share of kept own refusals is full, or for an envelope issued at or
      // before one that was refused unkept, every chat of the account is refused the same way (see keepOwnRefusal).
      // An API key's request spends from the keys' share first; refused there, it takes nothing from the account's.
      const take = () => {
        if (account.via !== 'api_key') return limiter.take(account.id);
        const own = keysLimiter.take(account.id);
        if (!own.ok) return own;
        const whole = limiter.take(account.id);
        return whole.ok ? { ...own, remaining: Math.min(own.remaining, whole.remaining) } : whole;
      };
      if (ctx.noPlace || ownBlocked(account, request.issued_at) || (concurrent.get(account.id) || 0) > ACCOUNT_CONCURRENT_REQUESTS || !(ctx.rate = take()).ok) {
        if (ctx.info) ctx.info.rate = ctx.rate ?? null;
        if (ctx.rate?.ok === false) ctx.retryAfterMs = ctx.rate.retryAfterSec * 1000; // R-N18; no place free: nobody knows when
        return refuseUnreserved(ctx, account, ERR.RATE_LIMITED);
      }
      if (ctx.info) ctx.info.rate = ctx.rate;
      if (payload.trial && (!trialCosts || !trialOffering(offering, P.requestProto(request)))) return refuseUnreserved(ctx, account, ERR.NO_FUNDS);
      let routes;
      try {
        routes = await bounded(() => routesMap(P.requestProto(ctx.request)), t.providerCall, ac.signal);
      } catch {
        return refuseEarly(ctx, ERR.INTERNAL);
      }
      // R-V7: before anything is held. After the limits: a look is work on the one thread everybody shares.
      const side = largestSide(offering, routes);
      const unseen = look(ctx, side);
      if (unseen) return unseen;
      let probe;
      let inputTokens = 0;
      const sight = ctx.pictures.length > 0;
      const mayServe = (r) => r && (!sight || r.sees); // R-V1: with pictures, only routes that see are asked, counted and held for
      const length = wantedLength({ named: payload.max_tokens, offering, proto: P.requestProto(request), session: !ctx.plain && request.cred.kind === 'session', whole: ctx.whole });
      try {
        // R-B1 (ledger): our own input count (provider-tee's countInput; the route is picked after the reservation, so
        // the largest count over the offering's routes); the ledger applies the margin and max_tokens.
        probe = buildUpstream(payload, length.wanted);
        for (const id of offering.routes) {
          const r = routes.get(id);
          if (mayServe(r)) inputTokens = Math.max(inputTokens, await bounded(() => providers.countInput(r, probe), t.providerCall, ac.signal));
        }
      } catch {
        return refuseEarly(ctx, ERR.INTERNAL);
      }
      if (sight && !offering.routes.some((id) => mayServe(routes.get(id)))) return cannotSee(ctx);
      ctx.counted.input_tokens = inputTokens;
      // Longer than the window of every route of this model, whichever is up: said before anything is reserved or sent. Only
      // when certain (count.js countInputAtLeast); a request that may fit goes on, and the provider decides.
      const windows = offering.routes.map((id) => routes.get(id)).filter(mayServe).map((r) => r.context_window);
      const largest = windows.length > 0 && windows.every(Number.isSafeInteger) ? Math.max(...windows) : Infinity;
      if (inputTokens >= largest && atLeast(probe, largest) >= largest) return refuseUnreserved(ctx, account, ERR.TOO_LONG);
      ctx.requestHash ??= P.requestHash(request); // R-K2. The API's: the dearest step for a large request, so not for one refused above

      // RouteCheck's G3 + R-C2, decided here so that the reservation holds the price of the route that will serve: one
      // route, never dearer than the price the catalog shows this account at this moment, whatever the request asks
      // for. native tool fields go only to a route that passes them natively (provider-tee's tools mode); none → no_route,
      // never a forward that provider-tee would refuse after the reservation.
      // E5: provider-tee shows a slow route down (and a half-open one down while its probe runs), so G3 skips it here.
      // A half-open route (provider-tee: needs_probe) is picked only when no other route passes: provider-tee's chat
      // refuses a barred account or a second request for the probe slot with rejected {0,0}, and a request goes on to
      // another route only after a provider's own refusal (R-P7, moveOn below); avoiding it here serves the request
      // on the other route. The gateway's own probes (probeCandidates) still bring such a route back.
      // G3 runs on the real statuses (relay clause intact); the half-open route is dropped only afterwards
      const shown = shownPrice(offering, routes, account, choice);
      const params = P.ROUTE_PARAMS.filter((p) => probe[p] !== undefined);
      const pick = (more) => pickRoute(offering, routes, account, { nativeTools: usesNativeTools(probe), effort: probe.reasoning_effort !== undefined, avoidProbe: choice.avoidProbe, preference: choice.preference, settled: choice.settled, blocked: choice.blocked, failing: choice.failing, ceiling: shown, avoidRenewing: true, sight, sightOff: choice.sightOff, ...more });
      const route = pick({ params });
      // R-V7: text would be served now, pictures would not: said before anything is held
      if (!route && sight && !pick({ blocked: null }) && pick({ sight: false, blocked: null })) return cannotSee(ctx);
      const large = ctx.pictures.find((p) => Math.max(p.width, p.height) > side);
      if (large) { // R-V4: its provider takes less than the protocol lets through
        if (ctx.info) Object.assign(ctx.info, { param: `messages[${large.message}].content[${large.part}]`, why: 'side', side });
        return refuseEarly(ctx, ERR.PICTURE_REFUSED);
      }
      // R-N18: how long until this account's next request for this model has a provider again, at no more than `ceiling`: the least of its
      // routes' waits; null when one of them would take it now, or nothing is known.
      const waitOf = (ceiling, more = { params }) => {
        const ways = offering.routes.map((id) => pick({ ...more, ceiling, blocked: (o, r, a) => { const why = r.id === id ? (choice.blocked?.(o, r, a) ?? null) : 'no'; return why === 'rate_limited' ? null : why; } })).filter(Boolean);
        const waits = ways.map((r) => providers.retryAfterMs?.(r, account.id) ?? null);
        return waits.length === 0 || waits.includes(null) ? null : Math.min(...waits);
      };
      const limited = (more) => {
        ctx.retryAfterMs = waitOf(payload.max_price ?? null, more);
        return refuseUnreserved(ctx, account, ERR.RATE_LIMITED);
      };
      if (!route && sight && !pick({}) && pick({ blocked: null })) return limited({}); // it sees, and waits out a provider's limit (R-P7)
      // a field no route takes at this price (provider-tee: refused_params): said before anything is reserved
      if (!route && params.length > 0 && pick({})) {
        if (pick({ params, blocked: null })) return limited(); // the route that takes it waits out a provider's limit (R-P7)
        if (ctx.info) ctx.info.param = params.find((p) => !pick({ params: [p] })) ?? params[0];
        return refuseEarly(ctx, ERR.BAD_REQUEST);
      }
      const price = route ? priceOf(offering, route.id) : shown;
      ctx.waitMs = () => waitOf(payload.max_price ?? price);
      // R-FC3: pin the actual route and its cost before admission. No retail fallback.
      let sponsor = null;
      if (payload.trial) {
        if (!route) return refuseUnreserved(ctx, account, rateLimitedOnly(offering, routes, account, choice) ? ERR.RATE_LIMITED : ERR.NO_ROUTE);
        const supplier_prices = trialCosts.get(route.id);
        if (!supplier_prices) return refuseUnreserved(ctx, account, ERR.NO_ROUTE);
        sponsor = { trial: true, supplier_prices };
      }
      // v0.13 max_price: the highest price the client accepts, e.g. the one its page still shows. Above it: refused before
      // anything is reserved, at no charge.
      if (payload.max_price && dearer(price, payload.max_price)) return refuseEarly(ctx, ERR.PRICE_CHANGED);
      // R-P7: a route is up, but each waits after a provider's 429: said before anything is held. R-N18: sub-agents meet this all day.
      if (!route && rateLimitedOnly(offering, routes, account, choice)) return limited();
      // R-P7: where this request goes when `first` refuses it before a word and unbilled: a route that passes all `first` had to pass,
      // up to `ceiling`. max_price is the yes to its price; it never makes an answer of the first route dearer (`shown` above).
      const nextRoute = (first, ceiling) => pick({ params, ceiling, blocked: (o, r, a) => (r.id === first.id || tooLongFor(r) ? 'no' : (choice.blocked?.(o, r, a) ?? null)) });
      const tooLongFor = (r) => Number.isSafeInteger(r.context_window) && inputTokens >= r.context_window && atLeast(probe, r.context_window) >= r.context_window;

      // Reserve. The ledger applies R-G8/I14 (known id), G1, G2 and G6 atomically, and resolves only after the anchor
      // recorded the reservation (R-G3.3). The state machine moves only once the answer is known, so a known id
      // takes the diagram's Sealed → [*] edge.
      // G1 again: a sign-out, revocation or suspension confirmed during the awaits above must not be followed by a new
      // reservation. The ledger answers in this tick, and reserve() below takes the reservation in the same one.
      const isOpen = offering.min_grade === 'open';
      try {
        let again = ledger.authenticate(request.cred);
        if (typeof again?.then === 'function') again = await again; // test ledgers only
        if (isOpen && !saidYes(again.open_consent)) return refuseEarly(ctx, ERR.CONSENT_REQUIRED); // R-O4: taken back meanwhile
      } catch (e) {
        return refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.AUTH);
      }
      if (shut()) {
        counters.inc('draining_refused');
        return refuseEarly(ctx, ERR.ANCHOR);
      }
      // R-B3: the answer gets shorter where the window ends, then (in the ledger, in the tick that takes the money) where the money does
      const added = isOpen ? OPEN_ADDED_INPUT : 0;
      const fitted = (r) => fitWindow(length, { window: r?.context_window ?? largest, bound: inputTokens + added, about: () => countAbout(r ?? offering.routes.map((id) => routes.get(id)).find(mayServe), probe, inputTokens) + added, atLeast: (enough) => atLeast(probe, enough) });
      const { first, then, once } = fitted(route);
      // R-FC3 (2026-12-31): a free answer is as long as a paid one of this model by default, so that a failure of unknown cost takes no more of the
      // allowance than that; it is not sent again when it is refused
      const max_tokens = sponsor ? Math.min(once, length.usual) : first;
      const fitOf = (most) => ({ least: length.least, usual: Math.min(length.usual, most), shared: length.shared, places: ANSWERS_SHARING_A_BALANCE });
      const res = await reserve(ctx, account, {
        offering_id: offering.id,
        input_tokens: inputTokens + added, // held only: our own count of an answer has none of it (R-B2)
        max_tokens,
        fit: fitOf(max_tokens),
        ...sponsor,
        ...(sight ? { sight: true } : {}), // R-V6: its own rules for charge and loss
        prices: price, // fixed now and kept with the reservation: a route change or a restart never changes the charge
      });
      if (!res) return;
      const upstreamOf = (r, max_tokens) => {
        const up = buildUpstream(payload, max_tokens); // R-B1: max_tokens always sent upstream
        if (payload.trial && up.reasoning_effort === undefined) up.reasoning_effort = 'low'; // R-FC3: the thinking shares the money with the answer; a level the person chose stays
        // a route that does not take a reasoning effort never receives one (provider-tee's route field; its modules
        // would forward it to a model that may reject it)
        if (r.reasoning_effort !== true) delete up.reasoning_effort;
        // a level this model does not have is read as the nearest it has (an unknown word stays, and provider-tee refuses it)
        else if (up.reasoning_effort !== undefined && r.reasoning_efforts?.length) up.reasoning_effort = P.nearestEffort(up.reasoning_effort, r.reasoning_efforts) ?? up.reasoning_effort;
        return up;
      };

      // RouteCheck: the route picked above, then G4 by provider-tee, bounded and raced with a client disconnect.
      fsm.to(S.RouteCheck);
      if (!route) return refuseReserved(ctx, ERR.NO_ROUTE);
      const upstream = upstreamOf(route, res.max_tokens);
      let enclaves = null;
      try {
        enclaves = await bounded(() => providers.verify(route, { clientProto: P.requestProto(ctx.request), waitMs: RENEWAL_WAIT_MS }), t.providerCall, ac.signal);
      } catch {
        enclaves = null;
      }
      if (cutReason) return refuseReserved(ctx, OWN_CUTS.has(cutReason) ? cutReason : ERR.INTERNAL);
      if (!Array.isArray(enclaves) || enclaves.length === 0) {
        counters.inc('alert', 'provider_check_failure');
        return refuseReserved(ctx, ERR.PROVIDER_CHECK);
      }
      const enclave = enclaves[0];
      // R-G6 (section 13: OutOfDate accepted for 30 days of grace "with an alert"). Contract expected from
      // provider-tee: a verify() entry carries `tcb_grace: true` when G4 accepted that machine only through the
      // policy's grace period (idyl-protocol's evalTcb / evalSnpTcb result `grace`); absent or anything else = not in
      // grace. Counted per answer that uses such a machine; health warns while one was used recently.
      noteGrace(enclave);
      // R-B2 estimate: our own count with the chosen route's tokenizer (the reservation used the largest count).
      try {
        ctx.counted.input_tokens = await bounded(() => providers.countInput(route, upstream), t.providerCall, ac.signal);
      } catch {
        /* keep the reservation's count */
      }
      if (cutReason) return refuseReserved(ctx, OWN_CUTS.has(cutReason) ? cutReason : ERR.INTERNAL);
      ctx.accountId = account.id; // provider-tee: chat's 5th argument picks the account's provider key (R-P4)
      // R-O4: taken back since the money was held; looked at once more directly before the first byte (forward's onSend)
      if (isOpen && !saidYes(ledger.openConsentOf(account.id))) return refuseReserved(ctx, ERR.NO_ROUTE);
      return forward(ctx, offering, route, enclave, upstream, ac, abort, () => cutReason, sponsor ? [] : then, !sponsor && payload.max_price ? moveOn : null);

      /**
       * R-P7: the provider refused this request before a word and bills nothing. → { route, enclave, upstream, input_tokens }, the money
       * moved to that route's price and its machine checked (G4), or null: it stays refused. Where only the price is in the way, the
       * refusal names it (ctx.spare). Between the two nothing is with a provider: a crash or a person who leaves costs nothing.
       */
      async function moveOn(refused) {
        routes = await bounded(() => routesMap(P.requestProto(ctx.request)), t.providerCall, ac.signal);
        const next = nextRoute(refused, payload.max_price);
        if (!next) {
          const dear = nextRoute(refused, null);
          if (dear) ctx.spare = priceOf(offering, dear.id);
          return null;
        }
        const { once } = fitted(next);
        const held = await ledger.moveOn(requestId, { prices: priceOf(offering, next.id), max_tokens: once, fit: fitOf(once) }); // the money that price needs more is taken now
        if (!held) return null;
        ctx.forwarded = false;
        const up = upstreamOf(next, held.max_tokens);
        const entry = (await bounded(() => providers.verify(next, { clientProto: P.requestProto(ctx.request), waitMs: RENEWAL_WAIT_MS }), t.providerCall, ac.signal).catch(() => null))?.[0];
        if (ctx.gone || ac.signal.aborted) return null; // gone: they left while the first route could still not be stopped (leave)
        if (!entry) {
          counters.inc('alert', 'provider_check_failure');
          return null;
        }
        const counted = await bounded(() => providers.countInput(next, up), t.providerCall, ac.signal).catch(() => ctx.counted.input_tokens);
        if (ac.signal.aborted) return null;
        return { route: next, enclave: entry, upstream: up, input_tokens: counted };
      }
    }
  }

  /**
   * R-FC3: what a sponsored piece is reserved with, its most cost at the supplier: {} without `trial`; null: refused (the promotion is off,
   * or the cost is not known), and never paid by the balance instead.
   */
  function sponsorOf(ctx, ids) {
    if (ctx.request.payload.trial !== true) return {};
    const trial_cost = pieceCost(trialCosts, ids);
    return trial_cost === null ? null : { trial: true, trial_cost };
  }

  /** Holds the money (R-B1). → the ledger's answer, or null: the request is answered already (refused, or known). */
  async function reserve(ctx, account, what) {
    let res;
    try {
      res = await ledger.reserve({ request_id: ctx.requestId, account_id: account.id, api_key_id: account.api_key_id, task_id: ctx.request.payload.task_id ?? null, ...what });
    } catch (e) {
      if (e?.code === 'anchor_unavailable') counters.inc('alert', 'anchor_unavailable');
      // Anchor down at reserve: pre-admission anchor_unavailable, never a settlement. R-G3.5 "nothing new is
      // admitted", and the ledger's close of that reservation is not anchored, so showing it would break R-G3.3.
      if (e?.code === 'fenced' || e?.code === 'halted') fenced = true;
      // The ledger records these (charge 0, anchored) and hands the settlement back: `result` and a resend replay them
      if (what.trial && e?.code === 'rate_limited') await refuseUnreserved(ctx, account, ERR.RATE_LIMITED);
      else if (POST_LEDGER[e?.code]) await (e.settlement ? refusedAtReserve(ctx, POST_LEDGER[e.code], e.settlement) : refuseUnreserved(ctx, account, POST_LEDGER[e.code]));
      else refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.INTERNAL);
      return null;
    }
    if (res.status !== 'reserved') {
      replayed(ctx, res);
      return null;
    }
    ctx.fsm.to(S.Admitted);
    ctx.fsm.to(S.Reserved);
    ctx.reserved = true;
    return res;
  }

  /** The error code for a word of chatRefusal. */
  function refusedCode(refusal) {
    if (refusal === 'too_long') return ERR.TOO_LONG;
    if (OWN_REFUSALS.request.includes(refusal)) return ERR.NOT_SENT; // our own check before sending: never blamed on the provider
    if (refusal === 'tls_pin') return ERR.PROVIDER_CHECK; // not the machine that was verified (G4 binding)
    return OWN_REFUSALS.moment.includes(refusal) ? ERR.NO_ROUTE : ERR.PROVIDER_REFUSED;
  }

  /** The fewest tokens this input can be (provider-tee), counted up to `enough`; 0 when it cannot be said. */
  function atLeast(request, enough) {
    try {
      return providers.countInputAtLeast?.(request, enough) ?? 0;
    } catch {
      return 0;
    }
  }

  /** About how many tokens this input is on that route, its pictures with the route's bound (R-V5; provider-tee count.js); the bound when it cannot be said. */
  function countAbout(route, request, bound) {
    try {
      return providers.countInputAbout?.(route, request) ?? bound;
    } catch {
      return bound;
    }
  }

  function noteGrace(enclave) {
    if (enclave?.tcb_grace !== true) return;
    tcbGraceAt = now();
    const until = enclave.tcb_grace_until;
    if (Number.isSafeInteger(until) && until > 0) tcbGraceUntil = tcbGraceUntil === null || until < tcbGraceUntil || tcbGraceUntil < now() ? until : tcbGraceUntil;
    alert('tcb_grace');
  }

  async function forward(ctx, offering, route, enclave, upstream, ac, abort, getCut, shorter = [], moveOn = null) {
    const { fsm, out, requestId } = ctx;
    ctx.offeringId = offering.id;
    const take = (r, entry) => {
      route = r;
      ctx.route = r;
      ctx.routeAlias = publicRouteId(offering, r.id);
      ctx.enclave = entry;
      if (ctx.info) ctx.info.grade = r.grade;
      // markForwarded first: it makes "forwarded" durable for R-B4 (a) before the upstream POST.
      // provider_key_id: the key provider-tee's pool assigns to this account (R-B6 reconciliation per key).
      // provider-tee (R-B6): chat gets this same key id and refuses before the POST if a ban moved the account meanwhile,
      // so the recorded id is always the key that was used.
      ctx.providerKeyId = providers.keyIdFor?.(r, ctx.accountId) ?? null;
    };
    take(route, enclave);
    // A route that says when it sends (marksSend: it may still wait for a new session) calls it directly before the first byte, so
    // that a crash before then finds a request that was never forwarded (R-B4 a: refunded in full).
    let markError = null;
    const mark = () => {
      if (ctx.forwarded) return;
      try {
        ledger.markForwarded(requestId, { route_id: route.id, provider: route.provider, provider_key_id: ctx.providerKeyId });
      } catch (e) {
        throw (markError = e);
      }
      ctx.forwarded = true;
    };
    // Directly before the first byte. Making the connection took time: the person may have left or, on an open route, taken the
    // yes back (R-O4). Then nothing is sent and nothing is marked, so it costs nothing (R-O9).
    const onSend = () => {
      if (route.grade === 'open' && !saidYes(ledger.openConsentOf(ctx.accountId))) abort(ERR.NO_ROUTE);
      if (ac.signal.aborted) throw new Error('not sent');
      mark();
    };
    if (providers.marksSend?.(route) !== true) mark();
    fsm.to(S.Forwarding);

    let closed = false; // by a limit of ours, also when the person had left before (the cut's reason is then theirs)
    const firstTimer = setTimeout(() => abort(ERR.FIRST_TOKEN_TIMEOUT), t.firstToken);
    let providerRequestId = null;
    const journalTimer = setInterval(() => {
      try {
        Promise.resolve(ledger.journal(requestId, { out_tokens: ctx.counted.output_tokens, provider_request_id: providerRequestId ?? undefined })).catch(() => {});
      } catch {
        /* never crash the process from a timer; R-B4 (c) bounds a stale journal */
      }
    }, t.journal);
    // R-B3: once the answer has begun, this long without a piece from the provider ends it; every piece starts it again
    let silenceTimer = null;
    const heard = () => {
      clearTimeout(silenceTimer);
      silenceTimer = setTimeout(() => abort(ERR.PROVIDER_SILENT), t.silence);
    };
    const aliveTimer = setInterval(() => streamed && !ctx.gone && !ac.signal.aborted && out.alive(t.alive), t.alive);
    let deadlineTimer = null;
    let armDeadline = null;
    let begun = false; // any piece of an answer, an empty one too
    let tokensArrived = false; // the provider generated output, whether or not it reached the client
    let final = null;
    let providerError = null;
    let refusal = null; // observe.js chatRefusal: the word for a provider call that failed
    let streamed = false;
    let waited = false; // part of the first-token time went by waiting for a new session: says nothing about the provider's speed
    let iter = null;
    let completed = false;
    const startStreaming = () => {
      if (streamed) return;
      streamed = true;
      clearTimeout(firstTimer);
      fsm.to(S.Streaming);
    };
    out.onFirstData = startStreaming; // Forwarding → Streaming: the first data frame actually sent
    const fromProvider = (e) => Object.assign(new Error('provider'), { code: e?.code, usage: e?.usage, usage_peak: e?.usage_peak, why: e?.why, http: e?.http, unreachable: e?.unreachable, too_long: e?.too_long === true, fromProvider: true });

    try {
      // R-B3: after an abort the stream is read to its close, but bounded by abortRead, also for a next()
      // that was already pending when the abort came.
      const readDeadline = new Promise((resolve) => {
        armDeadline = () => (deadlineTimer = setTimeout(() => resolve({ done: true, timedOut: true }), t.abortRead));
        if (ac.signal.aborted) armDeadline();
        else ac.signal.addEventListener('abort', armDeadline, { once: true });
      });
      const send = (input_tokens) => {
        try {
          iter = providers.chat(route, upstream, ac.signal, ctx.enclave, { account_id: ctx.accountId, key_id: ctx.providerKeyId ?? undefined, input_tokens, clientProto: P.requestProto(ctx.request), waitMs: RENEWAL_WAIT_MS, onSend })[Symbol.asyncIterator]();
        } catch (e) {
          throw fromProvider(e);
        }
      };
      send(ctx.counted.input_tokens);
      for (;;) {
        let step;
        try {
          step = await Promise.race([iter.next(), readDeadline]);
        } catch (e) {
          // R-B3: refused as a request, before a word and at no cost, it may be for its length: if the person is still there, once more, with a smaller number, under the
          // same hold (answer-length.js). The money is held for the first number, which is never less.
          const less = [400, 413, 422].includes(e?.http) && !begun && !ctx.gone && !ac.signal.aborted && !(e.usage?.input_tokens > 0 || e.usage?.output_tokens > 0) ? shorter.find((n) => n < upstream.max_tokens) : undefined;
          // R-P7: a provider's limit, or not reached at all, before a word and with nothing billed (it said so): once more, to the next route
          const goOn = less === undefined && (e?.code === 'rate_limited' || e?.unreachable === true) && !begun && !ctx.gone && !ac.signal.aborted && e.usage?.input_tokens === 0 && e.usage.output_tokens === 0 ? moveOn : null;
          shorter = [];
          moveOn = null; // R-P1: two POSTs at most, whatever the second is for
          if (less !== undefined) {
            upstream = { ...upstream, max_tokens: less };
            send(0); // the account's share of the provider's tokens a minute has this input already
            continue;
          }
          if (goOn) waited = true; // R-B3: one first-token time for the person; no route is slow that had a part of it, or said no at once
          const next = await goOn?.(route).catch(() => null);
          if (!next) throw fromProvider(e);
          counters.inc('chat_refusal', chatRefusal(e));
          take(next.route, next.enclave);
          noteGrace(next.enclave);
          upstream = next.upstream;
          ctx.counted.input_tokens = next.input_tokens;
          if (providers.marksSend?.(route) !== true) mark();
          send(ctx.counted.input_tokens);
          continue;
        }
        if (step.done) {
          completed = !step.timedOut;
          break;
        }
        const ev = step.value;
        if (ev?.type === 'delta' || ev?.type === 'final') begun = true;
        if (ev?.type === 'delta' || ev?.usage) mark(); // an answer without a mark cannot be: never served uncharged
        if (ev?.type === 'final') {
          // Some streams report a count and then keep writing. Only a final count can release a trial hold.
          const stale = ctx.request.payload.trial && ev.usage_stale;
          if (stale) ctx.trialLowerBound = safeUsage(ev.usage_peak) ?? safeUsage(ev.usage);
          const count = stale ? null : ev.usage;
          final = { ...ev, usage: safeUsage(count) };
          if (count && !final.usage) counters.inc('usage_malformed');
          if (final.usage) ctx.billed = final.usage;
          if (typeof ev.provider_request_id === 'string') providerRequestId = ev.provider_request_id;
          // v0.4: what protects native tool fields on this route (provider-tee), for an answer that used them (signed
          // below)
          ctx.toolCoverage = P.TOOL_COVERAGE.includes(ev.tool_coverage) ? ev.tool_coverage : null;
          continue;
        }
        if (ev?.type === 'waiting') waited = true;
        // sent on the provider's next session: its check is the one this answer's evidence names (R-K2)
        if (ev?.type === 'enclave' && ev.enclave) {
          ctx.enclave = ev.enclave;
          noteGrace(ev.enclave);
        }
        if (ev?.type !== 'delta') continue;
        // R-B2 (estimate input): everything the provider generated counts, also what arrives after a cut; a chunk
        // with no token (role only, empty) counts nothing.
        const generated = Number.isInteger(ev.tokens) && ev.tokens > 0 ? ev.tokens : ev.text || ev.reasoning || ev.tool_calls?.length ? 1 : 0;
        ctx.counted.output_tokens += generated;
        if (generated) tokensArrived = true;
        if (tokensArrived) heard();
        if (ctx.gone && generated) clearTimeout(firstTimer);
        if (ac.signal.aborted || ctx.gone) continue; // nothing reaches the client after a cut
        // Forwarding → Streaming on the first token that becomes a data frame; an empty or role-only chunk is not
        // one, so the first-token timer keeps running and a cut before any data ends Refused (section 4).
        if (!out.delta(ev)) continue;
        clearTimeout(firstTimer); // a first token arrived; Streaming begins when its data frame is sent
        ctx.firstTokenAt ??= now(); // R-C3 speed sample (route-speed.js)
      }
    } catch (e) {
      if (markError) throw markError; // the ledger refused the mark: nothing was sent
      if (!e?.fromProvider) throw e; // a gateway-side failure: internalEnd, after the finally aborted upstream
      providerError = PROVIDER_CODES.has(e.code) ? e.code : 'error';
      const room = route.context_window - (upstream.max_tokens ?? 0); // for the input; NaN (no window known) compares false
      refusal = chatRefusal(e, ctx.counted.input_tokens > room && (atLeast(upstream, room + 1) > room ? 'surely' : 'maybe'));
      if (ctx.request.payload.trial && e.usage_peak) ctx.trialLowerBound = safeUsage(e.usage_peak);
      // R-FC4: refused before a word, or never sent, with the provider module's own zero: it bills nothing. A failure of the provider (5xx) has none.
      ctx.trialUnbilled = ctx.request.payload.trial === true && e.usage?.input_tokens === 0 && e.usage.output_tokens === 0;
      const billed = safeUsage(e.usage); // U1: a malformed usage counts as absent
      if (e.usage && !billed) counters.inc('usage_malformed');
      if (billed && !final?.usage) final = { ...final, usage: billed }; // what the provider billed, if it said
      if (billed) ctx.billed = billed;
    } finally {
      closed = ac.signal.aborted;
      if (!completed) {
        ac.abort(); // R-B3: never leave the provider generating
        Promise.resolve()
          .then(() => iter?.return?.())
          .catch(() => {});
      }
      clearTimeout(firstTimer);
      clearTimeout(silenceTimer);
      clearInterval(aliveTimer);
      clearInterval(journalTimer);
      clearTimeout(deadlineTimer); // after the abort above, which may have armed it
      if (armDeadline) ac.signal.removeEventListener('abort', armDeadline); // a later abort (a failed last write) arms nothing
    }
    out.flush(); // the last batch; a frame that cannot be sealed here cuts the answer (onBroken → internal)
    const cutReason = getCut();
    // E5 (provider-tee): the R-B3 first-token timeout, reported by the signal given to chat (provider-tee: once per
    // request, its source)
    if (cutReason === ERR.FIRST_TOKEN_TIMEOUT && !waited) reportSlow(route, ac.signal);
    if (closed && ctx.forwarded && route.abort_bills_all === true) alert('closed_maybe_billed'); // it may write on, and bill more than we count
    // A complete answer with no delta (an empty answer) is still an answer: Forwarding → Streaming → end.
    if (!streamed && final && completed && !providerError && !cutReason) startStreaming();
    // An answer as long as it may be has ended at its length, whatever word the provider has for it (none, or tool_calls for half a call)
    const finish = final?.usage?.output_tokens >= upstream.max_tokens ? 'length' : final?.finish_reason;
    // v0.14: why the model stopped, as the last data frame of a complete answer (known words only)
    if (streamed && final && completed && !providerError && !cutReason && P.requestProto(ctx.request) >= P.FRAME_FIELDS_SINCE['data.finish_reason'] && P.FINISH_REASONS.includes(finish)) out.finish(finish);

    const usage = final?.usage ?? null;
    const estimate = { ...ctx.counted };
    // R-FC4: the person had left a free answer and it was read to its end: its count is final
    const trialWhole = ctx.request.payload.trial === true && ctx.gone === true && completed && !closed && !providerError && usage !== null && (route.grade === 'open' || final.proof !== 'invalid');
    // R-C3: a complete answer is one speed sample of its route (content-free: tokens and times)
    if (completed && !cutReason && !providerError && ctx.firstTokenAt !== undefined) routeSpeed.record(ctx.route.id, sampleTokens(usage?.output_tokens, ctx.counted.output_tokens), ctx.firstTokenAt, now(), ctx.accountId); // route-speed.js sampleTokens
    counters.inc('usage_total');
    if (!usage) counters.inc('usage_estimated');

    // Not streamed: Forwarding → Refused, charge = what the provider billed (usually 0), rest released.
    if (!streamed) {
      const code =
        cutReason === ERR.FIRST_TOKEN_TIMEOUT
          ? ERR.FIRST_TOKEN_TIMEOUT
          : OWN_CUTS.has(cutReason) || cutReason === ERR.NO_ROUTE
            ? cutReason
            : providerError === 'rate_limited'
              ? ERR.RATE_LIMITED
              : providerError === 'unavailable' && !cutReason
              ? ERR.NO_ROUTE // the provider takes nobody's requests now (provider-tee balance.js)
              : cutReason === 'client_disconnected' || cutReason === ERR.INTERNAL
                ? ERR.INTERNAL // no protocol code for "client gone"; nobody reads this frame
                : refusedCode(refusal);
      if (refusal && !cutReason) counters.inc('chat_refusal', refusal);
      if (refusal && code === refusedCode(refusal)) ctx.refusedFor = refusal; // R-E3: the more exact word, counted for this request
      if (code === ERR.RATE_LIMITED) ctx.retryAfterMs = ctx.waitMs?.() ?? null; // R-N18
      fsm.to(S.Refused);
      // Section 4/7: "charge = what the provider billed (usually 0)"; R-B0. The provider's report; else, if it
      // generated tokens, our count (R-B2); else {0,0}.
      // With pictures that can be much for a provider that reads them before it says a word: how often it happens is counted.
      if (ctx.pictures.length > 0 && ctx.forwarded && cutReason === 'client_disconnected' && !usage && !tokensArrived) alert('sight_left_uncounted');
      const s = await ledger.refuse({
        request_id: requestId,
        reason: cutReason === 'client_disconnected' ? 'client_disconnected' : code,
        trialLowerBound: ctx.trialLowerBound,
        trialUnbilled: ctx.trialUnbilled === true && !tokensArrived && !cutReason,
        trialWhole,
        usage: usage ?? (tokensArrived ? null : NOTHING_BILLED),
        estimate: tokensArrived || usage ? estimate : null, // beside a count too: the ledger may not believe it (R-B2)
      });
      ctx.ledgerEnded = true;
      return refusedAfterAdmission(ctx, code, s);
    }

    // Streamed: cut (disconnect, silence, our update, provider error) → Settled with none_partial; else proof from provider-tee
    // (R-K1).
    const cut = cutReason !== null || providerError !== null || !final;
    const how = !cut ? (finish === 'length' ? 'length' : 'complete') : (CUT_NAMES[cutReason] ?? 'provider_error');
    countEnd(ctx.offeringId, how);
    const proof = cut ? 'none_partial' : route.grade === 'open' ? 'none' : PROOFS.has(final.proof) ? final.proof : 'missing'; // R-O7: an open route has no proof to miss
    const end = !cut && (proof === 'invalid' || proof === 'missing') ? S.Unverified : S.Settled;
    fsm.to(end);
    if (!cut) {
      try {
        providers.reportProof(route, proof); // R-K1 (provider-tee): invalid → route review; missing → review above a rate
      } catch {
        /* provider-tee's bookkeeping must not keep the answer from settling */
      }
    }
    if (end === S.Unverified) {
      counters.inc('unverified');
      counters.inc('alert', proof === 'invalid' ? 'proof_invalid' : 'proof_missing');
    }
    const s = await ledger.settle({
      request_id: requestId,
      usage,
      trialLowerBound: ctx.trialLowerBound,
      trialWhole,
      estimate,
      proof,
      outcome: end === S.Unverified ? 'unverified' : 'settled',
      provider_request_id: providerRequestId,
    });
    ctx.ledgerEnded = true;
    const cutCode = !cut ? null : OWN_CUTS.has(cutReason) || cutReason === ERR.PROVIDER_SILENT ? cutReason : providerError || !cutReason ? ERR.PROVIDER_ERROR : ERR.INTERNAL;
    const evidence = buildEvidence(ctx, proof);
    return answered(ctx, s, proof, evidence, cutCode);
  }

  /**
   * One picture (protocol v0.21 op `image`): a chat's admission, reservation, evidence and settlement, with these differences.
   *   - It comes whole or not at all, and only a whole one is charged, at the one price it was reserved at.
   *   - Once asked for, it is made: a client that goes away does not stop it, and pays for the picture that came. So cutting
   *     the connection never gives one for free; it can be asked about later (op result), not fetched again.
   *   - What is our fault costs nothing: a cut at our time limits, a fault here, a restart (the ledger's recovery).
   *   - Its own limits, provider instance and counters (pictures.js): nothing here touches a text route or its alerts.
   *   - It waits for its turn, and for a provider that takes no more now (R-P7), at most PICTURE_WAIT_MS in all, before it is refused. Nothing
   *     is held while it waits for its turn. The provider is asked again only when it refused the picture and bills nothing for it.
   */
  async function runPicture(ctx, account) {
    const { fsm, out, sink, request, requestId } = ctx;
    const { payload } = request;
    ctx.refusals = 'picture_refused';
    const ac = new AbortController();
    let cut = null;
    let resting = false; // the provider refused it unbilled, and it waits to be asked for again: nothing of it is there
    const abort = (why) => {
      if (why === 'client_disconnected' && ctx.forwarded && !resting) return;
      cut ??= why;
      ac.abort();
    };
    const gone = new Promise((resolve) => ac.signal.addEventListener('abort', () => resolve(null), { once: true }));
    const until = performance.now() + t.pictureWait;
    /** Waits while the provider takes nothing from this account, and `least` ms in any case. → false: in vain. */
    const provided = (route, least = 0) => {
      const from = performance.now() + least;
      const wait = () => Math.max(pictures.providers.retryAfterMs?.(route, account.id) ?? 0, from - performance.now());
      return performance.now() + wait() > until ? false : waitFor(ctx, () => wait() <= 0, until - performance.now());
    };
    const onClose = () => abort('client_disconnected');
    const totalTimer = setTimeout(() => abort(ERR.TOTAL_TIMEOUT), t.total);
    let firstTimer = null;
    let broken = false;
    cutters.set(abort, () => false);
    sink.onClose(onClose);
    out.onBroken = (why) => (why === 'internal' ? (broken = true) : abort('client_disconnected'));
    const turn = ownBlocked(account, request.issued_at) ? null : pictures.turn(account.id, { alone: payload.trial === true });
    try {
      if (!turn) return await refuseUnreserved(ctx, account, ERR.RATE_LIMITED);
      let own = null; // R-PQ12: a picture of the person, to be changed
      if (payload.pictures) {
        if (!pictures.spec.edits) return refuseEarly(ctx, ERR.NO_SIGHT);
        try {
          const [{ type, data }] = P.checkPictures(payload.pictures, { max: 1 });
          own = { type, bytes: Buffer.from(data, 'base64') };
        } catch {
          return refuseEarly(ctx, ERR.PICTURE_REFUSED);
        }
      }
      if (!(await waitFor(ctx, () => turn.ready, until - performance.now()))) return await waitedInVain(ctx, account);
      let route;
      try {
        route = await bounded(() => pictures.route(account, { edit: own !== null }), t.providerCall, ac.signal);
      } catch {
        return refuseEarly(ctx, ERR.INTERNAL);
      }
      if (!route) return await refuseUnreserved(ctx, account, ERR.NO_ROUTE); // switched off, or not available now
      if (!(await provided(route))) return await waitedInVain(ctx, account, pictures.providers.retryAfterMs?.(route, account.id)); // R-N18
      const { offering } = pictures.spec;
      const { price_image } = own ? pictures.spec.edits : pictures.spec;
      if (payload.max_price !== undefined && price_image > payload.max_price) return refuseEarly(ctx, ERR.PRICE_CHANGED);
      try {
        const again = ledger.authenticate(request.cred); // G1 again, in the tick of the reservation (as a chat)
        if (typeof again?.then === 'function') await again;
      } catch (e) {
        return refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.AUTH);
      }
      if (shut()) {
        counters.inc('draining_refused');
        return refuseEarly(ctx, ERR.ANCHOR);
      }
      const sponsor = sponsorOf(ctx, [own ? pictures.spec.edits.cost_id : route.id]);
      if (!sponsor) return await refuseUnreserved(ctx, account, ERR.NO_FUNDS);
      const res = await reserve(ctx, account, { offering_id: offering.id, input_tokens: 0, max_tokens: P.PICTURE.UNITS, prices: { price_in: 0, price_out: price_image }, ...sponsor });
      if (!res) return;
      fsm.to(S.RouteCheck);
      let enclave = null;
      try {
        enclave = (await bounded(() => pictures.verify(), t.providerCall, ac.signal))?.[0] ?? null;
      } catch {
        enclave = null;
      }
      if (cut) return await refuseReserved(ctx, OWN_CUTS.has(cut) ? cut : ERR.INTERNAL);
      if (!enclave) return await refuseReserved(ctx, ERR.PROVIDER_CHECK);

      const from = pictures.providers;
      Object.assign(ctx, { route: own ? { ...route, grade: 'relay' } : route, enclave, accountId: account.id, providerKeyId: from.keyIdFor(route, account.id) });
      ctx.billed = NOTHING_BILLED; // until a picture is here: what internalEnd charges
      ledger.markForwarded(requestId, { route_id: route.id, provider: route.provider, provider_key_id: ctx.providerKeyId });
      ctx.forwarded = true;
      fsm.to(S.Forwarding);
      out.onFirstData = () => fsm.to(S.Streaming);
      let made = false;
      let final = null;
      let code = null;
      let unbilled = false; // R-FC4: else a picture that was asked for counts as made
      for (;;) {
        unbilled = false;
        code = null;
        firstTimer = setTimeout(() => abort(ERR.FIRST_TOKEN_TIMEOUT), t.firstToken);
        const it = from.chat(route, { kind: 'image', prompt: payload.prompt, size: payload.size, ...(own ? { picture: own } : {}) }, ac.signal, enclave, { account_id: account.id, key_id: ctx.providerKeyId ?? undefined, input_tokens: 0 })[Symbol.asyncIterator]();
        try {
          for (;;) {
            let step;
            try {
              step = await Promise.race([it.next(), gone]);
            } catch (e) {
              const why = chatRefusal(e);
              counters.inc('picture_failure', why);
              unbilled = nothingBilled(e);
              code = e?.code === 'rate_limited' ? ERR.RATE_LIMITED : e?.code === 'unavailable' ? ERR.NO_ROUTE : refusedCode(why);
              break;
            }
            if (!step || step.done) break;
            if (step.value?.type === 'final') final = step.value;
            if (step.value?.type !== 'delta' || made || cut) continue;
            clearTimeout(firstTimer);
            const parts = P.splitPicture(step.value.image.bytes);
            for (const d of parts) out.data(d);
            if (broken) throw new Error('picture frame'); // not delivered: internalEnd, no charge
            made = true;
          }
        } finally {
          clearTimeout(firstTimer);
          Promise.resolve().then(() => it.return?.()).catch(() => {}); // also after a cut or a throw here: provider-tee gives the machine free
        }
        if (made || cut || !unbilled || code !== ERR.RATE_LIMITED) break;
        resting = true;
        if (sink.closed) abort('client_disconnected'); // it had gone before
        if (!(await provided(route, t.pictureAgain))) {
          ctx.retryAfterMs = from.retryAfterMs?.(route, account.id) ?? null; // R-N18
          break;
        }
        enclave = (await bounded(() => pictures.verify(), t.providerCall, ac.signal).catch(() => null))?.[0] ?? null;
        if (cut || !enclave) {
          code = ERR.PROVIDER_CHECK;
          break;
        }
        ctx.enclave = enclave;
        resting = false;
      }
      if (!made) {
        if (cut === ERR.FIRST_TOKEN_TIMEOUT) {
          try { from.reportFirstTokenTimeout(route, { signal: ac.signal }); } catch { /* bookkeeping only */ }
        }
        // an answer that does not decrypt under the key it was asked with: the route goes into review (R-K1)
        if (!cut && final?.proof === 'invalid') pictureProof(route, 'invalid');
        const why = cut === ERR.FIRST_TOKEN_TIMEOUT || OWN_CUTS.has(cut) ? cut : cut ? ERR.INTERNAL : code ?? (final?.proof === 'invalid' ? ERR.PROVIDER_CHECK : ERR.PROVIDER_REFUSED);
        fsm.to(S.Refused);
        const s = await ledger.refuse({ request_id: requestId, reason: why, usage: NOTHING_BILLED, trialCost: unbilled && (!cut || resting) ? 0 : sponsor.trial_cost });
        ctx.ledgerEnded = true;
        return refusedAfterAdmission(ctx, why, s);
      }
      // The picture is out, whole: it is paid. Its proof is the provider's signature, or missing when that never came.
      ctx.billed = { input_tokens: 0, output_tokens: P.PICTURE.UNITS };
      // For a changed one that proof is the pinned channel, as for every relay answer of this kind.
      const proof = PROOFS.has(final?.proof) ? final.proof : 'missing';
      const end = proof === (own ? 'channel_only' : 'valid') ? S.Settled : S.Unverified;
      fsm.to(end);
      if (!cut && !(own && end === S.Settled)) pictureProof(route, proof);
      const s = await ledger.settle({ request_id: requestId, usage: ctx.billed, trialCost: sponsor.trial_cost, proof, outcome: end === S.Unverified ? 'unverified' : 'settled', provider_request_id: typeof final?.provider_request_id === 'string' ? final.provider_request_id : null });
      ctx.ledgerEnded = true;
      counters.inc('pictures_made');
      return answered(ctx, s, proof, buildEvidence(ctx, proof), null);
    } finally {
      turn?.leave();
      clearTimeout(totalTimer);
      clearTimeout(firstTimer);
      cutters.delete(abort);
      sink.offClose?.(onClose);
    }
  }

  /**
   * One recording to text (protocol v0.22 op `transcribe`): as a picture, with these differences.
   *   - Up to two routes, one after the other (dictation.js routes): when the main one fails or is late, its request is aborted
   *     and the reserve is asked, once. One reservation and one end, so one charge at most, whichever answered (an exception
   *     to R-P1's one POST per request, for dictation alone).
   *   - Its length is counted from its packets before anything is reserved or sent (audio-length.js); not readable or too long: refused.
   *   - Charged only for a text that is delivered: no word understood, a file nobody can read, a failure: nothing.
   *   - Neither the recording nor the text is written down or logged anywhere.
   */
  async function runDictation(ctx, account) {
    const { fsm, out, sink, request, requestId } = ctx;
    const { payload } = request;
    ctx.refusals = 'dictation_refused';
    const audio = recordingOf(payload.audio);
    if (!audio) return refuseEarly(ctx, ERR.BAD_REQUEST);
    let cut = null;
    let current = new AbortController(); // of the attempt that runs now
    let cutNow;
    const gone = new Promise((resolve) => (cutNow = resolve));
    const abort = (why) => {
      if (why === 'client_disconnected' && ctx.forwarded) return;
      cut ??= why;
      current.abort();
      cutNow(null);
    };
    const onClose = () => abort('client_disconnected');
    const totalTimer = setTimeout(() => abort(ERR.TOTAL_TIMEOUT), t.dictationTotal);
    let broken = false;
    cutters.set(abort, () => false); // it ends by itself in DICTATION_TOTAL_MS
    sink.onClose(onClose);
    out.onBroken = (why) => (why === 'internal' ? (broken = true) : abort('client_disconnected'));
    out.onFirstData = () => fsm.to(S.Streaming);
    const leave = ownBlocked(account, request.issued_at) ? null : dictation.place(account.id);
    let ended; // for its place (dictation.js place): whether the account may take the next one at once
    try {
      if (!leave) return await refuseUnreserved(ctx, account, ERR.RATE_LIMITED);
      const length = audioLength(audio.bytes, audio.type);
      if (!length || length.seconds > DICTATION_LENGTH_MAX_S) {
        counters.inc('dictation_failure', 'length');
        ended = 'free';
        return await refuseUnreserved(ctx, account, ERR.AUDIO_UNREADABLE);
      }
      let routes;
      try {
        routes = await Promise.race([bounded(() => dictation.routes(account), t.providerCall), gone]);
      } catch {
        routes = null;
      }
      if (!routes) return refuseEarly(ctx, ERR.INTERNAL);
      if (!routes.length) return await refuseUnreserved(ctx, account, ERR.NO_ROUTE); // switched off, no route now, or none this account allows
      const { price, offering } = dictation.spec;
      if (payload.max_price !== undefined && price > payload.max_price) return refuseEarly(ctx, ERR.PRICE_CHANGED);
      try {
        const again = ledger.authenticate(request.cred); // G1 again, in the tick of the reservation (as a chat)
        if (typeof again?.then === 'function') await again;
      } catch (e) {
        return refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.AUTH);
      }
      if (shut()) {
        counters.inc('draining_refused');
        return refuseEarly(ctx, ERR.ANCHOR);
      }
      const sponsor = sponsorOf(ctx, routes.map((r) => r.id));
      if (!sponsor) return await refuseUnreserved(ctx, account, ERR.NO_FUNDS);
      const res = await reserve(ctx, account, { offering_id: offering.id, input_tokens: 0, max_tokens: P.DICTATION.UNITS, prices: { price_in: 0, price_out: price }, ...sponsor });
      if (!res) return;
      fsm.to(S.RouteCheck);
      const from = dictation.providers;
      ctx.billed = NOTHING_BILLED; // until a text is out: what internalEnd charges
      let code = ERR.PROVIDER_CHECK; // why there is no text; the last attempt's word stands
      let made = false;
      let final = null;
      const asked = []; // R-FC4: every route that got the recording counts, whatever it answered
      const trialCost = () => (sponsor.trial ? pieceCost(trialCosts, asked) : undefined);
      for (const [i, route] of routes.entries()) {
        const reserveLeft = i + 1 < routes.length;
        const ac = (current = new AbortController());
        if (cut) break;
        // the main route's time runs from here, its check included: the person waits for both
        let late = false;
        let lateNow;
        const passed = new Promise((resolve) => (lateNow = resolve));
        const timer = reserveLeft ? setTimeout(() => { late = true; ac.abort(); lateNow(null); }, t.dictationFirst) : null;
        const ends = Promise.race([gone, passed]);
        let it = null;
        try {
          let enclave = null;
          try {
            enclave = (await Promise.race([dictation.verify(route), ends]))?.[0] ?? null;
          } catch {
            enclave = null;
          }
          if (cut) break;
          if (!enclave || late) {
            code = ERR.PROVIDER_CHECK;
            if (late) dictation.doubted(route); // nothing was sent: its check took too long
            continue;
          }
          Object.assign(ctx, { route, enclave, accountId: account.id, providerKeyId: from.keyIdFor(route, account.id) });
          ledger.markForwarded(requestId, { route_id: route.id, provider: route.provider, provider_key_id: ctx.providerKeyId });
          asked.push(route.id);
          if (ctx.forwarded) dictation.noteSwitch();
          else fsm.to(S.Forwarding);
          ctx.forwarded = true;
          final = null;
          it = from.chat(route, { kind: 'speech', audio }, ac.signal, enclave, { account_id: account.id, key_id: ctx.providerKeyId ?? undefined, input_tokens: 0 })[Symbol.asyncIterator]();
          let error = null;
          for (;;) {
            let step;
            try {
              step = await Promise.race([it.next(), ends]);
            } catch (e) {
              error = e;
              break;
            }
            if (!step || step.done || (!made && (cut || late))) break;
            if (step.value?.type === 'final') final = step.value;
            if (step.value?.type !== 'delta' || made || !P.isSpokenText(step.value.text)) continue;
            clearTimeout(timer);
            out.data({ text: step.value.text });
            if (broken) throw new Error('dictation frame'); // not delivered: internalEnd, no charge
            made = true;
          }
          if (made) {
            ended = 'paid';
            dictation.well(route);
            dictation.noteDone(route);
            break;
          }
          if (late || cut === ERR.TOTAL_TIMEOUT) {
            counters.inc('dictation_failure', 'late');
            ended = 'free';
            if (length.sure) {
              try { from.reportFirstTokenTimeout(route, { signal: ac.signal }); } catch { /* bookkeeping only */ }
              dictation.failed(route);
            } else dictation.doubted(route); // it may be longer than it says
          }
          if (cut) break;
          if (late) {
            code = ERR.FIRST_TOKEN_TIMEOUT;
            continue;
          }
          if (!error) { // a whole answer without a word
            dictation.well(route);
            ended = 'free';
            code = ERR.NOTHING_HEARD;
            break;
          }
          const why = error?.recording === true ? 'long_text' : chatRefusal(error);
          counters.inc('dictation_failure', why);
          const blame = blameOf(error);
          ended = blame === 'recording' ? 'free' : undefined;
          if (blame === 'recording') {
            dictation.well(route);
            code = ERR.AUDIO_UNREADABLE;
            break;
          }
          if (blame === 'route') dictation.failed(route);
          code = error?.code === 'rate_limited' ? ERR.RATE_LIMITED : error?.code === 'unavailable' ? ERR.NO_ROUTE : refusedCode(why);
        } finally {
          clearTimeout(timer);
          if (!made) ac.abort(); // the one before is over for certain when the next one is asked
          Promise.resolve().then(() => it?.return?.()).catch(() => {}); // provider-tee gives the machine free
        }
      }
      if (!made) {
        if (cut === 'client_disconnected') ended = 'free';
        const why = OWN_CUTS.has(cut) ? cut : cut ? ERR.INTERNAL : code;
        if (!ctx.forwarded) return await refuseReserved(ctx, why);
        fsm.to(S.Refused);
        const s = await ledger.refuse({ request_id: requestId, reason: why, usage: NOTHING_BILLED, trialCost: trialCost() });
        ctx.ledgerEnded = true;
        return refusedAfterAdmission(ctx, why, s);
      }
      // The text is out: it is paid. Its proof is the pinned channel, as for every relay answer of this kind.
      ctx.billed = { input_tokens: 0, output_tokens: P.DICTATION.UNITS };
      const proof = PROOFS.has(final?.proof) ? final.proof : 'missing';
      const end = proof === 'invalid' || proof === 'missing' ? S.Unverified : S.Settled;
      fsm.to(end);
      try { from.reportProof(ctx.route, proof); } catch { /* bookkeeping only */ }
      if (end === S.Unverified) alert('dictation_route');
      const s = await ledger.settle({ request_id: requestId, usage: ctx.billed, trialCost: trialCost(), proof, outcome: end === S.Unverified ? 'unverified' : 'settled', provider_request_id: null });
      ctx.ledgerEnded = true;
      counters.inc('dictations_made');
      return answered(ctx, s, proof, buildEvidence(ctx, proof), null);
    } finally {
      leave?.(ended);
      clearTimeout(totalTimer);
      cutters.delete(abort);
      sink.offClose?.(onClose);
    }
  }

  /**
   * One picture of the open way (protocol v0.37, R-PQ1, R-O5 to R-O10): a picture's admission, places and settlement, with these differences.
   *   - No enclave, and the evidence says so (grade open, proof none). The person's yes is in the request (`open_yes`, looked at before this is called) and is
   *     kept nowhere (R-PQ7b); for pictures of their own the request says it too (`own`, R-PQ3).
   *   - What it costs is known when it is there: held is what is free up to the most it can cost (pictures-open.js), charged is what it cost. Words in place
   *     of a picture are charged the same way (R-PQ10b), and the answer is the refusal `no_picture`; anything else without a picture is lost, and free.
   *   - It never goes to the private way, nor one of those here: another way is another request of the client (R-PQ11).
   *   - Signs of life while it waits. The order is made once (picture-service.js); only one the service did not take, and does not bill, is made anew.
   */
  async function runOpenPicture(ctx, account) {
    const { fsm, out, sink, request, requestId } = ctx;
    const { payload } = request;
    ctx.refusals = 'picture_open_refused';
    const way = picturesOpen.wayOf(payload);
    const ac = new AbortController();
    let cut = null;
    let resting = false; // as in runPicture: refused unbilled, and it waits
    const abort = (why) => {
      if (why === 'client_disconnected' && ctx.forwarded && !resting) return;
      cut ??= why;
      ac.abort();
    };
    const until = performance.now() + t.pictureWait;
    const onClose = () => abort('client_disconnected');
    const totalTimer = setTimeout(() => abort(ERR.TOTAL_TIMEOUT), t.total);
    let aliveTimer = null;
    let broken = false;
    cutters.set(abort, () => false); // as a picture: a cut could leave a paid one on our bill
    sink.onClose(onClose);
    out.onBroken = (why) => (why === 'internal' ? (broken = true) : abort('client_disconnected'));
    const turn = ownBlocked(account, request.issued_at) ? null : picturesOpen.turn(account.id, way, { alone: payload.trial === true });
    try {
      if (!turn) {
        ctx.retryAfterMs = picturesOpen.waitMs(account.id, way);
        return await refuseUnreserved(ctx, account, ERR.RATE_LIMITED);
      }
      let own = [];
      if (payload.pictures) {
        if (!way.edits) return refuseEarly(ctx, ERR.NO_SIGHT);
        if (payload.own !== true) return refuseEarly(ctx, ERR.CONSENT_REQUIRED);
        try {
          own = P.checkPictures(payload.pictures, { max: way.edits });
        } catch {
          return refuseEarly(ctx, ERR.PICTURE_REFUSED);
        }
      }
      if (!(await waitFor(ctx, () => turn.ready, until - performance.now()))) return await waitedInVain(ctx, account);
      const not = turn.takes();
      if (not === 'waits') ctx.retryAfterMs = picturesOpen.waitMs(account.id, way);
      if (not) return await refuseUnreserved(ctx, account, not === 'waits' ? ERR.RATE_LIMITED : ERR.NO_ROUTE);
      if (payload.max_price !== undefined && way.price_most > payload.max_price) return refuseEarly(ctx, ERR.PRICE_CHANGED);
      try {
        await ledger.authenticate(request.cred); // G1 again, as a chat
      } catch (e) {
        return refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.AUTH);
      }
      if (shut()) {
        counters.inc('draining_refused');
        return refuseEarly(ctx, ERR.ANCHOR);
      }
      const sponsored = payload.trial === true;
      if (sponsored && !(trialCosts && picturesOpen.free(way))) return await refuseUnreserved(ctx, account, ERR.NO_FUNDS); // R-PQ2b
      const { piece_fit, ...hold } = picturesOpen.hold(way, turn.among());
      turn.held();
      const res = await reserve(ctx, account, { offering_id: way.offering.id, input_tokens: 0, ...hold, ...(sponsored ? { trial: true, trial_cost: way.most } : { piece_fit }) });
      if (!res) return;
      fsm.to(S.RouteCheck);
      if (cut) return await refuseReserved(ctx, OWN_CUTS.has(cut) ? cut : ERR.INTERNAL);
      const held = sponsored ? way.most : res.max_cost;
      const id = way.offering.id;
      Object.assign(ctx, { route: { id, provider: 'pictures', grade: 'open' }, routeAlias: id, accountId: account.id });
      ctx.billed = NOTHING_BILLED; // until a picture is here: what internalEnd charges
      ledger.markForwarded(requestId, { route_id: id, provider: 'pictures' });
      ctx.forwarded = true;
      fsm.to(S.Forwarding);
      aliveTimer = setInterval(out.waiting, t.alive);
      const order = { prompt: payload.prompt, size: payload.size, pictures: own };
      let made = null;
      let failed = null;
      for (;;) {
        failed = null;
        try {
          made = await picturesOpen.draw(way, order, ac.signal);
          break;
        } catch (e) {
          const code = PICTURE_OPEN_FAILURES.includes(e?.code) ? e.code : 'failed';
          failed = { code: code === 'empty' && !picturesOpen.isWords(way, e) ? 'lost' : code, unbilled: e?.unbilled === true, cost: e?.cost ?? way.most }; // R-PQ10b: words are paid only where they are billed as words
          const why = picturesOpen.failed(way, failed.code, account.id);
          if (why) alert(why);
          counters.inc('picture_open_failure', failed.code);
          const wait = Math.max(e?.retryAfterMs ?? 0, t.pictureAgain);
          if (failed.code !== 'busy' || !failed.unbilled || cut || performance.now() + wait > until) break;
          resting = true;
          if (sink.closed) abort('client_disconnected');
          const from = performance.now() + wait;
          if (cut || !(await waitFor(ctx, () => performance.now() >= from, wait + 1_000)) || cut) break;
          resting = false;
        }
      }
      clearInterval(aliveTimer);
      if (!made) {
        const words = failed.code === 'empty'; // like a picture that came: whatever was cut in that moment
        const why = words ? ERR.NO_PICTURE : OWN_CUTS.has(cut) ? cut : cut ? ERR.INTERNAL : { declined: ERR.CONTENT_REFUSED, busy: ERR.RATE_LIMITED, out: ERR.NO_ROUTE }[failed.code] ?? ERR.PROVIDER_REFUSED;
        fsm.to(S.Refused);
        const { units, piece_loss } = words && !sponsored ? picturesOpen.words(way, failed.cost, held) : { units: 0, piece_loss: 0 };
        const s = await ledger.refuse({ request_id: requestId, reason: why, usage: { input_tokens: 0, output_tokens: Math.min(units, res.max_tokens) }, trialCost: failed.unbilled ? 0 : Math.min(failed.cost, way.most), piece_loss });
        ctx.ledgerEnded = true;
        return refusedAfterAdmission(ctx, why, s);
      }
      out.onFirstData = () => fsm.to(S.Streaming);
      const { units, piece_loss } = picturesOpen.settle(way, made.cost, held, account.id);
      for (const d of P.splitPicture(made.bytes)) out.data(d);
      if (broken) throw new Error('picture frame'); // not delivered: internalEnd, no charge
      ctx.billed = { input_tokens: 0, output_tokens: sponsored ? P.PICTURE.UNITS : Math.min(units, res.max_tokens) };
      fsm.to(S.Settled);
      const s = await ledger.settle({ request_id: requestId, usage: ctx.billed, trialCost: Math.min(made.cost ?? way.most, way.most), piece_loss, proof: 'none', outcome: 'settled', provider_request_id: null });
      ctx.ledgerEnded = true;
      counters.inc('pictures_open_made');
      return answered(ctx, s, 'none', buildEvidence(ctx, 'none'), null);
    } finally {
      turn?.leave();
      clearInterval(aliveTimer);
      clearTimeout(totalTimer);
      cutters.delete(abort);
      sink.offClose?.(onClose);
    }
  }

  /**
   * One captcha (protocol v0.27 op `captcha`): as a picture's admission, reservation and settlement, with these
   * differences.
   *   - No provider route and no enclave: the captcha service is called by the gateway itself (captcha.js). The
   *     evidence is the gateway's own (grade open: nothing of a provider is proven here).
   *   - The gateway waits for the service within this call (5 to `wait_seconds`) and shows every ALIVE_INTERVAL_MS that it does (R-CP3,
   *     2026-12-29): the apps give up after 90 s without the headers of an answer. The answer carries the value in one
   *     data frame. A Stop that ends the connection before a value is here leaves it finished and paid for one that
   *     comes (as a picture); a value that came is always charged. No second order is made for one who is gone (R-CP7).
   *   - It waits for its turn as a picture does, at most CAPTCHA_WAIT_MS, and the service has that much less: `wait_seconds` in all.
   *   - A captcha the service could not solve (ERROR_CAPTCHA_UNSOLVABLE) or a fault of the service: refused after
   *     admission, charge 0 (R-CP7).
   */
  async function runCaptcha(ctx, account) {
    const { fsm, out, sink, request, requestId } = ctx;
    const { payload } = request;
    ctx.refusals = 'captcha_refused';
    const ac = new AbortController();
    let cut = null;
    let gone = false;
    const abort = (why) => {
      if (why === 'client_disconnected') {
        gone = true;
        if (ctx.forwarded) return;
      }
      cut ??= why;
      ac.abort();
    };
    const onClose = () => abort('client_disconnected');
    const totalTimer = setTimeout(() => abort(ERR.TOTAL_TIMEOUT), captcha.spec.wait_seconds * 1000 + 30_000);
    let broken = false;
    cutters.set(abort, () => false); // as a picture: a cut could leave a paid solve on our bill
    sink.onClose(onClose);
    out.onBroken = (why) => (why === 'internal' ? (broken = true) : abort('client_disconnected'));
    const from = performance.now();
    const turn = ownBlocked(account, request.issued_at) ? null : captcha.turn(account.id, { alone: payload.trial === true });
    try {
      if (!turn) return await refuseUnreserved(ctx, account, ERR.RATE_LIMITED);
      if (!(await waitFor(ctx, () => turn.ready, t.captchaWait))) return await waitedInVain(ctx, account);
      const waited = Math.round(performance.now() - from);
      if (!captcha.ready()) return await refuseUnreserved(ctx, account, ERR.NO_ROUTE); // switched off, or no key: as pictures
      const price = captcha.priceFor(payload.kind);
      if (price === undefined) return refuseEarly(ctx, ERR.BAD_REQUEST);
      if (payload.max_price !== undefined && price > payload.max_price) return refuseEarly(ctx, ERR.PRICE_CHANGED);
      try {
        const again = ledger.authenticate(request.cred); // G1 again, in the tick of the reservation (as a chat)
        if (typeof again?.then === 'function') await again;
      } catch (e) {
        return refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.AUTH);
      }
      if (shut()) {
        counters.inc('draining_refused');
        return refuseEarly(ctx, ERR.ANCHOR);
      }
      const costId = captchaCostId(payload.kind);
      const sponsor = sponsorOf(ctx, Array(captcha.ordersOf(payload)).fill(costId)); // R-CP7: both orders, where a second one may be made
      if (!sponsor) return await refuseUnreserved(ctx, account, ERR.NO_FUNDS);
      const res = await reserve(ctx, account, { offering_id: captcha.spec.offering.id, input_tokens: 0, max_tokens: P.CAPTCHA.UNITS, prices: { price_in: 0, price_out: price }, ...sponsor });
      if (!res) return;
      fsm.to(S.RouteCheck);
      fsm.to(S.Forwarding);
      ctx.forwarded = true;
      ctx.billed = NOTHING_BILLED; // until a value is here: what internalEnd charges
      ctx.route = { id: 'captcha', provider: 'captcha', grade: 'open' };
      ctx.routeAlias = 'captcha';
      ctx.accountId = account.id;
      ledger.markForwarded(requestId, { route_id: 'captcha', provider: 'captcha' });
      let solved;
      let why = null;
      let orders; // R-FC4: how many the service may bill; not known: the ledger keeps the whole hold
      const trialCost = () => (sponsor.trial && Number.isSafeInteger(orders) ? orders * pieceCost(trialCosts, [costId]) : undefined);
      const aliveTimer = setInterval(out.waiting, t.alive);
      try {
        solved = await bounded(() => captcha.solve(payload, ac.signal, () => !gone, waited), captcha.spec.wait_seconds * 1000 + 5_000, ac.signal);
        orders = solved.orders;
      } catch (e) {
        solved = null;
        why = e?.code ?? 'captcha_service';
        orders = e?.orders;
      } finally {
        clearInterval(aliveTimer);
      }
      if (!solved) {
        captcha.noteFailed?.();
        const code = cut ? (OWN_CUTS.has(cut) ? cut : ERR.INTERNAL) : why === 'captcha_unsolvable' ? ERR.CAPTCHA_UNSOLVABLE : why === 'captcha_out' ? ERR.PROVIDER_REFUSED : ERR.PROVIDER_REFUSED;
        if (why === 'captcha_out') alert('captcha_out');
        fsm.to(S.Refused);
        const s = await ledger.refuse({ request_id: requestId, reason: code, usage: NOTHING_BILLED, trialCost: trialCost() });
        ctx.ledgerEnded = true;
        return refusedAfterAdmission(ctx, code, s);
      }
      out.onFirstData = () => fsm.to(S.Streaming);
      out.data({ captcha: { value: solved.value } });
      if (broken) throw new Error('captcha frame'); // not delivered: internalEnd, no charge
      ctx.billed = { input_tokens: 0, output_tokens: P.CAPTCHA.UNITS };
      fsm.to(S.Settled);
      const s = await ledger.settle({ request_id: requestId, usage: ctx.billed, trialCost: trialCost(), proof: 'none', outcome: 'settled', provider_request_id: null });
      ctx.ledgerEnded = true;
      counters.inc('captchas_made');
      return answered(ctx, s, 'none', buildEvidence(ctx, 'none'), null);
    } finally {
      turn?.leave();
      clearTimeout(totalTimer);
      cutters.delete(abort);
      sink.offClose?.(onClose);
    }
  }

  // R-WS2. Like a picture, the reservation and the final receipt belong to the parent task.
  async function runSearch(ctx, account) {
    const { fsm, out, sink, request, requestId } = ctx;
    const { payload } = request;
    const { id, price_out, default_max_tokens: units, routes } = search.spec.offering;
    ctx.refusals = 'search_refused';
    if (payload.max_price < price_out) return refuseEarly(ctx, ERR.PRICE_CHANGED);
    if (ownBlocked(account, request.issued_at) || (concurrent.get(account.id) ?? 0) >= ACCOUNT_CONCURRENT_REQUESTS ||
        !limiter.take(account.id).ok) return refuseUnreserved(ctx, account, ERR.RATE_LIMITED);
    const ac = new AbortController();
    const abort = (why) => ac.abort(why);
    const onClose = () => { if (!ctx.forwarded) abort(ERR.INTERNAL); };
    sink.onClose(onClose);
    cutters.set(abort, () => false);
    count(concurrent, account.id, 1);
    let alive, deadline;
    try {
      try {
        const again = ledger.authenticate(request.cred);
        if (typeof again?.then === 'function') await again;
      } catch (e) {
        return refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.AUTH);
      }
      if (draining || fenced) return refuseEarly(ctx, ERR.ANCHOR);
      const sponsor = sponsorOf(ctx, routes); // R-FC2: the free allowance pays what it costs us, or nobody does
      if (!sponsor) return await refuseUnreserved(ctx, account, ERR.NO_FUNDS);
      const res = await reserve(ctx, account, { offering_id: id, input_tokens: 0, max_tokens: units, prices: { price_in: 0, price_out }, ...sponsor });
      if (!res) return;
      fsm.to(S.RouteCheck);
      if (sink.closed || ac.signal.aborted) return await refuseReserved(ctx, ERR.INTERNAL);
      if (!search.place()) return await refuseReserved(ctx, ERR.RATE_LIMITED);
      ctx.route = { id: 'search', provider: 'search', grade: 'open' };
      ctx.routeAlias = 'search';
      ctx.accountId = account.id;
      ctx.billed = NOTHING_BILLED;
      ledger.markForwarded(requestId, { route_id: 'search', provider: 'search' });
      ctx.forwarded = true;
      fsm.to(S.Forwarding);
      alive = setInterval(out.waiting, t.alive);
      deadline = setTimeout(() => abort(ERR.TOTAL_TIMEOUT), 20_000);
      let answer;
      try {
        answer = await bounded(() => search.run(payload.query, ac.signal), 21_000, ac.signal);
      } catch {
        const code = OWN_CUTS.has(ac.signal.reason) ? ac.signal.reason : ERR.PROVIDER_REFUSED;
        fsm.to(S.Refused);
        const s = await ledger.refuse({ request_id: requestId, reason: code, usage: NOTHING_BILLED, ...(sponsor.trial ? { trialCost: 0 } : {}) });
        ctx.ledgerEnded = true;
        return refusedAfterAdmission(ctx, code, s);
      } finally {
        clearInterval(alive);
        clearTimeout(deadline);
      }
      if (answer.billable) ctx.billed = { input_tokens: 0, output_tokens: units };
      out.onFirstData = () => fsm.to(S.Streaming);
      out.data({ search: { results: answer.results } });
      fsm.to(S.Settled);
      const s = await ledger.settle({ request_id: requestId, usage: ctx.billed, ...(sponsor.trial ? { trialCost: answer.billable ? sponsor.trial_cost : 0 } : {}), proof: 'none', outcome: 'settled', provider_request_id: null });
      ctx.ledgerEnded = true;
      if (answer.billable) counters.inc('searches_made');
      return answered(ctx, s, 'none', buildEvidence(ctx, 'none'), null);
    } finally {
      count(concurrent, account.id, -1);
      cutters.delete(abort);
      sink.offClose?.(onClose);
    }
  }

  /**
   * R-WL1 to R-WL5: one public web page. The ledger hears nothing of it: nothing is held, charged or recorded. The id is remembered for the
   * replay window, so the same envelope never opens a page twice; the address and what came back are not.
   */
  async function opRead(ctx, account) {
    if (account.via !== 'session') return refuseEarly(ctx, ERR.SESSION_REQUIRED);
    if (!reader) return refuseEarly(ctx, ERR.UNKNOWN_OP);
    const t1 = now();
    for (const [id, r] of pagesRead) {
      if (r.at >= t1 - 2 * REPLAY_WINDOW_MS) break;
      pagesRead.delete(id);
    }
    const seen = pagesRead.get(ctx.requestId);
    if (seen) return refuseEarly(ctx, seen.account !== account.id ? ERR.BAD_REQUEST : seen.running ? ERR.IN_PROGRESS : ERR.INTERNAL, true);
    if (shut()) return refuseEarly(ctx, ERR.ANCHOR);
    if (pagesRead.size >= t.opsSeenMax || (concurrent.get(account.id) ?? 0) >= ACCOUNT_CONCURRENT_REQUESTS || !limiter.take(account.id).ok) return refuseEarly(ctx, ERR.RATE_LIMITED);
    const mine = { account: account.id, at: t1, running: true };
    pagesRead.set(ctx.requestId, mine);
    const ac = new AbortController();
    const abort = () => ac.abort();
    ctx.sink.onClose(abort);
    if (ctx.sink.closed) abort();
    cutters.set(abort, () => true); // a page costs nothing to ask for again
    count(concurrent, account.id, 1);
    ctx.forwarded = true; // R-U8: it is at the site and holds nothing of ours, so the switch to another machine does not wait for it
    try {
      const d = await reader.read({ url: ctx.request.payload.url, account: account.id, signal: ac.signal });
      counters.inc('pages_read', d.problem ?? 'read');
      return opResultFrame(ctx, d);
    } catch (e) {
      return refuseEarly(ctx, e?.busy ? ERR.RATE_LIMITED : e?.left ? ERR.ANCHOR : ERR.INTERNAL);
    } finally {
      mine.running = false;
      count(concurrent, account.id, -1);
      cutters.delete(abort);
      ctx.sink.offClose?.(abort);
    }
  }

  /**
   * ST15: an order of a video, a question about it, a part of its file. The ledger knows the order by the app's own id, so the same request asked twice is
   * one order, and an envelope that comes again changes nothing. What runs at the service needs no request to stay open.
   */
  async function opStudio(ctx, account) {
    const { op, payload } = ctx.request;
    if (account.via !== 'session') return refuseEarly(ctx, ERR.SESSION_REQUIRED);
    if (!studio) return refuseEarly(ctx, ERR.UNKNOWN_OP);
    if (op === 'studio.submit' && shut()) return refuseEarly(ctx, ERR.ANCHOR);
    if (!(op === 'studio.file' ? studioFiles : studioAsks).take(account.id).ok) return refuseEarly(ctx, ERR.RATE_LIMITED);
    const file = op === 'studio.file';
    if (file) ctx.forwarded = true; // R-U8: it holds nothing of ours that the switch to another machine has to wait for
    const alive = file ? setInterval(ctx.out.waiting, t.alive) : null; // it may have to be fetched first
    try {
      return opResultFrame(ctx, await studio.ops[op](account.id, payload));
    } catch (e) {
      return refuseEarly(ctx, e?.refuse ?? (e?.code === 'no_funds' ? ERR.NO_FUNDS : PRE_LEDGER[e?.code] ?? ERR.INTERNAL));
    } finally {
      clearInterval(alive);
    }
  }

  /** R-K1 for pictures: provider-tee's bookkeeping, and an alert that only informs. */
  function pictureProof(route, proof) {
    try {
      pictures.providers.reportProof(route, proof);
    } catch {
      /* bookkeeping only */
    }
    if (proof !== 'valid') alert('picture_proof');
  }

  /** R-K2: the signed evidence frame for an answer, or null if it cannot be built. */
  function buildEvidence(ctx, proof) {
    ctx.out.flush(); // buffered data goes out first, so the signed answer hash covers everything the client gets
    try {
      // R-O7: nothing is known about the provider's machine, and the record says just that. The route goes by the name the catalog has for it.
      if (ctx.route.grade === 'open') {
        const body = { request_id: ctx.requestId, request_hash: ctx.requestHash, answer_hash: ctx.out.answerHash(), route: ctx.routeAlias, proof, proof_grade: 'open' };
        return { t: 'evidence', final: true, bundle: signEvidence(keys, body, P.requestProto(ctx.request)), provider_evidence: null };
      }
      // R-P3 build rule: an app that does not know the rule would call this evidence false. It gets none: "not re-checked", which is so.
      const provenByRule = ctx.enclave.by_build_rule === true;
      const held = provenByRule && P.requestProto(ctx.request) < P.BUILD_RULE_SINCE;
      const fullEvidence = providerEvidenceB64(ctx.enclave.evidence);
      // Provider evidence is sent whole up to what fits in one frame beside the bundle. Above that the frame carries
      // null (the hash is signed) and the client fetches it in parts with op evidence.get (protocol v0.2).
      const providerEvidence = !held && fullEvidence && fullEvidence.length <= PROVIDER_EVIDENCE_MAX_B64 ? fullEvidence : null;
      ctx.largeEvidence = !held && fullEvidence && !providerEvidence ? fullEvidence : null;
      ctx.buildRuleEvidence = provenByRule && !held;
      if (ctx.largeEvidence && Math.ceil(Buffer.byteLength(ctx.largeEvidence, 'base64') / P.LIMITS.EVIDENCE_PART_BYTES) > P.LIMITS.EVIDENCE_PARTS_MAX) {
        counters.inc('alert', 'provider_evidence_too_large'); // beyond v0.2's 16 parts: hash only, not served
        ctx.largeEvidence = null;
      }
      return {
        t: 'evidence',
        final: true,
        bundle: signEvidence(keys, {
          request_id: ctx.requestId,
          request_hash: ctx.requestHash,
          answer_hash: ctx.out.answerHash(), // over the data frames as the client received them (idyl-protocol: answerHasher)
          route: ctx.route.id,
          enclave_key: String(ctx.enclave.enclave_key),
          ...(ctx.enclave.by_phala_rule ? { phala_stable:ctx.enclave.phala_stable } : {}),
          provider_attestation_hash: sha256hex(Buffer.from(fullEvidence ?? '', 'base64')),
          checked_at: ctx.enclave.checked_at,
          accepted_list_version: ctx.enclave.accepted_list_version ?? providers.acceptedListVersion(), // the list G4 used
          proof,
          tcb_policy_version: ctx.enclave.tcb_policy_version ?? providers.tcbPolicyVersion(), // G4 (provider-tee): the policy the enclave check ran under
          ...(P.PROOF_GRADES.includes(ctx.route.grade) ? { proof_grade: ctx.route.grade } : {}), // R-C2, v0.13: the grade of the route that served; dropped for older clients
          ...(ctx.toolCoverage ? { tool_coverage: ctx.toolCoverage } : {}), // v0.4: dropped for older clients (idyl-protocol)
        }, P.requestProto(ctx.request)),
        provider_evidence: providerEvidence,
      };
    } catch {
      return null; // see answered()
    }
  }

  // ------------------------------------------------------------------------------------------------------
  // Ends. Frame sequences follow idyl-protocol frames.js (createSequenceChecker); tests check every answer.

  /**
   * R-E3: this request met an error; counted once, whatever follows. Not when the client is gone: somebody who presses Stop
   * and a lost connection look the same here, and the app counts the second (R-E4).
   */
  function met(ctx, kind) {
    if (ctx.met || ctx.sink?.closed) return;
    ctx.met = true;
    const { op, payload, client, cred } = ctx.request ?? {};
    errorCounts.saw({ kind, op: op ?? 'none', offering: payload?.offering, client, account: ctx.accountId ?? null, where: ctx.plain || cred?.kind === 'api_key' ? 'api' : ctx.sink?.where });
  }

  /** Before admission: one final error frame, nothing reserved. */
  function refuseEarly(ctx, code0, replay = false) {
    // Compatibility rule 5 (idyl-protocol): a code added after the client's version is sent as the fallback that version knows
    const code = ctx.request ? P.errorCodeFor(code0, P.requestProto(ctx.request)) : code0;
    ctx.errorCode0 = code0; // opOnce records this one, so a replay is shaped for the resend's version
    ctx.fsm.to(S.Refused);
    counters.inc('refused', code);
    if (code0 !== ERR.IN_PROGRESS) met(ctx, code0); // a request asked about while it runs is no error
    if (replay) counters.inc('replays_refused', code);
    counters.inc('ended', S.Refused);
    log('request_end', { state: S.Refused, reason: code });
    return ctx.out.end([{ t: 'error', code, final: true }]);
  }

  /** Admitted → Refused before anything was reserved (no funds, agent cap, own rate limit): charge 0 (R-B7). */
  async function refuseUnreserved(ctx, account, code) {
    // R-A2: the settlement reports the task as it stands; a task_id that is not this account's is unknown_task
    // (refused before admission: there is no task to report).
    const taskId = ctx.request.payload?.task_id;
    let task;
    if (taskId) {
      try {
        task = await ledger.task.get({ account_id: account.id, task_id: taskId });
      } catch {
        task = null;
      }
      if (!task) return refuseEarly(ctx, ERR.UNKNOWN_TASK); // The ledger returns null for an unknown or foreign task
    }
    ctx.fsm.to(S.Admitted);
    ctx.fsm.to(S.Refused);
    let balance = 0;
    try {
      balance = Math.max(0, (await ledger.account(account.id))?.balance_usd_micro ?? 0);
    } catch {
      /* the frame still goes out */
    }
    const s = { request_id: ctx.requestId, charge: 0, quota_after: 0, balance_after: balance, proof: null, usage: { tokens_in: 0, tokens_out: 0, source: null } };
    if (task) s.task = { task_id: task.task_id, budget_cap: task.budget_cap, spent: task.spent, held: task.held };
    // Not in the ledger: kept with its settlement and owner (memory and the replay store), so a resend or the result
    // op replays it instead of a second admission (R-G8 "no second forward", R-B7), also after a restart.
    // A plain request has no envelope that could come again, and its id is the gateway's: nothing to keep.
    if (!ctx.plain) keepOwnRefusal(ctx.requestId, account, code, s, ctx.request.issued_at);
    return refusedAfterAdmission(ctx, code, s, false);
  }

  /** Admitted → Refused at reserve (no funds, agent cap): the ledger recorded it; its settlement is the frame (R-B7). */
  function refusedAtReserve(ctx, code, settlement) {
    ctx.fsm.to(S.Admitted);
    ctx.fsm.to(S.Refused);
    return refusedAfterAdmission(ctx, code, settlement);
  }

  /** RouteCheck → Refused: release the whole reservation through the ledger (charge 0, I4a). */
  async function refuseReserved(ctx, code) {
    ctx.fsm.to(S.Refused);
    const s = await ledger.refuse({ request_id: ctx.requestId, reason: code });
    ctx.ledgerEnded = true;
    return refusedAfterAdmission(ctx, code, s);
  }

  /** The settlement frame's fields as the client's version knows them (v0.14: usage.tokens_cached). */
  const settlementOut = (ctx, s) => P.settlementFor(settlementFields(s), P.requestProto(ctx.request));

  /** error (non-final) + settlement (final, proof null). Recorded for replays when the ledger holds it. */
  function refusedAfterAdmission(ctx, code, s, record = true) {
    if (record) remember(ctx.requestId, { code });
    met(ctx, ctx.refusedFor ?? code);
    const knows = (field) => P.requestProto(ctx.request) >= P.FRAME_FIELDS_SINCE[`error.${field}`];
    code = P.errorCodeFor(code, P.requestProto(ctx.request)); // recorded as it is, sent as the client's version knows it
    counters.inc(ctx.refusals ?? 'refused', code); // apart: a run of refused pictures is no outage of the models
    counters.inc('ended', ctx.fsm.state);
    log('request_end', { state: ctx.fsm.state, reason: code });
    return ctx.out.end([
      { t: 'error', code, request_id: ctx.requestId, ...(ctx.spare && knows('spare') ? { spare: ctx.spare } : {}), ...(ctx.retryAfterMs > 0 && knows('retry_after_ms') ? { retry_after_ms: Math.max(1000, Math.ceil(ctx.retryAfterMs)) } : {}) }, // v0.27, R-P7; v0.28, R-N18
      { t: 'settlement', final: true, ...settlementOut(ctx, { ...s, proof: null }) },
    ]);
  }

  /** [error(cut)] + settlement + evidence(final) (R-B7, R-K2). */
  function answered(ctx, s, proof, evidence, cutCode) {
    const frames = [];
    if (cutCode) frames.push({ t: 'error', code: P.errorCodeFor(cutCode, P.requestProto(ctx.request)), request_id: ctx.requestId });
    counters.inc('ended', ctx.fsm.state);
    if (cutCode) met(ctx, cutCode);
    else if (!evidence) met(ctx, ERR.INTERNAL);
    else if (proof === 'invalid' || proof === 'missing') met(ctx, `proof_${proof}`);
    if (!evidence) {
      // Evidence could not be signed (keys are in memory, so this should not happen). The grammar has no valid end
      // for an answer without evidence: the stream ends without a final frame and the client reports a cut. The
      // ledger already holds the settlement (R-B7); the result op answers with an internal error.
      counters.inc(ctx.refusals ?? 'refused', ERR.INTERNAL);
      log('request_end', { state: ctx.fsm.state, reason: ERR.INTERNAL });
      return ctx.out.end([...frames, { t: 'settlement', ...settlementOut(ctx, { ...s, proof }) }]);
    }
    remember(ctx.requestId, { evidence, ...(ctx.enclave?.by_phala_rule ? { phalaRule: true } : {}), ...(ctx.buildRuleEvidence ? { buildRule: true } : {}) }, ctx.largeEvidence);
    counters.inc('proof', proof);
    log('request_end', { state: ctx.fsm.state, reason: 'ok', proof });
    frames.push({ t: 'settlement', ...settlementOut(ctx, { ...s, proof }) }, evidence);
    return ctx.out.end(frames);
  }

  /**
   * An unexpected exception inside the pipeline. Every reservation still reaches an end (section 4) and every
   * request still gets a final frame (R-B7): not forwarded → refused, charge 0 (I4a); forwarded and not streamed
   * → refused, charged the provider's report, else our count if tokens were generated, else {0,0} (R-B0);
   * streamed → settled none_partial. Logged by state
   * and code only (G5).
   */
  async function internalEnd(ctx) {
    const { fsm, out, requestId } = ctx;
    log('internal_error', { state: fsm.state, reason: ERR.INTERNAL });
    if (!fsm.ended) out.flush(); // a batch still buffered goes out now, so state and frames agree from here on
    const streamed = fsm.path.includes(S.Streaming);
    let s = null;
    try {
      if (ctx.reserved && !ctx.ledgerEnded) {
        s =
          ctx.forwarded && streamed
            ? await ledger.settle({ request_id: requestId, trialLowerBound: ctx.trialLowerBound, usage: ctx.billed ?? null, estimate: { ...ctx.counted }, proof: 'none_partial', outcome: 'settled' })
            : await ledger.refuse({
                request_id: requestId,
                reason: ERR.INTERNAL,
                // R-B0: the provider's report; else, if it generated tokens, our count; else nothing billed.
                trialLowerBound: ctx.trialLowerBound,
                usage: !ctx.forwarded ? null : ctx.billed ?? (ctx.counted.output_tokens > 0 ? null : NOTHING_BILLED),
                estimate: ctx.forwarded && !ctx.billed && ctx.counted.output_tokens > 0 ? { ...ctx.counted } : null,
              });
        ctx.ledgerEnded = true;
      }
    } catch {
      // The ledger could not record the end: the reservation stays held and R-B4 resolves it at the next boot.
    }
    if (!fsm.ended) fsm.state = streamed ? S.Settled : S.Refused; // the failed edge is not retried
    counters.inc(ctx.refusals ?? 'refused', ERR.INTERNAL);
    met(ctx, ERR.INTERNAL);
    if (!s) {
      counters.inc('ended', fsm.state);
      // No settlement to send. Before any data: one final error frame. After data the grammar has no end without a
      // settlement, so the stream ends without a final frame (the client reports a cut and asks the result op later).
      return out.end(streamed ? [] : [{ t: 'error', code: ERR.INTERNAL, final: true }]);
    }
    if (!streamed) return refusedAfterAdmission(ctx, ERR.INTERNAL, s);
    // Streamed: a cut answer (grammar: error(internal) settlement(none_partial) evidence).
    return answered(ctx, s, 'none_partial', buildEvidence(ctx, 'none_partial'), ERR.INTERNAL);
  }

  /** The account as kept with own refusals (memory and disk): a hash, never the account id itself. */
  const ownKey = (accountId) => createHash('sha256').update('idyl-gw-own-refusal\0').update(String(accountId)).digest('hex').slice(0, 32);

  /** Own refusals older than twice the replay window are dropped (monotonic clock, like opsSeen). Time-ordered: stops at
   *  the first one still young, so the common call costs O(1). */
  function pruneOwn() {
    const t1 = (opsClock = Math.max(opsClock, now()));
    for (const [k, v] of ownRefusals) {
      if (v.at >= t1 - 2 * REPLAY_WINDOW_MS) break;
      ownRefusals.delete(k);
      const n = (ownPerAccount.get(v.account) || 1) - 1;
      if (n <= 0) ownPerAccount.delete(v.account);
      else ownPerAccount.set(v.account, n);
    }
    return t1;
  }

  /**
   * R-G8 fail closed. An own refusal that cannot be kept (share or overall cap full) could be admitted by a later
   * replay of its envelope, so its issued_at becomes the account's watermark: an envelope issued at or before it is
   * refused the same way (rate_limited, not kept). A replay carries the envelope's issued_at, so it is refused while the
   * watermark lasts, and G7 refuses it as expired after that. Newer chats are served (an honest user is not locked out
   * by a full share: each refusal that cannot be kept raises the watermark again). A client never resends a
   * rate_limited request_id (idyl-protocol's errors.js: retry with a new id), so only replays meet the watermark.
   */
  function ownBlocked(account, issuedAt) {
    return issuedAt <= (ownWatermark.get(ownKey(shareOf(account))) ?? -Infinity);
  }

  /** Raise an account's watermark (memory only: see ownWatermark). */
  function raiseWatermark(a, w) {
    if (w > (ownWatermark.get(a) ?? -Infinity)) ownWatermark.set(a, w);
  }

  /**
   * Keep an own refusal for twice the replay window, in memory and in ownStore. Bounded per account (R-P7: one
   * account's flood cannot push out others' entries) and overall. When either is full the refusal is not kept and its
   * issued_at raises the account's watermark (ownBlocked), so the refused request can never be admitted later.
   */
  function keepOwnRefusal(requestId, account, code, settlement, issuedAt) {
    const t1 = pruneOwn();
    const a = ownKey(shareOf(account)); // counted per share: an API key's flood leaves the sign-ins theirs
    if ((ownPerAccount.get(a) || 0) >= t.ownRefusalsPerAccount || ownRefusals.size >= t.ownRefusalsMax) return raiseWatermark(a, issuedAt);
    ownRefusals.set(requestId, { account: a, at: t1, code, settlement });
    ownPerAccount.set(a, (ownPerAccount.get(a) || 0) + 1);
    if (ownStore) durably('own', () => ownStore.append(requestId, { own: { a, at: t1, code, s: settlement } }));
  }

  /**
   * An own refusal of an earlier boot (ownStore record), back into the table, so the client's resend (re-sealed to this
   * boot) or `result` gets it; malformed, aged-out or past-the-cap lines are skipped (no watermark needed: an earlier
   * boot's envelope cannot be opened here).
   */
  function loadOwnRefusal(requestId, o) {
    if (!o || typeof o.a !== 'string' || !Number.isFinite(o.at) || !ERR_VALUES.has(o.code) || !o.s || typeof o.s !== 'object') return;
    if (ownRefusals.has(requestId) || o.at < now() - 2 * REPLAY_WINDOW_MS) return; // aged out: never takes a slot
    if (ownRefusals.size >= t.ownRefusalsMax) return;
    ownRefusals.set(requestId, { account: o.a, at: o.at, code: o.code, settlement: o.s });
    ownPerAccount.set(o.a, (ownPerAccount.get(o.a) || 0) + 1);
  }

  /** A refusal the gateway ended itself before any reservation (own R-P7 limit), memory or an earlier boot: known | 'other' | null. */
  function ownRefusal(requestId, accountId) {
    const m = ownRefusals.get(requestId);
    if (!m) return null;
    if (m.account !== ownKey(accountId) && m.account !== ownKey(shareOf({ id: accountId, via: 'api_key' }))) return 'other';
    return { status: 'done', settlement: m.settlement, reason: m.code };
  }

  /** Sealed → [*] (R-G8): recorded outcome, nothing reserved or forwarded. Frames as the original ended. */
  function replayed(ctx, known) {
    if (ctx.plain) return refuseEarly(ctx, ERR.IN_PROGRESS); // a twin with the same Idempotency-Key got there first (plainId)
    if (known.status === 'in_progress') return refuseEarly(ctx, ERR.IN_PROGRESS, true);
    if (!fitsClient(ctx.requestId, ctx.request)) return refuseEarly(ctx, ERR.UNKNOWN_REQUEST, true);
    ctx.fsm.to(S.Replayed);
    counters.inc('replays_answered');
    counters.inc('ended', S.Replayed);
    log('request_end', { state: S.Replayed, reason: 'ok' });
    return ctx.out.end(recordedFrames(ctx, ctx.requestId, known.settlement, known.reason));
  }

  /** Replay of an ended request: refusal = error + settlement(final); answer = settlement + evidence(final). */
  function recordedFrames(ctx, requestId, settlement, reason = null) {
    const rec = recorded.get(requestId);
    const s = settlementOut(ctx, settlement);
    if (s.proof === null) return [{ t: 'error', code: P.errorCodeFor(rec?.code ?? replayCode(reason) ?? ERR.INTERNAL, P.requestProto(ctx.request)), request_id: requestId }, { t: 'settlement', final: true, ...s }];
    if (rec?.evidence) {
      let ev = rec.evidence;
      if (rec.evidenceRef && !(rec.phalaRule && P.requestProto(ctx.request) < P.PHALA_STABLE_SINCE) && !rec.evidenceParted && !(rec.buildRule && P.requestProto(ctx.request) < P.BUILD_RULE_SINCE)) {
        const b64 = evidenceOf(rec.evidenceRef);
        if (b64 === undefined) counters.inc('alert', 'provider_evidence_evicted');
        else {
          evidenceStore.delete(rec.evidenceRef);
          evidenceStore.set(rec.evidenceRef, b64); // refreshed on use
        }
        ev = { ...rec.evidence, provider_evidence: b64 ?? null };
      }
      return [{ t: 'settlement', ...s }, ev]; // possibly an earlier boot's bundle: the client checks it against that boot
    }
    // No evidence exists or is kept: a reservation R-B4 settled at boot (no answer was ever completed), an answer whose
    // record was lost or evicted. R-B7: the client still learns the recorded charge. The v0 grammar allows a
    // settlement without evidence only as error + settlement(final, proof null), so the proof is reported null.
    return [{ t: 'error', code: ERR.INTERNAL, request_id: requestId }, { t: 'settlement', final: true, ...s, proof: null }];
  }

  /**
   * A recorded bundle is served as it was signed (never re-signed): one signed for a newer client than the one
   * asking (an app downgraded on the device) cannot be served to it (idyl-protocol: evidenceFitsProto; unknown_request).
   */
  function fitsClient(target, request) {
    const body = recorded.get(target)?.evidence?.bundle?.body;
    return !body || P.evidenceFitsProto(body, P.requestProto(request));
  }

  /** R-B7: a client that missed the settlement frame asks by request_id (owner only). */
  async function opResult(ctx, account) {
    const target = ctx.request.payload.request_id;
    // read before the await: a chat that ends during the lookup still answers in_progress (the retry finds its record)
    const flying = chatInFlight.get(target) === account.id;
    const k0 = await ledger.lookup(target, account.id);
    const own = ownRefusal(target, account.id);
    const k = k0 ?? (own === 'other' ? null : own);
    if (!k && flying) return refuseEarly(ctx, ERR.IN_PROGRESS); // R-G8, before its reservation
    if (!k) return refuseEarly(ctx, ERR.UNKNOWN_REQUEST);
    if (k.status === 'in_progress') return refuseEarly(ctx, ERR.IN_PROGRESS);
    if (!fitsClient(target, ctx.request)) return refuseEarly(ctx, ERR.UNKNOWN_REQUEST);
    ctx.fsm.to(S.Replayed);
    counters.inc('ended', S.Replayed);
    return ctx.out.end(recordedFrames(ctx, target, k.settlement, k.reason));
  }

  /**
   * v0.2 op evidence.get (R-K2): part `part` of the provider evidence of one of this account's answers, as long as it
   * is kept (evidenceStore, most recently used). The parts join to the signed provider_attestation_hash
   * (idyl-protocol's splitProviderEvidence). Not charged; another account's request or evidence no longer kept →
   * unknown_request.
   */
  async function opEvidencePart(ctx, account) {
    const { request_id: target, part } = ctx.request.payload;
    const k = await ledger.lookup(target, account.id); // owner only (null for another account's request)
    const rec = recorded.get(target);
    const h = rec?.evidence?.bundle?.body?.provider_attestation_hash;
    if (!evidenceLimiter.take(shareOf(account)).ok) return refuseEarly(ctx, ERR.RATE_LIMITED); // R-P7
    if (rec?.phalaRule && P.requestProto(ctx.request) < P.PHALA_STABLE_SINCE) return refuseEarly(ctx, ERR.UNKNOWN_REQUEST);
    if (rec?.buildRule && P.requestProto(ctx.request) < P.BUILD_RULE_SINCE) return refuseEarly(ctx, ERR.UNKNOWN_REQUEST); // as buildEvidence
    const b64 = k && h && rec.evidenceRef === h ? evidenceOf(h) : undefined;
    if (b64 === undefined) {
      if (k && h && rec?.evidenceRef === h) counters.inc('alert', 'provider_evidence_evicted');
      return refuseEarly(ctx, ERR.UNKNOWN_REQUEST);
    }
    evidenceStore.delete(h);
    evidenceStore.set(h, b64); // refreshed on use
    // one decode per evidence, not per part: a few decoded buffers kept, most recently used
    let raw = decodedEvidence.get(h);
    if (raw) decodedEvidence.delete(h);
    else raw = Buffer.from(b64, 'base64');
    decodedEvidence.set(h, raw);
    while (decodedEvidence.size > DECODED_EVIDENCE_KEPT) decodedEvidence.delete(decodedEvidence.keys().next().value);
    const size = P.LIMITS.EVIDENCE_PART_BYTES;
    const parts = Math.ceil(raw.length / size);
    if (part >= parts) return refuseEarly(ctx, ERR.BAD_REQUEST);
    // the same payload as idyl-protocol's splitProviderEvidence(target, b64)[part], built for the one part asked
    return opResultFrame(ctx, { request_id: target, provider_attestation_hash: h, part, parts, data: raw.subarray(part * size, (part + 1) * size).toString('base64') });
  }

  /** Not a model request: answered from state, nothing reserved or forwarded (the diagram's Sealed → [*]). */
  function opResultFrame(ctx, d0) {
    ctx.keepResult?.(d0);
    // Compatibility rule (idyl-protocol): the result in the client's version's shape, checked as that client will check it (one
    // inconsistent field makes a client refuse the whole result)
    const proto = P.requestProto(ctx.request);
    let d;
    try {
      d = P.resultFor(ctx.request.op, d0, proto);
      P.checkResult(ctx.request.op, d, { proto });
    } catch {
      counters.inc('alert', 'result_shape_refused');
      log('alert', { alert: 'result_shape_refused', offering: ctx.request.op === 'catalog' ? failingOffering(d0, proto) : undefined });
      return refuseEarly(ctx, ERR.INTERNAL);
    }
    ctx.fsm.to(S.Replayed);
    return ctx.out.end([{ t: 'result', final: true, d }]);
  }

  /** The first catalog offering idyl-protocol's check refuses on its own (its id: measured config, content-free), or undefined. */
  function failingOffering(d0, proto) {
    for (const o of d0?.offerings ?? []) {
      try {
        P.checkResult('catalog', P.resultFor('catalog', { offerings: [o] }, proto), { proto });
      } catch {
        return o?.id;
      }
    }
    return undefined;
  }

  /**
   * Ops other than chat. G7 "request_id not known (known → recorded result, R-G8)": the ledger records chat only, so
   * these ids are kept in memory for the replay window (older envelopes fail G7's issued_at check anyway).
   */
  async function opOnce(ctx, account) {
    const id = ctx.requestId;
    // Read-only ops (result, account) change nothing: a replay re-reads, and they are not kept.
    if (ctx.request.op === 'result') return opResult(ctx, account);
    // v0.11: the account's history and sign-ins belong to a signed-in person, never to an API key; v0.14: nor its balance
    if (P.SESSION_OPS.includes(ctx.request.op) && account.via !== 'session') return refuseEarly(ctx, ERR.SESSION_REQUIRED);
    if (ctx.request.op === 'account') {
      const proto = P.requestProto(ctx.request);
      const trialFloor = (margin) => firstChatFloor(catalog, trialCosts, margin, knownRoutes, account, proto);
      const a = await ledger.account(account.id, { trialFloor });
      const openConsent = openConsentVersion && { version: openConsentVersion, since: saidYes(a.open_consent?.version) ? a.open_consent.since : null };
      const covers = trialCosts && a.trial && proto >= COVERS_SINCE ? trialCovers({ catalog, prices: trialCosts, pictures: pictures?.spec, captcha: captcha?.spec, dictation: dictation?.spec, search: search?.spec }) : undefined;
      if (a.trial?.state === 'busy' && isLeft(account.id)) a.trial.state = 'active'; // the next message waits for what was stopped
      return opResultFrame(ctx, accountResult(trialCosts ? { ...a, covers } : { ...a, trial: undefined }, proto, termsVersion, ledger.usageTotals?.(account.id), openConsent));
    }
    if (ctx.request.op === 'evidence.get') return opEvidencePart(ctx, account);
    if (ctx.request.op === 'task.get') return opTaskGet(ctx, account);
    if (Object.hasOwn(ACCOUNT_READS, ctx.request.op)) return opAccountRead(ctx, account);
    const endAll = ctx.request.op === 'sessions.end_all';
    const keyOp = ctx.request.op.startsWith('keys.');
    const terms = ctx.request.op === 'terms.accept';
    const openYes = ctx.request.op === 'open.consent';
    const errors = ctx.request.op === 'errors.report';
    if (!endAll && !keyOp && !terms && !openYes && !errors && !ctx.request.op.startsWith('task.')) return refuseEarly(ctx, ERR.UNKNOWN_OP);
    // One clock reading for G7's window and for pruning: an envelope that passed G7 before the awaits above may
    // have expired since; checked again here with the same time the memory is pruned with.
    const t1 = (opsClock = Math.max(opsClock, now())); // never runs backward (a clock step back cannot reopen ids)
    if (Math.abs(t1 - ctx.request.issued_at) > REPLAY_WINDOW_MS) return refuseEarly(ctx, ERR.EXPIRED, true);
    const cutoff = t1 - 2 * REPLAY_WINDOW_MS;
    for (const [k, v] of opsSeen) {
      if (v.at >= cutoff) break;
      opsSeen.delete(k);
      const n = (opsPerAccount.get(v.account) || 1) - 1;
      if (n <= 0) opsPerAccount.delete(v.account);
      else opsPerAccount.set(v.account, n);
    }
    for (const [acct, w] of opsWatermark) if (w < t1 - REPLAY_WINDOW_MS) opsWatermark.delete(acct);
    const seen = opsSeen.get(id);
    if (seen) {
      if (seen.account !== account.id) return refuseEarly(ctx, ERR.BAD_REQUEST, true);
      if (!seen.frames) return refuseEarly(ctx, ERR.IN_PROGRESS, true);
      counters.inc('replays_answered');
      counters.inc('ended', S.Replayed);
      // a result is shaped again for the resend's protocol version (Compatibility rule: a client resent after an
      // update or a downgrade gets the fields its version knows), from the result as first built
      if (seen.d0 !== undefined) return opResultFrame(ctx, seen.d0);
      ctx.fsm.to(S.Replayed);
      // an error code shaped again for the resend's version too (Compatibility rule 5)
      const proto = P.requestProto(ctx.request);
      return ctx.out.end(seen.frames.map((f) => (f.t === 'error' ? { ...f, code: P.errorCodeFor(f.code, proto) } : { ...f })));
    }
    // Bounded memory without reopening replays. Every id that is answered, also by a rate refusal, is recorded
    // (its answer is its recorded result). When the account's share or the whole table is full, the op is refused
    // WITHOUT being recorded, and its issued_at becomes a watermark: no op of that account issued at or before it
    // is accepted later, so the refused envelope can never run.
    const issued = ctx.request.issued_at;
    if (issued <= (opsWatermark.get(account.id) ?? -Infinity)) return refuseEarly(ctx, ERR.RATE_LIMITED);
    if ((opsPerAccount.get(account.id) || 0) >= OPS_SEEN_PER_ACCOUNT) {
      opsWatermark.set(account.id, Math.max(issued, opsWatermark.get(account.id) ?? -Infinity));
      return refuseEarly(ctx, ERR.RATE_LIMITED);
    }
    if (opsSeen.size >= t.opsSeenMax) {
      // The refused envelope is bound to its account, so that account's watermark is enough (R-P7: per account).
      opsWatermark.set(account.id, Math.max(issued, opsWatermark.get(account.id) ?? -Infinity));
      return refuseEarly(ctx, ERR.RATE_LIMITED);
    }
    const entry = { account: account.id, at: t1, frames: null, d0: undefined };
    opsSeen.set(id, entry);
    opsPerAccount.set(account.id, (opsPerAccount.get(account.id) || 0) + 1);
    ctx.keepResult = (d0) => (entry.d0 = d0); // opResultFrame: the version-free result, for replays
    const end = ctx.out.end;
    ctx.out.end = (frames) => {
      if (frames.at(-1)?.t !== 'result') entry.d0 = undefined; // ended with an error: replayed as recorded
      entry.frames = frames.map((f) => (f.t === 'error' && ctx.errorCode0 ? { ...f, code: ctx.errorCode0 } : { ...f }));
      return end(frames);
    };
    if (!opsLimiter.take(shareOf(account)).ok) return refuseEarly(ctx, ERR.RATE_LIMITED); // recorded as its result
    if (terms) return opAcceptTerms(ctx, account);
    if (openYes) return opOpenConsent(ctx, account);
    if (errors) return opResultFrame(ctx, errorCounts.report(account.id, ctx.request.payload));
    return keyOp ? opKey(ctx, account, entry) : endAll ? opEndSessions(ctx, account) : opTask(ctx, account);
  }

  /**
   * login.* ops, once per request_id (G7, R-G8). They carry no credential, so there is no account to scope the memory
   * to. A recorded answer is replayed only to the same request (same request hash: the same proof, which only its
   * sender has); the same id with another request is bad_request, so a leaked request_id never hands over a session.
   * The key leaves out issued_at, so it binds the request (its proof) rather than one envelope: after the entry is
   * pruned (2 × window) the same request with a fresh issued_at runs again, which only its sender can do and which
   * fails on the spent nonce or code (a start sends one more email, within the limits).
   * The gateway's limits (login.js) run BEFORE an id is recorded, so a flood refused by them takes no table slot;
   * only ops that passed the overall limit are recorded, which bounds the table (LOGIN_SEEN_MAX).
   */
  async function loginOnce(ctx) {
    const id = ctx.requestId;
    const t1 = (opsClock = Math.max(opsClock, now()));
    // same clock for the window and the pruning, as in opOnce: a clock step back cannot reopen an id
    if (Math.abs(t1 - ctx.request.issued_at) > REPLAY_WINDOW_MS) return refuseEarly(ctx, ERR.EXPIRED, true);
    if (ctx.request.op === 'login.methods') { // a read: asked again it is read again, so it takes no place among the sign-ins below
      const over = login.limit(ctx.request.op, ctx.request.payload, ctx.sink.peer ?? null);
      return over ? refuseEarly(ctx, over) : opResultFrame(ctx, (await login.run(ctx.request.op, ctx.request.payload)).d);
    }
    // the request without issued_at: a client's blind resend with a new issued_at is the same request (its proof is in
    // the payload, which only the sender has)
    const sameAs = P.requestHash({ ...ctx.request, issued_at: 0 });
    const cutoff = t1 - 2 * REPLAY_WINDOW_MS;
    for (const [k, v] of loginSeen) {
      if (v.at >= cutoff) break;
      loginSeen.delete(k);
    }
    const seen = loginSeen.get(id);
    if (seen) {
      if (seen.requestHash !== sameAs) return refuseEarly(ctx, ERR.BAD_REQUEST, true);
      if (!seen.frames) return refuseEarly(ctx, ERR.IN_PROGRESS, true);
      ctx.fsm.to(S.Replayed);
      counters.inc('replays_answered');
      counters.inc('ended', S.Replayed);
      return ctx.out.end(seen.frames.map((f) => ({ ...f })));
    }
    const limited = login.limit(ctx.request.op, ctx.request.payload, ctx.sink.peer ?? null);
    if (limited) return refuseEarly(ctx, limited); // not recorded: a resend is limited again or runs once
    if (loginSeen.size >= t.loginSeenMax) return refuseEarly(ctx, ERR.RATE_LIMITED);
    const entry = { at: t1, requestHash: sameAs, frames: null };
    loginSeen.set(id, entry);
    const end = ctx.out.end;
    ctx.out.end = (frames) => {
      entry.frames = frames.map((f) => ({ ...f }));
      return end(frames);
    };
    const r = await login.run(ctx.request.op, ctx.request.payload, ctx.sink.peer ?? null);
    if (r.code) return refuseEarly(ctx, r.code);
    return opResultFrame(ctx, r.d);
  }

  // v0.11 reads: from the ledger's committed state (usage.list also its archive). Not recorded (a replay re-reads).
  const ACCOUNT_READS = {
    'usage.list': async (account, p) => {
      const { entries, next } = await ledger.usage(account.id, { limit: p.limit ?? 50, before: p.before ?? null });
      return { entries: entries.map(({ offering_id, amount, ...e }) => ({ ...e, offering: offering_id, charge: amount })), next };
    },
    'keys.list': async (account) => ({ keys: await ledger.apiKeys.list(account.id) }),
    'credits.list': async (account) => ledger.credits(account.id, { limit: P.LIMITS.ACCOUNT_LIST_MAX }),
    'sessions.list': async (account, _p, cred) => ledger.sessions(account.id, cred.value, { limit: P.LIMITS.ACCOUNT_LIST_MAX }),
    // what this gateway enforces: the same constants its limiters use
    limits: async () => ({
      requests_per_minute: t.requestsPerMinute, concurrent_requests: ACCOUNT_CONCURRENT_REQUESTS, account_ops_per_minute: ACCOUNT_OPS_PER_MINUTE,
      api_keys_requests_per_minute: t.keysRequestsPerMinute, api_keys_concurrent_requests: API_KEYS_CONCURRENT_REQUESTS,
      first_token_timeout_ms: t.firstToken, total_timeout_ms: 86_400_000 /* none (R-B3); the field is for older pages */, answer_max_tokens: P.LIMITS.ANSWER_MAX_TOKENS, silence_timeout_ms: t.silence, max_request_bytes: P.LIMITS.MAX_REQUEST_BYTES,
      session_ttl_ms: SESSION_TTL_MS, active_api_keys: API_KEYS_ACTIVE_MAX, ...(apiUrl() ? { api_url: apiUrl() } : {}),
      ...(errorCounts.isOn() ? { error_counts: true } : {}),
    }),
  };
  // v0.12: crypto top-ups. Session only (SESSION_OPS). Without them the page says that adding funds is not available.
  for (const op of P.TOPUP_OPS) {
    ACCOUNT_READS[op] = async (account, p, _cred, peer) => {
      if (topup && op === 'topup.address' && termsVersion && !acceptedOf(termsVersion, (await ledger.account(account.id))?.terms).top_up) throw Object.assign(new Error('terms'), { code: 'terms_required' });
      if (topup) return topup.ops[op](account.id, p, { peer });
      if (op === 'topup.networks') return { enabled: false, up: false, paused: false, at_once_usd_micro: null, min_usd_micro: null, dust_usd_micro: null, networks: [] };
      throw Object.assign(new Error('off'), { code: 'topup_unavailable' });
    };
  }
  async function opAccountRead(ctx, account) {
    if (!(P.TOPUP_OPS.includes(ctx.request.op) ? topupLimiter : accountReadLimiter).take(shareOf(account)).ok) return refuseEarly(ctx, ERR.RATE_LIMITED);
    let d;
    try {
      d = await ACCOUNT_READS[ctx.request.op](account, ctx.request.payload, ctx.request.cred, ctx.sink.peer ?? null);
    } catch (e) {
      return refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.INTERNAL);
    }
    return opResultFrame(ctx, d);
  }

  /**
   * session.end: sign out the asking session. Before G1, so that asking again (its session is over by then) or from a
   * suspended account gets the same answer, which says nothing about whether the token was ever valid. Only a holder of
   * a live token changes anything, once, so it needs no replay record and no limiter. An answer already coming in is
   * finished and charged as usual.
   */
  async function opEndSession(ctx) {
    const { cred } = ctx.request;
    if (cred?.kind !== 'session') return refuseEarly(ctx, ERR.SESSION_REQUIRED);
    try {
      return opResultFrame(ctx, await ledger.endSession(cred.value));
    } catch (e) {
      return refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.INTERNAL);
    }
  }

  /**
   * sessions.end_all: sign out everywhere, once per request_id (opOnce). An answer already coming in is finished and
   * charged as usual. A resend after it is auth_failed (its own session ended too), which a client reads as signed out.
   */
  async function opEndSessions(ctx, account) {
    try {
      return opResultFrame(ctx, await ledger.endSessions(account.id));
    } catch (e) {
      return refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.INTERNAL);
    }
  }

  /**
   * keys.create / keys.update / keys.revoke (R-U3, v0.14), once per request_id (opOnce). The key is in this one answer
   * only: the recorded outcome a resend gets is unknown_request, so the gateway keeps no key, not even in memory for the
   * replay window. A client that lost the answer sees the key in keys.list, revokes it and makes another.
   */
  async function opKey(ctx, account, entry) {
    const { op, payload: p } = ctx.request;
    let d;
    try {
      if (op === 'keys.revoke') d = await ledger.apiKeys.revoke(account.id, p.key_id);
      else if (op === 'keys.update') d = await ledger.apiKeys.update(account.id, p.key_id, { label: p.label, limit: p.limit });
      else d = await ledger.apiKeys.create(account.id, p.label, p.limit ?? null);
    } catch (e) {
      return refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.INTERNAL);
    }
    if (op === 'keys.create') {
      ctx.keepResult = null;
      const send = ctx.out.end;
      ctx.out.end = (frames) => {
        const r = send(frames);
        if (frames.at(-1)?.t === 'result') {
          entry.d0 = undefined;
          entry.frames = [{ t: 'error', final: true, code: ERR.UNKNOWN_REQUEST }];
        }
        return r;
      };
    }
    return opResultFrame(ctx, d);
  }

  /** terms.accept: only the version in force, answered once it is durable in the ledger. */
  async function opAcceptTerms(ctx, account) {
    const { version, where } = ctx.request.payload;
    if (version !== termsVersion) return refuseEarly(ctx, ERR.TERMS_NOT_CURRENT);
    try {
      return opResultFrame(ctx, await ledger.acceptTerms({ account_id: account.id, version, where }));
    } catch (e) {
      return refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.INTERNAL);
    }
  }

  /** open.consent (R-O4): yes to the warning in force, or null: taken back, which is always possible. Answered once it is durable. */
  async function opOpenConsent(ctx, account) {
    const { version } = ctx.request.payload;
    if (version !== null && version !== openConsentVersion) return refuseEarly(ctx, ERR.CONSENT_NOT_CURRENT);
    try {
      return opResultFrame(ctx, await ledger.openConsent({ account_id: account.id, version }));
    } catch (e) {
      return refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.INTERNAL);
    }
  }

  async function opTask(ctx, account) {
    const p = ctx.request.payload;
    // a task with no limit (budget_cap null) is a v0.6 feature: a client that declares an older protocol cannot read
    // the null cap back, so it is refused before the ledger
    if (p.budget_cap === null && P.requestProto(ctx.request) < 6) return refuseEarly(ctx, ERR.BAD_REQUEST);
    let r;
    try {
      if (ctx.request.op === 'task.open') r = await ledger.task.open({ account_id: account.id, cap: p.budget_cap });
      else if (ctx.request.op === 'task.update') r = await ledger.task.update({ account_id: account.id, task_id: p.task_id, cap: p.budget_cap });
      else r = await ledger.task.close({ account_id: account.id, task_id: p.task_id });
    } catch (e) {
      return refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.BAD_REQUEST);
    }
    return opResultFrame(ctx, { task_id: r.task_id, budget_cap: r.budget_cap, spent: r.spent, held: r.held, closed: r.open === false || r.closed === true });
  }

  /**
   * task.get (v0.5, the desktop client's request): the caller's own task as it stands, from the ledger's committed
   * state. Read only, like account and result: not recorded (a replay re-reads), not charged; rate-limited per account
   * like evidence.get (R-P7). Unknown or another account's task → unknown_task (the ledger returns null for both: no
   * existence oracle). Integer USD micro-units; no task_id, request ids or content in the answer.
   */
  async function opTaskGet(ctx, account) {
    if (!taskGetLimiter.take(shareOf(account)).ok) return refuseEarly(ctx, ERR.RATE_LIMITED);
    let r;
    try {
      r = await ledger.task.get({ account_id: account.id, task_id: ctx.request.payload.task_id });
    } catch (e) {
      return refuseEarly(ctx, PRE_LEDGER[e?.code] ?? ERR.INTERNAL);
    }
    if (!r) return refuseEarly(ctx, ERR.UNKNOWN_TASK);
    const closed = r.open === false || r.closed === true;
    return opResultFrame(ctx, { cap: r.budget_cap, spent: r.spent, held: r.held, status: closed ? 'closed' : 'open' });
  }

  /** provider-tee's routes (E5: provider-tee already shows a slow route down). */
  async function routesMap(proto = P.PROTOCOL_MINOR) {
    const list = await providers.routes();
    const routes = choice.observe(list instanceof Map ? list : new Map(list.map((r) => [r.id, r])));
    return proto >= P.PHALA_STABLE_SINCE ? routes : new Map([...routes].filter(([,r])=>!r.stable_only));
  }

  /** Section 10: counts each time a fast offering starts or stops counting as fast (R-C3). */
  const fastWas = new Map();
  function fastChanges() {
    for (const o of catalog.values()) {
      if (o.tier !== 'fast') continue;
      const is = o.routes.some((id) => fast.qualifies(o, id));
      if (fastWas.has(o.id) && fastWas.get(o.id) !== is) counters.inc('fast_changes', is ? 'qualified' : 'withdrawn');
      fastWas.set(o.id, is);
    }
  }

  /** E5: report a first-token timeout to provider-tee; never throws (a report must not change the refusal). */
  function reportSlow(route, signal) {
    try {
      providers.reportFirstTokenTimeout?.(route, { signal });
    } catch {
      /* provider-tee's state only */
    }
  }

  // ------------------------------------------------------------------------------------------------------
  // Draining (section 4: planned restart)

  /**
   * Admit nothing new (plain "draining"), let in-flight requests finish within their own bound, then the
   * ledger's drain: it waits until no reservation is held and the last checkpoint is anchored. Resolves
   * { orphaned } = requests still running when drainMax passed (0 normally). The ledger's drain runs either
   * way, so the process never exits with a reservation held while the ledger can still end it.
   */
  async function drain() {
    draining = true;
    ledger.stopUsage?.(); // history reads never hold a drain (requests in flight do)
    gwProbe.stop(); // E5: no gateway probe runs during or after the drain
    log('draining', { inflight: inflight.size });
    // Policy (2026-12-15): a release pauses service for at most 10 min. Requests still running when that bound
    // nears (less the bounded read to close and a settle margin) are cut, and told why.
    const cutAt = setTimeout(() => {
      for (const abort of cutters.keys()) abort(ERR.GATEWAY_UPDATE);
    }, Math.max(0, t.drainPause - t.abortRead - 60_000));
    let timer;
    const timedOut = await Promise.race([
      (async () => {
        while (inflight.size) await Promise.allSettled([...inflight]);
        return false;
      })(),
      new Promise((r) => (timer = setTimeout(() => r(true), t.drainMax))),
    ]);
    clearTimeout(timer);
    clearTimeout(cutAt);
    const orphaned = timedOut ? inflight.size : 0;
    await ledger.drain();
    log('drained', { inflight: inflight.size });
    return { orphaned };
  }

  /**
   * The operator's door (admin op `door`): closed, new questions are refused as in a drain ("draining", free) and what runs goes on.
   * At DOOR_CUT_MS a text answer that still runs is cut and told why, but never one whose cut would leave a bill with IDYL (R-B0):
   * a route with abort_bills_all, and a picture, which costs the person nothing when we cut it. Those are counted on in `answers`, and
   * the release tool waits. It opens by itself at DOOR_OPENS_MS and at every start. Closed twice: the times start again.
   */
  function door(closed) {
    if (closed !== undefined) {
      for (const timer of doorTimers) clearTimeout(timer);
      doorTimers = [];
      if (closed !== doorClosed) log(closed ? 'door_closed' : 'door_opened', { inflight: answers });
      doorClosed = closed;
      if (closed) {
        const cut = () => { for (const [abort, may] of cutters) if (may()) abort(ERR.GATEWAY_UPDATE); };
        doorTimers = [setTimeout(cut, t.doorCut), setTimeout(() => door(false), t.doorOpens)];
        for (const timer of doorTimers) timer.unref?.();
      }
    }
    return { closed: doorClosed, answers };
  }

  /** A new request during the switch: 'open' (served here), 'gone' (the next machine serves), 'late' (not decided in time). */
  function atDoor() {
    let timer;
    return Promise.race([waiting.promise, new Promise((r) => { timer = setTimeout(() => r('late'), t.switchWait); })]).finally(() => clearTimeout(timer));
  }

  /**
   * R-U8: reserved, and the last version was written before it was sent: it ends here at no cost and the app asks again by itself. The same
   * for the second way of a request whose first one gave nothing and bills nothing (a recording); that one had been sent, and the ledger wants to be told.
   */
  function notSent(ctx) {
    ledger.refuse({ request_id: ctx.requestId, reason: ERR.ANCHOR, usage: ctx.forwarded ? NOTHING_BILLED : null }).catch(() => {}); // a report: the next machine gives the money free
    ctx.ledgerEnded = true;
    return refuseEarly(ctx, ERR.ANCHOR);
  }

  /** What the hand-over needs of the gateway (handover-give.js). */
  const switching = {
    /** (1) From now on a new request waits at the door. */
    hold() {
      if (waiting || elsewhere) return;
      door(false); // its times end here: nothing is cut by them any more
      waiting = {};
      waiting.promise = new Promise((r) => (waiting.resolve = r));
    },
    /** Until nothing is half done: what still runs is at a provider and ends by itself. At most ms. */
    async halfDone(ms) {
      const until = performance.now() + ms;
      while ([...atWork].some((c) => !c.forwarded) && performance.now() < until) await new Promise((r) => setTimeout(r, 5));
    },
    /** It is decided: those who wait are served here, or sent to the next machine. */
    release(moved) {
      elsewhere = moved;
      waiting?.resolve(moved ? 'gone' : 'open');
      waiting = null;
    },
    /** R-U10: the time for the running answers is over; each is told why and paid as far as it was written. */
    cutAll() {
      for (const [abort, may] of cutters) if (may()) abort(ERR.GATEWAY_UPDATE);
    },
    /** A record that another machine wrote (handover-take.js). */
    takeRecords({ records = [], evidence = [] }) {
      for (const [h, b64] of evidence) if (typeof b64 === 'string') storeEvidence(h, b64);
      for (const [which, id, v] of records) {
        if (typeof id !== 'string' || !v || typeof v !== 'object') continue;
        if (which === 'own') {
          if (!v.own) continue;
          loadOwnRefusal(id, v.own);
          if (ownStore) durably('own', () => ownStore.append(id, v));
        } else {
          if (replayStore) durably('record', () => replayStore.append(id, v));
          keep(id, v);
        }
      }
    },
  };

  /** Providers that refuse for lack of our balance (provider-tee balance.js): for the operator only. */
  function noBalance() {
    try {
      const d = providers.describe?.()?.no_balance;
      return Array.isArray(d) ? d : [];
    } catch {
      return [];
    }
  }

  function slowRoutes() {
    try {
      const d = providers.describe?.()?.slow_routes;
      return Array.isArray(d) ? d : [];
    } catch {
      return [];
    }
  }

  return {
    handleSealed,
    handlePlain,
    plainCatalog,
    publicStatus,
    plainAuth,
    offers: (id) => catalog.has(id),
    /** R-V4a: a request was answered `busy` for the memory its body takes, before anything of it was opened (body-budget.js says why). */
    bodyRefused(why, where) {
      counters.inc('body_refused', why);
      errorCounts.saw({ kind: ERR.BUSY, where }); // R-E3; nothing of the request was read, so its model is not known
      if (why !== 'small_slow') counters.inc('alert', { slow: 'body_slow', small: 'body_small' }[why] ?? 'body_busy'); // a small one that stops halfway is a connection that was lost
    },
    /** All connections of the public port were taken, and one had to go (crowd.js). */
    crowded() {
      counters.inc('alert', 'connections_full');
    },
    /** R-E3: the OpenAI-compatible API answered an error before its request came this far (its own code). */
    plainRefused(code) {
      if (code !== 'service_unavailable') errorCounts.saw({ kind: PLAIN_KINDS[code] ?? ERR.BAD_REQUEST, op: 'none', where: 'api' }); // no room for a large body: bodyRefused has it
    },
    errorCounts,
    /** Whether somebody could top up right now: what a refusal for a low balance tells to do. */
    topupsNow: () => topup?.takes() ?? false,
    /** R-P7: the per-account request limit, for the OpenAI-compatible API's x-ratelimit headers. */
    rateLimit: { perMinute: t.keysRequestsPerMinute, burst: keysLimiter.capacity, refillPerSec: keysLimiter.refillPerSec },
    drain,
    door,
    ...switching,
    /** R-U8: a connection made now is not kept for a second request: that one may belong to the next machine. */
    get leaving() {
      return waiting !== null || elsewhere;
    },
    counters,
    get draining() {
      return draining || doorClosed;
    },
    get answers() {
      return answers;
    },
    get inflight() {
      return inflight.size;
    },
    /** E5: start the gateway probes due now (main.js timer; tests await it). */
    probeTick: () => gwProbe.tick(),
    /** R-C2: watch the route statuses and re-check a route that was down (main.js timer; tests await it). */
    routeTick: async () => {
      fastChanges();
      if (!draining && !fenced) await choice.tick(routesMap);
    },
    stopProbes: () => gwProbe.stop(),
    /** Pictures: the check ahead of the first request (main.js timer; tests await it). */
    pictureTick: async () => {
      if (draining || fenced) return;
      await Promise.all([pictures?.tick(), picturesOpen?.tick().then((alerts) => alerts.forEach(alert))]);
    },
    /** Dictation: the same for its two routes, and the try of a paused one. */
    dictationTick: async () => {
      if (!draining && !fenced) await dictation?.tick();
    },
    /** Content-free state for health: E5 slow routes, R-G6 grace use, R-C1 catalog check, R-C3 fast offerings not offered (as of the last routeTick). */
    healthState() {
      return {
        slow_routes: slowRoutes(),
        no_balance: noBalance(),
        tcb_grace_at: tcbGraceAt,
        tcb_grace_until: tcbGraceUntil,
        offerings_below_cost: catalog.belowCost?.length ?? 0,
        cached_below_cost: catalog.cachedBelowCost?.length ?? 0,
        offerings_cost_unknown: catalog.costUnknown?.length ?? 0,
        ...(pictures ? { pictures: pictures.health() } : {}),
        ...(picturesOpen ? { pictures_open: picturesOpen.health() } : {}),
        ...(studio ? { studio: studio.health() } : {}),
        ...(dictation ? { dictation: dictation.health() } : {}),
        ...(captcha ? { captcha: captcha.health() } : {}),
        answer_ends: Object.fromEntries([...answerEnds].map(([id, n]) => [id, { ...n }])),
        fast_withdrawn: [...fastWas].filter(([, is]) => !is).map(([id]) => id),
      };
    },
    /** Sizes of the in-memory tables (counts and bytes only; health and the soak test check they stay bounded). */
    memory() {
      return { recorded: recorded.size, recorded_bytes: recordedBytes, login_seen: loginSeen.size, evidence: evidenceStore.size, evidence_bytes: evidenceBytes, decoded_evidence: decodedEvidence.size, ops_seen: opsSeen.size, own_refusals: ownRefusals.size, concurrent: concurrent.size };
    },
  };
}

/** idyl-protocol's account result shape from the ledger's account view, for a client of version `proto` (v0.9: no
 *  'google' for an older client, whose closed shape would refuse it). */
function accountResult(a, proto, termsVersion, usage, openConsent) {
  const terms = acceptedOf(termsVersion, a.terms);
  return {
    account_id: a.account_id ?? a.id,
    balance_usd_micro: Math.max(0, a.balance_usd_micro),
    ...(a.balance_usd_micro < 0 && proto >= 12 ? { owed_usd_micro: -a.balance_usd_micro } : {}), // below zero: a top-up was taken back
    quota_tokens_left: a.quota_tokens_left ?? 0,
    login_methods: P.loginMethodsFor(a.login_methods, proto),
    blocked_providers: a.blocked_providers ?? [],
    ...(terms ? { terms } : {}),
    ...(openConsent ? { open_consent: openConsent } : {}),
    ...(a.trial ? { trial: { state: a.trial.state, remaining: a.trial.state === 'ended' ? 0 : FREE_REMAINING, ...(a.covers ? { covers: a.covers } : {}) } } : {}),
    ...(proto >= 18 && usage?.charged >= 0 ? { usage } : {}),
  };
}

/** The provider refused before a word, or was never reached, and says itself that it bills nothing (R-P7, R-FC4). */
const nothingBilled = (e) => (e?.code === 'rate_limited' || e?.unreachable === true) && e.usage?.input_tokens === 0 && e.usage.output_tokens === 0;

/** The cuts of the gateway's own that a person is told by their own code, before the first word and after it. */
const OWN_CUTS = new Set([ERR.TOTAL_TIMEOUT, ERR.GATEWAY_UPDATE]);
/** Health `answer_ends`: how a cut answer ended; a cut without a reason of ours is the provider's. */
/** Errors of the OpenAI-compatible API before a request is made of it, as kinds; every other one is a request it cannot use. */
const PLAIN_KINDS = Object.freeze({ invalid_api_key: ERR.AUTH, account_suspended: ERR.SUSPENDED, model_not_found: 'model_not_found', internal_error: ERR.INTERNAL });

const CUT_NAMES = Object.freeze({ client_disconnected: 'client_gone', [ERR.PROVIDER_SILENT]: 'silence', [ERR.GATEWAY_UPDATE]: 'drain', [ERR.TOTAL_TIMEOUT]: 'time', [ERR.INTERNAL]: 'internal' });

/** R-G10 + R-B1: only allow-listed fields go upstream (no user, metadata, name); max_tokens is always sent. */
export function buildUpstream(payload, maxTokens) {
  const up = {};
  const params = payload.params ?? {};
  for (const k of FORWARD_PARAMS) if (params[k] !== undefined) up[k] = params[k];
  up.messages = (payload.messages ?? []).map((m) => {
    const o = { role: m?.role, content: m?.content };
    if (m?.tool_calls !== undefined) o.tool_calls = m.tool_calls;
    if (m?.tool_call_id !== undefined) o.tool_call_id = m.tool_call_id;
    return o;
  });
  up.max_tokens = maxTokens;
  up.stream = true; // the gateway always streams upstream (section 4)
  return up;
}

/**
 * R-G10: answer deltas are batched by time into data frames; idyl-protocol's frame writer pads every frame to a size
 * bucket and numbers it (R-G8). The answer hash (R-K2) is idyl-protocol's answerHasher over the data frames' d as sent.
 * A frame never exceeds idyl-protocol's MAX_FRAME_BYTES: text is split into chunks that stay below it even fully
 * escaped.
 * A write that still fails (a single huge tool call) cuts the answer (onBroken('internal')), never the process.
 */
const TEXT_CHUNK = Math.floor(P.LIMITS.MAX_FRAME_BYTES / 16); // ≤ 6 bytes per char escaped, plus room for JSON
function frameWriter(writer, sink, batchMs, nonce = null) {
  let content = '';
  let reasoning = '';
  let tools = [];
  let timer = null;
  let ended = false;
  let begun = false; // the first frame is out
  let ahead = 0; // so many bytes of the nonce went out before it
  const hasher = P.answerHasher();
  /** Seal and send one frame. False when it cannot be sealed (too large) or the socket is gone. */
  const write = (frame) => {
    let bytes;
    try {
      bytes = writer.write(frame);
    } catch {
      // not sealed: the frame counter did not advance, so the closing frames stay consistent
      self.onBroken?.('internal');
      return false;
    }
    if (!begun && ahead) bytes = bytes.subarray(ahead);
    begun = true;
    send(bytes);
    return true;
  };
  const send = (bytes) => {
    if (sink.closed) return;
    try {
      sink.write(bytes);
    } catch {
      sink.closed = true;
      self.onBroken?.('client_disconnected');
    }
  };
  let sentAt = 0;
  const emit = (d) => {
    if (!write({ t: 'data', d })) return;
    sentAt = Date.now();
    hasher.add(d); // the answer hash covers exactly the data frames sent
    if (!sentData) {
      sentData = true;
      self.onFirstData?.();
    }
  };
  let sentData = false;
  /** Cut text at about n UTF-16 units, never inside a surrogate pair. */
  const cutAt = (str, n) => (n > 0 && /[\uD800-\uDBFF]/.test(str[n - 1]) ? n - 1 : n);
  const flushNow = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    while (reasoning.length > TEXT_CHUNK) {
      const n = cutAt(reasoning, TEXT_CHUNK);
      emit({ reasoning: reasoning.slice(0, n) });
      reasoning = reasoning.slice(n);
    }
    while (content.length > TEXT_CHUNK) {
      const n = cutAt(content, TEXT_CHUNK);
      emit({ content: content.slice(0, n) });
      content = content.slice(n);
    }
    if (!content && !reasoning && tools.length === 0) return;
    const d = {};
    if (content) d.content = content;
    if (reasoning) d.reasoning = reasoning;
    if (tools.length) d.tool_calls = tools;
    content = '';
    reasoning = '';
    tools = [];
    emit(d);
  };
  const self = {
    onBroken: null,
    onFirstData: null,
    /** Buffer one provider delta. True when it carries something that becomes data (a token). */
    delta(ev) {
      let added = false;
      if (typeof ev.text === 'string' && ev.text) (content += ev.text), (added = true);
      if (typeof ev.reasoning === 'string' && ev.reasoning) (reasoning += ev.reasoning), (added = true);
      if (Array.isArray(ev.tool_calls) && ev.tool_calls.length) tools.push(...ev.tool_calls), (added = true);
      if (added && !timer) timer = setTimeout(flushNow, batchMs);
      return added;
    },
    flush: flushNow,
    /** One data frame as it is (a part of a picture). */
    data(d) {
      flushNow();
      emit(d);
    },
    /** An empty data frame, when none was sent for about `every` ms and nothing waits to be: the answer goes on (ALIVE_INTERVAL_MS). */
    alive(every) {
      if (!ended && !timer && Date.now() - sentAt >= every / 2) emit({});
    },
    /**
     * R-CP3: nothing to say yet, but the answer goes on: its headers and one byte of its nonce. No frame, so what follows, a refusal
     * too, is what it would have been; every app gathers the nonce before it reads a frame, and hears a byte. One is always left.
     */
    waiting() {
      if (!nonce || begun || ended || ahead >= nonce.length - 1) return;
      send(nonce.subarray(ahead, ++ahead));
    },
    /** v0.14: the last data frame of a complete answer. */
    finish(reason) {
      flushNow();
      emit({ finish_reason: reason });
    },
    answerHash: () => hasher.digest(),
    /** Write the closing frames (the last one final) and end the response. */
    end(frames) {
      if (ended) return;
      ended = true;
      flushNow();
      for (const f of frames) if (!write(f)) break;
      try {
        sink.end();
      } catch {
        /* already gone */
      }
      return frames.at(-1);
    },
  };
  return self;
}
