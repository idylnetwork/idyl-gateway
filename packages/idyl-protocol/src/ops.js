// Ops inside the envelope. Payload and result shapes. anon: may be sent without cred.
// login.* results carry a session token for cred { kind: 'session' } (R-B1: chat = session login, API and agent =
// API key). Shapes of login.* are minimal in v0; C may extend them through a protocol pull request.
import { T, check } from './schema.js';
import { ProtocolError } from './errors.js';
import { LIMITS, PROTOCOL_MINOR } from './constants.js';
import { PICTURE, PictureSize } from './pictures.js';
import { SIGHT } from './sight.js';
import { AUDIO_TYPES, DICTATION } from './dictation.js';
import { CAPTCHA, CaptchaPayload } from './captcha.js';
import { ERROR_REPORT } from './error-report.js';
import { STUDIO_OPS, STUDIO_PAYLOADS, STUDIO_RESULTS } from './studio.js';

/** One recording in base64, bounded before anything reads it. */
const Recording = (v, p) => {
  if (typeof v === 'string' && v.length > Math.ceil(DICTATION.MAX_BYTES / 3) * 4) throw new ProtocolError('bad_request', `${p}: too long`);
  return T.b64()(v, p);
};

/** v0.37: the pictures an `image` request changes, as data URLs, bounded before anything reads them; what they are is checkPictures' to say. */
const ToChange = (v, p) => {
  T.arr(T.nonEmpty(Math.ceil(SIGHT.MAX_BYTES / 3) * 4 + 128), SIGHT.MAX_PICTURES)(v, p);
  if (v.length === 0) throw new ProtocolError('bad_request', `${p}: none`);
  return v;
};

const Message = T.obj({
  role: T.oneOf('system', 'user', 'assistant', 'tool'),
  content: T.any(),
  name: T.opt(T.str(256)),
  tool_calls: T.opt(T.any()),
  tool_call_id: T.opt(T.str(256)),
});

/** An API key's label: one line of printable text the person typed, trimmed. */
const Label = (v, p) => {
  T.nonEmpty(LIMITS.API_KEY_LABEL_MAX)(v, p);
  if (v !== v.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(v)) throw new ProtocolError('bad_request', `${p}: one trimmed line of printable text`);
  return v;
};

/** v0.14: OpenAI request fields a route may refuse because its encryption does not cover them. */
export const ROUTE_PARAMS = Object.freeze(['stop', 'response_format']);

/** A place in the account's finished requests: rows strictly before it in (finished_at, request_id) order. */
const Cursor = T.obj({ finished_at: T.int(0), request_id: T.hex(16) });

// v0.12: bounds and small shapes of the top-up ops.
export const TOPUP = Object.freeze({ NETWORKS_MAX: 16, ASSETS_MAX: 16, DEPOSITS_MAX: 25, CURSOR_MAX: 512 });
const matching = (re, why) => (v, p) => (typeof v === 'string' && re.test(v) ? v : T.lit(why)(Symbol(), p));
/** v0.15: where the Terms can be accepted. */
export const TERMS_PLACES = Object.freeze(['sign_in', 'top_up']);
const TermsVersion = matching(/^\d{4}-\d{2}-\d{2}$/, 'a date'); // the effective date of the Terms
const TopupId = matching(/^[a-z][a-z0-9-]{0,31}$/, 'a network id');
const TopupAsset = matching(/^[A-Za-z0-9.]{1,16}$/, 'a token symbol');
const TopupAddress = matching(/^[A-Za-z0-9:_-]{1,128}$/, 'an address');
const Atomic = matching(/^(0|[1-9][0-9]{0,77})$/, 'a whole number as a decimal string');
const Decimal = matching(/^(0|[1-9][0-9]{0,77})(\.[0-9]{1,30})?$/, 'a decimal string');
/** v0.12: what a deposit is for its owner. Only `credited` is money, and only the ledger says it (I15). */
export const TOPUP_STATUSES = Object.freeze(['seen', 'confirming', 'processing', 'queued', 'credited', 'checking', 'taken_back', 'failed', 'not_accepted']);
/** Why a deposit waits or was not accepted. Codes only: a page says it in its own words, never in the payment service's. */
export const TOPUP_REASONS = Object.freeze([
  'limit', 'paused', // queued: credited by itself, at expected_at when that can be told
  'price', 'verification', 'maturing', 'person', // processing, checking
  'token_not_accepted', 'below_minimum', 'duplicate', 'not_assigned', 'nothing_received', 'refused', // not_accepted
  'not_on_chain', // failed, taken_back
]);
/** How long a payment usually waits, by its size, smallest first; the last has no upper end (null). */
const Tiers = T.arr(T.obj({ up_to_usd_micro: T.nullable(T.int(1)), expected_seconds: T.int(0) }), 8);
/** v0.17: why a payment is not credited before it is final: more than may be, too much of everybody's on its network now, or an earlier one of the account was dropped by its network. */
export const TOPUP_WAITS = Object.freeze(['amount', 'busy', 'history']);
export const TOPUP_NETWORK_STATES = Object.freeze(['ok', 'delayed', 'off']);

/** Prices of a model as `max_price` and an error's `spare` name them: catalog fields and units; price_cached absent = price_in. */
export const Price = T.obj({ price_in: T.int(0), price_out: T.int(0), price_cached: T.opt(T.int(0)) });

/** v0.36 (R-WL1 to R-WL5): bounds of one page read for a person. */
export const PAGES = Object.freeze({ URL_MAX: 2048, TITLE_MAX: 300, DESCRIPTION_MAX: 1000, TEXT_MAX: 200_000, LINKS_MAX: 200, LINK_TEXT_MAX: 200 });

/** Paid by the account's allowance or refused, never by its balance (R-FC2). On image, transcribe and captcha since v0.31, on search since v0.35: only a client whose account view says `covers` sends it there. */
const Trial = T.opt(T.lit(true));

