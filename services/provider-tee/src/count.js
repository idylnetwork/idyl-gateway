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
