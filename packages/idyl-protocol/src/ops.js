// Ops inside the envelope. Payload and result shapes. anon: may be sent without cred.
// login.* results carry a session token for cred { kind: 'session' } (R-B1: chat = session login, API and agent =
// API key). Shapes of login.* are minimal in v0; C may extend them through a protocol pull request.
import { T, check } from './schema.js';
import { ProtocolError } from './errors.js';
import { LIMITS, PROTOCOL_MINOR } from './constants.js';

const Message = T.obj({
  role: T.oneOf('system', 'user', 'assistant', 'tool'),
  content: T.any(),
  name: T.opt(T.str(256)),
  tool_calls: T.opt(T.any()),
  tool_call_id: T.opt(T.str(256)),
});

/** A place in the account's finished requests: rows strictly before it in (finished_at, request_id) order. */
const Cursor = T.obj({ finished_at: T.int(0), request_id: T.hex(16) });

export const OPS = Object.freeze({
  chat: {
    stream: true,
    payload: T.obj({
      offering: T.nonEmpty(128),
      messages: T.arr(Message, 4096),
      max_tokens: T.opt(T.int(1, 1_000_000)),
      params: T.opt(T.obj({}, { open: true })),   // temperature, top_p, tools, tool_choice... (OpenAI names)
      task_id: T.opt(T.hex(16)),                   // agent request (G6, R-A2)
    }),
  },
  result: { payload: T.obj({ request_id: T.hex(16) }) },
  // v0.2 (R-K2, 2026-12-15): part `part` of the provider evidence whose sha256 is the
  // provider_attestation_hash of request_id's signed bundle (same account as the request). Gateway: every answer
  // whose evidence frame carries provider_evidence null (too large for one frame) can be fetched this way while the
  // gateway keeps it; unknown request_id, another account's request_id (no existence oracle) or evidence no longer
  // kept → the same error unknown_request. Not charged.
  'evidence.get': { payload: T.obj({ request_id: T.hex(16), part: T.int(0, LIMITS.EVIDENCE_PARTS_MAX - 1) }) },
  catalog: { anon: true, payload: T.obj({}) },
  account: { payload: T.obj({}) },
  // v0.6: budget_cap null = no limit (the account balance is the only bound; R-A2). Only a v0.6 client sends null,
  // and a task's cap is seen only by the client that opened it.
  'task.open': { payload: T.obj({ budget_cap: T.nullable(T.int(1)), label: T.opt(T.str(256)) }) },
  'task.update': { payload: T.obj({ task_id: T.hex(16), budget_cap: T.nullable(T.int(1)) }) },
  'task.close': { payload: T.obj({ task_id: T.hex(16) }) },
  // v0.5: the caller's own task as it stands (R-A2). Read only, not
  // charged. Unknown, or another account's (no existence oracle) → unknown_task. Result 'task.status'.
  'task.get': { payload: T.obj({ task_id: T.hex(16) }) },
  // v0.10 `surface: 'web'`: asked by the web chat the gateway serves; the message then names the gateway's own address
  // (the page's), not the site's. Absent = the app (unchanged). A v0.9 gateway refuses the field (bad_request).
  'login.wallet.challenge': { anon: true, payload: T.obj({ chain: T.oneOf('solana'), address: T.nonEmpty(128), surface: T.opt(T.oneOf('web')) }) },
  'login.wallet.verify': { anon: true, payload: T.obj({ chain: T.oneOf('solana'), address: T.nonEmpty(128), challenge: T.nonEmpty(4096), signature: T.nonEmpty(1024) }) },
  'login.email.start': { anon: true, payload: T.obj({ email: T.nonEmpty(320) }) },
  'login.email.verify': { anon: true, payload: T.obj({ email: T.nonEmpty(320), code: T.nonEmpty(64) }) },
  // v0.9 (owner decision 2026-12-21: sign-in on the website with Google, a wallet or email): the methods this gateway offers,
  // and Google sign-in. The gateway checks the Google ID token itself (signature against Google's keys, issuer,
  // audience = the measured config's client ID, time, and nonce = an unused login.google.challenge of this gateway).
  'login.methods': { anon: true, payload: T.obj({}) },
  // binding = sha256 (hex) of k, 32 random bytes only the asking app holds; verify shows k, so a nonce (and a token
  // made for it) is good only to the app that asked for it, never to the page that saw it.
  'login.google.challenge': { anon: true, payload: T.obj({ binding: T.hex(32) }) },
  'login.google.verify': { anon: true, payload: T.obj({ id_token: T.nonEmpty(4096), k: T.hex(32) }) },
  // v0.11 (account console, owner request 2026-12-22). All but `limits` take a session only (an API key gets
  // session_required): the account's history and sign-ins belong to a signed-in person. Not charged.
  // The account's own finished requests (RequestRecord), newest first; `before` = the `next` of the answer before.
  'usage.list': { payload: T.obj({ limit: T.opt(T.int(1, LIMITS.ACCOUNT_LIST_MAX)), before: T.opt(Cursor) }) },
  'credits.list': { payload: T.obj({}) },   // balance added (R-B8), newest first
  'sessions.list': { payload: T.obj({}) },  // sign-ins still valid; no device or address (never stored)
  'session.end': { payload: T.obj({}) },    // sign out: the asking session ends; one already over gets the same answer
  'sessions.end_all': { payload: T.obj({}) }, // sign out everywhere: every session of the account ends, this one too
  limits: { payload: T.obj({}) },           // the limits this gateway enforces on the account
});

