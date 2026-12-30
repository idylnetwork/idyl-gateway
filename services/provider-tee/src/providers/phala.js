// Phala (grade relay): the request is encrypted (E2EE v2.1, X25519 inner layer for now: policy 2026-12-15) to a
// key of Phala's attested gateway enclave (inference.phala.com, Dstack-TEE/private-ai-gateway in a dstack CVM), which
// decrypts it and forwards it to a model worker CVM. G4 and the binding cover that gateway enclave only (R-P2); the
// worker is pinned per request through an attested session id but is not bound to IDYL's nonce (R-P6), and nothing
// here claims more. Ported from an earlier IDYL reference client without the PAP binary: PAP's
// gateway checks id-1..6 are reproduced (verifyEvidence, packages/idyl-provider-verify/src/phala.js) with
// @phala/aci-verifier's pure functions, the dcap verifier and our own code; every connection is hybrid post-quantum
// TLS (pq-transport.js).
//
// check(): one machine = one verified gateway keyset.
//   1. nonce (32 random bytes) → GET /v1/aci/attestation?nonce=<hex> over hybrid TLS (records the TLS group and SPKI);
//   2. Intel collateral for the quote from Phala's PCCS over hybrid TLS (phala-collateral.js); quote verified at the
//      check time by createDcapQuoteVerifier (TCB evaluated by G4 under the AcceptedList's policy); debug off;
//   3. binding (PAP id-2, id-3): keyset JCS → digest → statement for OUR nonce → report_data = the quote's;
//      keyset not expired; the keyset lists the SPKI of the connection the report came over (PAP id-6, TLS role);
//   4. RTMR3 replay; compose = sha256(app_compose) = measured compose-hash (PAP id-4); app id, KMS key provider,
//      OS registers (MRTD:RTMR0:RTMR1:RTMR2);
//   5. custody (PAP id-5): the receipt key and the E2EE v2.1 key chain to a dstack KMS root under the measured app id;
//   6. GPU, from the model worker's session (worker session, not bound per request): the session document hashes to
//      its id, its evidence to its digest; worker TDX quote, RTMR3, compose, report_data binding, GPU boot state, and
//      its NVIDIA evidence verified by NRAS v4 (src/nras.js) under the worker's own nonce;
//   7. facts → G4 (evaluateMachine, packages/idyl-provider-verify/src/g4.js): measurements phala-gateway-compose,
//      -os, -app, -kms against the AcceptedList.
// enclave_key = the gateway's workload_keyset_digest ("sha256:<hex>"): it names the attested keyset whose E2EE v2.1
// X25519 key every request is encrypted to (and whose TLS SPKI every connection is pinned to and whose receipt key
// signs every receipt).
//
// chat(): E2EE v2.1 streaming (Phala's E2EE spec,
// https://github.com/Dstack-TEE/private-ai-gateway/blob/main/spec/e2ee-v2.md, §2: a v2 service MUST support streaming
// chat completions; §10.6: a MAC per SSE event), one POST over a fresh hybrid TLS connection pinned to the attested
// SPKI, the model session pinned with provider.aci_session_ids. Proof (R-K1) = the per-event MAC (checked while streaming) + the signed ACI
// receipt fetched after [DONE], checked over the restored request bytes and the exact raw response bytes received.
import crypto from 'node:crypto';
import { receiptTranscriptFromDigests, createE2eeFetch, E2eeError, E2EE_V2_1_X25519 } from '@phala/aci-verifier';
import { pqGet, pqRequest, readBody, pqFetch, BEFORE_WRITE_CODES } from '../pq-transport.js';
import { CheckFailed, ProviderError } from '../errors.js';
import { attestGpus, fetchJwks } from '../nras.js';
import { readChatStream, reportedUsage, streamError, httpError, unreachableError, reportResponse } from '../openai-stream.js';
import { createRecordGate, drainAfterDone, splitAtDone } from '../sse.js';
import { PROOF, PROOF_FETCH, TRANSPORT } from '../constants.js';
import { isShown, sightMessages } from '../sight.js';
import { fetchCollateral } from './phala-collateral.js';
import { createOsImageVerifier, OsImageError } from './dstack-os.js';
import { loadQvl } from '../../../../packages/idyl-provider-verify/src/dcap-qvl.js';
import { sha256hex } from '../../../../packages/idyl-provider-verify/src/phala-dstack.js';
import { PHALA_URL, HOST, SESSION_MIN_LEFT_S, CHAT_MIN_LEFT_S, WORKER_SCOPE, collateralToData, verifyEvidence, workerEvidenceOf, parseJson } from '../../../../packages/idyl-provider-verify/src/phala.js';

