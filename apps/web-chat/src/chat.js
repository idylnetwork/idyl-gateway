// One chat turn on the confidential route, without the DOM (tested in Node with a fake gateway).
// Every request goes through gateway.js (idyl-verify's client): G0 first, nothing sent when it fails (I2); frames and
// evidence checked before they arrive here (I17). This file only decides what to send and how to show what came back:
//   - R-A2: each conversation has a gateway task with the user's spending cap; every paid turn names it (task_id), a
//     cap change is sent (task.update) before the next turn, an unknown or closed task is opened again once.
//   - How long an answer may be is the gateway's: no max_tokens is sent, it fits the answer to the window, the balance and the cap (R-B3).
//     An answer that reached its length says so, and the person can let it go on.
//   - The price shown for the model goes with each message (max_price): dearer by now, it is refused at no charge.
//     When the model's provider takes nothing and another one costs more, the person is asked once for each model (R-P7); the price they
//     agreed to is then the most a message may cost, and the gateway goes there by itself. A usual answer costs what is shown.
//   - R-K1 label from the proof at the end; cut answers marked; R-B7 charge and balance from the settlement frame.
//   - Models that are not private (R-O1): never "Verified" (R-O7); one that is billed to its end says so after Stop (R-O9).
//   - Pictures (pictures.js): a model with the tool may ask for some; this page gets them from the gateway, those of one step at the same
//     time and in the order they were asked for, shows them and tells the model in one line each. One answer is then several requests: its
//     label is that of the worst of them, its charge the sum. At most the catalog's per_answer pictures and that many steps and two more,
//     whatever the model asks for.
//   - Two ways to draw (picture-way.js, R-PQ): which one is settled before the picture is asked for, by what the person chose; when they have not, the
//     answer waits for them. The offering a request names is its way. One that the open way did not draw, at no charge, is asked for once more the private
//     way, and says so (R-PQ11); never the other way round. The person's yes to the open way goes with each request there and is none to chat models (R-PQ7b).
//     Pictures of the conversation go along to be changed (R-PQ12), named by the model.
//   - Web search (search.js, R-WS1, R-WS2): a model with the tool may search. Only its short query leaves for the search service, in a request
//     of its own that counts under the conversation's cap once; those of one step go at the same time. The rounds of searches have the bound
//     of the looks into files, so that an answer always ends.
//   - Web pages (read.js, R-WL1 to R-WL6): the same for addresses that the person wrote, a search found or a read page names. The gateway fetches them, all of one
//     step at the same time, each once for an answer; they cost nothing, and nothing of the conversation goes along.
//   - Files to download (made.js, R-MF1 to R-MF8): a model with the tool writes a name and plain content, which stay with the answer; the page makes
//     the file from them. Nothing is asked of the gateway for it. What an answer that ends early has written of a file is kept as far as it came.
//   - Pictures the person sends (sight.js): only to a model that sees, checked before anything is sent (checkSight, R-V7), and counted
//     with the catalog's bound. What does not go along is a line of text in its place (R-V10, R-V11).
//   - The day (R-J12): a model does not know it. Weekday and date of this browser go once, with the first message of a conversation, and again
//     with the first message of another day: one line in front of that message, never shown. It is kept with the answer to it and sent the
//     same with every later message, so what the provider remembers of the conversation stays right.
//   - Files (files.js): read in this browser. A model gets them whole, or a description and the tools to read parts; each look is a step
//     of the answer, within what reading may cost. At the limit the answer ends, and what was read goes along with the next message.
//   - Pages of a PDF that are pictures (pages.js, R-SP): a model that sees gets those it asks for, after what the tools of the step say.
// One turn at a time per conversation.
import { LIMITS } from '../../../packages/idyl-protocol/src/constants.js';
import { createPictureAssembler } from '../../../packages/idyl-protocol/src/pictures.js';
import { checkSight } from '../../../packages/idyl-protocol/src/sight.js';
import { bytesOf, turnsBytes } from '../../../packages/idyl-files/src/bytes.js';
import { BYTES_A_TOKEN } from '../../../packages/idyl-files/src/limits.js';
import { isFileTool, lookLine } from '../../../packages/idyl-files/src/tools.js';
import { plainHistory, trialModel, trialRefused, trialHas, trialMore, trialOver } from './trial.js';
import { isOpen } from './model-info.js';
import { modelOf } from './files.js';
import { instructionsText } from './instructions.js';
import { TOOL_NAME, SYSTEM_TEXT, TOOL_RESULT, pictureMode, pictureTool, pictureArgs, resultFor, addToolCalls, cleanCalls, stepMessages, earlierPictures, madeIn, doneText, noSuchPicture } from './pictures.js';
import { bestOf, namedPictures, namesOf, sizeIn } from './picture-way.js';
import { earlierAnswer } from './steps.js';
import { SEARCH_TOOL, SEARCH_RESULT, foundIn, foundRows, resultText, searchFor, searchQuery, searchRefusal, searchTool } from './search.js';
import { READ_TOOL, READ_RESULT, hasPart, linksOf, openable, readArgs, readFor, readIn, readSaid, readTool } from './read.js';
import { FILE_RESULT, FILE_TOOL, fileArgs, fileTool, leftOut, madeFiles, makesFor, nameSoFar, whyNot, withFiles } from './made.js';
import { createPages } from './pages.js';
import { SEE_TEXT, contentOf, fits, going, pictureTokens, roomBeside, seesNow } from './sight.js';

/** Provider evidence kept with an answer in this browser at most this big (larger: its hash stays in the bundle). */
export const MAX_KEPT_PROVIDER_EVIDENCE = 512 * 1024;
export const NO_LIMIT = 'none';
export const CAP_CHOICES = Object.freeze([500_000, 2_000_000, 5_000_000, 20_000_000, NO_LIMIT]);
export const DEFAULT_CAP = 2_000_000;

/** An offering's price now, as a request carries it: the most this page accepts. */
export const priceNow = (o) => ({ price_in: o.price_in, price_out: o.price_out, price_cached: o.price_cached ?? o.price_in });
const dearer = (a, b) => ['price_in', 'price_out', 'price_cached'].some((k) => a[k] > b[k]);
/** The price the conversation last used with this model, when the model costs more now for any kind of token, and more than was agreed to for it; else null. */
export function dearerThan(conv, off, agreed = null) {
  const was = conv?.price;
  if (!off || !was || was.offering !== off.id) return null;
  const is = priceNow(off);
  return dearer(is, was) && !(agreed && !dearer(is, agreed)) ? was : null;
}
/** The most a message may cost (max_price): the price agreed to for this model where it covers the one shown, else the one shown. Never a mix of the two: each was on the screen as it is. */
export const acceptedPrice = (off, agreed) => (agreed && !dearer(priceNow(off), agreed) ? agreed : priceNow(off));
/** R-P7: the price to ask the person for after this reply, or null. off: the model as the list has it now, read again after the refusal. */
export function askedPrice(reply, conv, off) {
  if (!off?.available || !reply) return null;
  if (reply.spare) return reply.spare;
  return reply.error === 'price_changed' && dearerThan(conv, off) ? priceNow(off) : null; // another provider is in use since the page read the prices
}
/**
 * R-P7: asks { price, sent, at }, after the list was read again: with the price of now; or null, there is nothing to ask for any more. off: the model in
 * the list. A provider that could not be reached changes nothing in the list: after half a minute the price that was sent may be tried again.
 */
