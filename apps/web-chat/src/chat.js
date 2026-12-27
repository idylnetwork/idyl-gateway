// One chat turn on the confidential route, without the DOM (tested in Node with a fake gateway).
// Every request goes through gateway.js (idyl-verify's client): G0 first, nothing sent when it fails (I2); frames and
// evidence checked before they arrive here (I17). This file only decides what to send and how to show what came back:
//   - R-A2: each conversation has a gateway task with the user's spending cap; every paid turn names it (task_id), a
//     cap change is sent (task.update) before the next turn, an unknown or closed task is opened again once.
//   - Shorter answers near a low balance or cap (as Desktop): max_tokens so the gateway's hold fits.
//   - The price shown for the model goes with each message (max_price): dearer by now, it is refused at no charge.
//   - R-K1 label from the proof at the end; cut answers marked; R-B7 charge and balance from the settlement frame.
//   - Models that are not private (R-O1): never "Verified" (R-O7); one that is billed to its end says so after Stop (R-O9).
//   - Pictures (pictures.js): a model with the tool may ask for one; this page gets it from the gateway, shows it and tells the model in
//     one line. One answer is then several requests: its label is that of the worst of them, its charge the sum. At most the catalog's
//     per_answer pictures and that many steps and two more, whatever the model asks for.
// One turn at a time per conversation.
import { createPictureAssembler } from '../../../packages/idyl-protocol/src/pictures.js';
import { isOpen } from './model-info.js';
import { TOOL_NAME, SYSTEM_TEXT, TOOL_RESULT, pictureMode, pictureTool, pictureArgs, resultFor, addToolCalls, cleanCalls, stepMessages, earlierAnswer, earlierPictures, madeIn } from './pictures.js';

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

/** Earlier turns as the model gets them: user turns and whole assistant answers (no failed or empty ones, unless a picture came of it). mode: pictureMode(). */
export function turns(messages, mode = null) {
  const kept = messages.filter((m) => typeof m.content === 'string' && (m.role === 'user' || (m.role === 'assistant' && ((!m.error && m.content) || madeIn(m).length))));
  const out = kept.flatMap((m) => (m.role === 'assistant' && madeIn(m).length ? (mode === 'tool' ? earlierAnswer(m) : [{ role: 'assistant', content: m.content.trim() ? m.content : 'Here it is.' }]) : [{ role: m.role, content: m.content }]));
  const system = mode === 'tool' ? '' : [SYSTEM_TEXT[mode], earlierPictures(kept)].filter(Boolean).join(' ');
  return system ? [{ role: 'system', content: system }, ...out] : out;
}