export { PHALA_URL, WORKER_SCOPE, collateralToData, collateralFromData, workerEvidenceOf, verifyEvidence, recheck } from '../../../../packages/idyl-provider-verify/src/phala.js';

/** Receipt lines that must all pass (reference RECEIPT_IDS): signature, keyset, request and response hashes, upstream. */
export const RECEIPT_IDS = Object.freeze(['receipt-1', 'receipt-2', 'receipt-3', 'receipt-4', 'upstream-1', 'upstream-2']);
const MAX_SESSIONS_TRIED = 3;
const NOTHING_BILLED = Object.freeze({ input_tokens: 0, output_tokens: 0 });
const hex = (b) => Buffer.from(b).toString('hex');

// ---- request shaping (reference normalize): E2EE v2.1 encrypts message text only ---------------------------------
const NUMERIC = ['temperature', 'top_p', 'seed', 'presence_penalty', 'frequency_penalty'];
const PASSED_BY_GATEWAY = new Set(['model', 'stream', 'stream_options']); // set here, whatever B sent
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'max', 'xhigh'];

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.every((p) => p && p.type === 'text' && typeof p.text === 'string')) return content.map((p) => p.text).join('');
  return null;
}

/** The name sent for an earlier call whose tool name cannot be sent: such a name is always one the model made up. */
export const UNKNOWN_TOOL = 'unknown_tool';

/** The clear request (before E2EE), or null when it must be refused: `body` of clearRequest. */
export const normalizeRequest = (req, upstream, sessionId) => clearRequest(req, upstream, sessionId).body ?? null;

/**
 * { body }: the clear request (before E2EE), or { why }: it must be refused, by which rule (OWN_REFUSALS.request). Nothing is dropped
 * silently (the receipt covers what was sent). One thing is replaced: the name of an earlier call that is no possible tool name
 * (below). E2EE v2.1 (Phala's E2EE spec §10.5) encrypts message content, reasoning and tool-call arguments (in
 * the request history and in the answer); tool definitions, tool names and tool_choice stay readable inside the
 * hybrid TLS channel pinned to the attested gateway enclave (§10.8: covered by the body digest), the same enclave the
 * E2EE layer ends in. Other readable fields (stop, response_format, names...) are refused.
 * A message with pictures keeps its list of parts, in order, on a `route` that sees: the list is encrypted as one value (§10.5).
 */
