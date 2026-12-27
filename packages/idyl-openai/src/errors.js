// OpenAI-style errors. Texts are fixed or name a request field; they never quote a message, a key or an upstream answer.

/** A refusal with its HTTP status and OpenAI error body. */
export class ApiError extends Error {
  constructor(status, code, message, { type = 'invalid_request_error', param = null, retry = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.type = type;
    this.param = param;
    this.retry = retry; // true/false: x-should-retry; null: not said
  }

  body(idyl = null) {
    return { error: { message: this.message, type: this.type, param: this.param, code: this.code }, ...(idyl ? { idyl } : {}) };
  }
}

// protocol code → [status, type, message, OpenAI code (absent: the protocol's), may the SDK send it again by itself].
// The official SDKs repeat 408, 409, 429 and 5xx on their own; a repeat is a new, separately charged request, so only
// refusals that certainly cost nothing allow it.
const CONSOLE = 'the web chat at https://gw.idylnetwork.com';
// How an account gets balance, by what its gateway offers: null when the caller does not know (the broker).
const LOWER = 'lower max_tokens: the most the answer can cost is reserved first.';
const noFunds = (topups) => `The balance is too low for this request. ${topups === false ? 'Topping up is not available right now. You can' : `${topups ? 'Top up' : 'Add balance'} in ${CONSOLE}, under Billing, or`} ${LOWER}`;
const TABLE = Object.freeze({
  auth_failed: [401, 'invalid_request_error', `Incorrect API key provided. Create or check your keys in ${CONSOLE}, under API keys.`, 'invalid_api_key', false],
  suspended: [403, 'invalid_request_error', 'This account is suspended.', 'account_suspended', false],
  no_funds: [402, 'insufficient_quota', noFunds(null), 'insufficient_quota', false],
  key_limit_reached: [402, 'insufficient_quota', `This API key has reached its monthly spending limit. Raise the limit in ${CONSOLE}, under API keys, or lower max_tokens.`, 'key_limit_reached', false],
  bad_request: [400, 'invalid_request_error', 'The request is not valid for this model.', 'bad_request', false],
  consent_required: [403, 'invalid_request_error', `This model is not private: the company that runs it could read your messages. Nothing was sent or charged. To use it, choose it once in ${CONSOLE} and agree there; that counts for your API keys too.`, 'consent_required', false],
  price_changed: [409, 'invalid_request_error', 'The price of this model has changed.', 'price_changed', false],
  in_progress: [409, 'invalid_request_error', 'A request with this Idempotency-Key is still running. This one was not sent or charged.', 'request_in_progress', false],
  already_charged: [409, 'invalid_request_error', 'A request with this Idempotency-Key was already charged. This one was not sent or charged. IDYL does not store answers, so it cannot give that one again: use a new key to ask again.', 'already_charged', false],
  idempotency_key_used_up: [409, 'invalid_request_error', 'Too many tries with this Idempotency-Key. This one was not sent or charged. Use a new Idempotency-Key.', 'idempotency_key_used_up', false],
  rate_limited: [429, 'rate_limit_error', 'Too many requests. Wait a moment and try again.', 'rate_limit_exceeded', true],
  no_route: [503, 'server_error', 'This model is not available right now. Nothing was charged.', 'model_unavailable', true],
  provider_check_failed: [503, 'server_error', 'The machine that runs this model did not pass its security check, so nothing was sent to it. Nothing was charged.', 'verification_failed', true],
  anchor_unavailable: [503, 'server_error', 'The service cannot take new requests at the moment. Nothing was charged.', 'service_unavailable', true],
  draining: [503, 'server_error', 'The service is restarting. Nothing was charged.', 'service_unavailable', true],
  provider_refused: [502, 'server_error', 'The model did not accept this request.', 'request_refused', false],
  request_not_sent: [400, 'invalid_request_error', 'This model cannot take this request as it is, so it was not sent. Nothing was charged. Check the messages and tools, or use another model.', 'request_not_sent', false],
  too_long: [400, 'invalid_request_error', "The messages, together with the answer asked for (max_tokens), are longer than this model's context window. Nothing was charged. Send fewer messages, lower max_tokens, or use a model with a larger context_window in GET /v1/models.", 'context_length_exceeded', false],
  provider_error: [502, 'server_error', 'The model stopped before the answer was complete.', 'answer_incomplete', false],
  provider_silent: [502, 'server_error', 'The model stopped writing before the answer was complete.', 'answer_incomplete', false],
  gateway_update: [503, 'server_error', 'The service was updated while the model was answering, so the answer was cut.', 'service_unavailable', true],
  first_token_timeout: [504, 'server_error', 'The model did not start to answer in time.', 'timeout', false],
  total_timeout: [504, 'server_error', 'The answer took too long and was cut.', 'timeout', false],
  internal: [500, 'server_error', 'The request failed. Check your usage before you send it again.', 'internal_error', false],
});

/** The error for a protocol code; an unknown code is `internal`. `param`: the request field it is about.
 * `topups`: whether the gateway takes top-ups now (true | false | null, not known). */
export function errorOf(code, { param = null, topups = null } = {}) {
  const [status, type, text, name, retry] = TABLE[Object.hasOwn(TABLE, code) ? code : 'internal'];
  if (code === 'bad_request' && param) return new ApiError(status, 'unsupported_parameter', `'${param}' is not available for this model right now. See supported_parameters in GET /v1/models.`, { type, param, retry });
  const message = code === 'no_funds' ? noFunds(topups) : text;
  return new ApiError(status, name, message, { type, param, retry });
}

export const errorHeaders = (e, { retryAfterSec = null } = {}) => ({
  ...(e.retry === null ? {} : { 'x-should-retry': String(e.retry) }),
  ...(retryAfterSec ? { 'retry-after': String(retryAfterSec) } : {}),
});
