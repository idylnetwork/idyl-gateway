// GET /v1/models from the catalog's offerings. Prices in USD per million tokens, as on the Models page.
import { ApiError, errorOf } from './errors.js';

const usd = (micro) => micro / 1_000_000;
const ALWAYS = ['max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'seed', 'presence_penalty', 'frequency_penalty'];

/** `o`: a catalog offering; `o.route_params`: which of stop / response_format it takes now (unknown: left out). */
export function modelObject(o) {
  const supported = [...ALWAYS, ...(o.tools ? ['tools', 'tool_choice', 'parallel_tool_calls'] : []), ...(o.reasoning_effort ? ['reasoning_effort'] : []), ...(o.route_params ?? [])];
  return {
    id: o.id,
    object: 'model',
    created: 0, // OpenAI's field; the catalog keeps no date
    owned_by: 'idyl',
    available: o.available,
    ...(o.unavailable_reason ? { unavailable_reason: o.unavailable_reason } : {}),
    tier: o.tier,
    ...(o.min_grade === 'open' ? { private_from_provider: false } : {}), // the company that runs it could read the text (R-O2)
    ...(o.charged_after_stop ? { charged_after_stop: true } : {}), // closing the connection early saves nothing
    ...(o.context_window !== undefined ? { context_window: o.context_window } : {}),
    input_modalities: o.sees ? ['text', 'image'] : ['text'], // what it takes now
    default_max_tokens: o.default_max_tokens,
    pricing: { currency: 'USD', unit: '1M tokens', input: usd(o.price_in), cached_input: usd(o.price_cached ?? o.price_in), output: usd(o.price_out) },
    supported_parameters: supported,
    ...(o.reasoning_efforts?.length ? { reasoning_efforts: o.reasoning_efforts } : {}),
  };
}
export const modelList = (offerings) => ({ object: 'list', data: offerings.map(modelObject) });

/** The public names of the kinds of route, as an answer's `idyl.route` gives them. */
export const ROUTE_NAMES = Object.freeze({ e2e: 'end-to-end', relay: 'relay', open: 'not-private' });

/**
 * Throws when the model takes no tools, reasoning effort or pictures and the request has one: never left out in silence.
 * picture: where the first picture of the request is, or null (request.js).
 * toolsFromHistory: the request sent no `tools`, they stand for the calls in its messages (request.js).
 */
export function refusedByModel(offering, payload, { toolsFromHistory = false, picture = null } = {}) {
  if (!offering?.available) return; // said as such later
  if (picture && !offering.sees) throw errorOf('no_sight', { param: picture });
  const p = payload.params ?? {};
  const field = p.tools && offering.tools === false ? 'tools' : p.reasoning_effort !== undefined && offering.reasoning_effort === false ? 'reasoning_effort' : null;
  if (field === 'tools' && toolsFromHistory) throw new ApiError(400, 'unsupported_parameter', 'The messages contain tool calls, and this model does not support tools right now. Leave the tool calls and their results out, or use a model with tools in supported_parameters.', { param: 'messages', retry: false });
  if (field) throw errorOf('bad_request', { param: field });
}