export function clearRequest(req, upstream, sessionId, route = null) {
  const no = (why) => ({ why });
  if (!req || typeof req !== 'object') return no('messages');
  for (const [k, v] of Object.entries(req)) {
    if (v === undefined || PASSED_BY_GATEWAY.has(k)) continue;
    if (!['messages', 'max_tokens', 'reasoning_effort', 'tools', 'tool_choice', 'parallel_tool_calls', ...NUMERIC].includes(k)) return no('field'); // stop, response_format, functions, ...
  }
  if (!Number.isSafeInteger(req.max_tokens) || req.max_tokens <= 0) return no('max_tokens');
  if (!Array.isArray(req.messages) || req.messages.length === 0) return no('messages');
  const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
  const only = (o, keys) => isObj(o) && Object.keys(o).every((k) => keys.includes(k));
  const NAME = /^[A-Za-z0-9_-]{1,64}$/; // tool names travel readable: bounded
  let tools;
  if (req.tools !== undefined && !(Array.isArray(req.tools) && req.tools.length === 0)) { // an empty list: no tools
    if (!Array.isArray(req.tools) || req.tools.length > 128) return no('tools');
    tools = [];
    for (const t of req.tools) {
      if (!only(t, ['type', 'function']) || t.type !== 'function' || !only(t.function, ['name', 'description', 'parameters', 'strict'])) return no('tools');
      const f = t.function;
      if (typeof f.name !== 'string' || !NAME.test(f.name) || (f.description !== undefined && typeof f.description !== 'string')) return no('tools');
      if (f.parameters !== undefined && !isObj(f.parameters)) return no('tools');
      if (f.strict !== undefined && typeof f.strict !== 'boolean') return no('tools');
      tools.push({ type: 'function', function: f });
    }
  }
  if (req.tool_choice !== undefined) {
    const c = req.tool_choice;
    const named = only(c, ['type', 'function']) && c.type === 'function' && only(c.function, ['name']) && typeof c.function.name === 'string';
    if (!tools || !(['auto', 'none', 'required'].includes(c) || (named && tools.some((t) => t.function.name === c.function.name)))) return no('tool_choice');
  }
  if (req.parallel_tool_calls !== undefined && (typeof req.parallel_tool_calls !== 'boolean' || !tools)) return no('parallel_tool_calls');
  const messages = [];
  const open = new Set(); // calls of the last assistant message not yet answered: each answered once, right after it
  const ID = /^[A-Za-z0-9_.:-]{1,64}$/; // call ids travel readable (E2EE v2.1 seals arguments, not ids): bounded
  let given;
  try {
    given = sightMessages(req, route); // the same list when there are no pictures
  } catch {
    return no('content');
  }
  for (const [i, m] of given.entries()) {
    if (!isObj(m)) return no('messages');
    if (m.function_call !== undefined) return no('message_field');
    if (Object.keys(m).some((k) => !['role', 'content', 'reasoning', 'reasoning_content', 'tool_calls', 'tool_call_id'].includes(k))) return no('message_field');
    const role = m.role === 'developer' ? 'system' : m.role;
    if (!['system', 'user', 'assistant', 'tool'].includes(role) || (role === 'system' && i !== 0)) return no('role');
    if (role !== 'tool' && open.size > 0) return no('call_unanswered'); // a call left unanswered
    const content = isShown(m.content) ? m.content : textOf(m.content ?? '');
    if (content === null) return no('content');
    const out = { role, content };
    for (const k of ['reasoning_content', 'reasoning']) {
      if (m[k] == null) continue;
      if (typeof m[k] !== 'string') return no('reasoning');
      out[k] = m[k];
    }
    if (m.tool_calls !== undefined) {
      // The history may hold calls of tools that are not offered any more (turned off, another access level, a name the model
      // made up), and ids used again in a later step: other providers take them, so a conversation must not end here.
      if (role !== 'assistant' || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0) return no('tool_call');
      out.tool_calls = [];
      for (const c of m.tool_calls) {
        if (!only(c, ['id', 'type', 'function', 'index']) || c.type !== 'function' || typeof c.id !== 'string' || !ID.test(c.id) || open.has(c.id)) return no('tool_call');
        if (c.index !== undefined && !(Number.isSafeInteger(c.index) && c.index >= 0)) return no('tool_call');
        if (!only(c.function, ['name', 'arguments']) || typeof c.function.name !== 'string' || typeof c.function.arguments !== 'string') return no('tool_call');
        open.add(c.id);
        // Some models garble a tool's name ("functions.read_file"); the app answered that call with an error and keeps it. Names travel
        // readable and bounded, so such a one is not sent; a fixed word in its place keeps the conversation going.
        const name = NAME.test(c.function.name) ? c.function.name : UNKNOWN_TOOL;
        out.tool_calls.push({ id: c.id, type: 'function', function: { name, arguments: c.function.arguments } }); // streaming `index` dropped
      }
    }
    if (role === 'tool') {
      if (typeof m.tool_call_id !== 'string' || !open.has(m.tool_call_id)) return no('result_unmatched'); // answers an open call of the previous assistant, once
      open.delete(m.tool_call_id);
      out.tool_call_id = m.tool_call_id;
    } else if (m.tool_call_id !== undefined) return no('message_field');
    if (typeof content === 'string' && !content.trim() && (role === 'user' || role === 'system')) return no('empty_message');
    messages.push(out);
  }
  if (open.size > 0) return no('call_unanswered');
  if (messages.at(-1).role === 'system' || messages.at(-1).role === 'assistant') return no('last_message');
  const body = { model: upstream, messages, stream: true, stream_options: { include_usage: true }, max_tokens: req.max_tokens };
  if (tools) body.tools = tools;
  if (req.tool_choice !== undefined) body.tool_choice = req.tool_choice;
  if (req.parallel_tool_calls !== undefined) body.parallel_tool_calls = req.parallel_tool_calls;
  for (const k of NUMERIC) {
    if (req[k] === undefined) continue;
    if (typeof req[k] !== 'number' || !Number.isFinite(req[k])) return no('param');
    body[k] = req[k];
  }
  if (req.reasoning_effort !== undefined) {
    if (!EFFORTS.includes(req.reasoning_effort)) return no('effort');
    body.reasoning_effort = req.reasoning_effort;
  }
  body.provider = { aci_session_ids: [sessionId], aci_verified: true };
  return { body };
}

