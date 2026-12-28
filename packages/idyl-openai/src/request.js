// POST /v1/chat/completions body → the protocol's chat payload. A field is used, or it is dropped because it says nothing
// about the answer (IGNORED), or the request is refused with its name: never a setting silently left out.
import { ApiError } from './errors.js';

const PASSED = ['temperature', 'top_p', 'stop', 'seed', 'presence_penalty', 'frequency_penalty', 'tools', 'tool_choice', 'parallel_tool_calls', 'response_format', 'reasoning_effort'];
/** About the caller or OpenAI's own service, not the answer. `user`, `metadata` and the like never leave this function. */
const IGNORED = new Set(['user', 'safety_identifier', 'metadata', 'store', 'service_tier', 'prompt_cache_key', 'prompt_cache_retention']);
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const MAX_MESSAGES = 4096;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_CALL_ID = 256;
const MAX_DEPTH = 64;

const bad = (param, message, code = 'invalid_value') => { throw new ApiError(400, code, message, { param, retry: false }); };
const unsupported = (param, message) => bad(param, message, 'unsupported_parameter');
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

const NOT_SENT = 'Only text and pictures are supported: audio and files are not.';
function partText(p, at) {
  if (isObj(p) && p.type === 'text' && typeof p.text === 'string') return p.text;
  if (isObj(p) && p.type === 'refusal' && typeof p.refusal === 'string') return p.refusal;
  return unsupported(at, NOT_SENT);
}

function textOf(content, at) {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (!Array.isArray(content)) bad(at, `${at} must be text.`);
  return content.map((p, i) => partText(p, `${at}[${i}]`)).join('');
}

/**
 * Text as one string; a user message with a picture as its list of parts, in their order. A picture's `detail` is accepted and has
 * no effect, so it is not sent on.
 */
function contentOf(content, at, role) {
  const picture = Array.isArray(content) ? content.findIndex((p) => isObj(p) && p.type === 'image_url') : -1;
  if (picture < 0) return textOf(content, at);
  if (role !== 'user') unsupported(`${at}[${picture}]`, 'A picture can only be in a user message.');
  return content.map((p, i) => {
    if (!isObj(p) || p.type !== 'image_url') return { type: 'text', text: partText(p, `${at}[${i}]`) };
    const { url, detail } = isObj(p.image_url) ? p.image_url : {};
    if (typeof url !== 'string') bad(`${at}[${i}]`, 'image_url must be an object with a url.');
    if (detail != null && !['low', 'high', 'auto'].includes(detail)) bad(`${at}[${i}]`, 'detail must be low, high or auto.');
    return { type: 'image_url', image_url: { url } };
  });
}

/**
 * A copy of a JSON value the protocol can carry (canonical.js): a whole number past 2^53 has lost its digits already, so it
 * is refused with its place rather than sent as another number; so is nesting no schema needs. -0 is 0.
 */
function exact(v, at, depth = 0) {
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))) bad(at.slice(0, 256), 'This number is too large to be sent exactly. Whole numbers go up to 9007199254740991.');
    return v === 0 ? 0 : v;
  }
  if (v === null || typeof v !== 'object') return v;
  if (depth >= MAX_DEPTH) bad(at.slice(0, 256), `Nested too deeply: at most ${MAX_DEPTH} levels.`);
  if (Array.isArray(v)) return v.map((x, i) => exact(x, `${at}[${i}]`, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, exact(x, `${at}.${k.slice(0, 64)}`, depth + 1)]));
}

/**
 * `ids`: this message's call ids → the ones sent on. Clients number calls per answer (`call_0` again and again) and in
 * many shapes; the machines that run the models want each id once and short. So each call gets the next number.
 */
function toolCalls(calls, at, tools, ids, next) {
  if (!Array.isArray(calls)) bad(at, `${at} must be a list.`);
  return calls.map((c, i) => {
    const p = `${at}[${i}]`;
    if (!isObj(c) || (c.type ?? 'function') !== 'function' || !isObj(c.function)) unsupported(p, 'Only function tool calls are supported.');
    if (typeof c.id !== 'string' || !c.id || c.id.length > MAX_CALL_ID || ids.has(c.id)) bad(`${p}.id`, `Each tool call of a message needs its own id of up to ${MAX_CALL_ID} characters.`);
    if (typeof c.function.name !== 'string' || typeof c.function.arguments !== 'string') bad(`${p}.function`, 'A tool call needs a name and its arguments as a JSON string.');
    if (tools && !tools.some((t) => t.function.name === c.function.name)) bad('tools', 'tools must include every function that a tool call in the messages names.');
    if (!TOOL_NAME.test(c.function.name)) bad(`${p}.function.name`, 'A function name is up to 64 letters, digits, _ and -.');
    ids.set(c.id, next());
    return { id: ids.get(c.id), type: 'function', function: { name: c.function.name, arguments: c.function.arguments } };
  });
}