export function checkOpPayload(op, payload) {
  const o = Object.hasOwn(OPS, String(op)) ? OPS[op] : undefined;
  if (!o) throw new ProtocolError('unknown_op', `unknown op ${op}`);
  return check(o.payload, payload, `payload(${op})`);
}

// v0.4 (2026-12-15): tools_mode, the best tool mode among the offering's up routes:
// 'native' (the route passes tool calls, R-A4), 'text' (tools only inside the message text, carried by the app), 'none'.
// Optional for old gateways; when present, `tools` (kept for old clients) must equal tools_mode === 'native'.
export const TOOLS_MODES = Object.freeze(['native', 'text', 'none']);
/** v0.4: per-route proof grades (e2e = end to end to the provider enclave; relay = the provider's own
 * relay/gateway in the path, as min_grade). The public catalog names no provider (policy 2026-12-14). */
/** @deprecated kept only until the gateway's routing.js has moved; the public catalog names no provider. */
export const ROUTE_PROVIDERS = Object.freeze(['tinfoil', 'near', 'phala']);
export const PROOF_GRADES = Object.freeze(['e2e', 'relay']);
/** The routes of a catalog offering (v0.4); [] from an older gateway (unknown, not "none"). */
export const routesOf = (offering) => (Array.isArray(offering?.routes) ? offering.routes : []);
// Opaque route id: lower-case ASCII letters, digits and '-', 1-64, naming no provider or provider product. False
// positives such as `linear` or `nearest` are acceptable (pick another label).
const ROUTE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const NAMES_PROVIDER = /tinfoil|phala|redpill|dstack|near(?![a-z])|(?<![a-z])near/i;
const OpaqueRouteId = (v, p) => (typeof v === 'string' && ROUTE_ID.test(v) && !NAMES_PROVIDER.test(v) ? v : T.lit('an opaque label: [a-z0-9-], 1-64, naming no provider')(Symbol(), p));
/** Reasoning effort levels, least thinking first ('none': thinking off). A model takes some of them (v0.8). */
export const REASONING_EFFORTS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
/**
 * The level of `levels` a wish for `effort` gets: itself, else the next one that thinks more, else the highest. Null for
 * an unknown effort or no levels. A conversation keeps its wish when the model, or the route that serves it, changes.
 */
