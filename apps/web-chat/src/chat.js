// One chat turn on the confidential route, without the DOM (tested in Node with a fake gateway).
// Every request goes through gateway.js (idyl-verify's client): G0 first, nothing sent when it fails (I2); frames and
// evidence checked before they arrive here (I17). This file only decides what to send and how to show what came back:
//   - R-A2: each conversation has a gateway task with the user's spending cap; every paid turn names it (task_id), a
//     cap change is sent (task.update) before the next turn, an unknown or closed task is opened again once.
//   - Shorter answers near a low balance or cap (as Desktop): max_tokens so the gateway's hold fits.
//   - The price shown for the model goes with each message (max_price): dearer by now, it is refused at no charge.
//   - R-K1 label from the proof at the end; cut answers marked; R-B7 charge and balance from the settlement frame.
// One turn at a time per conversation.

/** The shortest answer asked for (Desktop answer-limit.js). */
export const MIN_ANSWER_TOKENS = 2048;
const inputBound = (bytes) => Math.ceil(bytes * 1.15) + 1024;
const byteLength = (s) => new TextEncoder().encode(s).length;
/** Provider evidence kept with an answer in this browser at most this big (larger: its hash stays in the bundle). */
export const MAX_KEPT_PROVIDER_EVIDENCE = 512 * 1024;
export const NO_LIMIT = 'none';
export const CAP_CHOICES = Object.freeze([500_000, 2_000_000, 5_000_000, 20_000_000, NO_LIMIT]);
export const DEFAULT_CAP = 2_000_000;

/** max_tokens for an answer, or null: the offering's default (Desktop's rule: with little left of the window still MIN_ANSWER_TOKENS). */
export function answerLimit(off, { messages, roomMicro }) {
  const want = off?.default_max_tokens;
  if (!Number.isInteger(want) || want <= MIN_ANSWER_TOKENS) return null;
  const bytes = byteLength(JSON.stringify(messages));
  let n = want;
  if (Number.isSafeInteger(off.context_window)) n = Math.max(MIN_ANSWER_TOKENS, Math.min(n, off.context_window - Math.ceil(bytes / 3) - 1024));
  if (Number.isFinite(roomMicro) && off.price_out > 0) n = Math.min(n, Math.floor((roomMicro * 1e6 - inputBound(bytes) * (off.price_in || 0)) / off.price_out));
  return n >= want || n < MIN_ANSWER_TOKENS ? null : n;
}

/** An offering's price now, as a request carries it: the most this page accepts. */
export const priceNow = (o) => ({ price_in: o.price_in, price_out: o.price_out, price_cached: o.price_cached ?? o.price_in });
/** The price the conversation last used with this model, when the model costs more now for any kind of token; else null. */
export function dearerThan(conv, off) {
  const was = conv?.price;
  if (!off || !was || was.offering !== off.id) return null;
  const is = priceNow(off);
  return ['price_in', 'price_out', 'price_cached'].some((k) => is[k] > was[k]) ? was : null;
}

/** The levels a model takes (catalog v0.8), [] when none. */
export const effortsOf = (o) => (o?.reasoning_effort === false ? [] : Array.isArray(o?.reasoning_efforts) ? o.reasoning_efforts : o?.reasoning_effort === true ? ['low', 'medium', 'high'] : []);

/** Earlier turns as the model gets them: user turns and whole assistant answers (no failed or empty ones). */
export function turns(messages) {
  return messages.filter((m) => (m.role === 'user' || (m.role === 'assistant' && !m.error && m.content)) && typeof m.content === 'string').map((m) => ({ role: m.role, content: m.content }));
}

