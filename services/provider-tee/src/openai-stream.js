// OpenAI-compatible chat-completion streams (all three providers speak it): upstream request shaping and SSE chunk →
// delta mapping. Shared by the provider modules; provider-specific encryption wraps around it.
//
// Upstream request: only the fields IDYL forwards (gateway buildUpstream already stripped `user`, metadata and client
// headers, R-G10); it adds the upstream model id, stream: true and stream_options.include_usage (usage in the last
// chunk, R-B2), and keeps max_tokens (R-B1: always sent upstream).
import { createSseReader } from './sse.js';
import { ProviderError } from './errors.js';
import { balanceRefusal, refusalCode } from './balance.js';

const FORWARD = ['messages', 'max_tokens', 'temperature', 'top_p', 'stop', 'tools', 'tool_choice', 'response_format', 'seed', 'presence_penalty', 'frequency_penalty'];

export function upstreamBody(request, upstreamModel, extra = {}) {
  const out = { model: upstreamModel };
  for (const k of FORWARD) if (request?.[k] !== undefined) out[k] = request[k];
  // A text part goes on with its text alone: what a client puts beside it is not counted (count.js), and a model server may read an address there.
  if (Array.isArray(out.messages)) {
    out.messages = out.messages.map((m) => (Array.isArray(m?.content) ? { ...m, content: m.content.map((p) => (p?.type === 'text' ? { type: 'text', text: p.text } : p)) } : m));
  }
  // A tool call's `index` is a streaming artifact some clients keep in their history; requests never carry it.
  if (Array.isArray(out.messages)) {
    out.messages = out.messages.map((m) => (Array.isArray(m?.tool_calls) ? { ...m, tool_calls: m.tool_calls.map((c) => (c && typeof c === 'object' ? (({ index, ...rest }) => rest)(c) : c)) } : m));
  }
  if (!Number.isSafeInteger(out.max_tokens) || out.max_tokens <= 0) throw new ProviderError('rejected', { input_tokens: 0, output_tokens: 0 }, 'max_tokens');
  return { ...out, ...extra, stream: true, stream_options: { include_usage: true } };
}

/**
 * The error for an upstream HTTP status (never its body): 4xx refused before inference (nothing billed), 5xx usage
 * unknown. `.http` = the status, for the API's route and key handling (R-P4, R-P7, section 7). `body` is read for one word
 * only: whether the provider refuses for lack of our balance (`.balance`, balance.js). That is no fault of the request:
 * 'unavailable'. And for one yes or no: whether it refuses because the request is longer than the model's context window (`.too_long`).
 */
export function httpError(status, body = null) {
  const balance = balanceRefusal(status, status === 402 || status === 429 ? refusalCode(body) : null);
  if (balance) return Object.assign(new ProviderError('unavailable', { input_tokens: 0, output_tokens: 0 }), { http: status, balance });
  const e = status < 500 ? new ProviderError(statusCode(status), { input_tokens: 0, output_tokens: 0 }) : new ProviderError(statusCode(status));
  e.http = status;
  if ([400, 413, 422].includes(status) && saysTooLong(body)) e.too_long = true;
  return e;
}