export function nearestEffort(effort, levels) {
  const at = REASONING_EFFORTS.indexOf(effort);
  const own = REASONING_EFFORTS.filter((x) => Array.isArray(levels) && levels.includes(x));
  if (at < 0 || own.length === 0) return null;
  return own.find((x) => REASONING_EFFORTS.indexOf(x) >= at) ?? own.at(-1);
}
const OfferingShape = T.obj({
  id: T.nonEmpty(128), model: T.nonEmpty(256), tier: T.oneOf('standard', 'fast', 'unrestricted'),
  price_in: T.int(0), price_out: T.int(0),     // USD micro per 1M tokens
  default_max_tokens: T.int(1), min_grade: T.oneOf('e2e', 'relay'),
  available: T.bool(), tools: T.bool(),        // tools: routes pass tool calls (R-A4)
  tools_mode: T.opt(T.oneOf(...TOOLS_MODES)),
  // v0.5 (version-gated): false when no route the offering may use takes a reasoning effort, so the app greys out
  // its effort control; true when one does. Absent = unknown (the app treats effort as supported).
  reasoning_effort: T.opt(T.bool()),
  // v0.8 (version-gated): the levels the app offers for this model, in the order of REASONING_EFFORTS. Present only with
  // reasoning_effort true. Another level is still accepted and read as the nearest one (nearestEffort).
  reasoning_efforts: T.opt(T.arr(T.oneOf(...REASONING_EFFORTS), REASONING_EFFORTS.length)),
  // v0.6 (version-gated): the model's context window in tokens (input + output) on the routes that may serve the
  // offering: the smallest among them. Absent = unknown (the app uses its own default).
  context_window: T.opt(T.int(1, 16_777_216)),
  // v0.4 (2026-12-15, version-gated): the routes that may serve the offering (grade >= min_grade, G3), so the
  // app shows each route's proof grade. Provider names are internal (policy 2026-12-14): no
  // provider field, and the id is an opaque label that names no provider. p50_tps (optional) is the speed R-C3 shows:
  // the route's p50 output tokens/s over 7 days (ledger fast_status), rounded down, at least 1. Never max_tps (a peak,
  // the ledger's billing bound). An id outside [a-z0-9-]{1,64} or naming a provider is refused (the provider modules'
  // internal ids are `<provider>:<model>`).
  // Availability stays the offering's `available`; tools stay `tools_mode` (R-A4), not per route.
  routes: T.opt(T.arr(T.obj({
    id: OpaqueRouteId, proof_grade: T.opt(T.oneOf(...PROOF_GRADES)), p50_tps: T.opt(T.int(1, 1_000_000)),
  }), 64)),
});
const Offering = (v, p) => {
  OfferingShape(v, p);
  if (v.tools_mode !== undefined && v.tools !== (v.tools_mode === 'native')) throw new ProtocolError('bad_request', `${p}.tools: must equal tools_mode === 'native'`);
  if (v.reasoning_efforts) {
    const own = REASONING_EFFORTS.filter((x) => v.reasoning_efforts.includes(x));
    if (v.reasoning_effort !== true || own.length === 0 || own.join() !== v.reasoning_efforts.join()) throw new ProtocolError('bad_request', `${p}.reasoning_efforts: distinct levels in order, with reasoning_effort true`);
  }
  if (v.routes) {
    // G3, I3: a route serves an offering only at grade >= min_grade (an e2e offering has no relay route). A route
    // without proof_grade is not judged: the app shows it as of unknown grade, never as e2e.
    if (v.min_grade === 'e2e' && v.routes.some((r) => r.proof_grade === 'relay')) throw new ProtocolError('bad_request', `${p}.routes: a relay route below min_grade e2e (G3)`);
    if (new Set(v.routes.map((r) => r.id)).size !== v.routes.length) throw new ProtocolError('bad_request', `${p}.routes: duplicate route id`);
  }
  return v;
};
/** The tool mode of a catalog offering; an old gateway without tools_mode: 'native' when tools, else 'none'. */
export const toolsModeOf = (offering) => offering?.tools_mode ?? (offering?.tools === true ? 'native' : 'none');

/** An account's login method types. 'google' since v0.9: the gateway leaves it out for older clients (loginMethodsFor). */
export const LOGIN_METHODS = Object.freeze(['email', 'passkey', 'wallet', 'google']);
const LOGIN_METHODS_SINCE = Object.freeze({ google: 9 });
/** The account's login_methods as a client of version `proto` knows them. */
export const loginMethodsFor = (methods, proto) => (methods ?? []).filter((m) => (LOGIN_METHODS_SINCE[m] ?? 0) <= proto);