/** Reads checked frames into deltas and one end summary (Desktop frames.js). */
export async function readFrames(frames, end, onDelta, onThinking = () => {}) {
  for await (const f of frames) {
    if (f?.t === 'data') {
      end.data++;
      if (typeof f.d?.reasoning === 'string' && f.d.reasoning) onThinking(f.d.reasoning);
      const text = typeof f.d?.content === 'string' ? f.d.content : '';
      if (text) onDelta(text);
    } else if (f?.t === 'error') end.error = String(f.code || 'internal');
    else if (f?.t === 'settlement') {
      if (f.replayed === true) end.replayed = true;
      end.settlement = { request_id: f.request_id, charge: f.charge, balance_after: f.balance_after, proof: f.proof ?? null, usage: f.usage ?? null, ...(f.task && typeof f.task === 'object' ? { task: { task_id: f.task.task_id, budget_cap: f.task.budget_cap, spent: f.task.spent, held: f.task.held } } : {}) };
    } else if (f?.t === 'evidence') {
      end.evidence = f.bundle ?? null;
      end.providerEvidence = f.provider_evidence ?? null;
    }
    if (f?.final === true) end.final = true;
  }
}

const newEnd = () => ({ final: false, data: 0, settlement: null, evidence: null, providerEvidence: null, error: null, replayed: false });
const TASK_GONE = new Set(['unknown_task', 'task_closed']);
const capOf = (v) => (v === NO_LIMIT ? null : v);

/**
 * createChat({ gateway, credential: () => cred|null, balance: () => micro|null, freshBalance: async () => micro|null (read now), now })
 *   .send({ conv, offering, text, effort, onDelta, onThinking }) → the reply message (also appended to conv.messages)
 *   conv: { id, messages: [], capMicro (number|'none'), taskId?, gwCap?, spentMicro? } (mutated; the caller saves it)
 */
