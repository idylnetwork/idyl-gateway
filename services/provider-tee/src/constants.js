// Named constants of the provider modules. Values marked TO_SET are "[to set]" in
// the system logic section 13 or proposed pilot defaults, to be confirmed before launch
// (policy 2026-12-15: "[to set]" values are built as named constants with the proposed defaults).

const MIN = 60_000;
const HOUR = 60 * MIN;

/** The providers (names are internal: policy 2026-12-14). `outside` has no TEE: the one provider of grade `open` (R-O1). */
export const PROVIDERS = Object.freeze(['tinfoil', 'near', 'phala', 'outside']);

/**
 * Route id = `<provider>:<upstream model>` (idyl-verify takes the provider as the prefix before
 * the first '/' or ':'). The provider part never contains '/' or ':'; upstream model ids may (NEAR: 'z-ai/glm-5.3').
 */
export const ROUTE_ID_SEP = ':';
export const routeIdOf = (provider, upstream) => `${provider}${ROUTE_ID_SEP}${upstream}`;

/**
 * Grade per provider (glossary): e2e = the provider's model enclave decrypts; relay = its gateway enclave does; open = the
 * provider itself reads the text and nothing about its machine is proven (R-O1). Fixed here: no configuration changes it.
 */
export const GRADE = Object.freeze({ tinfoil: 'e2e', near: 'e2e', phala: 'relay', outside: 'open' });
export const isOpenRoute = (r) => GRADE[r?.provider] === 'open';
/**
 * R-A4 + policy 2026-12-15 ("the agent works with tools on every provider where it can"): how a route carries tool
 * calls. 'native' = OpenAI tools/tool_choice/tool messages/tool_calls go to the model inside the provider's protection
 * (Tinfoil: attested TLS to the enclave carries the whole body; NEAR: E2EE v4 encrypts the whole request body and every
 * response event; Phala: see TOOL_COVERAGE); 'text' = the app carries tool calls inside the
 * message text and native tool fields are refused (fallback flag); 'none' = no tools.
 * The measured route config may override per route (`tools`).
 */
export const TOOLS_MODES = Object.freeze(['native', 'text', 'none']);
export const TOOLS_DEFAULT = Object.freeze({ tinfoil: 'native', near: 'native', phala: 'native', outside: 'native' }); // outside: readable at the provider, as all of it is (R-O6)

/**
 * Whether a provider module sends the request's `reasoning_effort` upstream: all do (tinfoil.js,
 * near-fields.js, phala.js, outside.js). A route publishes `reasoning_effort: true` only when
 * its module forwards it AND the measured route config names the levels the upstream model takes (`reasoning_efforts`,
 * set after checking that model); otherwise false (unknown = false).
 */
/** Reasoning effort levels, least thinking first (idyl-protocol REASONING_EFFORTS). */
export const EFFORTS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const EFFORT_FORWARDED = Object.freeze({ tinfoil: true, near: true, phala: true, outside: true });

/**
 * What protects native tool fields per provider, put on the final event of an answer that used them (`tool_coverage`):
 * 'e2e' = inside the provider's end-to-end encryption to the model enclave (NEAR v4); 'channel' = the attested TLS
 * channel to the model enclave (Tinfoil); 'relay_e2ee_args_channel_defs' = Phala relay: tool-call arguments and tool
 * results under E2EE v2.1 to the attested gateway enclave, tool definitions/names/tool_choice readable only inside the
 * hybrid TLS channel pinned to that same enclave, gateway → worker over TLS pinned to the worker's attested key.
 * None for `outside`: nothing keeps them from the provider.
 */
export const TOOL_COVERAGE = Object.freeze({ near: 'e2e', tinfoil: 'channel', phala: 'relay_e2ee_args_channel_defs' });

/**
 * OpenAI request fields a provider's module refuses because its encryption does not cover them (phala.js
 * normalizeRequest). Published per route as `refused_params`, so the gateway neither offers them nor sends them there.
 */
export const REFUSED_PARAMS = Object.freeze({ phala: Object.freeze(['stop', 'response_format']) });

/**
 * Why chat() refused a request itself (ProviderError.why): the gateway counts these words and tells the client that IDYL did not
 * send it, never that the provider refused. Fixed words, no content.
 * request: this route cannot carry the request as it is; the same request is refused again.
 * moment: the route, its session or our key for it cannot be used now; another try may pass.
 */
export const OWN_REFUSALS = Object.freeze({
  request: Object.freeze([
    'field', 'max_tokens', 'messages', 'tools', 'tool_choice', 'parallel_tool_calls', 'param', 'effort', 'message_field', 'role', 'content', 'reasoning',
    'tool_call', 'call_unanswered', 'result_unmatched', 'empty_message', 'last_message', // phala.js
    'body', // near-fields.js: any of its rules
    'paid_extra', 'not_text', 'tools_mode', 'encrypt',
  ]),
  moment: Object.freeze(['route_down', 'check_gone', 'account', 'key_gone', 'key_moved', 'probe_slot', 'signal', 'session_ended', 'session_ended_cut', 'not_marked', 'tls_pin', 'own_wait']),
});

/**
 * R-P2 / G4: a provider check is reused at most 1 hour per (route, enclave key). Per-provider ages below that bound
 * follow product R15 (review I1: 10 / 10 / 60 min). Never above CACHE_MAX_AGE_MS.
 */
export const CACHE_MAX_AGE_MS = HOUR;
export const CACHE_AGE_MS = Object.freeze({ tinfoil: 10 * MIN, near: 60 * MIN, phala: 10 * MIN, outside: 60 * MIN }); // outside: only that its host answered

/**
 * Route status after a failed full check (E5: provider down → route down). TO_SET (proposed): a down route is
 * offered again after this pause, so the next request triggers a fresh full check (fail closed until it passes).
 */