/** Result shapes ('result' frame d). */
export const RESULTS = Object.freeze({
  catalog: T.obj({ offerings: T.arr(Offering, 1024) }),
  account: T.obj({ account_id: T.nonEmpty(128), balance_usd_micro: T.int(0), quota_tokens_left: T.int(0), login_methods: T.arr(T.oneOf(...LOGIN_METHODS), 4), blocked_providers: T.arr(T.str(64), 16) }),
  task: T.obj({ task_id: T.hex(16), budget_cap: T.nullable(T.int(1)), spent: T.int(0), held: T.int(0), closed: T.bool() }),
  // v0.5: op task.get. Integer USD micro-units; no content, no request ids.
  'task.status': T.obj({ cap: T.nullable(T.int(1)), spent: T.int(0), held: T.int(0), status: T.oneOf('open', 'closed') }),
  'login.wallet.challenge': T.obj({ challenge: T.nonEmpty(4096), expires_at: T.int(0) }),
  'login.email.start': T.obj({ sent: T.bool() }),
  // v0.9: the sign-in methods this gateway offers now; google_client_id is the measured config's (public) client ID,
  // null when Google sign-in is off.
  'login.methods': T.obj({ methods: T.arr(T.oneOf('wallet', 'email', 'google'), 8), google_client_id: T.nullable(T.nonEmpty(256)) }),
  // v0.9: a one-time nonce for the Google ID token (hex, 128 bits), unused and unexpired at login.google.verify.
  'login.google.challenge': T.obj({ nonce: T.hex(16), expires_at: T.int(0) }),
  // created (v0.1, additive, 2026-12-15): true only when this login just created the account,
  // so Desktop shows the recovery notice at registration only. Absent = false.
  // v0.2: one part of a provider evidence (see op 'evidence.get' and evidence.js splitProviderEvidence).
  'evidence.part': T.obj({
    request_id: T.hex(16), provider_attestation_hash: T.hex(32),
    part: T.int(0, LIMITS.EVIDENCE_PARTS_MAX - 1), parts: T.int(1, LIMITS.EVIDENCE_PARTS_MAX),
    data: T.b64(), // base64 of at most LIMITS.EVIDENCE_PART_BYTES raw bytes (checked by createEvidenceAssembler)
  }),
  // v0.11 (account console). Money in integer USD micro-units, times in ms. No content anywhere, and no provider or route.
  // outcome 'restart': held when the gateway restarted (R-B4); refund_pending: its charge may still go down.
  // next null = no older rows. A page may hold fewer rows than
  // asked (even none) while next is not null: ask again from there.
  'usage.list': T.obj({
    entries: T.arr(T.obj({
      request_id: T.hex(16), offering: T.nullable(T.str(200)), started_at: T.int(0), finished_at: T.int(0),
      tokens_in: T.int(0), tokens_out: T.int(0), charge: T.int(0), outcome: T.oneOf('settled', 'unverified', 'refused', 'restart'),
      refund_pending: T.bool(),
    }), LIMITS.ACCOUNT_LIST_MAX),
    next: T.nullable(Cursor),
  }),
  'credits.list': T.obj({ credits: T.arr(T.obj({ amount: T.int(1), at: T.int(0) }), LIMITS.ACCOUNT_LIST_MAX), more: T.bool() }),
  'sessions.list': T.obj({ sessions: T.arr(T.obj({ signed_in_at: T.int(0), expires_at: T.int(0), current: T.bool() }), LIMITS.ACCOUNT_LIST_MAX), more: T.bool() }),
  'session.end': T.obj({ ended: T.bool() }),
  'sessions.end_all': T.obj({ ended: T.int(0) }),
  limits: T.obj({
    requests_per_minute: T.int(1), concurrent_requests: T.int(1), account_ops_per_minute: T.int(1),
    first_token_timeout_ms: T.int(1), total_timeout_ms: T.int(1), max_request_bytes: T.int(1),
    session_ttl_ms: T.int(1),
  }),
  session: T.obj({ session: T.nonEmpty(4096), expires_at: T.int(0), account_id: T.nonEmpty(128), created: T.opt(T.bool()) }),
});
export const RESULT_OF = Object.freeze({
  catalog: 'catalog', account: 'account', 'task.open': 'task', 'task.update': 'task', 'task.close': 'task', 'task.get': 'task.status',
  'login.wallet.challenge': 'login.wallet.challenge', 'login.wallet.verify': 'session', 'login.email.start': 'login.email.start', 'login.email.verify': 'session',
  'login.methods': 'login.methods', 'login.google.challenge': 'login.google.challenge', 'login.google.verify': 'session',
  'evidence.get': 'evidence.part',
  'usage.list': 'usage.list',
  'credits.list': 'credits.list', 'sessions.list': 'sessions.list', 'session.end': 'session.end', 'sessions.end_all': 'sessions.end_all', limits: 'limits',
});
/** v0.11: ops that take a session credential only (an API key gets session_required). */
export const SESSION_OPS = Object.freeze(['usage.list', 'credits.list', 'sessions.list', 'session.end', 'sessions.end_all']);
/**
 * Compatibility (v0.4, 2026-12-15): result fields added after v0.3, with the minor version that added them.
 * Path segments: a key, or '*' for every element of an array. A gateway strips, for a client of version p, every
 * field whose version is above p (resultFor); a client of version p refuses such a field (checkResult { proto }),
 * so every shape stays closed per version. Every future result field is added here.
 */
