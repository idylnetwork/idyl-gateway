// NEAR request shaping (ported from an earlier IDYL reference client, harnessBody): only fields and
// structures IDYL knows how to send under E2EE v4 are accepted; anything else is REFUSED before a byte is sent, never
// silently dropped (a dropped field would change the answer without the user knowing). E2EE v4 encrypts the whole JSON
// body (only `model` and `stream` stay visible to NEAR's gateway), so every accepted field is covered by it.
// Differences from the reference: tool-call ids are kept (the reference renamed them for its own harness); OpenAI
// fields the core forwards (stop, response_format, seed, penalties) are accepted with type checks; the stream is always
// on with usage in the last chunk (R-B2), max_tokens always sent (R-B1).
import { ProviderError } from '../errors.js';
import { upstreamBody } from '../openai-stream.js';
import { textPart } from '../sight.js';

const NOTHING = Object.freeze({ input_tokens: 0, output_tokens: 0 });
const refuse = () => {
  throw new ProviderError('rejected', NOTHING, 'body');
};

/** Top-level fields a request may carry. model/stream/stream_options/store are IDYL's own (replaced, never forwarded). */
const TOP = ['model', 'stream', 'stream_options', 'store', 'messages', 'tools', 'tool_choice', 'parallel_tool_calls', 'max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'reasoning_effort', 'thinking', 'n', 'stop', 'response_format', 'seed', 'presence_penalty', 'frequency_penalty'];
const ROLES = ['user', 'system', 'developer', 'tool', 'assistant'];
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'max', 'xhigh'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function shape(v, keys) {
  if (!isObj(v) || Object.keys(v).some((k) => !keys.includes(k))) refuse();
}
const text = (v) => {
  if (typeof v !== 'string') refuse();
};
const num = (v, min, max) => {
  if (v !== undefined && !(typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max)) refuse();
};

/** Validate a request and build the upstream JSON body (plaintext, encrypted by the caller). Throws ProviderError. */
export function nearUpstreamBody(body, upstreamModel) {
  shape(body, TOP);
  if (!Array.isArray(body.messages) || body.messages.length === 0) refuse();
  if (body.store !== undefined && body.store !== false) refuse();
  if (body.stream_options !== undefined) {
    shape(body.stream_options, ['include_usage']);
    if (typeof body.stream_options.include_usage !== 'boolean') refuse();
  }
  for (const k of ['max_tokens', 'max_completion_tokens']) if (body[k] !== undefined && (!Number.isSafeInteger(body[k]) || body[k] <= 0)) refuse();
  if (body.max_tokens !== undefined && body.max_completion_tokens !== undefined) refuse();
  if (body.n !== undefined && body.n !== 1) refuse();
  num(body.temperature, 0, 2);
  num(body.top_p, 0, 1);
  num(body.presence_penalty, -2, 2);
  num(body.frequency_penalty, -2, 2);
  if (body.seed !== undefined && !Number.isSafeInteger(body.seed)) refuse();
  if (body.stop !== undefined && typeof body.stop !== 'string' && !(Array.isArray(body.stop) && body.stop.length <= 4 && body.stop.every((s) => typeof s === 'string'))) refuse();
  if (body.response_format !== undefined) {
    shape(body.response_format, ['type', 'json_schema']);
    if (!['text', 'json_object', 'json_schema'].includes(body.response_format.type)) refuse();
    if (body.response_format.json_schema !== undefined && (body.response_format.type !== 'json_schema' || !isObj(body.response_format.json_schema))) refuse();
  }
  if (body.parallel_tool_calls !== undefined && typeof body.parallel_tool_calls !== 'boolean') refuse();
  if (body.reasoning_effort !== undefined && !EFFORTS.includes(body.reasoning_effort)) refuse();
  if (body.thinking !== undefined) {
    shape(body.thinking, ['type']);
    if (!['enabled', 'disabled'].includes(body.thinking.type)) refuse();
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) refuse();
    for (const tool of body.tools) {
      shape(tool, ['type', 'function']);
      if (tool.type !== 'function') refuse();
      const f = tool.function;
      shape(f, ['name', 'description', 'parameters', 'strict']);
      text(f.name);
      if (f.description !== undefined) text(f.description);
      if (f.parameters !== undefined && !isObj(f.parameters)) refuse();
      if (f.strict !== undefined && typeof f.strict !== 'boolean') refuse();
    }
  }
  if (body.tool_choice !== undefined && !['auto', 'required', 'none'].includes(body.tool_choice)) {
    shape(body.tool_choice, ['type', 'function']);
    if (body.tool_choice.type !== 'function') refuse();
    shape(body.tool_choice.function, ['name']);
    text(body.tool_choice.function.name);
  }
  const ids = new Set(); // every call so far
  const open = new Set(); // those without a result yet: an id may be used again in a later step (as on the other routes), once its call is answered
  const messages = body.messages.map((m) => {
    shape(m, ['role', 'content', 'name', 'reasoning_content', 'reasoning', 'tool_calls', 'tool_call_id']);
    if (!ROLES.includes(m.role)) refuse();
    if (typeof m.content !== 'string' && !(m.role === 'assistant' && m.tool_calls && m.content == null)) {
      if (!Array.isArray(m.content)) refuse();
      for (const part of m.content) {
        if (!isObj(part) || part.type !== 'text') refuse(); // URLs, images, audio and files are not sent
        text(part.text);
      }
    }
    for (const k of ['name', 'reasoning', 'reasoning_content']) if (m[k] !== undefined) text(m[k]);
    const out = { ...m, role: m.role === 'developer' ? 'system' : m.role, ...(Array.isArray(m.content) ? { content: m.content.map(textPart) } : {}) };
    if (m.tool_calls !== undefined) {
      if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) refuse();
      for (const call of m.tool_calls) {
        // `index` is a streaming artifact clients keep when they rebuild tool calls from deltas (the reference
        // client's own SSE adds it and then refused it back). Integer only, dropped.
        shape(call, ['id', 'type', 'function', 'index']);
        if (call.index !== undefined && !(Number.isSafeInteger(call.index) && call.index >= 0)) refuse();
        if (call.type !== 'function' || typeof call.id !== 'string' || !call.id || open.has(call.id)) refuse();
        shape(call.function, ['name', 'arguments']);
        text(call.function.name);
        text(call.function.arguments);
        ids.add(call.id);
        open.add(call.id);
      }
      out.tool_calls = m.tool_calls.map(({ index, ...call }) => call);
    }
    if (m.role === 'tool') {
      if (!ids.has(m.tool_call_id)) refuse(); // a tool result needs its call earlier in this request
      open.delete(m.tool_call_id);
    } else if (m.tool_call_id !== undefined) refuse();
    return out;
  });
  const req = { ...body, messages };
  if (req.max_completion_tokens !== undefined) {
    req.max_tokens = req.max_completion_tokens;
    delete req.max_completion_tokens;
  }
  const extra = {};
  for (const k of ['reasoning_effort', 'thinking', 'parallel_tool_calls']) if (body[k] !== undefined) extra[k] = body[k];
  return upstreamBody(req, upstreamModel, extra);
}