// What the engines behind the providers say (vLLM, SGLang), and OpenAI's own code for it.
const TOO_LONG = /\b(?:maximum (?:context|model) length|model'?s? (?:maximum )?context (?:length|window))\b[^\d]{0,20}\d/i; // always with its figure
/** Only the error's own code and the start of its message are looked at: a body may repeat what the request said. */
function saysTooLong(body) {
  try {
    const said = JSON.parse(String(body));
    const e = said?.error && typeof said.error === 'object' ? said.error : said;
    return e?.code === 'context_length_exceeded' || (typeof e?.message === 'string' && TOO_LONG.test(e.message.slice(0, 300)));
  } catch {
    return false;
  }
}

/** Nothing could be sent (connect, TLS group, DNS): nothing billed; `.unreachable` for the API (section 7). */
export function unreachableError() {
  const e = new ProviderError('error', { input_tokens: 0, output_tokens: 0 });
  e.unreachable = true;
  return e;
}

/** Map an upstream HTTP status (never its body) to the interface's error code. */
export function statusCode(status) {
  if (status === 429) return 'rate_limited'; // R-P7: refused for that request, route stays up
  if (status >= 400 && status < 500) return 'rejected';
  return 'error';
}

/**
 * Usage from an OpenAI usage object → the ledger's shape, or null when absent or malformed. cached_input_tokens: the
 * part of input_tokens the provider read from its prompt cache (prompt_tokens_details.cached_tokens, the shape every
 * provider here uses), only when it is a whole number from 1 to input_tokens. Anything else counts as none, so a bad
 * detail never costs the usage itself and never lowers a charge.
 */
export function usageOf(u) {
  if (!u || typeof u !== 'object') return null;
  const i = u.prompt_tokens;
  const o = u.completion_tokens;
  if (!Number.isSafeInteger(i) || i < 0 || !Number.isSafeInteger(o) || o < 0) return null;
  const c = u.prompt_tokens_details?.cached_tokens;
  return { input_tokens: i, output_tokens: o, ...(Number.isSafeInteger(c) && c > 0 && c <= i ? { cached_input_tokens: c } : {}) };
}

/**
 * createChunkMapper() → { map(json) → delta event | null, state }
 * state: { id, usage, finish, chunks } — id = provider_request_id candidate (the completion id), usage from the
 * usage chunk.
 */
export function createChunkMapper() {
  const state = { id: null, usage: null, finish: null, chunks: 0, model: null };
  return {
    state,
    map(j) {
      state.chunks++;
      if (typeof j?.id === 'string' && !state.id) state.id = j.id;
      if (typeof j?.model === 'string' && !state.model) state.model = j.model;
      const u = usageOf(j?.usage);
      if (u) {
        // R-FC4: cumulative counts may regress. Preserve the largest observation
        // for checking the hold, without changing the final paid usage.
        state.peakInput = Math.max(state.peakInput ?? 0, u.input_tokens);
        state.peakOutput = Math.max(state.peakOutput ?? 0, u.output_tokens);
        state.usage = u;
        state.usage_stale = false;
      } else if (state.usage && j?.usage != null) state.usage_stale = true;
      const c = Array.isArray(j?.choices) ? j.choices[0] : null;
      if (!c) return null;
      if (c.finish_reason) state.finish = c.finish_reason;
      const d = c.delta ?? {};
      const ev = { type: 'delta' };
      if (typeof d.content === 'string' && d.content.length) ev.text = d.content;
      const r = typeof d.reasoning_content === 'string' ? d.reasoning_content : typeof d.reasoning === 'string' ? d.reasoning : null;
      if (r) ev.reasoning = r;
      if (Array.isArray(d.tool_calls) && d.tool_calls.length) ev.tool_calls = d.tool_calls;
      if (!ev.text && !ev.reasoning && !ev.tool_calls) return null;
      // A running count before this output cannot cover it. A newer count above clears the flag.
      if (state.usage && !u) state.usage_stale = true;
      ev.tokens = 1; // one chunk ≈ one token for the gateway's own count (R-B2 estimate); the provider's usage wins
      return ev;
    },
  };
}

/** R-FC4: retain the last provider count for R-B2, flag it internally if output continued afterwards. */
export function reportedUsage(state) {
  const regressed = state.usage && (state.usage.input_tokens < state.peakInput || state.usage.output_tokens < state.peakOutput);
  return {
    usage: state.usage ?? undefined,
    ...(state.usage_stale || regressed ? { usage_stale: true } : {}),
    ...(regressed ? { usage_peak: { input_tokens: state.peakInput, output_tokens: state.peakOutput } } : {}),
  };
}

/** Keep the same paid usage on a broken stream. A trial also needs the peak
 * even if an earlier count has since been superseded or no final event arrives. */
export function streamError(state, error = new ProviderError('error', state.usage ?? undefined)) {
  if (state.usage) error.usage_peak = { input_tokens: state.peakInput, output_tokens: state.peakOutput };
  return error;
}

/**
 * Read an SSE body (async iterable of Buffers) into delta events. decode(data) may transform each event's data
 * string (NEAR/Phala decryption) and returns the JSON object or null to skip. Returns via the generator's return value
 * { done: saw [DONE], hash: sha256 of the raw bytes, bytes, state }.
 */
export async function* readChatStream(body, { decode = (s) => JSON.parse(s), signal } = {}) {
  const sse = createSseReader();
  const mapper = createChunkMapper();
  let done = false;
  const handle = function* (datas) {
    for (const data of datas) {
      if (data === '[DONE]') {
        done = true;
        continue;
      }
      let j;
      try {
        j = decode(data);
      } catch {
        throw new ProviderError('error', mapper.state.usage ?? undefined);
      }
      if (j == null) continue;
      if (j.error) throw new ProviderError('error', mapper.state.usage ?? undefined);
      const ev = mapper.map(j);
      if (ev) yield ev;
    }
  };
  try {
    for await (const chunk of body) {
      yield* handle(sse.push(chunk));
      if (signal?.aborted) break;
    }
    if (!signal?.aborted) yield* handle(sse.end());
  } catch (e) {
    if (e instanceof ProviderError) throw streamError(mapper.state, e);
    if (signal?.aborted) return { done: false, hash: sse.hash(), bytes: sse.bytes, state: mapper.state };
    throw streamError(mapper.state); // a broken stream: what the provider billed, if it said
  }
  return { done, hash: sse.hash(), bytes: sse.bytes, state: mapper.state };
}

/** Hand the response status and headers to the API (R-P7, rate-limits.js); never breaks the request. */
export function reportResponse(onResponse, res) {
  if (typeof onResponse !== 'function') return;
  try {
    onResponse({ status: res?.status, headers: res?.headers ?? {} });
  } catch {
    /* bookkeeping only */
  }
}
