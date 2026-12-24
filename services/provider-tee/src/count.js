// R-B1 input count (C reserves with it; B calls countInput for every route of the offering and the chosen route).
// Policy 2026-12-15: where a model has no tokenizer in the enclave, a conservative size-based upper bound counts
// the input. No pilot model's tokenizer ships in the enclave, so every route uses the bound:
//   UTF-8 bytes of every text field (content, tool calls, tool schemas) — a byte-level BPE token covers at least one
//   byte, so bytes ≥ tokens — plus the chat template's overhead per message, per tool and per request (COUNT, TO_SET).
// Non-text parts (images) are refused before forwarding by api.chat (textOnly), so they are never under-counted.
import { COUNT } from './constants.js';

const bytes = (v) => (v == null ? 0 : Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v), 'utf8'));

const COUNTED = new Set(['role', 'content', 'tool_calls', 'tool_call_id', 'name', 'reasoning_content', 'reasoning']);

export function countInputUpperBound(request) {
  const msgs = Array.isArray(request?.messages) ? request.messages : [];
  let n = COUNT.PER_REQUEST;
  for (const m of msgs) {
    n += COUNT.PER_MESSAGE + bytes(m?.role);
    const c = m?.content;
    if (typeof c === 'string') n += bytes(c);
    else if (Array.isArray(c)) for (const p of c) n += bytes(p?.text ?? p) + COUNT.PER_MESSAGE;
    else if (c != null) n += bytes(c);
    if (m?.tool_calls != null) n += bytes(m.tool_calls);
    if (m?.tool_call_id != null) n += bytes(m.tool_call_id);
    if (m?.name != null) n += bytes(m.name);
    if (m?.reasoning_content != null) n += bytes(m.reasoning_content);
    if (m?.reasoning != null) n += bytes(m.reasoning);
    // Any other message field (e.g. function_call) is counted whole: the bound must hold for whatever is forwarded.
    if (m && typeof m === 'object') for (const [k, v] of Object.entries(m)) if (!COUNTED.has(k) && v != null) n += bytes(v);
  }
  if (Array.isArray(request?.tools)) for (const t of request.tools) n += COUNT.PER_TOOL + bytes(t);
  if (request?.tool_choice != null) n += bytes(request.tool_choice);
  if (request?.response_format != null) n += bytes(request.response_format);
  return n;
}

// ---- the other bound: the fewest tokens the input can be, to say for certain that it is longer than a window
// In the vocabularies looked at (gpt-oss, GLM, Kimi, DeepSeek, Qwen, Gemma; 2026-12-24) no token holds two separate words, or a
// word and a number, or more than 5 digits, but for a dozen of Gemma's with Bengali signs; so every run of letters and every 8
// digits is at least one token. The markers that are one token whatever they hold (<|im_start|>, [TOOL_CALLS], <0x0A>) count
// nothing, and a tenth is taken off for what differs. Text without spaces (Chinese, base64) counts far too little: then nothing
// is refused here.
// Only what every chat template passes on is counted. The public ones of those models leave out, one or the other: earlier
// reasoning, also inside an answer's text; the text of an answer that calls tools, and every call after its first; a system
// message that is not the first message; the role developer; a result without its call. Tool definitions are not counted either.
const RUNS = /<[^<>\s]{1,64}>|\[[^[\]\s]{1,64}\]|\p{L}[\p{L}\p{M}\p{Cf}'\u2019]*|\p{N}{1,8}/gu;
const joined = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('') : '');
/** An answer's text without the reasoning a template may cut out of it. */
const spoken = (s) => s.split('</think>').at(-1).split('<channel|>').at(-1).split('<|channel>')[0];

/** Counted until `enough` is reached, so a huge request costs no more than the question needs. */
export function countInputAtLeast(request, enough = Infinity) {
  let n = 0;
  const stop = enough * 1.1 + 1;
  const add = (s) => {
    for (const m of s.matchAll(RUNS)) if (m[0][0] !== '<' && m[0][0] !== '[' && ++n >= stop) return;
  };
  const walk = (v) => { // the values of a call's arguments as they are, not their JSON escapes
    if (typeof v === 'string') add(v);
    else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x);
  };
  let before = null; // the role before; 'calls': an answer with tool calls, or a result right after one
  for (const [i, m] of (Array.isArray(request?.messages) ? request.messages : []).entries()) {
    if (n >= stop) break;
    const calls = m?.role === 'assistant' && m.tool_calls?.length > 0;
    if (m?.role === 'user' || (m?.role === 'system' && i === 0) || (m?.role === 'tool' && before === 'calls')) add(joined(m.content));
    else if (calls) {
      try { walk(JSON.parse(m.tool_calls[0].function.arguments)); } catch { /* not counted */ }
    } else if (m?.role === 'assistant' && before !== 'assistant') add(spoken(joined(m.content))); // two in a row may be run together
    before = calls || (m?.role === 'tool' && before === 'calls') ? 'calls' : m?.role;
  }
  return Math.floor((n * 10) / 11);
}
