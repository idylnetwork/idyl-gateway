// Error codes of protocol v0. `where`: who produces it. `retry`: what the client may do.
//   'reverify'  re-run G0, then send again (same request_id is fine: the envelope was never opened)
//   'new_id'    a deliberate retry is a new request with a new request_id (R-G8, section 5.4)
//   'later'     same request may be sent again later (nothing was admitted)
//   'ask'       stop and ask the user (agent: R-A2; offering choice: R-C4)
//   'no'        do not retry as is
// Plain (unsealed) codes are only those the gateway must send before it can open the envelope (R-G10: every other
// error to the client is sealed).
export const ERROR_CODES = Object.freeze({
  // Client-side G0 refusals (nothing is sent; never on the wire).
  g0_list_signature: { where: 'client', retry: 'no', rule: 'R-G1/R-G7' },
  g0_list_expired: { where: 'client', retry: 'later', rule: 'R-G1' },
  g0_list_version: { where: 'client', retry: 'no', rule: 'R-G1' },
  g0_quote: { where: 'client', retry: 'no', rule: 'G0' },
  g0_tcb: { where: 'client', retry: 'no', rule: 'G0/R-G6' },
  g0_event_log: { where: 'client', retry: 'no', rule: 'G0/I7' },
  g0_release: { where: 'client', retry: 'no', rule: 'G0/R-G1/I7' },
  g0_report_data: { where: 'client', retry: 'no', rule: 'G0' },
  g0_code: { where: 'client', retry: 'no', rule: 'G0' }, // the running code is not the code the attested compose names
  g0_record_age: { where: 'client', retry: 'reverify', rule: 'G0' },
  g0_tls_group: { where: 'client', retry: 'no', rule: 'G0/R-G4/I8' },
  g0_tls_spki: { where: 'client', retry: 'reverify', rule: 'G0/R-G4' },
  g0_unreachable: { where: 'client', retry: 'later', rule: 'G0' },
  // Plain HTTP answers of POST /v1/sealed (content-free, before the envelope is opened).
  reverify: { where: 'gateway-plain', http: 421, retry: 'reverify', rule: 'R-G2/G7' },
  bad_envelope: { where: 'gateway-plain', http: 400, retry: 'no', rule: 'G7' },
  draining: { where: 'gateway-plain', http: 503, retry: 'later', rule: 'section 4 Draining' },
  // v0.25: too many large requests at once; an older client takes every 503 for `draining`, which asks the same of it
  busy: { where: 'gateway-plain', http: 503, retry: 'later', rule: 'R-V4a (before the envelope is read; free)' },
  // Sealed error frames.
  envelope_expired: { where: 'gateway', retry: 'new_id', rule: 'G7/R-G8' },
  wrong_release: { where: 'gateway', retry: 'reverify', rule: 'G7/R-G8' },
  in_progress: { where: 'gateway', retry: 'later', rule: 'R-G8' },
  auth_failed: { where: 'gateway', retry: 'no', rule: 'G1' },
  suspended: { where: 'gateway', retry: 'no', rule: 'G1' },
  no_funds: { where: 'gateway', retry: 'ask', rule: 'G2' },
  agent_cap: { where: 'gateway', retry: 'ask', rule: 'G6/R-A2' },
  no_route: { where: 'gateway', retry: 'ask', rule: 'G3/R-C4' },
  provider_check_failed: { where: 'gateway', retry: 'new_id', rule: 'G4' },
  provider_refused: { where: 'gateway', retry: 'new_id', rule: 'section 4' },
  rate_limited: { where: 'gateway', retry: 'new_id', rule: 'R-P7' },
  first_token_timeout: { where: 'gateway', retry: 'new_id', rule: 'R-B3' },
  total_timeout: { where: 'gateway', retry: 'new_id', rule: 'a picture (10 min) or an answer that is not streamed (9 min) took too long; none_partial' },
  provider_error: { where: 'gateway', retry: 'new_id', rule: 'section 4 (provider error mid-stream; answer cut)' },
  anchor_unavailable: { where: 'gateway', retry: 'later', rule: 'R-G3.5' },
  bad_request: { where: 'gateway', retry: 'no', rule: 'protocol' },
  unknown_op: { where: 'gateway', retry: 'no', rule: 'protocol' },
  unknown_request: { where: 'gateway', retry: 'no', rule: 'R-B7' },
  // v0.5 (ERROR_CODES_SINCE): task refusals, before admission, content-free.
  // An older client gets bad_request instead (errorCodeFor).
  unknown_task: { where: 'gateway', retry: 'no', rule: 'R-A2 (no such task for this account; a foreign task is unknown)' },
  task_closed: { where: 'gateway', retry: 'no', rule: 'R-A2 (the task is closed; open a new one)' },
  cap_below_used: { where: 'gateway', retry: 'ask', rule: 'R-A2/I9 (task.update below spent + held)' },
  // v0.11 (account console): the ops only a signed-in person may use, content-free.
  session_required: { where: 'gateway', retry: 'no', rule: 'R-B1 (this op takes a sign-in session, not an API key)' },
  // v0.12 (crypto top-ups): top-ups are off here, the payment service cannot be used now, or it gave an answer the
  // gateway refused (an address without a valid proof, or a changed one). Nothing else is affected.
  topup_unavailable: { where: 'gateway', retry: 'later', rule: 'R-B8 (crypto top-ups)' },
  // no new deposit address for this account or network today; the ones it has stay good
  topup_address_limit: { where: 'gateway', retry: 'later', rule: 'R-B8 (crypto top-ups)' },
  // v0.13: the offering now costs more than the request's max_price; before admission, content-free.
  price_changed: { where: 'gateway', retry: 'ask', rule: 'R-C1 (read the catalog again)' },
  // v0.14: API keys, content-free.
  unknown_key: { where: 'gateway', retry: 'no', rule: 'R-U3 (no such API key for this account; a foreign key is unknown)' },
  key_limit: { where: 'gateway', retry: 'no', rule: 'R-U3 (the account holds the most API keys it may; revoke one)' },
  key_limit_reached: { where: 'gateway', retry: 'ask', rule: 'the API key\'s own monthly spending limit (after admission, charge 0)' },
  // v0.15: the Terms. terms_not_current: accepted was another version than the one in force, or none is; terms_required:
  // no deposit address before the account accepted the version in force for top-ups.
  terms_not_current: { where: 'gateway', retry: 'ask', rule: 'read `account` again for the version in force' },
  terms_required: { where: 'gateway', retry: 'ask', rule: 'terms.accept with where top_up, then ask again' },
  // v0.23 (R-O4): the model's provider reads the text, and this account has not said yes to that;
  // before admission, nothing sent. consent_not_current: the yes named another version of the text than the one in force.
  consent_required: { where: 'gateway', retry: 'ask', rule: 'R-O4 (show the warning, then open.consent); a picture of `images_open`: R-PQ7b (ask, then send open_yes)' },
  consent_not_current: { where: 'gateway', retry: 'ask', rule: 'R-O4 (read `account` again for the version in force)' },
  // v0.25 (pictures as input), both before admission, nothing held or sent. The frame has only the code: a client that wants to
  // say which picture and why runs checkSight itself before it sends.
  no_sight: { where: 'gateway', retry: 'ask', rule: 'R-V7 (this model takes no pictures, or not now; another one, or without them)' },
  picture_refused: { where: 'gateway', retry: 'no', rule: 'R-V7 (a picture cannot be used: checkSight)' },
  // v0.19: IDYL's own check before sending: this model's route cannot carry the request as it is. Nothing was sent, charge 0.
  request_not_sent: { where: 'gateway', retry: 'no', rule: 'section 4 (after admission; the same request is refused again, another model may take it)' },
  // v0.19: the messages, with the longest answer asked for, are longer than the model's context window. Charge 0.
  too_long: { where: 'gateway', retry: 'no', rule: 'section 4 (after admission; a model with a larger window, or fewer messages)' },
  // v0.22, dictation only, charge 0: the provider cannot read the recording; no word was understood in it.
  audio_unreadable: { where: 'gateway', retry: 'no', rule: 'section 4 (after admission)' },
  nothing_heard: { where: 'gateway', retry: 'no', rule: 'section 4 (after admission)' },
  // v0.27, captcha only, charge 0: the captcha service could not solve it (2captcha's ERROR_CAPTCHA_UNSOLVABLE, refunded
  // to us). The person may try again; nothing was charged.
  captcha_unsolvable: { where: 'gateway', retry: 'ask', rule: 'R-CP7 (a failed captcha is free)' },
  // v0.37, pictures of an `images_open` offering only, charge 0: the service declined what was asked for. The client may ask the private way.
  content_refused: { where: 'gateway', retry: 'ask', rule: 'R-PQ11 (after admission; never sent on to another way by the gateway)' },
  // The same, but paid: the model there answered in words and drew nothing. The settlement has what that cost, far less than a picture, or 0 in the free
  // allowance. Asked the same way again it does the same.
  no_picture: { where: 'gateway', retry: 'ask', rule: 'R-PQ10b (after admission; charged what the words cost)' },
  // v0.24: what ended an answer that had begun (none_partial). gateway_update can also come before its first token.
  provider_silent: { where: 'gateway', retry: 'new_id', rule: 'R-B3 (nothing came from the provider for 5 minutes; answer cut)' },
  gateway_update: { where: 'gateway', retry: 'new_id', rule: 'section 4 Draining (the gateway is replaced; an answer still running at the end of the time for it is cut)' },
  internal: { where: 'gateway', retry: 'new_id', rule: 'protocol' },
  // Client-side stream checks.
  cut: { where: 'client', retry: 'new_id', rule: 'R-G8' },
  bad_frame: { where: 'client', retry: 'new_id', rule: 'R-G8' },
  bad_evidence: { where: 'client', retry: 'no', rule: 'I17/R-K2' },
});