export function askedAgain(asks, off, now = Date.now()) {
  if (!asks || !off?.available) return asks;
  const is = priceNow(off);
  if (dearer(is, asks.sent)) return asks.moved && !dearer(is, asks.price) && !dearer(asks.price, is) ? asks : { ...asks, price: is, moved: true };
  return asks.moved || now - asks.at > 30_000 ? null : asks;
}
/** More was charged than these tokens cost at the price shown: another provider answered. */
const paidMore = (off, { charge, usage } = {}) => {
  const p = priceNow(off);
  const cached = usage?.tokens_cached ?? 0;
  return charge > Math.ceil((((usage?.tokens_in ?? NaN) - cached) * p.price_in + cached * p.price_cached + usage?.tokens_out * p.price_out) / 1e6);
};

/** The levels a model takes (catalog v0.8), [] when none. */
export const effortsOf = (o) => (o?.reasoning_effort === false ? [] : Array.isArray(o?.reasoning_efforts) ? o.reasoning_efforts : o?.reasoning_effort === true ? ['low', 'medium', 'high'] : []);

/** R-J12: the same words as the agent's (packages/agent-engine/src/prompt.js). No clock time and no time zone: they say where the person is. */
export const todayLine = (at) => `Today is ${new Date(at).toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}.`;
/** The person's messages that go with a day → its line, from the answers. day: that of the last message, which has no answer yet. */
function dayLines(messages, day = null) {
  const lines = new Map();
  for (const [i, m] of messages.entries()) {
    const line = i === messages.length - 1 ? day : messages[i + 1].role === 'assistant' ? messages[i + 1].day : null;
    if (m.role === 'user' && !m.trialRefused && line) lines.set(m, line);
  }
  return lines;
}
/** The day's line for a new message after these; null: the last one they were sent with says the same day. */
export function newDay(messages, at) {
  const line = todayLine(at);
  return line === [...dayLines(messages).values()].at(-1) ? null : line;
}

/** An answer that reached the limit for reading before it said anything. */
const READ_ONLY_SO_FAR = 'I have read this much so far.';
/**
 * Earlier turns as the model gets them: user turns and whole assistant answers (no failed or empty ones, unless a picture came of it). mode: pictureMode(). sight: { have: Map id → sight.js kept(), limits }, null: this model sees no pictures.
 * seeks, opens, makes: the model has the tool for a web search, for a web page, for a file. say(text, files): a message's text with its files. day: newDay() for the last message. read: of an answer that reached the limit for reading, the looks that stand before the rest of its text (idyl-files readBefore). changes, asks: as for pictureTool().
 */
export function turns(messages, mode = null, sight = null, { say = (text) => text, read = null, seeks = false, opens = false, makes = false, day = null, instructions = '', changes = false, asks = false } = {}) {
  const names = mode === 'tool' && changes ? namesOf(messages) : null;
  if (!makes) messages = messages.map((m) => (madeFiles(m).length ? { ...m, content: withFiles(m), made: [] } : m)); // their words, for a model that makes none
  const lookedUp = (m) => (seeks && foundIn(m).length > 0) || (opens && readIn(m).length > 0) || (makes && madeFiles(m).length > 0);
  const days = dayLines(messages, day);
  const said = (m) => [days.get(m), say(m.content, m.files)].filter((text) => text !== undefined).join('\n\n');
  const on = sight ? going(messages, sight.have, sight.limits) : new Set();
  const kept = messages.filter((m) => !m.trialRefused && typeof m.content === 'string' && (m.role === 'user' || (m.role === 'assistant' && ((!m.error && m.content) || madeIn(m).length || madeFiles(m).length || read?.get(m)))));
  const looked = (m, { steps, rest }) => [...steps.flatMap((s) => stepMessages(s.text, s.calls, s.results)), ...(lookedUp(m) ? earlierAnswer({ ...m, content: '' }, { draws: false, seeks, opens, makes }).slice(0, -1) : []), { role: 'assistant', content: rest || READ_ONLY_SO_FAR }];
  const called = (m) => (mode === 'tool' && madeIn(m).length > 0) || lookedUp(m);
  const out = kept.flatMap((m) => (m.role === 'assistant' && read?.get(m) && !madeIn(m).length ? looked(m, read.get(m)) : m.role === 'assistant' && called(m) ? earlierAnswer(m, { draws: mode === 'tool', seeks, opens, makes, names, asks }) : m.role === 'assistant' && madeIn(m).length ? [{ role: 'assistant', content: m.content.trim() ? m.content : 'Here it is.' }] : [{ role: m.role, content: contentOf(m.role === 'user' ? { ...m, content: said(m) } : m, sight?.have, on, names) }]));
  const system = [mode === 'tool' ? '' : [SYSTEM_TEXT[mode], earlierPictures(kept)].filter(Boolean).join(' '), instructionsText(instructions)].filter(Boolean).join('\n\n');
  return system ? [{ role: 'system', content: system }, ...out] : out;
}

