// Answer frames (inside the sealed stream, see envelope.js). Every frame: { n, final, t, ... }.
//   t = 'data'        { d }  op-specific streaming payload. chat: { content?, reasoning?, tool_calls? } (OpenAI delta);
//                          an empty d (after the first): nothing new yet, the answer goes on. It counts in the answer hash.
//                          image: { image: { i, of, data } }, one part of the picture (pictures.js); all else as for chat
//                          transcribe: { text }, once: the whole text (dictation.js)
//                          captcha: { captcha: { value } }, once: the token or the text (captcha.js, v0.27)
//   t = 'result'      { d }  op result (catalog, account, task.*, login.*), always final
//   t = 'error'       { code, request_id?, spare?, retry_after_ms? }  a code of errors.js; never an upstream body (R-G10). spare (v0.27, R-P7): the provider
//                          refused before a word, another one of the same model would take it, at this price, which is above the max_price
//                          of the request: sent again with a max_price that allows it, it goes there. Never with an answer.
//                          retry_after_ms (v0.28, R-N18), with rate_limited: wait so long before the next request for this model
//   t = 'settlement'  R-B7 { request_id, charge, quota_after, balance_after, proof, usage }
//   t = 'evidence'    R-K2 { bundle: signed evidence (evidence.js), provider_evidence: b64 | null }
// Sequences (checked by createSequenceChecker below; the client uses it, the gateway's tests should too):
//   chat answered:                 data* settlement evidence(final)
//   chat cut after data (provider error or silence, our update, gateway fault; CUT_CODES): data+ error settlement evidence(final),
//     proof none_partial (a client disconnect is never seen by that client)
//   chat refused after admission (section 4: no funds, agent cap, no route, provider check or refusal, no first
//   token...): error settlement(final), codes in POST_ADMISSION_CODES  (R-B7: every admitted request settles)
//   refused before admission:      error(final), codes in PRE_ADMISSION_CODES (auth, G7 checks, in_progress...) or
//     internal
//   A settlement has proof null exactly when it is final (no answer, no evidence).
//   chat with a known request_id (R-G8), or op 'result': the record, no data: settlement evidence(final) for an
//     answer, error(non-final) settlement(final) for a refusal after admission (so the client learns the reason).
//     For op 'result' the frames name the recorded request: check them with request_id = payload.request_id.
//   other ops:                     result(final) | error(final)
//   ('draining', 'reverify', 'bad_envelope' are plain HTTP answers, never frames.)
// Settlement and evidence name the request's request_id and carry the same proof.
// Amounts are integer USD micro-units. proof ∈ PROOF. settlement.task: the agent task after this charge (R-A2,
// section 2.3 "spent as reported by the gateway"), present when the request named a task_id: on EVERY settlement
// of such a request (live, a replayed chat, and an op 'result' answer; v0.4, 2026-12-15), so the host can tell
// exactly whether the task total includes a charge. Absent on a request that named none.
import { T, check } from './schema.js';
import { Price } from './ops.js';
import { ERROR_CODES, ProtocolError } from './errors.js';

export const PROOF = Object.freeze(['valid', 'invalid', 'missing', 'none_partial', 'channel_only', 'none']);
/** v0.23 (R-O7): the proof values of an answer of grade `open`, whole or cut. `none`: this provider proves nothing; never said of any other. */
export const OPEN_PROOF = Object.freeze(['none', 'none_partial']);
export const USAGE_SOURCE = Object.freeze(['provider', 'estimated', 'reservation', 'provider_record', 'journal_bound']);

const SETTLEMENT_FIELDS = {
  request_id: T.hex(16),
  charge: T.int(0),
  quota_after: T.int(0),
  balance_after: T.int(0),
  proof: T.nullable(T.oneOf(...PROOF)),          // null: refused before any answer existed
  usage: T.obj({ tokens_in: T.int(0), tokens_out: T.int(0), source: T.nullable(T.oneOf(...USAGE_SOURCE)),
    tokens_cached: T.opt(T.int(1)), images: T.opt(T.int(1)), dictations: T.opt(T.int(1)), captchas: T.opt(T.int(1)), searches: T.opt(T.int(1)) }), // images (v0.21): pictures made, dictations (v0.22): recordings turned into text, tokens are then 0; v0.14: the part of tokens_in charged at the cached price; absent = none
  // v0.6: budget_cap null = a task with no limit (R-A2).
  task: T.opt(T.obj({ task_id: T.hex(16), budget_cap: T.nullable(T.int(1)), spent: T.int(0), held: T.int(0) })),
};
export const Settlement = T.obj(SETTLEMENT_FIELDS);
/**
 * Compatibility (rule 2) for frames, v0.14: a gateway sends an older client the settlement without usage.tokens_cached,
 * and no `finish_reason` data frame. A v0.14 client gets, after the last text or tool call of a complete answer, one
 * data frame { finish_reason } ('stop' | 'length' | 'tool_calls' | ..., the provider's word), when the provider gave one.
 */