/** → { messages, from: for each of them, its number in the request } */
function messagesOf(list, tools) {
  if (!Array.isArray(list) || list.length === 0) bad('messages', 'messages must be a list with at least one message.');
  if (list.length > MAX_MESSAGES) bad('messages', `messages may hold at most ${MAX_MESSAGES} messages.`);
  const out = [];
  const from = new Map(); // a message sent on → its number in the request
  let calls = 0;
  const next = () => `call_${calls++}`;
  let open = new Map(); // calls of the last assistant message without a result yet: their id → the one sent on
  for (const [i, m] of list.entries()) {
    const at = `messages[${i}]`;
    if (!isObj(m)) bad(at, 'Each message must be an object.');
    const role = m.role === 'developer' ? 'system' : m.role;
    if (!['system', 'user', 'assistant', 'tool'].includes(role)) bad(`${at}.role`, 'role must be system, developer, user, assistant or tool.');
    if (m.function_call != null) unsupported(`${at}.function_call`, 'function_call is not supported. Use tool_calls.');
    if (role !== 'tool' && open.size > 0) bad(at, 'Every tool call must be answered by a tool message right after it.');
    const content = contentOf(m.content, `${at}.content`, role);
    if (role === 'system') {
      if (out.length === 1 && out[0].role === 'system') { out[0].content += `\n\n${content}`; continue; } // several at the start are one
      if (out.length > 0) unsupported(at, 'System messages must come before the conversation.');
    }
    if ((role === 'system' || role === 'user') && typeof content === 'string' && !content.trim()) {
      if (role === 'system') continue;
      bad(`${at}.content`, 'A user message must not be empty.');
    }
    const msg = { role, content };
    if (m.tool_calls != null && !(Array.isArray(m.tool_calls) && m.tool_calls.length === 0)) {
      if (role !== 'assistant') bad(`${at}.tool_calls`, 'Only an assistant message has tool_calls.');
      open = new Map();
      msg.tool_calls = toolCalls(m.tool_calls, `${at}.tool_calls`, tools, open, next);
    }
    if (role === 'tool') {
      if (!open.has(m.tool_call_id)) bad(`${at}.tool_call_id`, 'tool_call_id must name a call of the assistant message before it, once.');
      msg.tool_call_id = open.get(m.tool_call_id);
      open.delete(m.tool_call_id);
    }
    out.push(msg);
    from.set(msg, i);
  }
  if (open.size > 0) bad('messages', 'Every tool call must be answered by a tool message.');
  if (!['user', 'tool'].includes(out.at(-1)?.role)) bad('messages', 'The last message must be from the user or a tool.');
  return { messages: out, from: out.map((m) => from.get(m)) };
}

function toolsOf(tools) {
  if (!Array.isArray(tools) || tools.length > 128) bad('tools', 'tools must be a list of up to 128 functions.');
  return tools.map((t, i) => {
    const p = `tools[${i}]`;
    if (!isObj(t) || t.type !== 'function') unsupported(p, 'Only function tools are supported.');
    const f = t.function;
    if (!isObj(f) || typeof f.name !== 'string' || !TOOL_NAME.test(f.name)) bad(`${p}.function.name`, 'A function name is up to 64 letters, digits, _ and -.');
    if (f.description != null && typeof f.description !== 'string') bad(`${p}.function.description`, 'description must be text.');
    if (f.parameters != null && !isObj(f.parameters)) bad(`${p}.function.parameters`, 'parameters must be a JSON Schema object.');
    if (f.strict != null && typeof f.strict !== 'boolean') bad(`${p}.function.strict`, 'strict must be true or false.');
    return { type: 'function', function: { name: f.name, ...(f.description != null ? { description: f.description } : {}), ...(f.parameters != null ? { parameters: exact(f.parameters, `${p}.function.parameters`) } : {}), ...(f.strict != null ? { strict: f.strict } : {}) } };
  });
}

const number = (v, k, min, max) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v || 0 : bad(k, `${k} must be a number from ${min} to ${max}.`));