/**
 * The R-K1 proof of one answer from its receipt: 'valid' when the receipt verifies under the attested keyset and
 * every line of RECEIPT_IDS passes over the given digests (request = restored clear body, response = raw wire
 * bytes) with the pinned session, served inside its window; else 'invalid'.
 */
export async function receiptProof(receipt, handle, digests) {
  try {
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return { proof: PROOF.INVALID };
    const t = await receiptTranscriptFromDigests(receipt, handle.keyset, handle.keyset_digest, digests, {
      session: handle.session,
      pinnedSessions: [handle.session_id],
      requiresVerified: true,
      serving: 'aggregator',
    });
    const lines = RECEIPT_IDS.map((id) => t.lines.find((l) => l.id === id)?.status);
    const inWindow = Number.isSafeInteger(receipt.served_at) && receipt.served_at >= handle.session.established_at && receipt.served_at < handle.session.expires_at;
    const valid = t.verdict.verified === true && lines.every((s) => s === 'pass') && inWindow;
    return { proof: valid ? PROOF.VALID : PROOF.INVALID, signer: receipt.workload_keyset_digest, failed: RECEIPT_IDS.filter((_, i) => lines[i] !== 'pass') };
  } catch {
    return { proof: PROOF.INVALID };
  }
}

/** A transcript object in the shape createE2eeFetch reads, for a keyset IDYL verified itself (verifyEvidence). */
function verifiedTranscript(keyset) {
  const pass = (id) => ({ id, status: 'pass' });
  return { verdict: { verified: true, line: 'verified by IDYL (G4)' }, lines: [pass('id-1'), pass('id-2'), pass('id-3'), pass('id-4'), pass('id-5'), pass('id-6')], channel: { e2ee: E2EE_V2_1_X25519 }, verification: { keyset } };
}

// What must be left of the session for a request before connecting: CHAT_MIN_LEFT_S. Once connected, directly before the first byte:
// WRITE_MIN_MS, and a second more per MB of it; and all of it has to be gone SENT_BEFORE_END_MS before the end: a request that is
// not is cut, so the provider never has the whole of it.
const WRITE_MIN_MS = 11_000;
const SENT_BEFORE_END_MS = 6_000;
const uploadMs = (bytes) => Math.min(8, Math.floor(bytes / 1_000_000)) * 1000;
/** The session is over, or too close to its end, for this request. nothing_sent: not one byte of it left (api.js may take the next session). */
const sessionEnded = (nothingSent) => Object.assign(new ProviderError('rejected', NOTHING_BILLED, nothingSent ? 'session_ended' : 'session_ended_cut'), { session_ended: true, nothing_sent: nothingSent });

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