export const FRAME_FIELDS_SINCE = Object.freeze({ 'settlement.usage.tokens_cached': 14, 'data.finish_reason': 14, 'settlement.usage.images': 21, 'settlement.usage.dictations': 22, 'settlement.usage.captchas': 27, 'settlement.usage.searches': 32, 'error.spare': 27, 'error.retry_after_ms': 28 });
/** The ops answered with data, settlement and evidence. */
export const ANSWER_OPS = Object.freeze(['chat', 'image', 'transcribe', 'captcha', 'search']);
export const FINISH_REASONS = Object.freeze(['stop', 'length', 'tool_calls', 'content_filter']);
export function settlementFor(s, proto) {
  const late = ['tokens_cached', 'images', 'dictations', 'captchas', 'searches'].filter((k) => s.usage?.[k] !== undefined && proto < FRAME_FIELDS_SINCE[`settlement.usage.${k}`]);
  if (late.length === 0) return s;
  const usage = Object.fromEntries(Object.entries(s.usage).filter(([k]) => !late.includes(k)));
  return { ...s, usage };
}

const base = { n: T.int(0, 0xffffffff), final: T.bool() };
const SHAPES = {
  data: T.obj({ ...base, t: T.lit('data'), d: T.obj({}, { open: true }) }),
  result: T.obj({ ...base, t: T.lit('result'), d: T.obj({}, { open: true }) }),
  error: T.obj({ ...base, t: T.lit('error'), code: T.oneOf(...Object.keys(ERROR_CODES).filter((c) => ERROR_CODES[c].where === 'gateway')), request_id: T.opt(T.hex(16)), spare: T.opt(Price), retry_after_ms: T.opt(T.int(1)) }),
  settlement: T.obj({ ...base, t: T.lit('settlement'), ...SETTLEMENT_FIELDS }),
  evidence: T.obj({ ...base, t: T.lit('evidence'), bundle: T.obj({ body: T.any(), sig: T.any() }), provider_evidence: T.nullable(T.b64()) }),
};
export function checkFrame(f) {
  const s = typeof f?.t === 'string' && Object.hasOwn(SHAPES, f.t) ? SHAPES[f.t] : null; // own keys only ('constructor'…)
  if (!s) return check(T.obj({ t: T.oneOf(...Object.keys(SHAPES)) }, { open: true }), f, 'frame');
  return check(s, f, `frame.${f.t}`);
}

/** The settlement fields of a settlement frame (without n, final, t). */
export const settlementOf = (f) => ({ request_id: f.request_id, charge: f.charge, quota_after: f.quota_after, balance_after: f.balance_after, proof: f.proof, usage: f.usage, ...(f.task ? { task: f.task } : {}) });

/**
 * Frame-sequence grammar for one request (see the header). push(frame) after each decoded frame, end() after the
 * final one. Throws ProtocolError('bad_frame') on any frame out of grammar, a request_id other than the request's,
 * or a proof that differs between settlement and evidence.
 */
/** Section 4: refusals after Admitted (settled, charge = what the provider billed, usually 0). */
export const POST_ADMISSION_CODES = Object.freeze(['no_funds', 'agent_cap', 'key_limit_reached', 'no_route', 'provider_check_failed', 'provider_refused', 'request_not_sent', 'too_long', 'audio_unreadable', 'nothing_heard', 'captcha_unsolvable', 'content_refused', 'no_picture', 'rate_limited', 'first_token_timeout', 'total_timeout', 'provider_error', 'gateway_update']);
/** Codes that may cut an answer after its first token (section 4: provider error, its silence, our update, too long; 'internal' = gateway fault). */
export const CUT_CODES = Object.freeze(['total_timeout', 'provider_error', 'provider_silent', 'gateway_update', 'internal']);
/**
 * Refusals before admission: nothing reserved, no settlement. 'internal' is in neither list: as a FINAL frame it is a
 * pre-admission fault; after admission the gateway must send it non-final and settle (R-B7).
 */
