// R-B1 input count (C reserves with it; B calls countInput for every route of the offering and the chosen route).
// Policy 2026-12-15: where a model has no tokenizer in the enclave, a conservative size-based upper bound counts
// the input. No pilot model's tokenizer ships in the enclave, so every route uses the bound:
//   UTF-8 bytes of every text field (content, tool calls, tool schemas) — a byte-level BPE token covers at least one
//   byte, so bytes ≥ tokens — plus the chat template's overhead per message, per tool and per request (COUNT, TO_SET).
// A picture counts with the bound of the route that sees it (sight.js, R-V5). Any other part that is not text is refused before
// forwarding by api.chat, so it is never under-counted.
import { COUNT } from './constants.js';
import { pictureTokens } from './sight.js';

/** bytes of a text, or the size another measure gives it (countInputAbout). */
const bytes = (v) => (v == null ? 0 : Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v), 'utf8'));

const COUNTED = new Set(['role', 'content', 'tool_calls', 'tool_call_id', 'name', 'reasoning_content', 'reasoning']);

/** `sees`: the route's bound for a picture (R-V5). A route without one refuses pictures before anything is sent. */
export const countInputUpperBound = (request, sees = null) => sizeOf(request, bytes, sees);

function sizeOf(request, bytes, sees) {
  const msgs = Array.isArray(request?.messages) ? request.messages : [];
  const pictures = sees ? pictureTokens(request, sees) : null;
  let n = COUNT.PER_REQUEST;
  for (const m of msgs) {
    n += COUNT.PER_MESSAGE + bytes(m?.role);
    const c = m?.content;
    if (typeof c === 'string') n += bytes(c);
    else if (Array.isArray(c)) for (const p of c) n += (pictures?.get(p) ?? bytes(p?.text ?? p)) + COUNT.PER_MESSAGE;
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

// ---- between the two: about how many tokens the input is, to say how long the answer may be (R-B3)
// A provider refuses a request whose input and max_tokens together pass the window, and the bound above is four times too high for
// English. So this is meant to come out a little high for every kind of text and every model, much too high for some (Hindi with
// Gemma), and is never above the bound. A word is a token for every seven letters begun where the text is English or code (at least one
// word in fifty is one of COMMON), else for every four: other languages in Latin letters are cut smaller; words are split where the
// case changes. A digit and a sign are one each; a single space none, more of them one for every sixteen. Other letters: LETTERS, else
// one each. An unbroken run without words (base64, keys) is at least three tokens for four characters. Held against the providers' own
// counts: core.test.js.
const PIECES = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[\u0400-\u052f]+|[\u0530-\u058f]+|[\u0590-\u07ff]+|[\u0900-\u0dff]+|[\u0e80-\u1cff]+| (?! )|\s+|[\s\S]/g;
const LETTERS = [[0x0400, 0x052f, 0.45], [0x0530, 0x058f, 1.25], [0x0590, 0x07ff, 0.5], [0x0900, 0x0dff, 1.25], [0x0e80, 0x1cff, 2]]; // Cyrillic; Armenian; Hebrew, Arabic; India; Lao to Khmer
const COMMON = new Set(['the', 'and', 'this', 'that', 'with', 'return', 'const', 'function', 'import', 'string', 'true', 'false', 'null', 'self', 'def', 'int']);
const about = (s) => {
  let n = 0;
  let english = 0;
  let other = 0;
  let words = 0;
  let common = 0;
  for (const [p] of s.matchAll(PIECES)) {
    const c = p.charCodeAt(0);
    if (c < 128) {
      if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90)) {
        english += Math.ceil(p.length / 7);
        other += Math.ceil(p.length / 4);
        words++;
        if (p.length < 9 && COMMON.has(p.toLowerCase())) common++;
      } else if (p !== ' ') n += Math.ceil(p.length / 16);
    } else n += Math.ceil(p.length * (LETTERS.find(([from, to]) => c >= from && c <= to)?.[2] ?? 1));
  }
  return n + (common * 50 >= words ? english : other);
};
const RUN = /[A-Za-z0-9+/=_-]{40,}/g;
const aboutOf = (s) => {
  let n = about(s);
  for (const [run] of s.matchAll(RUN)) n += Math.max(0, Math.ceil(run.length * 0.75) - about(run));
  return Math.min(n, Buffer.byteLength(s, 'utf8'));
};
const aboutSize = (v) => (v == null ? 0 : aboutOf(typeof v === 'string' ? v : JSON.stringify(v)));
/** `sees` as in countInputUpperBound: a picture counts with the route's bound, never as the text of its base64. */
export const countInputAbout = (request, sees = null) => sizeOf(request, aboutSize, sees);