export const OPS = Object.freeze({
  chat: {
    stream: true,
    payload: T.obj({
      offering: T.nonEmpty(128),
      messages: T.arr(Message, 4096),
      max_tokens: T.opt(T.int(1, 1_000_000)),
      params: T.opt(T.obj({}, { open: true })),   // temperature, top_p, tools, tool_choice... (OpenAI names)
      task_id: T.opt(T.hex(16)),                   // agent request (G6, R-A2)
      // v0.13: the highest price the client accepts (catalog fields and units; price_cached absent = price_in). The
      // offering dearer now for any of them: refused with price_changed before admission, at no charge. An older gateway
      // refuses the field (closed shape), so only a client that knows its gateway is v0.13 sends it.
      max_price: T.opt(Price),
      // v0.29, R-FC2. An explicit sponsored chat must never fall through to the paid balance. Since v0.31 also with task_id, tools, files and pictures.
      trial: Trial,
    }),
  },
  // v0.21: one picture from a prompt, for a signed-in person in IDYL's own apps (session only). Answered like a chat: the
  // picture as data frames (pictures.js), settlement, evidence. offering, size: the catalog's `images`. max_price: the
  // highest price for one picture the client accepts; dearer now: price_changed before admission, at no charge.
  // v0.37: the offering is also the way: that of `images` (private) or one of `images_open` (R-PQ1); nothing sent for one ever goes the other. pictures: what
  // is to be changed, only where the catalog says `edits`. own: the person said yes to their own picture going the open way (R-PQ3); without it a request
  // with pictures is consent_required there. open_yes: the person's yes to the open way, with every picture that goes there (R-PQ7b), else consent_required; the
  // account's yes to models (open.consent) counts for none of them, and neither does this one for a model. Only for `images_open`: elsewhere bad_request.
  // max_price against `price_most` for `images_open`, against `edits.price_image` for a changed picture of `images`.
  image: { payload: T.obj({ offering: T.nonEmpty(128), prompt: T.nonEmpty(PICTURE.PROMPT_MAX), size: PictureSize, pictures: T.opt(ToChange), own: T.opt(T.lit(true)), open_yes: T.opt(T.lit(true)), task_id: T.opt(T.hex(16)), max_price: T.opt(T.int(0)), trial: Trial }) },
  // v0.22: the text of one recording, for a signed-in person in IDYL's own apps (session only). Answered like a chat: one data
  // frame { text } (dictation.js), settlement, evidence. offering, limits: the catalog's `dictation`. max_price as for `image`.
  transcribe: { payload: T.obj({ offering: T.nonEmpty(128), audio: T.obj({ type: T.oneOf(...AUDIO_TYPES), data: Recording }), max_price: T.opt(T.int(0)), trial: Trial }) },
  // v0.27: one captcha solved by our captcha service (captcha.js). Answered like a chat: one data frame { captcha } with
  // the value, settlement, evidence. Session only. max_price as for `image`.
  search: { payload: T.obj({ offering: T.nonEmpty(128), query: T.nonEmpty(500), task_id: T.hex(16), max_price: T.int(0), trial: Trial }) },
  captcha: { payload: CaptchaPayload },
  // v0.36: one public web page as text. Answered with a result, not like a chat: nothing is charged, nothing of it is kept, and an id is good for one read.
  'page.read': { payload: T.obj({ url: T.nonEmpty(PAGES.URL_MAX) }) },
  ...STUDIO_PAYLOADS, // v0.38: videos (studio.js)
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
  // v0.14 (API keys). A session only, like the ops above: a leaked key cannot make keys, change its own limit or revoke
  // others. R-U3: the key itself is in keys.create's first answer only; a resend of that request never returns it again.
  // limit: the most the key may spend in a calendar month (UTC), USD micro; null = none (the balance bounds it).
  'keys.list': { payload: T.obj({}) },
  'keys.create': { payload: T.obj({ label: Label, limit: T.opt(T.nullable(T.int(1))) }) },
  'keys.update': { payload: T.obj({ key_id: T.hex(16), label: T.opt(Label), limit: T.opt(T.nullable(T.int(1))) }) },
  'keys.revoke': { payload: T.obj({ key_id: T.hex(16) }) },
  limits: { payload: T.obj({}) },           // the limits this gateway enforces on the account
  // v0.12 (crypto top-ups, R-B8). Session only, not charged, with their own rate limit. `topup.networks` answers
  // enabled false on a gateway without top-ups; the others then get topup_unavailable, as they do while the payment
  // service cannot be used. An address is one the gateway checked itself against the owner's key.
  'topup.networks': { payload: T.obj({}) },
  'topup.address': { payload: T.obj({ network: TopupId }) },
  'topup.deposits': { payload: T.obj({ cursor: T.opt(T.nonEmpty(TOPUP.CURSOR_MAX)) }) }, // newest first; cursor = the `next` before
  'topup.transfer': { payload: T.obj({ network: T.oneOf('solana') }) }, // what a wallet transfer needs from the chain now
  // v0.15: the signed-in person accepted the Terms of this effective date, at sign-in or before the first deposit address.
  // Kept with the account, the first time per version and place; said again, the answer is that first time. Only the version
  // in force (`login.methods`, `account`) is taken: terms_not_current for another one, or when none is in force.
  'terms.accept': { payload: T.obj({ version: TermsVersion, where: T.oneOf(...TERMS_PLACES) }) },
  // v0.23 (R-O4): the signed-in person read the warning of this version and says yes to models whose provider reads the text
  // (grade `open`), for this account and its API keys; null takes it back. Until then such a request gets consent_required.
  // Only the version in force (`account`) can be said yes to: consent_not_current for another one, or when none is.
  'open.consent': { payload: T.obj({ version: T.nullable(TermsVersion) }) },
  // v0.28 (R-E4): how often this app met errors that only it sees, on one day (UTC), as counts (error-report.js: the lists). Only while
  // `limits` says `error_counts`; at most one an hour; free. A word outside the lists is counted as `other`.
  'errors.report': { payload: T.obj({
    day: matching(/^\d{4}-\d{2}-\d{2}$/, 'a date'), version: T.nonEmpty(16), system: T.nonEmpty(16),
    counts: T.arr(T.obj({ kind: T.nonEmpty(40), model: T.nonEmpty(128), times: T.int(1, ERROR_REPORT.TIMES_MAX) }), ERROR_REPORT.ROWS_MAX),
  }) },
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
/** v0.23 (R-O1): with `open`: the provider itself reads the text, and nothing about its machine is proven. Never mixed with the others. */
export const GRADES = Object.freeze([...PROOF_GRADES, 'open']);
/** The first version that knows the grade `open`: an older client is never shown an offering of it, nor served a record of one (R-O12). */
export const OPEN_SINCE = 23;
/** The version since which such an offering may say `sees` (R-O6, 2026-12-28): a client of v0.25 refuses a whole catalog that has it there. */
export const OPEN_SEES_SINCE = 26;
/** The routes of a catalog offering (v0.4); [] from an older gateway (unknown, not "none"). */
export const routesOf = (offering) => (Array.isArray(offering?.routes) ? offering.routes : []);
// Opaque route id: lower-case ASCII letters, digits and '-', 1-64, naming no provider or provider product. False
// positives such as `linear` or `nearest` are acceptable (pick another label).
const ROUTE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const NAMES_PROVIDER = /tinfoil|phala|redpill|dstack|outside|near(?![a-z])|(?<![a-z])near/i;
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
/**
 * v0.16: why an offering is not available. 'verification': its privacy cannot be verified right now. 'temporary': anything
 * else on our side. An app says which of the two it is, and never calls the second a verification problem.
 */
export const UNAVAILABLE_REASONS = Object.freeze(['verification', 'temporary']);
const OfferingShape = T.obj({
  id: T.nonEmpty(128), model: T.nonEmpty(256), tier: T.oneOf('standard', 'fast', 'unrestricted'),
  price_in: T.int(0), price_out: T.int(0),     // USD micro per 1M tokens
  // v0.13 (version-gated): the price of input tokens the provider read from its prompt cache, at most price_in.
  // Absent = cached input costs price_in. All three are the price of the route in use now and may change with it.
  price_cached: T.opt(T.int(0)),
  default_max_tokens: T.int(1), min_grade: T.oneOf(...GRADES), // `open` (v0.23): all its routes are, and no other offering has one
  available: T.bool(), tools: T.bool(),        // tools: routes pass tool calls (R-A4)
  // v0.16 (version-gated): only with available false. Absent then: unknown, or the account's own settings leave no route.
  unavailable_reason: T.opt(T.oneOf(...UNAVAILABLE_REASONS)),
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
  // v0.23: only with min_grade open, only true: the provider goes on writing after a stop, so the whole answer is charged; the
  // app says that Stop does not make it cheaper. Absent: a stopped answer costs what was written until then.
  charged_after_stop: T.opt(T.lit(true)),
  // v0.25: the model takes pictures now (sight.js), on a route that would serve this account at no more than the price shown.
  // cell, least, most, extra: the bound of sightTokens; the rest: the limits of one request. Absent = no pictures.
  // Since v0.26 with min_grade open too (OPEN_SEES_SINCE).
  sees: T.opt(T.obj({ cell: T.int(1, 4096), least: T.int(1, 1_000_000), most: T.int(1, 1_000_000), extra: T.int(0, 1_000_000), max_side: T.int(1), max_pictures: T.int(1), max_bytes: T.int(1) })),
  // v0.14: which request fields that depend on the route (ROUTE_PARAMS) a request may use now; another is bad_request.
  route_params: T.opt(T.arr(T.oneOf(...ROUTE_PARAMS), 8)),
  // v0.4 (2026-12-15, version-gated): the routes that may serve the offering (grade >= min_grade, G3), so the
  // app shows each route's proof grade. Provider names are internal (policy 2026-12-14): no
  // provider field, and the id is an opaque label that names no provider. p50_tps (optional) is the speed R-C3 shows:
  // the route's p50 output tokens/s over 7 days (ledger fast_status), rounded down, at least 1. Never max_tps (a peak,
  // the ledger's billing bound). An id outside [a-z0-9-]{1,64} or naming a provider is refused (the provider modules'
  // internal ids are `<provider>:<model>`).
  // Availability stays the offering's `available`; tools stay `tools_mode` (R-A4), not per route.
  routes: T.opt(T.arr(T.obj({
    id: OpaqueRouteId, proof_grade: T.opt(T.oneOf(...GRADES)), p50_tps: T.opt(T.int(1, 1_000_000)),
  }), 64)),
});
const Offering = (v, p) => {
  OfferingShape(v, p);
  if (v.price_cached !== undefined && v.price_cached > v.price_in) throw new ProtocolError('bad_request', `${p}.price_cached: above price_in`);
  if (v.unavailable_reason !== undefined && v.available) throw new ProtocolError('bad_request', `${p}.unavailable_reason: the offering is available`);
  if (v.sees && v.sees.least > v.sees.most) throw new ProtocolError('bad_request', `${p}.sees: least above most`);
  if (v.charged_after_stop && v.min_grade !== 'open') throw new ProtocolError('bad_request', `${p}.charged_after_stop: only in an open offering`);
  if (v.tools_mode !== undefined && v.tools !== (v.tools_mode === 'native')) throw new ProtocolError('bad_request', `${p}.tools: must equal tools_mode === 'native'`);
  if (v.reasoning_efforts) {
    const own = REASONING_EFFORTS.filter((x) => v.reasoning_efforts.includes(x));
    if (v.reasoning_effort !== true || own.length === 0 || own.join() !== v.reasoning_efforts.join()) throw new ProtocolError('bad_request', `${p}.reasoning_efforts: distinct levels in order, with reasoning_effort true`);
  }
  if (v.routes) {
    // G3, I3: a route serves an offering only at grade >= min_grade (an e2e offering has no relay route). A route
    // without proof_grade is not judged: the app shows it as of unknown grade, never as e2e.
    if (v.routes.some((r) => (r.proof_grade === 'open') !== (v.min_grade === 'open'))) throw new ProtocolError('bad_request', `${p}.routes: open and other routes in one offering (R-O2)`);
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

// spent: charged in this calendar month (UTC); held: reserved by requests still running; last_used_at: null = never.
const API_KEY_FIELDS = { id: T.hex(16), label: T.str(256), created_at: T.int(0), revoked: T.bool(), last_used_at: T.nullable(T.int(0)), limit: T.nullable(T.int(1)), spent: T.int(0), held: T.int(0) };

// v0.18: what the account's requests took from its balance, exact. charged: in all; requests: how many did, in all; recent: both
// for the last `days` UTC days, today included (since: where they begin). null: not known exactly, so nothing to show.
const AccountUsage = T.obj({ charged: T.int(0), requests: T.nullable(T.int(0)), recent: T.nullable(T.obj({ days: T.int(1), since: T.int(0), requests: T.int(0), charged: T.int(0) })) });

const OwnToken = T.obj({
  logo: matching(/^[A-Za-z0-9+/]{4,32768}={0,2}$/, 'a picture in base64'), bonus_bps: T.int(0, 10_000),
  promo: T.nullable(T.obj({ bps: T.int(1, 10_000), per_account_usd_micro: T.int(1), left_usd_micro: T.int(1) })),
  day: T.obj({ account_day_usd_micro: T.int(1), left_usd_micro: T.int(0), used: T.nullable(T.oneOf('account', 'any', 'all')), free_at: T.nullable(T.int(0)) }),
  price: T.opt(T.obj({ usd_e8: T.int(1), at: T.int(0) })),
});

// v0.21: pictures, only while the operator has them switched on. price_image: USD micro for one picture. tiers: the models that get
// the picture tool. per_answer, per_task: how many pictures one answer and one agent task may ask for; the app keeps to it.
// available false: not now (unavailable_reason as for an offering). no_tool: offerings of those tiers that do not get the tool all the same.
// v0.37 edits: this way changes pictures too: at most `max` of them, `max_bytes` together, no side longer than max_side; price_image: USD micro for one changed picture.
const Edits = (more) => T.obj({ max: T.int(1, SIGHT.MAX_PICTURES), max_bytes: T.int(1, SIGHT.MAX_BYTES), max_side: T.int(1, SIGHT.MAX_SIDE), ...more });
const ImagesShape = T.obj({
  offering: T.nonEmpty(128), price_image: T.int(1), sizes: T.arr(PictureSize, 16), tiers: T.arr(T.oneOf('standard', 'fast', 'unrestricted'), 3),
  per_answer: T.int(1, 16), per_task: T.int(1, 64), available: T.bool(), unavailable_reason: T.opt(T.oneOf(...UNAVAILABLE_REASONS)),
  no_tool: T.opt(T.arr(T.nonEmpty(128), 64)), edits: T.opt(Edits({ price_image: T.int(1) })),
});
const Images = (v, p) => {
  ImagesShape(v, p);
  if (v.sizes.length === 0) throw new ProtocolError('bad_request', `${p}.sizes: none`);
  if (v.unavailable_reason !== undefined && v.available) throw new ProtocolError('bad_request', `${p}.unavailable_reason: pictures are available`);
  return v;
};

// v0.37 (R-PQ1): pictures drawn by a service that sees what is asked for (grade open), best first; missing while switched off. The tool, its tiers and counts are
// those of `images`. price_image: what one usually costs; price_most: the most it can cost, and what is held where so much is free; the charge is in the
// settlement. needs: this much must be free, of the balance and of a task's cap, else no_funds or agent_cap: the best way for somebody is the first entry that
// is available and needs no more than there is. name: what a person reads, no name of a model.
// sizes: the shape asked for, the pixels are read from the picture. trial: the free allowance may be used for it (payload trial: true).
const ImagesOpenShape = T.arr(T.obj({
  offering: T.nonEmpty(128), name: T.nonEmpty(64), price_image: T.int(1), price_most: T.int(1), needs: T.int(1), sizes: T.arr(PictureSize, 16),
  edits: T.opt(Edits({})), trial: T.opt(T.lit(true)), available: T.bool(), unavailable_reason: T.opt(T.oneOf(...UNAVAILABLE_REASONS)),
}), 8);
const ImagesOpen = (v, p) => {
  ImagesOpenShape(v, p);
  if (v.length === 0 || new Set(v.map((x) => x.offering)).size !== v.length) throw new ProtocolError('bad_request', `${p}: none, or one twice`);
  for (const [i, x] of v.entries()) {
    if (x.sizes.length === 0) throw new ProtocolError('bad_request', `${p}[${i}].sizes: none`);
    if (x.price_most < x.price_image) throw new ProtocolError('bad_request', `${p}[${i}].price_most: below price_image`);
    if (x.needs > x.price_most) throw new ProtocolError('bad_request', `${p}[${i}].needs: above price_most`);
    if (x.unavailable_reason !== undefined && x.available) throw new ProtocolError('bad_request', `${p}[${i}].unavailable_reason: it is available`);
  }
  return v;
};

// v0.22: dictation, only while the operator has it switched on. price: USD micro for one recording, however long up to
// max_seconds. The app stops recording at max_seconds and sends at most max_bytes.
const DictationShape = T.obj({ offering: T.nonEmpty(128), price: T.int(1), max_seconds: T.int(1, 3600), max_bytes: T.int(1, DICTATION.MAX_BYTES), available: T.bool(), unavailable_reason: T.opt(T.oneOf(...UNAVAILABLE_REASONS)) });
const Dictation = (v, p) => {
  DictationShape(v, p);
  if (v.unavailable_reason !== undefined && v.available) throw new ProtocolError('bad_request', `${p}.unavailable_reason: dictation is available`);
  return v;
};

/** The prices of the catalog: one entry for a kind of ours that is sold, a positive whole number; no other kind. */
const CaptchaPrice = (v, p) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ProtocolError('bad_request', `${p}: object`);
  const ks = Object.keys(v);
  if (!ks.length) throw new ProtocolError('bad_request', `${p}: none`);
  for (const k of ks) {
    if (!CAPTCHA.KINDS.includes(k)) throw new ProtocolError('bad_request', `${p}.${k}: unknown kind`);
    if (!Number.isSafeInteger(v[k]) || v[k] < 1) throw new ProtocolError('bad_request', `${p}.${k}: integer in [1, ${Number.MAX_SAFE_INTEGER}]`);
  }
  return v;
};

// v0.27: captcha, only while the operator has it switched on. price: USD micro for one captcha, by kind. tiers: the
// offering tiers that get the tool. per_task: how many captchas one agent task may ask for. v0.34 capped: there is no such count, `per_task` is only
// for older clients; a captcha takes its `task_id` and counts under that task's spending cap (R-CP7).
// no_tool: offerings of those tiers that do not get the tool all the same.
const CaptchaShape = T.obj({ offering: T.nonEmpty(128), price: CaptchaPrice, tiers: T.arr(T.oneOf('standard', 'fast', 'unrestricted'), 3), per_task: T.int(1, 64), capped: T.opt(T.lit(true)), available: T.bool(), unavailable_reason: T.opt(T.oneOf(...UNAVAILABLE_REASONS)), no_tool: T.opt(T.arr(T.nonEmpty(128), 64)) });
const Captcha = (v, p) => {
  CaptchaShape(v, p);
  if (v.tiers.length === 0) throw new ProtocolError('bad_request', `${p}.tiers: none`);
  if (v.unavailable_reason !== undefined && v.available) throw new ProtocolError('bad_request', `${p}.unavailable_reason: captcha is available`);
  return v;
};

const OpenConsent = (v, p) => {
  T.obj({ version: T.nullable(TermsVersion), since: T.nullable(T.int(0)) })(v, p);
  if ((v.version === null) !== (v.since === null)) throw new ProtocolError('bad_request', `${p}: version and since stand together`);
  return v;
};

/** Result shapes ('result' frame d). */
export const RESULTS = Object.freeze({
  catalog: T.obj({ offerings: T.arr(Offering, 1024), images: T.opt(Images), images_open: T.opt(ImagesOpen), dictation: T.opt(Dictation), captcha: T.opt(Captcha), search: T.opt(T.obj({ offering: T.nonEmpty(128), price: T.int(1) })),
    pages: T.opt(T.lit(true)), // v0.36: this gateway reads web pages (op page.read)
    studio: T.opt(T.lit(true)) }), // v0.38: Studio is there for this account (studio.*); whether it takes orders now: `available` of each model
  // owed_usd_micro (v0.12): how far below zero the balance is, only when it is (a top-up was taken back); the balance then reads 0.
  account: T.obj({ account_id: T.nonEmpty(128), balance_usd_micro: T.int(0), owed_usd_micro: T.opt(T.int(1)), quota_tokens_left: T.int(0), login_methods: T.arr(T.oneOf(...LOGIN_METHODS), 4), blocked_providers: T.arr(T.str(64), 16), terms: T.opt(T.obj({ version: TermsVersion, sign_in: T.bool(), top_up: T.bool() })), usage: T.opt(AccountUsage),
    // v0.29. `remaining` is no count since 2026-12-31: only the money ends the trial. 20 until then, 0 when it has ended (released clients read both).
    // `covers` (v0.31): the offerings a sponsored chat may name, and what else may carry `trial`. Absent: an older gateway, plain text alone.
    trial: T.opt(T.obj({ remaining: T.int(0, 20), state: T.oneOf('active', 'busy', 'ended'),
      covers: T.opt(T.obj({ offerings: T.arr(T.nonEmpty(128), 1024), tasks: T.bool(), pictures: T.bool(), captchas: T.bool(), dictation: T.bool(),
        searches: T.opt(T.bool()) })) })), // v0.35: a search may carry `trial` (R-FC2, R-WS2). Absent: an older gateway, no free search
    // v0.23 (R-O4), while the gateway has models of grade `open`: the version of the warning in force, and since when this account's yes stands; null: ask.
    open_consent: T.opt(T.obj({ version: TermsVersion, since: T.nullable(T.int(0)) })) }),
  task: T.obj({ task_id: T.hex(16), budget_cap: T.nullable(T.int(1)), spent: T.int(0), held: T.int(0), closed: T.bool() }),
  // v0.5: op task.get. Integer USD micro-units; no content, no request ids.
  'task.status': T.obj({ cap: T.nullable(T.int(1)), spent: T.int(0), held: T.int(0), status: T.oneOf('open', 'closed') }),
  'login.wallet.challenge': T.obj({ challenge: T.nonEmpty(4096), expires_at: T.int(0) }),
  'login.email.start': T.obj({ sent: T.bool() }),
  // v0.9: the sign-in methods this gateway offers now; google_client_id is the measured config's (public) client ID,
  // null when Google sign-in is off.
  'login.methods': T.obj({ methods: T.arr(T.oneOf('wallet', 'email', 'google'), 8), google_client_id: T.nullable(T.nonEmpty(256)), terms_version: T.opt(TermsVersion) }),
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
      api_key_id: T.opt(T.nullable(T.hex(16))), // v0.14: null = a signed-in app or web page
      tokens_cached: T.opt(T.int(0)), // v0.13: the part of tokens_in charged at the cached price (price_cached)
      images: T.opt(T.int(1)), // v0.21: pictures made; tokens are then 0
      no_picture: T.opt(T.lit(true)), // v0.37 (R-PQ10b): asked for a picture, answered in words: outcome `refused`, no `images`, tokens 0, and `charge` is what the words cost
      dictations: T.opt(T.int(1)), // v0.22: recordings turned into text; tokens are then 0
      searches: T.opt(T.int(1)), // v0.32: web searches with results
      captchas: T.opt(T.int(1)), // v0.27: captchas solved; tokens are then 0
      studio_jobs: T.opt(T.lit(1)), // v0.38: a video of Studio that was billed; `charge` can still fall, never rise
    }), LIMITS.ACCOUNT_LIST_MAX),
    next: T.nullable(Cursor),
  }),
  'keys.list': T.obj({ keys: T.arr(T.obj(API_KEY_FIELDS), 1024) }),
  'keys.create': T.obj({ id: T.hex(16), key: T.nonEmpty(256), label: T.str(256), created_at: T.int(0), limit: T.nullable(T.int(1)) }),
  'keys.update': T.obj(API_KEY_FIELDS),
  'keys.revoke': T.obj({ id: T.hex(16), revoked: T.lit(true) }),
  'credits.list': T.obj({ credits: T.arr(T.obj({ amount: T.int(1), at: T.int(0), taken_back: T.opt(T.int(1)), bonus: T.opt(T.lit(true)) }), LIMITS.ACCOUNT_LIST_MAX), more: T.bool() }),
  'sessions.list': T.obj({ sessions: T.arr(T.obj({ signed_in_at: T.int(0), expires_at: T.int(0), current: T.bool() }), LIMITS.ACCOUNT_LIST_MAX), more: T.bool() }),
  'session.end': T.obj({ ended: T.bool() }),
  'sessions.end_all': T.obj({ ended: T.int(0) }),
  limits: T.obj({
    requests_per_minute: T.int(1), concurrent_requests: T.int(1), account_ops_per_minute: T.int(1),
    first_token_timeout_ms: T.int(1), total_timeout_ms: T.int(1), max_request_bytes: T.int(1),
    session_ttl_ms: T.int(1),
    active_api_keys: T.opt(T.int(1)), // v0.14
    api_keys_requests_per_minute: T.opt(T.int(1)), api_keys_concurrent_requests: T.opt(T.int(1)), // v0.14: all API keys together, within the account's
    api_url: T.opt(T.nonEmpty(256)), // v0.14: the OpenAI-compatible API's base URL, absent while the gateway has none
    // v0.24: an answer has no limit of time any more (total_timeout_ms stays for older pages and means nothing); it ends at this
    // many tokens, or when its model is silent for so long
    answer_max_tokens: T.opt(T.int(1)), silence_timeout_ms: T.opt(T.int(1)),
    error_counts: T.opt(T.bool()), // v0.28 (R-E5a): true: errors are counted here now: the app may send `errors.report` and `client`
  }),
  // v0.12 (crypto top-ups). up false: the payment service does not answer now (then networks is what the gateway last
  // knew, every one `off`, or empty). Contracts and decimals are the measured config's, never the service's word.
  // paused: the operator stopped crediting: what arrives is queued until it goes on.
  // at_once_usd_micro: what one deposit is credited in 24 h at most, the rest following by itself in parts; null: no such limit.
  // min_usd_micro: the minimum a page states before a payment. What arrives is credited at its value also
  // below it; only less than dust_usd_micro, or than the token's minimum_atomic, is not.
  // before_final_usd_micro (v0.17): so much of one account may be credited before it is final, all networks together; null: no such sum.
  // price (v0.17): about what one whole coin is worth, micro-USD, and when; absent for a stablecoin and when it is not known or old. Only to show how much of a coin
  // an amount of dollars is: a payment is credited at the rate of the moment it is confirmed.
  // own (v0.20): only on IDYL's own token, which stands first in its network while it is offered. logo: a small PNG, base64. bonus_bps: credited on top of a
  // payment in it (hundredths of a percent). promo: as long as it runs for this account, the rate on the next left_usd_micro it pays, in place of bonus_bps; else
  // null. day: this account's own 24 hours in this coin, with all that is on its way counted: left_usd_micro is the least of its own part, of all accounts' together
  // and of its day in any coin; used: whose part leaves less than the stated minimum ('any': the account's day in any coin), free_at: when that much is free again (null: not known). price: as `price`, finer.
  // account_day_usd_micro (v0.17): what one account is credited in 24 h at most, the rest following by itself; null: no such limit.
  'topup.networks': T.obj({
    enabled: T.bool(), up: T.bool(), paused: T.bool(), at_once_usd_micro: T.nullable(T.int(1)), min_usd_micro: T.nullable(T.int(1)), dust_usd_micro: T.nullable(T.int(1)), before_final_usd_micro: T.opt(T.nullable(T.int(1))), account_day_usd_micro: T.opt(T.nullable(T.int(1))),
    networks: T.arr(T.obj({
      network: TopupId, name: T.nonEmpty(64), family: TopupId, chain_id: T.nullable(T.int(1)), state: T.oneOf(...TOPUP_NETWORK_STATES),
      expected_seconds: T.nullable(T.int(0)), credit_tiers: Tiers,
      assets: T.arr(T.obj({ asset: TopupAsset, contract: T.nullable(TopupAddress), decimals: T.int(0, 30), minimum_atomic: Atomic, stable: T.bool(), program: T.opt(T.oneOf('token-2022')), price: T.opt(T.obj({ usd_micro: T.int(1), at: T.int(0) })), own: T.opt(OwnToken) }), TOPUP.ASSETS_MAX),
    }), TOPUP.NETWORKS_MAX),
  }),
  // credit_tiers: this account's own, payments of it that are still open already counted; empty: not known now.
  // day (v0.17): this account's own last 24 hours: what could still be credited in them, all that is already on its way counted, and when the stated
  // minimum could be again (free_at; null: now, or not known). day null: no such limit.
  'topup.address': T.obj({ network: TopupId, family: TopupId, address: TopupAddress, credit_tiers: Tiers, day: T.opt(T.nullable(T.obj({ limit_usd_micro: T.int(1), left_usd_micro: T.int(0), free_at: T.nullable(T.int(0)) }))) }),
  // credited_usd_micro is the amount the ledger added (null until it did), never the service's figure; a queued deposit
  // may have a part of it already. expected_at: about when the rest is credited, or, for one
  // that is `processing` for `verification`, when a second source is asked next (the whole amount follows by itself), or, for one on its way that the account's
  // day keeps back longer than the network does, about when all of it is credited; expected_seconds: the usual wait on the network for one that is on its way.
  // bonus_usd_micro (v0.20): what came on top of credited_usd_micro for a payment in IDYL's own token, null for none.
  // final (v0.17): it can never be taken back. A credited payment is money at once, final or not. waits_final: why it waits until then.
  'topup.deposits': T.obj({
    deposits: T.arr(T.obj({
      id: T.nonEmpty(128), network: TopupId, asset: T.nullable(TopupAsset), amount: T.nullable(Decimal), txid: T.nullable(TopupAddress),
      status: T.oneOf(...TOPUP_STATUSES), confirmations: T.nullable(T.int(0)), confirmations_required: T.nullable(T.int(0)),
      seen_at: T.nullable(T.int(0)), credited_usd_micro: T.nullable(T.int(1)), credited_at: T.nullable(T.int(0)), bonus_usd_micro: T.opt(T.nullable(T.int(1))),
      reason: T.nullable(T.oneOf(...TOPUP_REASONS)), expected_seconds: T.nullable(T.int(0)), expected_at: T.nullable(T.int(0)), total_usd_micro: T.nullable(T.int(1)),
      final: T.opt(T.bool()), waits_final: T.opt(T.nullable(T.oneOf(...TOPUP_WAITS))),
    }), TOPUP.DEPOSITS_MAX),
    next: T.nullable(T.nonEmpty(TOPUP.CURSOR_MAX)),
  }),
  'topup.transfer': T.obj({ network: T.oneOf('solana'), blockhash: matching(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, 'a blockhash'), last_valid_block_height: T.int(1) }),
  'terms.accept': T.obj({ version: TermsVersion, where: T.oneOf(...TERMS_PLACES), accepted_at: T.int(0) }),
  'open.consent': OpenConsent, // v0.23: what stands now: the version said yes to and since when, or null and null
  // v0.28: taken false with next_in_ms: too early, keep the counts and send them then; without it: not wanted (switched off, or too old a day), drop them
  'errors.report': T.obj({ taken: T.bool(), next_in_ms: T.opt(T.int(0)) }),
  // v0.36: url: where the page was in the end. problem: why it gives nothing, or, for `scripts`, not all of it; a reader takes a word it does not
  // know as "could not be read". cut: there is more than text; total: its characters. All of it is foreign text (R-WL3).
  ...STUDIO_RESULTS,
  'page.read': T.obj({ url: T.nonEmpty(PAGES.URL_MAX), title: T.str(PAGES.TITLE_MAX), description: T.str(PAGES.DESCRIPTION_MAX), text: T.str(PAGES.TEXT_MAX),
    links: T.arr(T.obj({ text: T.str(PAGES.LINK_TEXT_MAX), url: T.nonEmpty(PAGES.URL_MAX) }), PAGES.LINKS_MAX), cut: T.bool(), total: T.int(0), problem: T.opt(T.nonEmpty(32)) }),
  session: T.obj({ session: T.nonEmpty(4096), expires_at: T.int(0), account_id: T.nonEmpty(128), created: T.opt(T.bool()) }),
});
export const RESULT_OF = Object.freeze({
  catalog: 'catalog', account: 'account', 'task.open': 'task', 'task.update': 'task', 'task.close': 'task', 'task.get': 'task.status',
  'login.wallet.challenge': 'login.wallet.challenge', 'login.wallet.verify': 'session', 'login.email.start': 'login.email.start', 'login.email.verify': 'session',
  'login.methods': 'login.methods', 'login.google.challenge': 'login.google.challenge', 'login.google.verify': 'session',
  'evidence.get': 'evidence.part',
  'usage.list': 'usage.list', 'keys.list': 'keys.list', 'keys.create': 'keys.create', 'keys.update': 'keys.update', 'keys.revoke': 'keys.revoke',
  'credits.list': 'credits.list', 'sessions.list': 'sessions.list', 'session.end': 'session.end', 'sessions.end_all': 'sessions.end_all', limits: 'limits',
  'topup.networks': 'topup.networks', 'topup.address': 'topup.address', 'topup.deposits': 'topup.deposits', 'topup.transfer': 'topup.transfer', 'terms.accept': 'terms.accept', 'open.consent': 'open.consent', 'errors.report': 'errors.report', 'page.read': 'page.read',
  'studio.catalog': 'studio.catalog', 'studio.submit': 'studio.order', 'studio.status': 'studio.order', 'studio.file': 'studio.file',
});
/** v0.12: the top-up ops. */
export const TOPUP_OPS = Object.freeze(['topup.networks', 'topup.address', 'topup.deposits', 'topup.transfer']);
/** v0.11, keys.* and account v0.14, terms.accept v0.15: ops that take a session credential only (an API key gets session_required). */
export const SESSION_OPS = Object.freeze([...STUDIO_OPS, 'image', 'transcribe', 'captcha', 'search', 'page.read', 'account', 'keys.list', 'keys.create', 'keys.update', 'keys.revoke', 'usage.list', 'credits.list', 'sessions.list', 'session.end', 'sessions.end_all', 'terms.accept', 'open.consent', 'errors.report', ...TOPUP_OPS]);
/**
 * Compatibility (v0.4, 2026-12-15): result fields added after v0.3, with the minor version that added them.
 * Path segments: a key, or '*' for every element of an array. A gateway strips, for a client of version p, every
 * field whose version is above p (resultFor); a client of version p refuses such a field (checkResult { proto }),
 * so every shape stays closed per version. Every future result field is added here.
 */