/** Reads checked frames into deltas and one end summary (Desktop frames.js). */
export async function readFrames(frames, end, onDelta, onThinking = () => {}, onImage = () => {}, onCalls = () => {}) {
  for await (const f of frames) {
    if (f?.t === 'data') {
      end.data++;
      if (typeof f.d?.reasoning === 'string' && f.d.reasoning) onThinking(f.d.reasoning);
      const text = typeof f.d?.content === 'string' ? f.d.content : '';
      if (text) onDelta(text);
      if (f.d?.tool_calls) { addToolCalls(end.calls, f.d.tool_calls); onCalls(end.calls); }
      if (typeof f.d?.finish_reason === 'string') end.finish = f.d.finish_reason;
      if (f.d?.image) onImage(f.d);
      if (f.d?.search) end.search = f.d.search;
    } else if (f?.t === 'error') {
      end.error = String(f.code || 'internal');
      if (f.spare) end.spare = priceNow(f.spare);
    } else if (f?.t === 'settlement') {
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
/**
 * The model went away before it gave anything, or takes no pictures now, or the person has yet to say yes to it (R-O4), and nothing was charged:
 * the message is taken back, its text and its pictures return to the box. pictures: it has some; then also when there was no room for it.
 * asks: askedPrice(), the person is asked for a price first.
 */
export const nothingCame = (reply, pictures = false, asks = null) => (Boolean(asks) || ['no_route', 'provider_check_failed', 'consent_required', 'no_sight', 'picture_refused', 'files_unread', 'not_chosen'].includes(reply?.error) || (pictures && reply?.error === 'busy')) && !reply.content && !reply.pictures && !reply.searches && !reply.reads && !reply.made && !(reply.charge > 0);

/** The conversation's last answer reached its length and has text to go on from. */
export const canContinue = (conv, m) => m.atLength === true && !m.pending && !m.error && Boolean(m.content.trim() || madeFiles(m).length) && conv?.messages.at(-1) === m;

const newEnd = () => ({ final: false, data: 0, calls: [], search: null, settlement: null, evidence: null, providerEvidence: null, error: null, replayed: false, finish: null, spare: null });
const WORST = ['cut', 'unverified', 'open', 'verified'];
const FOR_THE_ANSWER = 16_000; // tokens
/** Bytes that the results of one search may take, eight of the longest; of a model that takes in little, less. */
const searchRoom = (offering) => Math.min(32_000, modelOf(offering).contextTokens);
/** R-PQ11: refused by the open way in a word that means nothing was drawn, so nothing is charged, and the private way may still do it; else null. */
const NOT_THERE_EITHER = new Set(['auth_failed', 'draining', 'busy', 'bad_envelope', 'anchor_unavailable', 'session_required', 'no_picture', 'consent_required']); // the last two: nothing is drawn by itself. The words were none for a picture; or no yes came along (questionAgain)
const insteadOf = (code) => (NOT_THERE_EITHER.has(code) ? null : { content_refused: 'declined', no_funds: 'funds', agent_cap: 'funds' }[code] ?? 'down');
const SUMS_TOLD = 'sums told'; // in `once`: the model heard that a formula leaves cells out, and what it writes then is made
/** What it gives, or null as soon as Stop is pressed: between the answer to the question and the picture nothing holds that up. */
function orStop(work, signal) {
  const p = Promise.resolve(work);
  if (!signal) return p;
  p.catch(() => {}); // after Stop nobody asks
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const end = () => resolve(null);
    signal.addEventListener('abort', end, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', end));
  });
}
const RANK = { plain: 0, words: 1, own: 2 }; // picture-way.js
const NOTHING_DRAWN = 'nothing drawn'; // in `once`: a picture came back as words; the model may say it better, once
const DRAWING_OVER = 'drawing over'; // and that did not help: no more pictures in this answer
const NOT_BEST = 'not best any more'; // of ask()
const WAY_CLOSED = 'way closed'; // in `once`: the person closed the question, and it does not come again in this answer
/** An answer has no count of searches, pages or looks (2026-12-31): the cap, the balance or the free trial, Stop and the model end it. This is no limit of the work: so many steps one after the other in which no call did anything new, and the model goes round in a circle that only the money would end. */
export const IN_A_CIRCLE = 8;
const CIRCLE_ENDS = 'Not done: your last calls brought nothing new, and no further call is followed. Answer now with what you have.';
/** The most tokens that the pictures in these messages count; a picture counts by its size, never by the bytes of its file. */
const sightIn = (offering, messages) => pictureTokens(offering, checkSight(messages));
/** Bytes that still go into the next request of an answer, beside what it answers. */
function roomFor({ offering, messages }) {
  const { contextTokens } = modelOf(offering);
  const text = turnsBytes(messages);
  return Math.min((contextTokens - Math.min(FOR_THE_ANSWER, contextTokens / 4) - sightIn(offering, messages)) * BYTES_A_TOKEN - text, LIMITS.MAX_REQUEST_BYTES / 2 - text, roomBeside(bytesOf(JSON.stringify(messages))));
}
const TASK_GONE = new Set(['unknown_task', 'task_closed']);
const capOf = (v) => (v === NO_LIMIT ? null : v);

/**
 * createChat({ gateway, credential: () => cred|null, files, now })
 * files: createFiles() (files.js), for the files of the messages
 *   .send({ conv, asked, offering, agreed, text, effort, images, shown, attached, refusedOnce, sightOf, beforeSight, onDelta, onThinking, onPicture, beforePicture, keepPicture }) → the reply message (also appended to conv.messages)
 *   conv: { id, messages: [], capMicro (number|'none'), taskId?, gwCap?, spentMicro? } (mutated; the caller saves it)
 */
export function createChat({ gateway, credential, files = null, now = Date.now, newId = () => globalThis.crypto.randomUUID() }) {
  const busy = new Set();

  async function openTask(conv, cred) {
    const t = await gateway.op('task.open', { budget_cap: capOf(conv.capMicro), label: 'web chat' }, { credential: cred });
    conv.taskId = t.task_id;
    conv.gwCap = conv.capMicro;
    conv.spentBefore = (conv.spentBefore || 0) + (conv.taskSpent || 0);
    conv.taskSpent = 0;
  }

  /** Several pictures ask at the same time: one task is opened for all. */
  const tasks = new WeakMap();
  function taskFor(conv, cred) {
    if (!tasks.has(conv)) tasks.set(conv, taskNow(conv, cred).finally(() => tasks.delete(conv)));
    return tasks.get(conv);
  }
  async function taskNow(conv, cred) {
    if (!conv.taskId) await openTask(conv, cred);
    else if (conv.gwCap !== conv.capMicro) {
      const t = await gateway.op('task.update', { task_id: conv.taskId, budget_cap: capOf(conv.capMicro) }, { credential: cred });
      conv.gwCap = t.budget_cap === null ? NO_LIMIT : t.budget_cap;
    }
    return conv.taskId;
  }

  /** What the end of a request says of the money: on the reply, and on the conversation's task. Of requests at the same time the last to end here may be the first that was paid. */
  function settle(conv, reply, settlement) {
    if (!settlement) return;
    if (settlement.task && settlement.task.task_id === conv.taskId) conv.taskSpent = Math.max(conv.taskSpent || 0, settlement.task.spent);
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

  /** One request: opens the task again once when it is gone. onEach(it): the frames. last(): looked at when nothing else is waited for, each time right before it goes out: a code keeps it here. → { end, thrown } or { refused: code } (nothing was sent) */
  async function request(conv, cred, signal, start, read, trial = false, last = null) {
    for (let attempt = 0; ; attempt++) {
      let taskId;
      try {
        if (!trial) taskId = await taskFor(conv, cred);
      } catch (e) {
        return { refused: e?.code || 'not_sent' };
      }
      const no = last && await last();
      if (no) return { refused: no };
      const end = newEnd();
      let thrown = null;
      try {
        await read(start(taskId), end);
      } catch (e) {
        thrown = e;
      }
      if (!trial && end.data === 0 && TASK_GONE.has(end.error) && attempt === 0 && !signal?.aborted) {
        if (conv.taskId === taskId) conv.taskId = null; // else another picture's request has opened it again
        continue;
      }
      return { end, thrown };
    }
  }
  const isWhole = ({ end, thrown }, signal) => Boolean(end.final && end.settlement && !end.error && !thrown && !signal?.aborted);
  /** Asked for and nothing heard of its charge: it may have been done, and is paid then. The balance says it. */
  const chargeUnknown = (r) => Boolean(r.end && !r.end.settlement && !r.end.error && !/^g0_|^(draining|busy|bad_envelope)$/.test(String(r.thrown?.code ?? '')));

  /** What is free now, micro-USD: of the balance, and of the conversation's cap, which counts for `needs` as the balance does (protocol v0.37). */
  const freeNow = ({ conv, reply, ways }) => Math.min(reply.balanceAfter ?? ways?.balance() ?? Infinity, conv.capMicro === NO_LIMIT ? Infinity : conv.capMicro - (conv.taskSpent || 0));
  /** The open way for one picture → bestOf() */
  const openWay = (ctx, changes) => bestOf(ctx.ways?.open, { free: freeNow(ctx), trial: Boolean(ctx.trial), changes });
  /** Why the private way cannot do this one, in words for the model; null: it can. */
  const notPrivately = (images, changes) => (!changes ? null : !images.edits ? TOOL_RESULT.no_change : changes > images.edits.max ? TOOL_RESULT.one_only : null);
  const priceOf = (images, off, changes) => (off ? { price: off.price_image, about: off.price_most > off.price_image } : { price: changes ? images.edits?.price_image ?? images.price_image : images.price_image, about: false });

  const orders = new WeakMap(); // a picture being made → what it was asked for as: { kind, goes, file } of ordered(), { kind, typed } of sendPicture()
  /** Whether "Best quality" is still what the person says for this one: they may have said otherwise, here or in another tab, while it waited for its turn, for the money or for anything else (R-PQ5). Asked in one place, as the last thing before it goes out (ask). */
  async function holds({ ways, signal }, pic) {
    await orStop(ways.fresh?.(), signal);
    const { kind, typed } = orders.get(pic);
    return ways.standing(typed ? ways.typed(typed.file) : kind) === 'best';
  }
  /** The question, while the answer waits. → 'best' | 'private' | null: closed, or stopped */
  async function question({ reply, images, ways, once, signal, onPicture }, { kind, goes, file }, off, changes) {
    Object.assign(reply, { choosing: true, choosingFrom: now() });
    onPicture(reply);
    const best = priceOf(images, off, changes);
    const way = await orStop(ways.choose({ kind, goes, file: Boolean(file), best: { micro: best.price, about: best.about }, private: { micro: priceOf(images, null, changes).price }, signal }), signal);
    delete reply.choosing;
    delete reply.choosingFrom;
    if (!way) once.add(WAY_CLOSED);
    onPicture(reply);
    return way;
  }
  const out = new WeakMap(); // `once` of an answer → its requests to the open way that are under way
  /** What answers in words may cost in one answer (R-PQ10b): after the first of them one request is out at a time, after the second none goes out. Looked at right before each. → what send() gives; null: it did not go out */
  async function whileWorth({ once }, send) {
    if (!out.has(once)) out.set(once, new Set());
    const now = out.get(once);
    while (once.has(NOTHING_DRAWN) && now.size) await Promise.allSettled(now);
    if (once.has(DRAWING_OVER)) return null;
    const it = send().finally(() => now.delete(it));
    now.add(it);
    return it;
  }

  const asked = new WeakMap(); // `once` of an answer → the question that came again in it
  /** The gateway heard no yes to the open way, which is a mistake of this page: the person is asked again, once in an answer, also for several pictures (R-PQ7b). */
  function questionAgain(ctx, pic, off, changes) {
    if (!asked.has(ctx.once)) asked.set(ctx.once, question(ctx, orders.get(pic), off, changes));
    return asked.get(ctx.once);
  }

  /**
   * R-PQ2, R-PQ3: which way draws these pictures, before the place of any is shown. all: [{ args, kind, goes, file }], kind: picture-way.js, goes: a picture of the person goes along,
   * file: the message carries a file or a picture, or this answer has opened one;
   * each gets its `way`, null: they closed the question. It comes at most once, and the one about their own pictures answers for the others.
   */
  async function decide(ctx, all) {
    const { ways, once, signal } = ctx;
    if (all.length) await orStop(ways?.fresh?.(), signal);
    for (const o of all) if (ways && o.typed) o.kind = ways.typed(o.typed.file);
    for (const o of [...all].sort((a, b) => RANK[b.kind] - RANK[a.kind])) {
      const changes = o.args.from?.length ?? 0;
      const { off } = openWay(ctx, changes);
      o.way = ways ? ways.standing(o.kind) ?? (off ? null : 'private') : 'private'; // nothing to choose from: the private one
      if (o.way || once.has(WAY_CLOSED) || signal?.aborted) continue;
      o.way = await question(ctx, o, off, changes);
    }
  }

  /** What one step asks of the drawing tool → for each call { said }: why not, for the model; or { args, way, sources } */
  async function ordered(ctx, calls) {
    const { conv, reply, images, ways, changes, once, signal } = ctx;
    const file = Boolean(ctx.brought || reply.looks?.length); // R-PQ7a: then words count as the person's, whatever the model says of them
    const named = changes ? namedPictures(conv.messages) : [];
    let n = reply.pictures?.length ?? 0;
    const all = calls.map((c) => {
      if (once.has(DRAWING_OVER)) return { said: TOOL_RESULT.no_picture_again };
      const args = pictureArgs(c.arguments, images, changes || ways ? named : null);
      if (!args) return { said: TOOL_RESULT.bad_call };
      if (changes && args.unknown !== undefined) return { said: noSuchPicture(args.unknown, named) };
      if (n >= images.per_answer) return { said: TOOL_RESULT.limit };
      n++;
      const goes = Boolean(args.from?.some((p) => p.own));
      return { args, goes, file, kind: goes ? 'own' : args.personal || file ? 'words' : 'plain' };
    });
    for (const o of all) if (!o.said && o.args.from?.length) {
      const got = await ctx.sources(o.args.from).catch(() => null);
      if (Array.isArray(got)) o.sources = got; else o.said = got === 'too_large' ? TOOL_RESULT.too_large : TOOL_RESULT.gone;
    }
    const left = all.filter((o) => !o.said);
    await decide(ctx, left);
    for (const o of left) {
      if (signal?.aborted) o.said = TOOL_RESULT.lost;
      else if (!o.way) o.said = TOOL_RESULT.not_chosen;
      else if (o.way === 'private') o.said = notPrivately(images, o.args.from?.length ?? 0) ?? undefined;
    }
    return all;
  }

  /** The place of a picture in the answer, from the moment it is asked for. o: of ordered(), or { args, way } */
  function begin(ctx, { args, way = 'private', kind, goes = false, file = false, typed = null, sources = null }) {
    const { reply, images, ways, trial = null } = ctx;
    const changes = args.from?.length ?? 0;
    const { off } = way === 'best' ? openWay(ctx, changes) : {};
    const pic = {
      id: newId(), state: 'making', prompt: args.prompt, size: args.size, at: reply.content.length, startedAt: now(), ...priceOf(images, off, changes), ...(trial ? { trial: true } : {}),
      ...(ways ? { way } : {}), ...(kind ? { own: kind !== 'plain' } : {}), ...(ways && args.personal !== undefined ? { personal: args.personal } : {}), ...(changes ? { from: args.from.map((p) => p.id) } : {}),
    };
    if (!pic.about) delete pic.about;
    if (sources) ctx.sent.set(pic, sources);
    orders.set(pic, { kind: kind ?? 'words', goes, file, typed });
    for (const p of reply.pictures ?? []) if (p.error === 'no_picture' && !p.unsure) p.anew = true; // tried again: what it cost stays in one short line, else only the last word on it is shown (R-PQ10b)
    (reply.pictures ??= []).push(pic);
    return pic;
  }

  /** The place of a search in the answer, from the moment it is asked for. */
  function beginSearch({ reply, trial = null }, query, startedAt = now()) {
    const s = { id: newId(), state: 'searching', query, at: reply.content.length, startedAt, ...(trial ? { trial: true } : {}) };
    (reply.searches ??= []).push(s);
    return s;
  }

  /** One page (R-WL1), fetched once for an answer. Never rejects. opens(): the tool as it is allowed now. → { page, code }: code null, or why it was not read */
  async function open({ cred, reply, opens, signal, onPicture }, url) {
    const r = { id: newId(), state: 'reading', url, at: reply.content.length, startedAt: now() };
    (reply.reads ??= []).push(r);
    let page = null;
    let code = null;
    if (!opens()) code = 'off';
    else if (!signal?.aborted) try { page = await gateway.op('page.read', { url }, { credential: cred, signal }); } catch (e) { code = e?.code || 'lost'; }
    code ??= page ? page.problem ?? null : 'lost';
    if (signal?.aborted) Object.assign(r, { state: 'stopped' });
    else if (code) Object.assign(r, { state: 'failed', error: code });
    else Object.assign(r, { state: 'done', title: page.title, ...(page.url === url ? {} : { to: page.url }) });
    const links = page && !signal?.aborted ? linksOf(page) : [];
    if (links.length) r.links = links; // these may be opened next, also after a reload (R-WL2)
    onPicture(reply);
    return { page, code: signal?.aborted ? 'stopped' : code };
  }

  /** What is paid for by itself: pictures are made, searches go out, all at the same time → for each what the model is told of it. */
  async function draw(ctx, parts) {
    const { conv, cred, reply, trial = null, signal, onPicture, beforePicture } = ctx;
    onPicture(reply);
    if (!trial && !conv.taskId) await orStop(taskFor(conv, cred).catch(() => { /* asked for again below, and said there */ }), signal); // kept with the conversation: another tab uses the same one, under the same cap
    await orStop(beforePicture(reply), signal);
    const one = (p) => (p.query === undefined ? make(ctx, p) : find(ctx, p));
    // Each of the open way holds the most it can cost: where that is not free for all at once, but for one, they go one after the other (R-PQ10).
    const best = parts.filter((p) => p.way === 'best');
    const inTurn = trial || best.some((p) => openWay(ctx, p.from?.length ?? 0).off?.needs * best.length > freeNow(ctx));
    let before = Promise.resolve();
    const all = await Promise.allSettled(parts.map((p) => (inTurn ? (before = before.catch(() => {}).then(() => one(p))) : one(p)))); // a trial has one request at a time (R-FC2). Each is paid for: the answer does not end before the last of them
    const broken = all.find((x) => x.status === 'rejected');
    if (broken) throw broken.reason;
    return all.map((x) => x.value);
  }

  /** The step is on the screen and kept in this browser while a page is fetched: what came before it is paid for. */
  async function keepNow({ reply, onPicture, beforePicture }) {
    onPicture(reply);
    await beforePicture(reply);
  }

  /** Whether anything of the trial is left when it did not cover something (R-FC5): only the gateway knows, so it is asked at that moment. No answer: not known. */
  const over = async (trialNow) => trialOver(await Promise.resolve(trialNow?.()).catch(() => null));

  /** One request for a picture. to: { offering, size, max_price, open }. Refused as NOT_BEST: it was to go the open way, and the person says "Private" by now. */
  async function ask(ctx, pic, to) {
    const { conv, cred, trial = null, signal, sent } = ctx;
    let parts;
    const pictures = sent?.get(pic);
    const not = (code) => ({ r: { refused: code }, whole: null, unsure: false });
    if (!trial) try { await orStop(taskFor(conv, cred), signal); } catch (e) { return not(e?.code || 'not_sent'); }
    if (signal?.aborted) return not('stopped');
    const r = await request(conv, cred, signal, (task_id) => {
      const it = gateway.image({ offering: to.offering, prompt: pic.prompt, size: to.size, ...(pictures ? { pictures } : {}), ...(pictures && to.open ? { own: true } : {}), ...(to.open ? { open_yes: true } : {}), ...(trial ? { trial: true } : { task_id }), max_price: to.max_price }, { credential: cred, signal });
      pic.requestId = it.requestId;
      parts = createPictureAssembler();
      return it;
    }, (it, end) => readFrames(it, end, () => {}, () => {}, (d) => parts.push(d)), Boolean(trial), async () => {
      const best = !to.open || await holds(ctx, pic);
      return signal?.aborted ? 'stopped' : best ? null : NOT_BEST;
    });
    let whole = null;
    if (r.end?.data) try { whole = parts.end(); } catch { /* not whole */ }
    return { r, whole, unsure: chargeUnknown(r) };
  }

  /** One picture, the way that was settled for it. In the request the person's yes goes along (R-PQ7b): `open_yes` to the open way, for this picture alone, `own` to a picture of theirs going there (decide). */
  async function make(ctx, pic) {
    const { conv, reply, images, once, trial = null, trialNow, signal, onPicture, keepPicture } = ctx;
    const changes = pic.from?.length ?? 0;
    let got = null;
    const none = (code) => ({ r: { refused: code }, whole: null, unsure: false });
    /** Once the open way. → { got, instead: why the private way has to do it (R-PQ11), unheard: no yes came with it, as the gateway says, turned: "Private" was said before it went out }; null: words came back twice in this answer, and no more goes out */
    const openly = () => whileWorth(ctx, async () => {
      const { off, why } = openWay(ctx, changes); // again: what is free has changed since the others of this step
      if (!off) return { got: none(why === 'funds' ? 'no_funds' : 'no_route'), instead: why };
      Object.assign(pic, priceOf(images, off, changes));
      const it = await ask(ctx, pic, { offering: off.offering, size: sizeIn(off.sizes, pic.size), max_price: off.price_most, open: true });
      if (it.r.refused === NOT_BEST) return { turned: true };
      if (it.r.end) settle(conv, reply, it.r.end.settlement);
      if (it.r.end?.error === 'no_picture') once.add(once.has(NOTHING_DRAWN) ? DRAWING_OVER : NOTHING_DRAWN);
      const refused = !it.whole && !(it.r.end?.settlement?.charge > 0) && !signal?.aborted && (it.r.refused ?? it.r.end?.error);
      return { got: it, off, instead: refused ? insteadOf(refused) : null, unheard: refused === 'consent_required' };
    });
    if (pic.way === 'best') {
      let way = 'best';
      let did = await openly();
      if (did?.unheard) {
        way = await questionAgain(ctx, pic, did.off, changes);
        if (way === 'best') did = await openly();
        if (did?.unheard) did = { got: none('internal'), instead: null }; // no loop, and not the word that asks about chat models (R-O4)
      }
      if (way === 'best' && !did) { // as if it had not been asked for: what the two before it cost stands there
        reply.pictures.splice(reply.pictures.indexOf(pic), 1);
        onPicture(reply);
        return TOOL_RESULT.no_picture_again;
      }
      if (did?.turned) way = 'private';
      const instead = way === 'best' ? did.instead : null;
      const not = notPrivately(images, changes);
      if (!way) got = none(signal?.aborted ? 'stopped' : 'not_chosen');
      else if (way === 'best' && (!instead || not)) ({ got } = did);
      else if (not) got = none(images.edits ? 'one_only' : 'no_change');
      else Object.assign(pic, { way: 'private', ...(instead ? { instead } : {}) }, priceOf(images, null, changes)); // from here on it is a picture of the private way
    }
    if (!got) {
      got = await ask(ctx, pic, { offering: images.offering, size: pic.size, max_price: changes ? images.edits.price_image : images.price_image, open: false });
      if (got.r.end) settle(conv, reply, got.r.end.settlement);
    }
    const { r, whole, unsure } = got;
    const words = r.end?.error === 'no_picture'; // they are paid (R-PQ10b)
    if (unsure || (words && !r.end.settlement && !trial)) pic.unsure = true;
    let said;
    if (whole) {
      const open = pic.way === 'best';
      pic.label = isWhole(r, signal) && !r.end.replayed ? answerLabel(r.end.settlement.proof, { open }) : 'cut';
      Object.assign(pic, { state: 'done', madeAt: now(), type: whole.type, width: whole.width, height: whole.height, proof: r.end.settlement?.proof ?? null, evidence: evidenceOf(r.end) });
      if (Number.isSafeInteger(r.end.settlement?.charge)) pic.charge = r.end.settlement.charge;
      await keepPicture(pic, whole.bytes);
      said = TOOL_RESULT.done;
    } else {
      const paid = r.end?.settlement?.charge > 0;
      const code = r.refused ?? (words ? 'no_picture' : paid ? 'lost' : r.end.error || (unsure ? 'lost' : r.thrown?.code) || 'internal');
      Object.assign(pic, { state: signal?.aborted ? 'stopped' : 'failed', error: code, ...(paid ? { charge: r.end.settlement.charge } : {}) });
      if (trial && code === 'no_funds' && await over(trialNow)) pic.over = true;
      said = resultFor(code, trial, pic.over);
      if (pic.error === 'no_picture' && once.has(DRAWING_OVER)) said = TOOL_RESULT.no_picture_again;
    }
    onPicture(reply);
    return said;
  }

  /** One search (R-WS2): one request, never sent again by this page. It names the conversation's task in the free trial too, where it costs nothing there. seeks(): the tool as it is allowed now, null: switched off since. */
  async function find({ conv, cred, reply, seeks, trial = null, signal, onPicture }, s) {
    const search = seeks();
    const r = !search ? { refused: 'off' } : signal?.aborted ? { refused: 'stopped' } : await request(conv, cred, signal, (task_id) => {
      const it = gateway.search({ offering: search.offering, query: s.query, task_id, max_price: search.price, ...(trial ? { trial: true } : {}) }, { credential: cred, signal });
      s.requestId = it.requestId;
      return it;
    }, (it, end) => readFrames(it, end, () => {}));
    const { settlement } = r.end ?? {};
    if (r.end) settle(conv, reply, settlement);
    if (chargeUnknown(r)) s.unsure = true;
    if (Number.isSafeInteger(settlement?.charge)) s.charge = settlement.charge;
    const rows = r.end && isWhole(r) && !r.end.replayed ? foundRows(r.end.search?.results) : null; // whole: settled, and its evidence checked
    if (rows) Object.assign(s, { state: 'done', results: rows.map(({ title, url }) => ({ title, url })) }); // the excerpts are for the model, now
    else Object.assign(s, { state: signal?.aborted ? 'stopped' : 'failed', error: r.refused ?? (r.end.error || (s.unsure || s.charge > 0 ? 'lost' : r.thrown?.code) || 'lost') });
    onPicture(reply);
    return rows ? resultText(rows) : searchRefusal(s.error, trial);
  }

  /**
   * The picture model picked by the person: the message is the prompt, as it is and alone; the answer is one picture. What was refused
   * at no charge is an error of the message, as with a chat model.
   */
  async function sendPicture({ conv, asked = null, text, size, images, ways = null, trial = null, trialNow = null, shown = [], beforeSight = async () => {}, onPicture = () => {}, beforePicture = async () => {}, keepPicture = async () => {}, signal }) {
    if (busy.has(conv.id)) throw new Error('An answer is still coming in in this conversation. Wait for it, or stop it.');
    const cred = credential();
    if (!cred) throw Object.assign(new Error('Sign in first.'), { code: 'auth_failed' });
    busy.add(conv.id);
    if (!asked) conv.messages.push({ id: newId(), role: 'user', content: text, at: now(), ...(shown.length ? { shown } : {}) });
    const reply = { id: newId(), role: 'assistant', content: '', offering: images.offering, direct: true, pending: true, at: now() };
    conv.messages.push(reply);
    try {
      if (trial && (cred.kind !== 'session' || !trialHas(trial, 'pictures'))) return fail(reply, 'no_funds', true);
      if (shown.length) await beforeSight(reply); // they stay with the message; this model gets its text alone
      const ctx = { conv, cred, reply, images, ways, trial, trialNow, once: new Set(), signal, onPicture, beforePicture, keepPicture };
      const args = { prompt: text, size: images.sizes.includes(size) ? size : images.sizes[0] };
      // The person writes what is sent, and the question says who sees it: plain. With a file or a picture in the message the words may be about it, as in a chat (R-PQ7a); neither goes along.
      const file = Boolean(shown.length || asked?.files?.length);
      const it = { args, kind: file ? 'words' : 'plain', goes: false, typed: { file } };
      await decide(ctx, [it]);
      if (!it.way) return signal?.aborted ? Object.assign(fail(reply, 'stopped', true), { label: 'cut' }) : fail(reply, 'not_chosen', true);
      await draw(ctx, [begin(ctx, it)]);
      const [p] = reply.pictures;
      if (p.state !== 'failed' || p.unsure || p.charge > 0 || p.error === 'no_picture') return reply;
      delete reply.pictures;
      return fail(reply, p.error, p.error.startsWith('g0_'));
    } finally {
      reply.pending = false;
      busy.delete(conv.id);
    }
  }

  /** One look into the attached files → { text, room, pictures? }; null: stopped. places: so many pages may come as pictures; null: none in this answer. */
  async function lookInto({ reply, look, signal, onPicture }, c, at, places) {
    if (isFileTool(c.name)) Object.assign(reply, { looking: lookLine(c.name, c.arguments, look.files), lookingFrom: now() });
    onPicture(reply);
    const got = await look.look(c.name, c.arguments, { signal, at, places }).catch(() => null);
    delete reply.looking;
    delete reply.lookingFrom;
    if (look.seen.looks.length) Object.assign(reply, look.seen);
    onPicture(reply);
    return got;
  }

  /** R-MF7: a file of the answer, from the moment its content is there. whole: false where the answer ended inside the call. → what the model is told */
  function makeFile({ reply, once = null }, args, whole = true) {
    const file = fileArgs(args, whole);
    if (!file) return FILE_RESULT.bad_call;
    const why = whyNot(file);
    if (why && whole) return why;
    if (why === FILE_RESULT.kind) file.name += '.txt'; // what was written of it is kept all the same
    if (madeFiles(reply).some((f) => f.name === file.name && f.content === file.content)) return FILE_RESULT.again;
    const cells = once && !once.has(SUMS_TOLD) ? leftOut(file) : [];
    if (cells.length) { once.add(SUMS_TOLD); return FILE_RESULT.numbers(cells); }
    (reply.made ??= []).push({ id: newId(), ...file, at: reply.content.length, startedAt: now() });
    return FILE_RESULT.done;
  }

  /** What came of a step's calls, in their order: its pictures, searches and pages at the same time, its looks into files beside them, one after the other. → { said, seen, news }: for each call what the model is told; the pages that it gets as pictures; whether any of them did something that was not done before in this answer */
  async function runCalls(calls, ctx, own) {
    const said = [];
    const looked = calls.map(() => null); // for each call: what a look gave, null: it was for something else
    const looks = [];
    const parts = new Map(); // place among the calls → picture or search
    const asked = new Map(); // place among the calls → { url, part } of a page
    const waits = []; // searches: each goes when there is surely room for what it finds, for it is paid for
    const at = ctx.reply.content.length;
    const spent = calls.reduce((n, c) => n + (c.name === FILE_TOOL ? bytesOf(c.arguments) : 0), bytesOf(own)); // a file goes back with its call
    let filed = false; // a new file was made
    const drawing = calls.map((c, i) => (c.name === TOOL_NAME && ctx.draws ? i : -1)).filter((i) => i >= 0);
    const orders = new Map((drawing.length ? await ordered(ctx, drawing.map((i) => calls[i])) : []).map((o, n) => [drawing[n], o]));
    for (const [i, c] of calls.entries()) {
      const pictures = c.name === TOOL_NAME && ctx.draws;
      if (c.name === SEARCH_TOOL && ctx.seeks) {
        const query = searchQuery(c.arguments);
        if (!query) said[i] = SEARCH_RESULT.bad_call;
        else if (ctx.once.has(`? ${query.toLowerCase()}`)) said[i] = SEARCH_RESULT.again;
        else {
          ctx.once.add(`? ${query.toLowerCase()}`);
          waits.push({ i, query, asked: now() });
        }
        continue;
      }
      if (c.name === READ_TOOL && ctx.opens) {
        const args = readArgs(c.arguments);
        const url = args && openable(args.url, ctx.conv.messages);
        if (!url) said[i] = args ? READ_RESULT.not_written : READ_RESULT.bad_call;
        else if (ctx.once.has(`${args.part} ${url}`)) said[i] = READ_RESULT.again;
        else {
          ctx.once.add(`${args.part} ${url}`);
          asked.set(i, { url, part: args.part, first: !ctx.pages.has(url) });
          if (!ctx.pages.has(url)) ctx.pages.set(url, open(ctx, url));
        }
        continue;
      }
      if (c.name === FILE_TOOL && ctx.makes) { said[i] = makeFile(ctx, c.arguments); filed ||= said[i] === FILE_RESULT.done; continue; }
      if (ctx.look && !pictures) { looks.push(i); continue; } // a tool that is not there too: its answer is a request like any other
      const o = orders.get(i);
      if (!pictures) said[i] = TOOL_RESULT.no_tool;
      else if (o.said) said[i] = o.said;
      else parts.set(i, begin(ctx, o));
    }
    // Those that fit whatever they find go at once, unless files are looked into beside them: what is seen there takes of the same room
    const fit = looks.length ? 0 : Math.max(0, Math.floor((roomFor(ctx) - spent) / searchRoom(ctx.offering)));
    for (const { i, query, asked: from } of waits.splice(0, fit)) parts.set(i, beginSearch(ctx, query, from)); // it stands before a page that was asked for after it
    const drawn = parts.size ? draw(ctx, [...parts.values()]) : asked.size ? keepNow(ctx).then(() => []) : [];
    const seen = []; // pages that are pictures
    const places = looks.length ? ctx.sheets.places() : 0;
    for (const i of looks) {
      looked[i] = await lookInto(ctx, calls[i], at, places ? places - seen.length : null) ?? { text: TOOL_RESULT.lost, room: 0 };
      said[i] = looked[i].text;
      seen.push(...looked[i].pictures ?? []);
    }
    let news = filed || parts.size + looks.length > 0;
    let room = roomFor(ctx) - spent - said.reduce((n, text) => n + bytesOf(text), 0);
    for (const [n, text] of (await drawn).entries()) {
      const i = [...parts.keys()][n];
      const p = parts.get(i);
      said[i] = p.query !== undefined && bytesOf(text) > Math.max(room, 1000) ? SEARCH_RESULT.no_room : p.state === 'done' && ctx.changes && p.query === undefined ? doneText(namesOf(ctx.conv.messages).get(p.id)) : text; // several at the same time
      room -= bytesOf(said[i]);
    }
    if (asked.size) {
      for (const [i, { url, part, first }] of asked) {
        const { page, code } = await ctx.pages.get(url);
        said[i] = readSaid(code, page, part);
        if (bytesOf(said[i]) > room) {
          said[i] = READ_RESULT.no_room;
          ctx.once.delete(`${part} ${url}`);
        } else if (first || hasPart(page, part)) news = true;
        room -= bytesOf(said[i]);
      }
    }
    while (waits.length) {
      const next = ctx.signal?.aborted ? [] : waits.splice(0, Math.max(0, Math.floor(room / searchRoom(ctx.offering))));
      if (!next.length) { // it would be paid for and could not be given
        for (const { i, query } of waits.splice(0)) {
          said[i] = SEARCH_RESULT.no_room;
          ctx.once.delete(`? ${query.toLowerCase()}`);
        }
        break;
      }
      news = true;
      const texts = await draw(ctx, next.map(({ query }) => beginSearch(ctx, query)));
      next.forEach(({ i }, n) => { said[i] = texts[n]; room -= bytesOf(texts[n]); });
    }
    ctx.look?.step(own.trim(), calls, looked, at, { pictures: (ctx.reply.pictures?.length ?? 0) + (ctx.reply.searches?.length ?? 0) + (ctx.reply.reads?.length ?? 0) + (ctx.reply.made?.length ?? 0) }); // none of them is reading a file
    return { said, seen, news };
  }

  /** images, wantPictures: the catalog's `images`, and this person's own switch. onPicture(reply): one began, came or failed, or a search did. beforePicture(reply): keeps the conversation before a picture or a search is paid for. keepPicture(picture, bytes).
   *  ways: two ways to draw (R-PQ), null while the catalog has one: { open: its images_open; standing(kind) → 'best' | 'private' | null, what holds for such a picture now;
   *    typed(file) → the kind of words that the person types for the picture model, file: with a file or picture beside them; fresh() → reads again what another tab kept of it;
   *    choose({ kind, goes, file, best: { micro, about }, private: { micro }, signal }) → the same, asked of the person, null: closed; balance() → micro-USD | null }. sources(pictures of namedPictures) → their data URLs, 'too_large', or null: one is gone.
   *  searchNow() → the catalog's `search` while this person has it switched on, else null (R-WS1): read again before each search.
   *  pagesNow() → the gateway reads web pages and this person has it switched on (R-WL1): the same.
   *  shown: the pictures of this message, as they are kept with it. sightOf(messages) → Map id → sight.js kept(), asked only when the model sees. beforeSight(reply): keeps them, before the message is sent.
   *  agreed: the price the person agreed to for this model (R-P7), or null. On the reply then: spare, the price of another provider, when only that was in the way; paidMore, when one answered.
   *  trial: the account's view of its free trial, or null: then this message is paid by the trial or refused (R-FC2), in a task of nobody. trialNow: reads it again.
   *  attached: the records of the files of this message (files.js add).
   *  instructions: the person's instructions for every answer, '' for none (instructions.js).
   *  asked: the last message of the conversation, the person's own, answered anew (2026-12-31): nothing is added to it, and text, shown and attached are its own.
   *  refusedOnce: it was refused before with some of them; if it is again, the pictures before it are taken for the cause (R-V7). */
  async function send({ conv, instructions = '', asked = null, offering, trial = null, trialNow = null, agreed = null, text, effort = null, images = null, ways = null, sources = null, wantPictures = true, searchNow = () => null, pagesNow = () => false, shown = [], attached = [], refusedOnce = false, sightOf = async () => new Map(), beforeSight = async () => {}, onDelta = () => {}, onThinking = () => {}, onPicture = () => {}, beforePicture = async () => {}, keepPicture = async () => {}, signal }) {
    if (busy.has(conv.id)) throw new Error('An answer is still coming in in this conversation. Wait for it, or stop it.');
    const cred = credential();
    if (!cred) throw Object.assign(new Error('Sign in first.'), { code: 'auth_failed' });
    busy.add(conv.id);
    const wasRefused = asked?.trialRefused === true;
    if (asked) delete asked.trialRefused; // it is sent now
    const user = asked ?? { id: newId(), role: 'user', content: text || (shown.length ? SEE_TEXT : text), at: now(), ...(shown.length ? { shown } : {}), ...(attached.length ? { files: attached } : {}) };
    if (!asked) conv.messages.push(user);
    const open = isOpen(offering);
    const day = newDay(conv.messages.slice(0, -1), now());
    const reply = { id: newId(), role: 'assistant', content: '', offering: offering.id, ...(open ? { open } : {}), ...(day ? { day } : {}), pending: true, at: now() };
    conv.messages.push(reply);
    try {
      const talk = conv.messages.slice(0, -1);
      // A trial never opens a paid task; what it does not cover is not sent.
      if (trial && (cred.kind !== 'session' || !trialModel(offering, trial) || !(trialMore(trial) || plainHistory(talk)))) return fail(reply, 'no_funds', true);
      const mode = trialHas(trial, 'pictures') ? pictureMode(images, offering, wantPictures) : null;
      const changes = mode === 'tool' && Boolean(sources && (images.edits || ways?.open.some((x) => x.available && x.edits)));
      const tells = { changes, asks: Boolean(ways) };
      const seeks = () => (trialHas(trial, 'searches') ? searchFor(searchNow(), offering) : null);
      const search = seeks();
      const opens = () => trialMore(trial) && readFor(pagesNow(), offering);
      const reads = opens();
      const makes = trialMore(trial) && makesFor(offering);
      const have = seesNow(offering) && talk.some((m) => m.shown?.length) ? await sightOf(talk) : null;
      const sight = have && { have, limits: offering.sees };
      let messages;
      let look = null;
      let goes = 0;
      if (files && talk.some((m) => m.files?.length)) {
        try { ({ turns: messages, look, goes } = await files.answer((say, o) => turns(talk, mode, sight, { say, ...o, instructions, day, seeks: Boolean(search), opens: reads, makes, ...tells }), talk, offering, { signal })); } catch { if (!signal?.aborted) return fail(reply, 'files_unread', true); }
        if (signal?.aborted) { await beforeSight(reply); return Object.assign(fail(reply, 'stopped', true), { label: 'cut' }); } // the message stays, with its files
        if (goes) reply.goes = goes; // what the line above the box said of it
      } else messages = turns(talk, mode, sight, { instructions, day, seeks: Boolean(search), opens: reads, makes, ...tells });
      let pictures;
      try { pictures = checkSight(messages); } catch (e) { return Object.assign(fail(reply, 'picture_refused', true), { why: e?.why }); }
      if (pictures.length && !fits(messages)) return Object.assign(fail(reply, 'picture_refused', true), { why: 'room' }); // this message's own: older ones have made room
      if (shown.length || attached.length) await beforeSight(reply);
      if (pictures.length) conv.sight = offering.id;
      const params = {};
      if (mode === 'tool' || search || reads || makes || look) params.tools = [...(mode === 'tool' ? [pictureTool(images, tells)] : []), ...(search ? [searchTool(search, { free: Boolean(trial) })] : []), ...(reads ? [readTool()] : []), ...(makes ? [fileTool()] : []), ...(look ? look.definitions() : [])];
      const payload = { offering: offering.id, messages, max_price: acceptedPrice(offering, agreed) };
      if (trial) payload.trial = true;
      else conv.price = { offering: offering.id, ...payload.max_price };
      const levels = effortsOf(offering);
      if (effort && levels.length) {
        const order = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
        const at = order.indexOf(effort);
        const level = levels.find((x) => order.indexOf(x) >= at) ?? levels.at(-1);
        if (level) params.reasoning_effort = level;
      }
      if (Object.keys(params).length) payload.params = params;
      const lastStep = search || reads || look ? Infinity : mode === 'tool' ? images.per_answer + 1 : 0;
      const pages = new Map(); // address → what came of it, once for this answer
      const once = new Set(); // the searches and the parts of pages that this answer has had
      const sent = new WeakMap(); // a picture being made → the data URLs that go with it: never kept with the answer
      const sheets = look && createPages(messages, sight?.limits ?? (seesNow(offering) ? offering.sees : undefined));
      let circling = 0;
      let filing = 0; // steps with a file: they take nothing from the pictures
      for (let step = 0; ; step++) {
        const thoughtBefore = reply.thinkingMs ?? 0;
        let started = false; // the answer itself, not blank lines before the thinking
        let thinkingFrom = null;
        let from = reply.content.length; // this step's own text
        const thought = (ms) => { reply.thinkingMs = thoughtBefore + ms; };
        const r = await request(conv, cred, signal, (task_id) => {
          if (!trial) payload.task_id = task_id;
          const it = gateway.chat({ ...payload, messages: [...messages] }, { credential: cred, signal });
          reply.requestId = it.requestId;
          return it;
        }, async (it, end) => {
          // The model's thinking is shown and kept beside the answer; it is never sent back as part of the conversation.
          await readFrames(it, end, (d) => {
            if (step && from === reply.content.length && from && !/\s$/.test(reply.content) && !/^\s/.test(d) && reply.pictures?.at(-1)?.at !== from) { d = `\n\n${d}`; from += 2; } // after a look or a search: a paragraph of its own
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
          }, () => {}, (calls) => {
            const last = calls.at(-1); // a file is written: the name stands before the content
            const name = makes && last?.name === FILE_TOOL && calls.length !== reply.writing?.n ? nameSoFar(last.arguments) : null;
            if (!name) return;
            reply.writing = { name, n: calls.length, from: now() };
            onPicture(reply);
          }).finally(() => { if (it.requestId) reply.requestId = it.requestId; delete reply.writing; });
        }, Boolean(trial));
        if (r.refused) return fail(reply, r.refused, step === 0);
        const { end, thrown } = r;
        if (thinkingFrom && !started) thought(now() - thinkingFrom);
        settle(conv, reply, end.settlement);
        if (paidMore(offering, end.settlement ?? {})) reply.paidMore = true;
        // Nothing was sent: G0 failed, or the request never got in.
        if (thrown && String(thrown.code || '').startsWith('g0_')) return fail(reply, thrown.code, step === 0);
        if (thrown && ['draining', 'busy', 'bad_envelope'].includes(thrown.code) && !end.data) return fail(reply, thrown.code, step === 0 && thrown.code !== 'bad_envelope');
        // Refused before any answer.
        if (end.error === 'picture_refused') for (const m of shown.length && !refusedOnce ? [user] : talk) if (m.shown) m.refused = true; // it does not say which one: these are not sent again
        if (end.error && end.data === 0) return fail(end.spare ? Object.assign(reply, { spare: end.spare }) : reply, end.error, false);
        const whole = isWhole(r, signal);
        const label = whole && !end.replayed ? answerLabel(end.settlement.proof, { open, grade: end.evidence?.body?.proof_grade }) : 'cut';
        if (!reply.label || WORST.indexOf(label) < WORST.indexOf(reply.label)) Object.assign(reply, { label, proof: end.settlement?.proof ?? null });
        if (!whole) reply.error = signal?.aborted ? 'stopped' : end.error || thrown?.code || 'cut';
        if (!trial && reply.error === 'stopped' && offering.charged_after_stop && !end.settlement) reply.chargedWhole = end.data ? 'begun' : 'unsure'; // R-O9
        const evidence = evidenceOf(end);
        if (evidence) {
          if (reply.evidence) (reply.earlierEvidence ??= []).push(reply.evidence);
          reply.evidence = evidence;
        }
        const atLength = whole && end.finish === 'length'; // its last call may be half: none is run
        if (atLength) reply.atLength = true;
        const { usage, charge } = end.settlement ?? {};
        look?.counted({ charge: end.settlement ? Number(charge) || 0 : null, tokensIn: usage?.tokens_in || null, tokensOut: usage?.tokens_out ?? null, bytes: look && !usage?.tokens_in ? turnsBytes(messages) + sightIn(offering, messages) : 0 });
        let calls = whole && !atLength && circling < IN_A_CIRCLE ? cleanCalls(end.calls, newId) : [];
        if (!(step < lastStep + filing)) calls = calls.filter((c) => makes && c.name === FILE_TOOL);
        if (look) calls = look.follow(calls); // at the limit for reading the answer ends here
        if (!calls.length) {
          if (makes) for (const c of end.calls) if (c?.name === FILE_TOOL) makeFile({ reply }, c.arguments, false); // the answer ends with it: it is paid for, and stays as far as it came
          if (look?.short) reply.limit = true;
          if (look && (look.short || atLength)) reply.read = look.steps; // goes along with the next message
          return reply;
        }
        const own = reply.content.slice(from);
        const { said, seen, news } = await runCalls(calls, { conv, cred, reply, images, ways, changes, brought: Boolean(user.files?.length || user.shown?.length), sources, sent, trial, trialNow, draws: mode === 'tool', seeks: search && seeks, opens: reads && opens, makes, pages, once, messages, offering, look, sheets, signal, onPicture, beforePicture, keepPicture }, own);
        circling = news ? 0 : circling + 1;
        if (makes && calls.some((c) => c.name === FILE_TOOL)) filing++;
        const lost = [...reply.pictures ?? [], ...reply.searches ?? [], ...reply.reads ?? []].find((p) => p.error === 'auth_failed');
        if (lost) return fail(reply, 'auth_failed', false);
        if (signal?.aborted) return Object.assign(reply, { error: 'stopped', label: 'cut' });
        messages.push(...stepMessages(own, calls, circling === IN_A_CIRCLE ? calls.map(() => CIRCLE_ENDS) : said));
        if (seen.length) {
          sheets.put(seen);
          conv.sight = offering.id;
        }
      }
    } finally {
      // If another draft is already being typed the failed pair stays in history.
      // Never send that declined question as context for the next free or paid request.
      if (trial && trialRefused(reply) && (!asked || wasRefused)) user.trialRefused = true;
      if (trial && reply.error === 'no_funds') reply.trial = true; // for its words: there is no balance that was too low
      if (reply.trial && await over(trialNow)) reply.over = true;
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

  return { send, sendPicture, busy: (id) => busy.has(id) };
}

/** open: of a model that is not private there is no proof to check, whatever the gateway says (R-O7). grade: the answer's own, from its evidence. */
function answerLabel(proof, { open = false, grade } = {}) {
  if (proof === 'none_partial') return 'cut';
  if (open) return 'open';
  return (proof === 'valid' || proof === 'channel_only') && grade !== 'open' ? 'verified' : 'unverified'; // R-O3
}