/** Reads checked frames into deltas and one end summary (Desktop frames.js). */
export async function readFrames(frames, end, onDelta, onThinking = () => {}, onImage = () => {}) {
  for await (const f of frames) {
    if (f?.t === 'data') {
      end.data++;
      if (typeof f.d?.reasoning === 'string' && f.d.reasoning) onThinking(f.d.reasoning);
      const text = typeof f.d?.content === 'string' ? f.d.content : '';
      if (text) onDelta(text);
      if (f.d?.tool_calls) addToolCalls(end.calls, f.d.tool_calls);
      if (f.d?.image) onImage(f.d);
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

/** R-O3, R-O4: a conversation that has messages goes to a model of the other kind only when the person picked that model in it (pickedHere). */
export const kindAgreed = (conv, offering, pickedHere) => !conv?.messages.length || isOpen(offering) === (conv.open === true) || pickedHere;
/** The model went away before it gave anything, or the person has yet to say yes to it (R-O4), and nothing was charged: the message is taken back, its text returns to the box. */
export const nothingCame = (reply) => ['no_route', 'provider_check_failed', 'consent_required'].includes(reply?.error) && !reply.content && !reply.pictures && !(reply.charge > 0);

const newEnd = () => ({ final: false, data: 0, calls: [], settlement: null, evidence: null, providerEvidence: null, error: null, replayed: false });
const WORST = ['cut', 'unverified', 'open', 'verified'];
const TASK_GONE = new Set(['unknown_task', 'task_closed']);
const capOf = (v) => (v === NO_LIMIT ? null : v);

/**
 * createChat({ gateway, credential: () => cred|null, balance: () => micro|null, freshBalance: async () => micro|null (read now), now })
 *   .send({ conv, offering, text, effort, images, onDelta, onThinking, onPicture, beforePicture, keepPicture }) → the reply message (also appended to conv.messages)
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

  /** What the end of a request says of the money: on the reply, and on the conversation's task. */
  function settle(conv, reply, settlement) {
    if (!settlement) return;
    if (settlement.task) conv.taskSpent = settlement.task.spent;
    if (Number.isSafeInteger(settlement.balance_after)) reply.balanceAfter = settlement.balance_after;
    if (Number.isSafeInteger(settlement.charge)) reply.charge = (reply.charge ?? 0) + settlement.charge;
  }

  function evidenceOf(end) {
    if (!end.evidence) return null;
    const g = gateway.record;
    return {
      bundle: end.evidence,
      gateway: g ? { release_hash: g.release_hash, boot_id: g.boot_id, verified_at: g.verified_at, tls_spki: g.tls_spki, key_id: g.key_id, list_version: g.list_version } : null,
      providerEvidence: end.providerEvidence && JSON.stringify(end.providerEvidence).length <= MAX_KEPT_PROVIDER_EVIDENCE ? end.providerEvidence : null,
    };
  }

  /** One request: opens the task again once when it is gone. onEach(it): the frames. → { end, thrown } or { refused: code } (no task: nothing was sent) */
  async function request(conv, cred, signal, start, read) {
    for (let attempt = 0; ; attempt++) {
      let taskId;
      try {
        taskId = await taskFor(conv, cred);
      } catch (e) {
        return { refused: e?.code || 'not_sent' };
      }
      const end = newEnd();
      let thrown = null;
      try {
        await read(start(taskId), end);
      } catch (e) {
        thrown = e;
      }
      if (end.data === 0 && TASK_GONE.has(end.error) && attempt === 0 && !signal?.aborted) {
        conv.taskId = null;
        continue;
      }
      return { end, thrown };
    }
  }
  const isWhole = ({ end, thrown }, signal) => Boolean(end.final && end.settlement && !end.error && !thrown && !signal?.aborted);

  /** One picture the model asked for → what the model is told of it. */
  async function draw({ conv, cred, reply, args, images, signal, onPicture, beforePicture, keepPicture }) {
    const pic = { id: newId(), state: 'making', prompt: args.prompt, size: args.size, at: reply.content.length, startedAt: now(), price: images.price_image };
    (reply.pictures ??= []).push(pic);
    onPicture(reply);
    if (!conv.taskId) await taskFor(conv, cred).catch(() => { /* asked for again below, and said there */ }); // kept with the conversation: another tab uses the same one, under the same cap
    await beforePicture(reply);
    let whole = null;
    let parts;
    const r = await request(conv, cred, signal, (task_id) => {
      const it = gateway.image({ offering: images.offering, prompt: args.prompt, size: args.size, task_id, max_price: images.price_image }, { credential: cred, signal });
      pic.requestId = it.requestId;
      parts = createPictureAssembler();
      return it;
    }, (it, end) => readFrames(it, end, () => {}, () => {}, (d) => parts.push(d)));
    if (r.end) settle(conv, reply, r.end.settlement);
    // Asked for and nothing heard of its charge: it may have been made, and is paid then. The balance says it.
    const unsure = Boolean(r.end && !r.end.settlement && !r.end.error && !/^g0_|^(draining|bad_envelope)$/.test(String(r.thrown?.code ?? '')));
    if (unsure) pic.unsure = true;
    if (r.end?.data) try { whole = parts.end(); } catch { /* not whole */ }
    let said;
    if (whole) {
      pic.label = isWhole(r, signal) && !r.end.replayed ? answerLabel(r.end.settlement.proof) : 'cut';
      Object.assign(pic, { state: 'done', madeAt: now(), type: whole.type, width: whole.width, height: whole.height, proof: r.end.settlement?.proof ?? null, evidence: evidenceOf(r.end) });
      if (Number.isSafeInteger(r.end.settlement?.charge)) pic.charge = r.end.settlement.charge;
      await keepPicture(pic, whole.bytes);
      said = TOOL_RESULT.done;
    } else {
      const paid = r.end?.settlement?.charge > 0;
      const code = r.refused ?? (paid ? 'lost' : r.end.error || (unsure ? 'lost' : r.thrown?.code) || 'internal');
      Object.assign(pic, { state: signal?.aborted ? 'stopped' : 'failed', error: code, ...(paid ? { charge: r.end.settlement.charge } : {}) });
      said = resultFor(code);
    }
    onPicture(reply);
    return said;
  }

  /**
   * The picture model picked by the person: the message is the prompt, as it is and alone; the answer is one picture. What was refused
   * at no charge is an error of the message, as with a chat model.
   */
  async function sendPicture({ conv, text, size, images, onPicture = () => {}, beforePicture = async () => {}, keepPicture = async () => {}, signal }) {
    if (busy.has(conv.id)) throw new Error('An answer is still coming in in this conversation. Wait for it, or stop it.');
    const cred = credential();
    if (!cred) throw Object.assign(new Error('Sign in first.'), { code: 'auth_failed' });
    busy.add(conv.id);
    conv.messages.push({ id: newId(), role: 'user', content: text, at: now() });
    const reply = { id: newId(), role: 'assistant', content: '', offering: images.offering, direct: true, pending: true, at: now() };
    conv.messages.push(reply);
    try {
      await draw({ conv, cred, reply, args: { prompt: text, size: images.sizes.includes(size) ? size : images.sizes[0] }, images, signal, onPicture, beforePicture, keepPicture });
      const [p] = reply.pictures;
      if (p.state !== 'failed' || p.unsure || p.charge > 0) return reply;
      delete reply.pictures;
      return fail(reply, p.error, p.error.startsWith('g0_'));
    } finally {
      reply.pending = false;
      busy.delete(conv.id);
    }
  }

  /** What came of a step's calls, in their order; one after the other. */
  async function runCalls(calls, ctx) {
    const said = [];
    for (const c of calls) {
      const args = c.name === TOOL_NAME ? pictureArgs(c.arguments, ctx.images) : null;
      if (c.name !== TOOL_NAME) said.push(TOOL_RESULT.no_tool);
      else if (!args) said.push(TOOL_RESULT.bad_call);
      else if ((ctx.reply.pictures?.length ?? 0) >= ctx.images.per_answer) said.push(TOOL_RESULT.limit);
      else if (ctx.signal?.aborted) said.push(TOOL_RESULT.lost);
      else said.push(await draw({ ...ctx, args }));
    }
    return said;
  }

  /** images, wantPictures: the catalog's `images`, and this person's own switch. onPicture(reply): one began, came or failed. beforePicture(reply): keeps the conversation before a picture is paid for. keepPicture(picture, bytes). */
  async function send({ conv, offering, text, effort = null, images = null, wantPictures = true, onDelta = () => {}, onThinking = () => {}, onPicture = () => {}, beforePicture = async () => {}, keepPicture = async () => {}, signal }) {
    if (busy.has(conv.id)) throw new Error('An answer is still coming in in this conversation. Wait for it, or stop it.');
    const cred = credential();
    if (!cred) throw Object.assign(new Error('Sign in first.'), { code: 'auth_failed' });
    busy.add(conv.id);
    const user = { id: newId(), role: 'user', content: text, at: now() };
    conv.messages.push(user);
    const open = isOpen(offering);
    const reply = { id: newId(), role: 'assistant', content: '', offering: offering.id, ...(open ? { open } : {}), pending: true, at: now() };
    conv.messages.push(reply);
    try {
      const mode = pictureMode(images, offering, wantPictures);
      const messages = turns(conv.messages.slice(0, -1), mode);
      const params = {};
      if (mode === 'tool') params.tools = [pictureTool(images)];
      const payload = { offering: offering.id, messages, max_price: priceNow(offering) };
      conv.price = { offering: offering.id, ...payload.max_price };
      const levels = effortsOf(offering);
      if (effort && levels.length) {
        const order = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
        const at = order.indexOf(effort);
        const level = levels.find((x) => order.indexOf(x) >= at) ?? levels.at(-1);
        if (level) params.reasoning_effort = level;
      }
      if (Object.keys(params).length) payload.params = params;
      const limitWith = (has) => { const all = [has, roomOf(conv)].filter(Number.isFinite); return answerLimit(offering, { messages: params.tools ? [...messages, params.tools] : messages, roomMicro: all.length ? Math.min(...all) : null }); };
      const lastStep = mode === 'tool' ? images.per_answer + 1 : 0;
      for (let step = 0; ; step++) {
        let limit = limitWith(reply.balanceAfter ?? balance());
        if (step === 0 && freshBalance && limit !== limitWith(null)) limit = limitWith((await freshBalance()) ?? balance()); // an old, lower balance must not shorten the answer
        if (limit) payload.max_tokens = limit;
        else delete payload.max_tokens;
        const thoughtBefore = reply.thinkingMs ?? 0;
        let started = false; // the answer itself, not blank lines before the thinking
        let thinkingFrom = null;
        const thought = (ms) => { reply.thinkingMs = thoughtBefore + ms; };
        const r = await request(conv, cred, signal, (task_id) => {
          payload.task_id = task_id;
          const it = gateway.chat({ ...payload, messages: [...messages] }, { credential: cred, signal });
          reply.requestId = it.requestId;
          return it;
        }, async (it, end) => {
          // The model's thinking is shown and kept beside the answer; it is never sent back as part of the conversation.
          await readFrames(it, end, (d) => {
            if (!started && d.trim()) {
              started = true;
              if (thinkingFrom) thought(now() - thinkingFrom);
            }
            reply.content += d;
            onDelta(d, reply);
          }, (d) => {
            if (!thinkingFrom) {
              thinkingFrom = reply.thinkingFrom = now();
              if (reply.thinking) d = `\n\n${d}`;
            }
            if (started) reply.thinkingMs ??= 0; // thinking after the answer began: its time is not told apart
            reply.thinking = (reply.thinking ?? '') + d;
            onThinking(d, reply);
          }).finally(() => { if (it.requestId) reply.requestId = it.requestId; });
        });
        if (r.refused) return fail(reply, r.refused, step === 0);
        const { end, thrown } = r;
        if (thinkingFrom && !started) thought(now() - thinkingFrom);
        settle(conv, reply, end.settlement);
        // Nothing was sent: G0 failed, or the request never got in.
        if (thrown && String(thrown.code || '').startsWith('g0_')) return fail(reply, thrown.code, step === 0);
        if (thrown && (thrown.code === 'draining' || thrown.code === 'bad_envelope') && !end.data) return fail(reply, thrown.code, step === 0 && thrown.code === 'draining');
        // Refused before any answer.
        if (end.error && end.data === 0) return fail(reply, end.error, false);
        const whole = isWhole(r, signal);
        const label = whole && !end.replayed ? answerLabel(end.settlement.proof, { open, grade: end.evidence?.body?.proof_grade }) : 'cut';
        if (!reply.label || WORST.indexOf(label) < WORST.indexOf(reply.label)) Object.assign(reply, { label, proof: end.settlement?.proof ?? null });
        if (!whole) reply.error = signal?.aborted ? 'stopped' : end.error || thrown?.code || 'cut';
        if (reply.error === 'stopped' && offering.charged_after_stop && !end.settlement) reply.chargedWhole = end.data ? 'begun' : 'unsure'; // R-O9
        const evidence = evidenceOf(end);
        if (evidence) {
          if (reply.evidence) (reply.earlierEvidence ??= []).push(reply.evidence);
          reply.evidence = evidence;
        }
        const calls = whole && step < lastStep ? cleanCalls(end.calls, newId) : [];
        if (!calls.length) return reply;
        const from = reply.stepFrom ?? 0;
        const said = await runCalls(calls, { conv, cred, reply, images, signal, onPicture, beforePicture, keepPicture });
        const lost = reply.pictures?.find((p) => p.error === 'auth_failed');
        if (lost) return fail(reply, 'auth_failed', false);
        if (signal?.aborted) return Object.assign(reply, { error: 'stopped', label: 'cut' });
        messages.push(...stepMessages(reply.content.slice(from), calls, said));
        reply.stepFrom = reply.content.length;
      }
    } finally {
      reply.pending = false;
      delete reply.stepFrom;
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

  return { send, sendPicture, busy: (id) => busy.has(id), roomOf };
}

/** open: of a model that is not private there is no proof to check, whatever the gateway says (R-O7). grade: the answer's own, from its evidence. */
function answerLabel(proof, { open = false, grade } = {}) {
  if (proof === 'none_partial') return 'cut';
  if (open) return 'open';
  return (proof === 'valid' || proof === 'channel_only') && grade !== 'open' ? 'verified' : 'unverified'; // R-O3
}