export const PRE_ADMISSION_CODES = Object.freeze(['auth_failed', 'suspended', 'envelope_expired', 'wrong_release', 'in_progress', 'bad_request', 'unknown_op', 'unknown_request', 'anchor_unavailable', 'unknown_task', 'task_closed', 'price_changed', 'consent_required', 'no_sight', 'picture_refused']);

/**
 * request_id: the request the frames name (for op 'result': payload.request_id). task_id: the task the request
 * named (chat: payload.task_id; op 'result': the task the caller made that request under, if it knows it); the
 * settlement must then report that task (R-A2). op 'result' without a known task_id: a settlement may report one.
 */
export function createSequenceChecker({ op, request_id, task_id }) {
  let state = 'start'; // start → data → error → settlement → evidence | done
  let settlement = null;
  let sawData = false;
  let cutAfterData = false;
  let refusedAfterAdmission = false;
  const bad = (why) => { throw new ProtocolError('bad_frame', `sequence: ${why}`); };
  return {
    push(f) {
      if (state === 'done') bad('frame after the end');
      const chat = ANSWER_OPS.includes(op) || op === 'result';
      switch (f.t) {
        case 'data':
          if (!ANSWER_OPS.includes(op) || !['start', 'data'].includes(state)) bad('data out of place');
          sawData = true; state = 'data'; break;
        case 'result':
          if (chat || state !== 'start' || !f.final) bad('result out of place');
          state = 'done'; break;
        case 'error':
          if (!['start', 'data'].includes(state)) bad('error out of place');
          if (f.request_id && f.request_id !== request_id) bad('error names another request_id');
          if (f.spare !== undefined && (f.final || sawData)) bad('spare is of a refusal after admission');
          if (f.final) {
            if (sawData) bad('an answer ends with settlement and evidence (R-B7, R-K2)');
            if (chat && POST_ADMISSION_CODES.includes(f.code)) bad(`${f.code} comes after admission: a settlement must follow (R-B7)`);
            state = 'done'; break;
          }
          if (!chat) bad('non-final error outside chat and result');
          if (sawData ? !CUT_CODES.includes(f.code) : !(POST_ADMISSION_CODES.includes(f.code) || f.code === 'internal')) bad(`${f.code} cannot ${sawData ? 'cut an answer' : 'follow admission'} (section 4)`);
          cutAfterData = sawData;
          refusedAfterAdmission = !sawData;
          state = 'error'; break;
        case 'settlement':
          if (!chat || !['start', 'data', 'error'].includes(state)) bad('settlement out of place');
          if (f.request_id !== request_id) bad('settlement names another request_id');
          // proof null ⇔ no answer ⇔ settlement is the final frame; a proof value ⇒ evidence follows (R-K2).
          if ((f.proof === null) !== !!f.final) bad('a settlement without proof is final; one with a proof is followed by evidence');
          if (refusedAfterAdmission && f.proof !== null) bad('a refusal has no proof (section 4: Refused is not Settled)');
          if (f.proof === null && !refusedAfterAdmission) bad('a settlement without proof follows the refusal\'s error frame');
          if (sawData && f.proof === null) bad('an answer ends with a proof value and evidence (R-K2)');
          if (cutAfterData !== (sawData && f.proof === 'none_partial')) bad('a cut answer (error after data) settles with none_partial, and only a cut answer does (section 4)');
          if (task_id ? f.task?.task_id !== task_id : op !== 'result' && f.task !== undefined) bad('settlement must report the agent task the request named, and no other (R-A2)');
          settlement = f; state = f.final ? 'done' : 'settlement'; break;
        case 'evidence':
          if (state !== 'settlement' || !f.final) bad('evidence out of place');
          if (f.bundle?.body?.request_id !== request_id) bad('evidence names another request_id');
          if (f.bundle?.body?.proof !== settlement.proof) bad('evidence and settlement disagree on proof');
          state = 'done'; break;
        default: bad(`unknown frame ${f.t}`);
      }
    },
    end() { if (state !== 'done') bad('no final frame'); },
    get settlement() { return settlement; },
  };
}