export function createChat({ gateway, credential, balance = () => null, freshBalance = null, now = Date.now, newId = () => globalThis.crypto.randomUUID() }) {
  const busy = new Set();

  async function openTask(conv, cred) {
    const t = await gateway.op('task.open', { budget_cap: capOf(conv.capMicro), label: 'web chat' }, { credential: cred });
    conv.taskId = t.task_id;
    conv.gwCap = conv.capMicro;
    conv.spentBefore = (conv.spentBefore || 0) + (conv.taskSpent || 0);
    conv.taskSpent = 0;
  }

  async function taskFor(conv, cred) {
    if (!conv.taskId) await openTask(conv, cred);
    else if (conv.gwCap !== conv.capMicro) {
      const t = await gateway.op('task.update', { task_id: conv.taskId, budget_cap: capOf(conv.capMicro) }, { credential: cred });
      conv.gwCap = t.budget_cap === null ? NO_LIMIT : t.budget_cap;
    }
    return conv.taskId;
  }

  /** What this conversation may still spend: the cap minus its spend (none: no limit). */
  const roomOf = (conv) => (conv.capMicro === NO_LIMIT ? null : Math.max(0, conv.capMicro - (conv.taskSpent || 0)));

  async function send({ conv, offering, text, effort = null, onDelta = () => {}, onThinking = () => {}, signal }) {
    if (busy.has(conv.id)) throw new Error('An answer is still coming in in this conversation. Wait for it, or stop it.');
    const cred = credential();
    if (!cred) throw Object.assign(new Error('Sign in first.'), { code: 'auth_failed' });
    busy.add(conv.id);
    const user = { id: newId(), role: 'user', content: text, at: now() };
    conv.messages.push(user);
    const reply = { id: newId(), role: 'assistant', content: '', offering: offering.id, pending: true, at: now() };
    conv.messages.push(reply);
    try {
      const messages = turns(conv.messages.slice(0, -1));
      const payload = { offering: offering.id, messages, max_price: priceNow(offering) };
      conv.price = { offering: offering.id, ...payload.max_price };
      const limitWith = (has) => { const all = [has, roomOf(conv)].filter(Number.isFinite); return answerLimit(offering, { messages, roomMicro: all.length ? Math.min(...all) : null }); };
      let limit = limitWith(balance());
      if (freshBalance && limit !== limitWith(null)) limit = limitWith((await freshBalance()) ?? balance()); // an old, lower balance must not shorten the answer
      if (limit) payload.max_tokens = limit;
      const levels = effortsOf(offering);
      if (effort && levels.length) {
        const order = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
        const at = order.indexOf(effort);
        const level = levels.find((x) => order.indexOf(x) >= at) ?? levels.at(-1);
        if (level) payload.params = { reasoning_effort: level };
      }
      for (let attempt = 0; ; attempt++) {
        try {
          payload.task_id = await taskFor(conv, cred);
        } catch (e) {
          return fail(reply, e?.code || 'not_sent', true);
        }
        const end = newEnd();
        let thrown = null;
        let it = null;
        let started = false; // the answer itself, not blank lines before the thinking
        try {
          it = gateway.chat(payload, { credential: cred, signal });
          reply.requestId = it.requestId;
          // The model's thinking is shown and kept beside the answer; it is never sent back as part of the conversation.
          await readFrames(it, end, (d) => {
            if (!started && d.trim()) {
              started = true;
              if (reply.thinkingFrom) reply.thinkingMs = now() - reply.thinkingFrom;
            }
            reply.content += d;
            onDelta(d, reply);
          }, (d) => {
            reply.thinkingFrom ??= now();
            if (started) reply.thinkingMs ??= 0; // thinking after the answer began: its time is not told apart
            reply.thinking = (reply.thinking ?? '') + d;
            onThinking(d, reply);
          });
        } catch (e) {
          thrown = e;
        }
        if (it?.requestId) reply.requestId = it.requestId;
        if (reply.thinkingFrom) reply.thinkingMs ??= now() - reply.thinkingFrom;
        if (end.settlement?.task) conv.taskSpent = end.settlement.task.spent;
        if (end.settlement && Number.isSafeInteger(end.settlement.balance_after)) reply.balanceAfter = end.settlement.balance_after;
        if (end.settlement) reply.charge = end.settlement.charge;
        // Nothing was sent: G0 failed, or the request never got in.
        if (thrown && String(thrown.code || '').startsWith('g0_')) return fail(reply, thrown.code, true);
        if (thrown && (thrown.code === 'draining' || thrown.code === 'bad_envelope') && !reply.content) return fail(reply, thrown.code, thrown.code === 'draining');
        // Refused before any answer.
        if (end.error && end.data === 0) {
          if (TASK_GONE.has(end.error) && attempt === 0 && !signal?.aborted) {
            conv.taskId = null;
            continue;
          }
          return fail(reply, end.error, false);
        }
        const whole = end.final && end.settlement && !end.error && !thrown && !signal?.aborted;
        reply.label = whole && !end.replayed ? answerLabel(end.settlement.proof) : 'cut';
        reply.proof = end.settlement?.proof ?? null;
        if (!whole) reply.error = signal?.aborted ? 'stopped' : end.error || thrown?.code || 'cut';
        if (end.evidence) {
          const g = gateway.record;
          reply.evidence = {
            bundle: end.evidence,
            gateway: g ? { release_hash: g.release_hash, boot_id: g.boot_id, verified_at: g.verified_at, tls_spki: g.tls_spki, key_id: g.key_id, list_version: g.list_version } : null,
            providerEvidence: end.providerEvidence && JSON.stringify(end.providerEvidence).length <= MAX_KEPT_PROVIDER_EVIDENCE ? end.providerEvidence : null,
          };
        }
        reply.pending = false;
        return reply;
      }
    } finally {
      reply.pending = false;
      busy.delete(conv.id);
    }
  }

  function fail(reply, code, sentNothing) {
    reply.pending = false;
    reply.error = code;
    reply.sentNothing = sentNothing;
    reply.label = null;
    return reply;
  }

  return { send, busy: (id) => busy.has(id), roomOf };
}

function answerLabel(proof) {
  if (proof === 'none_partial') return 'cut';
  return proof === 'valid' || proof === 'channel_only' ? 'verified' : 'unverified';
}