export const DOWN_RETRY_MS = 30_000;
/**
 * A provider whose attested session ends at a fixed time and is followed by a new one only then (Phala: one hour, and the next
 * is made when somebody asks after the end). Nothing is sent without a valid check; these only say when to look again.
 * A session checked for the last time with RENEW_CHECK_MS or less to go is not checked again before its end (its result may be
 * 10 min old, CACHE_AGE_MS), and that last check runs while more than RENEW_CHECK_MIN_MS are left, as a check needs 120 s.
 */
export const RENEW_CHECK_MS = 5 * MIN;
export const RENEW_CHECK_MIN_MS = 150_000;
export const RENEW_CHECK_EVERY_MS = 60_000; // a last check that left everything as it was is not repeated sooner
export const RENEW_BEFORE_MS = 120_000; // from here on a check finds no session with enough time left (SESSION_MIN_LEFT_S)
export const RENEW_AFTER_MS = 60_000; // no new session this long after the end of the old one: a failed check like any other
export const RENEW_SLACK_MS = 1_000; // the first look after the end
export const RENEW_LOOK_MS = 3_000; // between two looks, however many requests wait
/** A model is shown as unavailable at the latest this long after its first failed check, unless one passed since (api.js shownOut). */
export const CONFIRM_MS = 50_000;
/** Check terms that failed before there was anything to verify: the provider was not reached, or we could not run the check. */
export const UNREACHED = new Set(['fetch', 'internal', 'check']);
// E5 (slow provider): the rule and its constants live in slow-routes.js.
export { SLOW_TIMEOUTS, SLOW_WINDOW_MS, SLOW_COOLDOWN_MS, SLOW_COOLDOWN_MAX_MS, SLOW_MIN_SOURCES } from './slow-routes.js';
/** A quarantined route (no accepted machine left, R-P3) is checked again after this pause, or at once on a new
 * AcceptedList version. TO_SET (proposed). */
export const QUARANTINE_RETRY_MS = 5 * MIN;

/**
 * R-K1 `missing`: a route goes to `review` when, over its last MISSING_WINDOW answers, more than MISSING_RATE of
 * them had proof `missing`. TO_SET ("[to set]" in the logic). Proposed: 5% over the last 100 answers, at least 3.
 */
export const MISSING_REVIEW = Object.freeze({ WINDOW: 100, RATE: 0.05, MIN_COUNT: 3 });

/** R-K1 `missing`: bounded retries for fetching an end-of-answer proof (NEAR signature 404 until ready). */
export const PROOF_FETCH = Object.freeze({ ATTEMPTS: 6, FIRST_DELAY_MS: 600, MAX_TOTAL_MS: 20_000 });

/** Outbound transport limits (provider connections). */
export const TRANSPORT = Object.freeze({
  CONNECT_TIMEOUT_MS: 15_000,
  /** idle time while waiting for headers or between body chunks; above the gateway's 60 s first-token bound so the
   *  gateway reports the timeout, not the transport */
  READ_IDLE_TIMEOUT_MS: 90_000,
  /** the same for an answer in words: above the gateway's 5 minutes of silence (R-B3), for the same reason */
  ANSWER_IDLE_TIMEOUT_MS: 330_000,
  /** attestation documents, collateral, JWKS, catalogs */
  MAX_DOC_BYTES: 32 * 1024 * 1024,
  /** a non-streaming answer or an error body read only to map it to a code (never logged) */
  MAX_BODY_BYTES: 64 * 1024 * 1024,
});

/**
 * Shared with the client verifiers (one definition, packages/idyl-provider-verify/src/constants.js): HYBRID_TLS_GROUPS
 * (I8), MEASUREMENT_KINDS (R-P3), MIN_PROTOCOL and G4_TERMS (G4), EVIDENCE_TYPE and EVIDENCE_MAX_BYTES (R-K2).
 */
import { MEASUREMENT_KINDS, ROUTER_KINDS } from '../../../packages/idyl-provider-verify/src/constants.js';
export { HYBRID_TLS_GROUPS, MEASUREMENT_KINDS, ROUTER_KINDS, MIN_PROTOCOL, G4_TERMS, EVIDENCE_TYPE, EVIDENCE_MAX_BYTES } from '../../../packages/idyl-provider-verify/src/constants.js';

/** R-K1 proof values (idyl-protocol frames.js PROOF). */
export const PROOF = Object.freeze({
  VALID: 'valid',
  INVALID: 'invalid',
  MISSING: 'missing',
  NONE_PARTIAL: 'none_partial',
  CHANNEL_ONLY: 'channel_only',
  NONE: 'none', // R-O7: an answer of grade open; never of any other
});

/**
 * R-B1 input count when no tokenizer of the model is in the enclave (policy 2026-12-15: a conservative size-based
 * upper bound). Byte-level BPE tokens cover ≥ 1 byte each, so UTF-8 bytes bound the content; the chat template adds
 * a few tokens per message and per tool. TO_SET overheads.
 */
export const COUNT = Object.freeze({ PER_MESSAGE: 16, PER_REQUEST: 64, PER_TOOL: 32 });

/** R-P4: a key pool slot is chosen by a keyed hash of the account id (stable for an account). */
export const KEY_SLOT_DOMAIN = 'idyl/provider-key-slot/v1';

/** A route that ends in Tinfoil's router enclave (kind `speech`), not in a model machine. */
export const isRouterRoute = (r) => r.provider === 'tinfoil' && r.kind === 'speech';
/** The measurement kinds the machines of a route must show; undefined for an unknown provider. */
export const kindsOf = (r) => (isRouterRoute(r) ? ROUTER_KINDS : MEASUREMENT_KINDS[r.provider]);