export function createModule({ get = pqGet, request = pqRequest, fetch = pqFetch, nras = attestGpus, jwks = () => fetchJwks({ fetch }), collateral = (quote) => fetchCollateral(quote, { get }), random = crypto.randomBytes, qvl = null, sleep = sleepMs, proofFetch = PROOF_FETCH, osImage = createOsImageVerifier({ get }) } = {}) {
  /** The reference client's osImage check: the measured dstack OS image is a released, non-development image. */
  async function osVerdict(hash, term, who) {
    try {
      return await osImage(hash);
    } catch (e) {
      throw new CheckFailed(term, `${who}_os_image:${e instanceof OsImageError ? e.reason : 'error'}`);
    }
  }

  async function fetchSession(upstream, nowS) {
    let rows;
    try {
      const { bytes } = await get(`${PHALA_URL}/v1/aci/sessions?model=${encodeURIComponent(upstream)}`);
      rows = JSON.parse(bytes.toString('utf8'))?.sessions;
    } catch {
      throw new CheckFailed('fetch', 'sessions_unavailable');
    }
    // Only Phala's own model CVMs, never a third-party upstream listed for the same model (reference).
    const own = (Array.isArray(rows) ? rows : [])
      .filter((x) => x?.claims?.extra?.trust_boundary === 'phala-dstack-cvm' && x.claims.extra.evidence_scope === 'model_instance' && /^[0-9a-f]{64}$/.test(x.session_id ?? '') && x.established_at <= nowS + 60 && nowS + SESSION_MIN_LEFT_S < x.expires_at)
      .sort((a, b) => b.expires_at - a.expires_at)
      .slice(0, MAX_SESSIONS_TRIED);
    if (own.length === 0) throw new CheckFailed('gpu', 'no_live_session');
    return own;
  }

  return {
    name: 'phala',
    marksSend: true, // chat calls onSend() directly before the first byte of the one POST
    async check(route, ctx) {
      const nonce = random(32);
      const at = ctx.now();
      let fetched;
      try {
        fetched = await get(`${PHALA_URL}/v1/aci/attestation?nonce=${hex(nonce)}`);
      } catch {
        throw new CheckFailed('fetch', 'attestation_unavailable');
      }
      const facts = { machine: HOST, tls: { group: fetched.tls.group } };
      try {
        const report = parseJson(fetched.bytes, 'fetch', 'attestation_not_json');
        const rows = await fetchSession(route.upstream_model, Math.floor(at / 1000));
        let last = null;
        for (const row of rows) {
          try {
            let sessionBytes;
            try {
              sessionBytes = (await get(`${PHALA_URL}/v1/aci/sessions/${row.session_id}`)).bytes;
            } catch {
              throw new CheckFailed('fetch', 'session_unavailable');
            }
            const { w, payload } = workerEvidenceOf(parseJson(sessionBytes, 'gpu', 'session_not_json'));
            const [gColl, wColl] = await Promise.all([collateral(Buffer.from(String(report?.attestation?.evidence?.quote ?? ''), 'hex')), collateral(Buffer.from(String(w.quote ?? ''), 'hex'))]);
            const g = await nras({ nonce: w.request_nonce, arch: payload.arch, evidenceList: payload.evidence_list.map((x) => ({ evidence: x?.evidence, certificate: x?.certificate })), fetch, now: ctx.now });
            const data = {
              grade: 'relay',
              gateway: { url: PHALA_URL, nonce: hex(nonce), attestation: fetched.bytes.toString('utf8'), tls: { group: fetched.tls.group, spki_sha256: fetched.tls.spki_sha256 }, collateral: collateralToData(gColl) },
              worker: { scope: WORKER_SCOPE, session_id: row.session_id, session: Buffer.from(sessionBytes).toString('utf8'), nras: g.tokens, ...(g.keys ? { nras_keys: g.keys } : {}), ...(g.crl ? { nras_crl: g.crl } : {}), collateral: collateralToData(wColl) },
            };
            const v = await verifyEvidence(data, { now: at, tcbPolicy: ctx.tcbPolicy, jwks: await jwks(), qvl: qvl ?? loadQvl() });
            // After verifyEvidence: both hashes come from event logs replayed to their quotes' RTMR3. A worker's image
            // fails as 'gpu' (another session may pass), the gateway's as 'measurement' (no session changes it).
            await osVerdict(v.detail.gateway_os_image_hash, 'measurement', 'gateway');
            await osVerdict(v.detail.worker_os_image_hash, 'gpu', 'worker');
            Object.assign(facts, v.facts, { nonce: { ...v.facts.nonce, at } });
            v.handle.upstream = route.upstream_model;
            return { machines: [{ facts, handle: v.handle, data }] };
          } catch (e) {
            last = e;
            if (!(e instanceof CheckFailed) || e.term !== 'gpu') break; // a gateway failure does not depend on the session
          }
        }
        throw last;
      } catch (e) {
        if (e instanceof CheckFailed && e.term === 'fetch' && e.reason === 'sessions_unavailable') throw e;
        return { machines: [{ error: e instanceof CheckFailed ? e : new CheckFailed('internal', 'verify_error'), facts }] };
      }
    },

    chat(handle, req, signal, { key, route, now = Date.now, onResponse, onSend, cacheSalt } = {}) {
      return (async function* () {
        const { body: clear, why } = clearRequest(req, handle.upstream, handle.session_id, route);
        if (!clear) throw new ProviderError('rejected', NOTHING_BILLED, why); // refused before any network or key use
        if (cacheSalt) clear.cache_salt = cacheSalt; // cache-salt.js: covered by the receipt's request digest like the rest
        const clearText = JSON.stringify(clear);
        const leftMs = () => Math.min(handle.session_expires_at, handle.keyset.not_after) * 1000 - now();
        if (leftMs() <= CHAT_MIN_LEFT_S * 1000) throw sessionEnded(true);
        const requestDigest = `sha256:${sha256hex(clearText)}`;
        const url = `${handle.url}/v1/chat/completions`;
        const wire = { posts: 0, status: null, headers: {}, hash: crypto.createHash('sha256'), complete: false, notE2ee: false, transportError: null };
        const inner = async (u, init) => {
          if (wire.posts++ > 0 || String(u) !== url || init?.method !== 'POST') throw new ProviderError('error', NOTHING_BILLED); // R-P1: one POST
          const headers = {};
          for (const [k, v] of new Headers(init.headers)) headers[k] = v;
          const body = Buffer.from(String(init.body));
          const writeMs = () => {
            if (leftMs() <= WRITE_MIN_MS + uploadMs(body.length)) return 0;
            try {
              onSend?.(); // the gateway's durable "forwarded" mark (R-B4 a): before the first byte, and only when it will leave
              wire.marked = true;
            } catch {
              wire.unsendable = true;
              return 0;
            }
            return leftMs() - SENT_BEFORE_END_MS;
          };
          const r = await request(url, { method: 'POST', headers, body, signal, pinSpki: handle.spki, writeMs, idleTimeoutMs: TRANSPORT.ANSWER_IDLE_TIMEOUT_MS });
          wire.status = r.status;
          wire.headers = r.headers ?? {};
          reportResponse(onResponse, { status: r.status, headers: wire.headers }); // R-P7: the API reads rate-limit headers per key
          const out = new Headers();
          for (const [k, v] of Object.entries(wire.headers)) if (typeof v === 'string') out.set(k, v);
          if (r.status !== 200) {
            wire.said = await readBody(r.body, 1 << 20).catch(() => null); // never logged (R-G10)
            return new Response(null, { status: r.status, headers: out });
          }
          if (wire.headers['x-e2ee-applied'] !== 'true' || wire.headers['x-e2ee-version'] !== '2.1') {
            wire.notE2ee = true;
            r.body.destroy?.();
            return new Response(null, { status: 502, headers: out });
          }
          // Raw wire bytes → sha256 (R-K1: the receipt's response hash is over exactly these) → E2EE layer. Pull-based,
          // so a cancel (abort, early end) destroys the socket and nothing is read after it.
          const src = r.body[Symbol.asyncIterator]();
          // The layer gets the bytes through a record gate (src/sse.js): it never sees a partial record, so a cut
          // ends its input cleanly and any error it raises concerns complete records (R-K1: a mismatch, not a cut).
          const gate = createRecordGate('lf');
          const raw = new ReadableStream({
            // no read-ahead: a transport error is only seen after the records before it were judged
            async pull(ctrl) {
              try {
                for (;;) {
                  const { value, done } = await src.next();
                  if (done) {
                    const last = gate.end();
                    if (last) ctrl.enqueue(new Uint8Array(last));
                    wire.complete = true;
                    ctrl.close();
                    return;
                  }
                  wire.hash.update(value);
                  const out = gate.push(value);
                  if (out) {
                    // The answer ends at [DONE] (the layer's own record rules): only the bytes up to it reach the
                    // layer. The rest of the response (this read or later ones) is read for the receipt hash only,
                    // bounded: a provider holding the connection open is not waited for (then the answer is a cut).
                    const cutAt = splitAtDone(out, 'lf', gate.released === out.length);
                    ctrl.enqueue(new Uint8Array(cutAt ? cutAt.head : out));
                    if (cutAt) {
                      ctrl.close();
                      wire.drain = drainAfterDone(src, (x) => wire.hash.update(x), { already: cutAt.tail.length + gate.pending() }).then((d) => {
                        wire.complete = d.complete;
                        r.body.destroy?.();
                      });
                    }
                    return;
                  }
                }
              } catch (e) {
                wire.transportError = e;
                ctrl.error(e);
              }
            },
            async cancel() {
              r.body.destroy?.();
              await src.return?.().catch(() => {});
            },
          }, { highWaterMark: 0 });
          return new Response(raw, { status: 200, headers: out });
        };
        let res;
        try {
          const e2eeFetch = createE2eeFetch({ transcript: verifiedTranscript(handle.keyset), fetch: inner });
          res = await e2eeFetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${key}` }, body: clearText });
        } catch (e) {
          if (signal?.aborted) {
            yield { type: 'final', proof: PROOF.NONE_PARTIAL, provider_request_id: null };
            return;
          }
          if (e instanceof ProviderError) throw e;
          if (e instanceof E2eeError && wire.posts > 0) {
            // The response was refused by the E2EE layer before any text: the gateway answered outside v2.1.
            yield { type: 'final', proof: PROOF.INVALID, provider_request_id: null };
            return;
          }
          if (e?.code === 'write_refused' || e?.code === 'write_late') {
            if (wire.unsendable) throw new ProviderError('rejected', NOTHING_BILLED, 'not_marked');
            throw sessionEnded(e.code === 'write_refused' && !wire.marked);
          }
          if (e?.code === 'tls_pin') {
            const err = new ProviderError('rejected', NOTHING_BILLED, 'tls_pin');
            err.binding = true; // G4 binding failed at request time: api drops the route's entries
            throw err;
          }
          // A failure before the body was written: provider unreachable, nothing billed (R-B0). A local E2EE refusal (no
          // POST attempted, e.g. a body the SDK will not encrypt): refused, nothing billed, not a provider failure.
          // Any later failure may come after the body was sent: usage unknown.
          if (BEFORE_WRITE_CODES.has(e?.code)) throw unreachableError();
          if (wire.posts === 0) throw new ProviderError('rejected', NOTHING_BILLED, 'encrypt');
          throw new ProviderError('error');
        }
        const receiptId = typeof wire.headers['x-receipt-id'] === 'string' ? wire.headers['x-receipt-id'] : null;
        if (wire.notE2ee) {
          yield { type: 'final', proof: PROOF.INVALID, provider_request_id: receiptId };
          return;
        }
        // 4xx (incl. 429): refused before inference, nothing billed. 5xx: the provider may have started, usage unknown.
        if (res.status !== 200) throw httpError(res.status, wire.said);

        let macError = null;
        const reader = res.body.getReader();
        const src = (async function* () {
          let finished = false;
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              yield Buffer.from(value);
            }
            finished = true;
          } catch (e) {
            finished = true;
            // Any layer failure on complete records (MAC, decryption, parse) is a mismatch; a failed connection is not.
            let fromTransport = false;
            for (let x = e, i = 0; x && i < 8; x = x.cause, i++) if (x === wire.transportError) fromTransport = true;
            if (!fromTransport) macError = e;
            throw e;
          } finally {
            if (!finished) await reader.cancel().catch(() => {}); // abort or early end: release the connection
          }
        })();
        const it = readChatStream(src, { signal });
        let r;
        try {
          for (;;) {
            r = await it.next();
            if (r.done) break;
            yield r.value;
          }
        } catch (e) {
          if (macError && !signal?.aborted) {
            // R-K1: a response object failed its MAC (or did not decrypt): the answer does not match its proof.
            yield { type: 'final', usage: e?.usage, ...(e?.usage_peak ? { usage_peak: e.usage_peak, usage_stale: true } : {}), proof: PROOF.INVALID, provider_request_id: receiptId };
            return;
          }
          if (signal?.aborted) {
            yield { type: 'final', usage: e?.usage, ...(e?.usage_peak ? { usage_peak: e.usage_peak, usage_stale: true } : {}), proof: PROOF.NONE_PARTIAL, provider_request_id: receiptId };
            return;
          }
          throw e;
        }
        const { done, state } = r.value;
        if (signal?.aborted) {
          yield { type: 'final', ...reportedUsage(state), provider_request_id: receiptId, proof: PROOF.NONE_PARTIAL };
          return;
        }
        if (wire.drain) await wire.drain;
        if (!done || !wire.complete) throw streamError(state);
        const responseHex = wire.hash.digest('hex');
        const hashes = { request_sha256: requestDigest.slice(7), response_sha256: responseHex };
        if (state.model !== handle.upstream) {
          yield { type: 'final', ...reportedUsage(state), provider_request_id: receiptId, proof: PROOF.INVALID, hashes }; // reference: response model = route model
          return;
        }
        // Receipt: published before the stream's terminal bytes (ACI §7.1); bounded retries (R-K1 `missing`).
        let receipt = null;
        let malformed = false;
        if (receiptId) {
          const start = now();
          let delay = proofFetch.FIRST_DELAY_MS;
          for (let i = 0; i < proofFetch.ATTEMPTS && !signal?.aborted; i++) {
            try {
              const { bytes } = await get(`${handle.url}/v1/aci/receipts/${encodeURIComponent(receiptId)}`, { pinSpki: handle.spki, headers: { authorization: `Bearer ${key}`, accept: 'application/json' } });
              try {
                receipt = JSON.parse(bytes.toString('utf8'));
              } catch {
                malformed = true;
              }
              break;
            } catch {
              /* not yet published or unreachable: retry */
            }
            if (i + 1 >= proofFetch.ATTEMPTS || now() - start + delay > proofFetch.MAX_TOTAL_MS) break;
            await sleep(delay);
            delay *= 2;
          }
        }
        if (!receipt && !malformed) {
          yield { type: 'final', ...reportedUsage(state), provider_request_id: receiptId, finish_reason: state.finish, proof: PROOF.MISSING, hashes };
          return;
        }
        const p = malformed ? { proof: PROOF.INVALID } : await receiptProof(receipt, handle, { request: requestDigest, response: `sha256:${responseHex}` });
        yield { type: 'final', ...reportedUsage(state), provider_request_id: receiptId, finish_reason: state.finish, proof: p.proof, ...(p.signer ? { signer: p.signer } : {}), hashes };
      })();
    },
  };
}