export const RESULT_FIELDS_SINCE = Object.freeze({
  account: [{ path: ['owed_usd_micro'], since: 12 }, { path: ['terms'], since: 15 }, { path: ['usage'], since: 18 }, { path: ['open_consent'], since: 23 }, { path: ['trial', 'covers', 'searches'], since: 35 }, { path: ['trial', 'covers'], since: 31 }, { path: ['trial'], since: 29 }],
  'login.methods': [{ path: ['terms_version'], since: 15 }],
  'credits.list': [{ path: ['credits', '*', 'taken_back'], since: 12 }, { path: ['credits', '*', 'bonus'], since: 20 }],
  catalog: [{ path: ['studio'], since: 38 }, { path: ['images', 'edits'], since: 37 }, { path: ['images_open'], since: 37 }, { path: ['pages'], since: 36 }, { path: ['captcha', 'capped'], since: 34 }, { path: ['search'], since: 32 }, { path: ['offerings', '*', 'sees'], since: 25 }, ...CAPTCHA.KINDS_28.map((k) => ({ path: ['captcha', 'price', k], since: 28 })), { path: ['captcha'], since: 27 }, { path: ['dictation'], since: 22 }, { path: ['images'], since: 21 }, { path: ['offerings', '*', 'unavailable_reason'], since: 16 }, { path: ['offerings', '*', 'tools_mode'], since: 4 }, { path: ['offerings', '*', 'routes'], since: 4 }, { path: ['offerings', '*', 'reasoning_effort'], since: 5 }, { path: ['offerings', '*', 'context_window'], since: 6 }, { path: ['offerings', '*', 'reasoning_efforts'], since: 8 }, { path: ['offerings', '*', 'price_cached'], since: 13 }, { path: ['offerings', '*', 'route_params'], since: 14 }],
  'usage.list': [{ path: ['entries', '*', 'studio_jobs'], since: 38 }, { path: ['entries', '*', 'no_picture'], since: 37 }, { path: ['entries', '*', 'searches'], since: 32 }, { path: ['entries', '*', 'captchas'], since: 27 }, { path: ['entries', '*', 'dictations'], since: 22 }, { path: ['entries', '*', 'images'], since: 21 }, { path: ['entries', '*', 'tokens_cached'], since: 13 }, { path: ['entries', '*', 'api_key_id'], since: 14 }],
  'topup.networks': [{ path: ['before_final_usd_micro'], since: 17 }, { path: ['account_day_usd_micro'], since: 17 }, { path: ['networks', '*', 'assets', '*', 'price'], since: 17 }, { path: ['networks', '*', 'assets', '*', 'own'], since: 20 }],
  'topup.address': [{ path: ['day'], since: 17 }],
  'topup.deposits': [{ path: ['deposits', '*', 'final'], since: 17 }, { path: ['deposits', '*', 'waits_final'], since: 17 }, { path: ['deposits', '*', 'bonus_usd_micro'], since: 20 }],
  limits: [{ path: ['error_counts'], since: 28 }, { path: ['active_api_keys'], since: 14 }, { path: ['api_keys_requests_per_minute'], since: 14 }, { path: ['api_keys_concurrent_requests'], since: 14 }, { path: ['api_url'], since: 14 }, { path: ['answer_max_tokens'], since: 24 }, { path: ['silence_timeout_ms'], since: 24 }],
});
/** Ops added after v0.3 (a gateway refuses them from an older client with unknown_op). */
export const OPS_SINCE = Object.freeze({ ...Object.fromEntries(STUDIO_OPS.map((op) => [op, 38])), 'page.read': 36, 'errors.report': 28, 'open.consent': 23, search: 32, captcha: 27, transcribe: 22, image: 21, 'task.get': 5, 'login.methods': 9, 'login.google.challenge': 9, 'login.google.verify': 9, 'usage.list': 11, 'credits.list': 11, 'sessions.list': 11, 'session.end': 11, 'sessions.end_all': 11, limits: 11, 'topup.networks': 12, 'topup.address': 12, 'topup.deposits': 12, 'topup.transfer': 12, 'keys.list': 14, 'keys.create': 14, 'keys.update': 14, 'keys.revoke': 14, 'terms.accept': 15 });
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
  // A client that cannot say that IDYL's own token has no room left today is not offered it then: it would show an address for it.
  if (op === 'topup.networks' && proto < 20) for (const n of out?.networks ?? []) n.assets = n.assets.filter((a) => !['account', 'all'].includes(a.own?.day.used));
  if (op === 'catalog' && proto < OPEN_SINCE && Array.isArray(out?.offerings)) out.offerings = out.offerings.filter((o) => o.min_grade !== 'open'); // R-O12
  if (op === 'catalog' && proto < OPEN_SEES_SINCE) for (const o of out?.offerings ?? []) if (o.min_grade === 'open') delete o.sees;
  for (const f of fieldsAbove(op, proto)) walk(out, f.path, (o, k) => { if (!Array.isArray(o)) delete o[k]; });
  return out;
}

