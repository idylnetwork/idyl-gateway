// Protocol frames of one chat → an OpenAI answer, streamed or whole.
//
// Frames (idyl-protocol): data* [error] settlement evidence, or one final error. The HTTP status is decided at the first
// data frame, so a refusal is a real 4xx/5xx even for stream: true. A stream cut after its first words ends with
// `data: {"error": …}` and no [DONE]: the official SDKs raise on it, and no client takes the part for the whole.
import { ApiError, errorOf, errorHeaders } from './errors.js';

/** End-of-answer proofs (R-K1) that hold. The others: invalid, missing; none_partial for an answer cut midway. */
export const VERIFIED = new Set(['valid', 'channel_only']);

/**
 * out: { json(status, headers, body), begin(headers), event(text), end() }.
 * `topups`: () => whether somebody could top up now (null: not known), for the text of a too low balance (errors.js).
 * → { frame(f), fail(error | code), end() }. `headers()`: extra headers read when the answer starts.
 */
export function createResponder({ out, requestId, model, stream, includeUsage, maxTokens = null, headers = () => ({}), info = () => ({}), topups = () => null, now = Date.now }) {
  const id = `chatcmpl-${requestId()}`;
  const base = { id, object: stream ? 'chat.completion.chunk' : 'chat.completion', created: Math.floor(now() / 1000), model };
  const whole = { content: '', reasoning: '', calls: [] };
  let started = false; // headers of a 200 are out
  let any = false; // the model said something
  let finish = null;
  let error = null; // a non-final error frame: its settlement follows
  let wait = null; // ms, of a refusal that says how long to wait
  let settlement = null;
  let done = false;
  const indexes = new Map(); // tool call index → its place in `whole.calls`

  const chunk = (o) => out.event(`data: ${JSON.stringify({ ...base, ...o })}\n\n`);
  const delta = (d, reason = null) => chunk({ choices: [{ index: 0, delta: d, logprobs: null, finish_reason: reason }], ...(includeUsage ? { usage: null } : {}) });
  const start = () => {
    if (started || !stream) return;
    started = true;
    out.begin({ 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-request-id': requestId(), ...headers() });
    delta({ role: 'assistant', content: '' });
  };
  const usageOf = (s) => {
    const { tokens_in: i = 0, tokens_out: o = 0, tokens_cached: c = 0 } = s?.usage ?? {};
    return { prompt_tokens: i ?? 0, completion_tokens: o ?? 0, total_tokens: (i ?? 0) + (o ?? 0), prompt_tokens_details: { cached_tokens: c } };
  };
  const said = () => { const { why, side, ...rest } = info(); return rest; }; // `why` and `side` are for the text of a refusal
  const idylOf = (s) => ({ request_id: requestId(), ...(s ? { charge_usd: s.charge / 1_000_000, proof: s.proof, verified: VERIFIED.has(s.proof) } : {}), ...said() });
  const reasonOf = (s) => finish ?? (whole.calls.length ? 'tool_calls' : maxTokens !== null && s?.usage?.tokens_out >= maxTokens ? 'length' : 'stop');

  /** Tool-call pieces of one frame, those of one call joined; the first piece of a call carries its id, type and name. */
  function callsOf(list) {
    const byIndex = new Map();
    for (const c of list) {
      let index = Number.isSafeInteger(c?.index) ? c.index : null;
      if (index === null) index = typeof c?.id === 'string' && c.id ? Math.max(-1, ...indexes.keys()) + 1 : Math.max(0, ...indexes.keys());
      if (!indexes.has(index)) { indexes.set(index, whole.calls.length); whole.calls.push({ id: '', type: 'function', function: { name: '', arguments: '' } }); }
      const place = indexes.get(index);
      const w = whole.calls[place];
      const piece = byIndex.get(place) ?? { index: place, function: {} };
      if (typeof c.id === 'string' && c.id && !w.id) { w.id = c.id; piece.id = c.id; piece.type = 'function'; }
      if (typeof c.function?.name === 'string' && c.function.name && !w.function.name) { w.function.name = c.function.name; piece.function.name = c.function.name; }
      if (typeof c.function?.arguments === 'string') { w.function.arguments += c.function.arguments; piece.function.arguments = (piece.function.arguments ?? '') + c.function.arguments; }
      byIndex.set(place, piece);
    }
    return [...byIndex.values()];
  }

  function data(d) {
    if (typeof d?.finish_reason === 'string') {
      finish = d.finish_reason; // sent with the settlement, which follows at once: see complete()
      return;
    }
    if (Object.keys(d).length === 0) return started ? out.event(': the answer goes on\n\n') : undefined; // nothing new yet; SSE comment, no client shows it
    any = true;
    start();
    const calls = Array.isArray(d.tool_calls) && d.tool_calls.length ? callsOf(d.tool_calls) : null;
    if (!stream) {
      whole.content += d.content ?? '';
      whole.reasoning += d.reasoning ?? '';
      return;
    }
    if (d.reasoning) delta({ reasoning_content: d.reasoning });
    if (d.content) delta({ content: d.content });
    if (calls) delta({ tool_calls: calls });
  }

  function fail(e) {
    if (done) return;
    done = true;
    let err = e instanceof ApiError ? e : errorOf(e, { param: info().param ?? null, why: info().why ?? null, side: info().side ?? null, topups: e === 'no_funds' ? topups() : null });
    if (settlement?.charge > 0 && err.retry !== false) err = new ApiError(err.status, err.code, err.message, { type: err.type, param: err.param, retry: false });
    const body = err.body(idylOf(settlement));
    if (started) {
      out.event(`data: ${JSON.stringify(body)}\n\n`);
      return out.end();
    }
    const h = headers();
    const after = h['retry-after'] ?? (wait ? Math.ceil(wait / 1000) : 5); // R-N18: the time the model's provider named
    out.json(err.status, { 'x-request-id': requestId(), ...h, ...errorHeaders(err, { retryAfterSec: err.status === 429 ? after : null }) }, body);
  }

  function complete() {
    if (done) return;
    if (error) return fail(error);
    if (!settlement) return fail('internal');
    done = true;
    const reason = reasonOf(settlement);
    if (stream) {
      if (!started) start(); // a complete answer of no words
      // The finish chunk carries `idyl` in every stream (R-K1: an answer whose proof failed is marked, always), and no
      // client meets a chunk with an empty choices list that it did not ask for.
      chunk({ choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: reason }], ...(includeUsage ? { usage: null } : {}), idyl: idylOf(settlement) });
      if (includeUsage) chunk({ choices: [], usage: usageOf(settlement), idyl: idylOf(settlement) });
      out.event('data: [DONE]\n\n');
      return out.end();
    }
    out.json(200, { 'x-request-id': requestId(), ...headers() }, {
      ...base,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: whole.content || (whole.calls.length ? null : ''), refusal: null, ...(whole.reasoning ? { reasoning_content: whole.reasoning } : {}), ...(whole.calls.length ? { tool_calls: whole.calls } : {}) },
        logprobs: null,
        finish_reason: reason,
      }],
      usage: usageOf(settlement),
      idyl: idylOf(settlement),
    });
  }

  return {
    frame(f) {
      if (done) return;
      if (f.t === 'data') return data(f.d);
      if (f.t === 'error') { error = f.code; wait = f.retry_after_ms ?? null; if (f.final) fail(f.code); return; }
      if (f.t === 'settlement') settlement = f;
    },
    fail,
    /** After the last frame. */
    end: complete,
    get spoke() { return any; },
  };
}