function check(k, v, tools) {
  switch (k) {
    case 'temperature': return number(v, k, 0, 2);
    case 'top_p': return number(v, k, 0, 1);
    case 'presence_penalty':
    case 'frequency_penalty': return number(v, k, -2, 2);
    case 'seed': return Number.isSafeInteger(v) ? v : bad(k, 'seed must be a whole number.');
    case 'stop': return typeof v === 'string' || (Array.isArray(v) && v.length <= 4 && v.every((s) => typeof s === 'string')) ? v : bad(k, 'stop must be text or a list of up to 4 texts.');
    case 'parallel_tool_calls': return typeof v === 'boolean' ? v : bad(k, 'parallel_tool_calls must be true or false.');
    case 'reasoning_effort': return EFFORTS.includes(v) ? v : bad(k, `reasoning_effort must be one of ${EFFORTS.join(', ')}.`);
    case 'response_format': return isObj(v) && ['text', 'json_object', 'json_schema'].includes(v.type) ? exact(v, k) : bad(k, 'response_format.type must be text, json_object or json_schema.');
    case 'tool_choice': {
      if (['auto', 'none', 'required'].includes(v)) return v;
      const name = isObj(v) && v.type === 'function' ? v.function?.name : undefined;
      if (typeof name !== 'string' || !tools.some((t) => t.function.name === name)) bad(k, 'tool_choice must be auto, none, required or a function in tools.');
      return { type: 'function', function: { name } };
    }
    default: return v;
  }
}

/**
 * → { payload: the protocol's chat payload, model, stream, includeUsage, toolsFromHistory, picture, placeOf }. Throws ApiError.
 * picture: where the first picture is in the request, or null; its file is not looked at here. placeOf: a place in the payload's
 * messages → the same place in the request.
 */
export function chatPayload(body) {
  if (!isObj(body)) bad(null, 'The request body must be a JSON object.');
  const b = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== null && v !== undefined)); // null = not set, as OpenAI reads it
  const { model, messages, stream = false, stream_options: so, n, max_tokens: mt, max_completion_tokens: mct, logprobs } = b;
  if (typeof model !== 'string' || !model || model.length > 128) bad('model', 'model must be a model id from GET /v1/models.');
  if (typeof stream !== 'boolean') bad('stream', 'stream must be true or false.');
  if (so !== undefined && (!isObj(so) || !stream)) bad('stream_options', 'stream_options is only for stream: true.');
  if (n !== undefined && n !== 1) unsupported('n', 'Only one answer per request (n = 1).');
  if (logprobs !== undefined && logprobs !== false) unsupported('logprobs', 'logprobs is not supported.');
  const max = mct ?? mt;
  if (max !== undefined && !(Number.isSafeInteger(max) && max >= 1 && max <= 1_000_000)) bad(mct !== undefined ? 'max_completion_tokens' : 'max_tokens', 'It must be a whole number from 1 to 1,000,000.');
  const known = new Set(['model', 'messages', 'stream', 'stream_options', 'n', 'logprobs', 'max_tokens', 'max_completion_tokens', ...PASSED]);
  for (const k of Object.keys(b)) if (!known.has(k) && !IGNORED.has(k)) unsupported(k.slice(0, 64), `'${k.slice(0, 64)}' is not supported.`);

  const tools = b.tools === undefined || (Array.isArray(b.tools) && b.tools.length === 0) ? undefined : toolsOf(b.tools);
  const params = {};
  for (const k of PASSED) {
    if (b[k] === undefined) continue;
    if (k === 'tools') { if (tools) params.tools = tools; continue; }
    if (!tools && (k === 'tool_choice' || k === 'parallel_tool_calls')) { // without tools these say nothing
      if (k === 'tool_choice' && !['auto', 'none'].includes(b[k])) bad(k, 'tool_choice needs tools.');
      continue;
    }
    if (k === 'response_format' && b[k]?.type === 'text') continue; // the default
    if (k === 'stop' && Array.isArray(b[k]) && b[k].length === 0) continue;
    params[k] = check(k, b[k], tools);
  }
  const { messages: history, from } = messagesOf(messages, tools);
  const placeOf = (at) => at.replace(/^messages\[(\d+)\]/, (_, i) => `messages[${from[i]}]`);
  const seen = history.findIndex((m) => Array.isArray(m.content)); // text is one string by now
  const picture = seen < 0 ? null : placeOf(`messages[${seen}].content[${history[seen].content.findIndex((p) => p.type === 'image_url')}]`);
  // Earlier calls with no tools sent along: the functions are named to the model, and it may not call them.
  const named = new Set(tools ? [] : history.flatMap((m) => m.tool_calls ?? []).map((c) => c.function.name));
  if (named.size > 128) bad('messages', 'The messages may name up to 128 different functions.');
  if (named.size > 0) Object.assign(params, { tools: [...named].map((name) => ({ type: 'function', function: { name } })), tool_choice: 'none' });
  const payload = { offering: model, messages: history, ...(max !== undefined ? { max_tokens: max } : {}), ...(Object.keys(params).length ? { params } : {}) };
  return { payload, model, stream, includeUsage: so?.include_usage === true, toolsFromHistory: named.size > 0, picture, placeOf };
}