/** Check a result as a client of protocol minor version `proto` (default: this code's) sees it. */
export function checkResult(op, d, { proto = PROTOCOL_MINOR } = {}) {
  for (const f of fieldsAbove(op, proto)) {
    walk(d, f.path, (o, k) => { if (!Array.isArray(o) && Object.hasOwn(o, k)) throw new ProtocolError('bad_request', `result(${op}): ${f.path.join('.')} is v0.${f.since}, the client is v0.${proto}`); });
  }
  if (op === 'catalog' && proto < OPEN_SINCE && Array.isArray(d?.offerings) && d.offerings.some((o) => o?.min_grade === 'open')) throw new ProtocolError('bad_request', `result(catalog): grade open is v0.${OPEN_SINCE}, the client is v0.${proto}`);
  if (op === 'catalog' && proto < OPEN_SEES_SINCE && Array.isArray(d?.offerings) && d.offerings.some((o) => o?.min_grade === 'open' && o.sees !== undefined)) throw new ProtocolError('bad_request', `result(catalog): sees on grade open is v0.${OPEN_SEES_SINCE}, the client is v0.${proto}`);
  const shape = Object.hasOwn(RESULTS, String(resultOf(op))) ? RESULTS[resultOf(op)] : null;
  if (!shape) throw new ProtocolError('unknown_op', `result of unknown op ${String(op).slice(0, 64)}`);
  return check(shape, d, `result(${op})`);
}