export const RESULT_FIELDS_SINCE = Object.freeze({
  catalog: [{ path: ['offerings', '*', 'tools_mode'], since: 4 }, { path: ['offerings', '*', 'routes'], since: 4 }, { path: ['offerings', '*', 'reasoning_effort'], since: 5 }, { path: ['offerings', '*', 'context_window'], since: 6 }, { path: ['offerings', '*', 'reasoning_efforts'], since: 8 }],
});
/** Ops added after v0.3 (a gateway refuses them from an older client with unknown_op). */
export const OPS_SINCE = Object.freeze({ 'task.get': 5, 'login.methods': 9, 'login.google.challenge': 9, 'login.google.verify': 9, 'usage.list': 11, 'credits.list': 11, 'sessions.list': 11, 'session.end': 11, 'sessions.end_all': 11, limits: 11 });
/** Whether a client of protocol minor version `proto` may use op (gateway: otherwise answer unknown_op). */
export const opAllowed = (op, proto) => Object.hasOwn(OPS, op) && (OPS_SINCE[op] ?? 0) <= proto;

const walk = (obj, path, fn) => {
  if (obj == null || typeof obj !== 'object') return;
  const [k, ...rest] = path;
  if (rest.length === 0) { fn(obj, k); return; }
  if (k === '*') { if (Array.isArray(obj)) for (const x of obj) walk(x, rest, fn); return; }
  walk(obj[k], rest, fn);
};
const resultOf = (op) => (Object.hasOwn(RESULT_OF, String(op)) ? RESULT_OF[op] : undefined);
const fieldsAbove = (op, proto) => (Object.hasOwn(RESULT_FIELDS_SINCE, String(resultOf(op))) ? RESULT_FIELDS_SINCE[resultOf(op)] : []).filter((f) => f.since > proto);

/** A copy of result d holding only what a client of protocol minor version `proto` knows (the gateway's side). */
export function resultFor(op, d, proto) {
  const out = structuredClone(d);
  for (const f of fieldsAbove(op, proto)) walk(out, f.path, (o, k) => { if (!Array.isArray(o)) delete o[k]; });
  return out;
}

/** Check a result as a client of protocol minor version `proto` (default: this code's) sees it. */
export function checkResult(op, d, { proto = PROTOCOL_MINOR } = {}) {
  for (const f of fieldsAbove(op, proto)) {
    walk(d, f.path, (o, k) => { if (!Array.isArray(o) && Object.hasOwn(o, k)) throw new ProtocolError('bad_request', `result(${op}): ${f.path.join('.')} is v0.${f.since}, the client is v0.${proto}`); });
  }
  const shape = Object.hasOwn(RESULTS, String(resultOf(op))) ? RESULTS[resultOf(op)] : null;
  if (!shape) throw new ProtocolError('unknown_op', `result of unknown op ${String(op).slice(0, 64)}`);
  return check(shape, d, `result(${op})`);
}