/**
 * Compatibility rule 5: sealed error codes added after v0.4, with the minor version that added them.
 * A gateway sends errorCodeFor(code, requestProto(request)): a client older than the code gets `fallback`, a code it
 * knows (its frame check refuses codes it does not know). Every future error code is added here.
 */
export const ERROR_CODES_SINCE = Object.freeze({
  unknown_task: { since: 5, fallback: 'bad_request' },
  task_closed: { since: 5, fallback: 'bad_request' },
  cap_below_used: { since: 5, fallback: 'bad_request' },
  session_required: { since: 11, fallback: 'bad_request' },
  topup_unavailable: { since: 12, fallback: 'internal' },
  topup_address_limit: { since: 12, fallback: 'internal' },
  price_changed: { since: 13, fallback: 'bad_request' },
  unknown_key: { since: 14, fallback: 'bad_request' },
  key_limit: { since: 14, fallback: 'bad_request' },
  key_limit_reached: { since: 14, fallback: 'no_funds' }, // a post-admission code an older client knows
  terms_not_current: { since: 15, fallback: 'bad_request' },
  terms_required: { since: 15, fallback: 'topup_unavailable' }, // only topup.address answers it, which v0.12 brought
  request_not_sent: { since: 19, fallback: 'provider_refused' }, // what older clients were sent for it
  too_long: { since: 19, fallback: 'provider_refused' }, // the same
  audio_unreadable: { since: 22, fallback: 'provider_refused' }, // only op transcribe answers these two, which v0.22 brought
  nothing_heard: { since: 22, fallback: 'provider_refused' },
  captcha_unsolvable: { since: 27, fallback: 'provider_refused' }, // only op captcha answers it (v0.27)
  content_refused: { since: 37, fallback: 'provider_refused' }, // an older client cannot name such an offering at all
  no_picture: { since: 37, fallback: 'provider_refused' },
  consent_required: { since: 23, fallback: 'bad_request' }, // an older client cannot name such an offering at all
  consent_not_current: { since: 23, fallback: 'bad_request' },
  provider_silent: { since: 24, fallback: 'provider_error' }, // what older clients were sent for it
  gateway_update: { since: 24, fallback: 'internal' }, // the 10-minute limit older clients would name is not what ended it
  no_sight: { since: 25, fallback: 'bad_request' },
  picture_refused: { since: 25, fallback: 'bad_request' },
});
/** The code a client of protocol minor version `proto` is sent for `code` (itself, or the fallback it knows). */
export const errorCodeFor = (code, proto) => {
  const s = Object.hasOwn(ERROR_CODES_SINCE, String(code)) ? ERROR_CODES_SINCE[code] : null;
  return s && !(proto >= s.since) ? s.fallback : code;
};

export class ProtocolError extends Error {
  constructor(code, message = code, extra = {}) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
    Object.assign(this, extra);
  }
}
