// The IDYL client (Node main process). Section 4 GatewayCheck → Sealed, seen from the client.
//   verifyGateway()  E1: GET release list + attestation (random nonce) over checked TLS, run G0 (g0.js), keep the
//                    highest list version, the current verified-gateway record and every record by boot_id (R-G1,
//                    section 2.3). One verification in flight per client; the highest version is re-read right
//                    before writing and a lower list is refused; a failed check never wipes another's record.
//   call(op, payload, { signal, credential, requestId, resend })  E2: async iterator (carrying .requestId) of every decoded
//                    and checked protocol frame in order, exactly as frames.js defines them; gateway error frames are
//                    yielded; client-side failures throw ProtocolError(code).
//                    resend: true (with the requestId sent before) marks a resend (R-G8): only then may a chat with no
//                    data frames be checked as a recorded answer and yielded as settlement + evidence marked
//                    `replayed: true` (no answer text). Without it every chat gets the full check.
//     (a) G0 re-runs when there is no record, it is older than LIMITS.RECORD_MAX_AGE_MS, its list expired, or its
//         list version is below the highest seen; when G0 fails nothing is sent (section 4: GatewayCheck → Refused).
//     (b) every connection's TLS is checked (hybrid group, SPKI pin): by the transport (expectTls) and by the
//         client's own onTls hook after the handshake; the transport gets the sealed body only as onTls's return
//         value, so it cannot send it before the check passed; checked again on the response (R-G4, I8).
//     (c) the request { v, cred, request_id, issued_at, release_hash, op, payload } is sealed to the record's HPKE
//         key and POSTed to /v1/sealed (R-G8).
//     (d) plain 421 reverify → re-verify (three times at most) and resend the SAME request_id (the envelope was never opened, R-G2,
//         R-G8) while still inside LIMITS.REPLAY_WINDOW_MS (else envelope_expired: a new id is the caller's choice);
//         400 → bad_envelope; 503 → draining.
//     (e) frames are read with createFrameReader and checked with createSequenceChecker (bad_frame).
//     (f) before the evidence frame is yielded its bundle is verified (I17) → bad_evidence. op 'chat': against the
//         record the request was sealed to, request_id, boot_id, request_hash and answer_hash (always). op
//         'result': against the stored record of the boot the bundle names (unknown boot → bad_evidence). op 'chat'
//         with no data whose full check fails, sent with resend: true (R-G8 replay of a known
//         request_id): checked like 'result', and equal to the stored bundle if this client holds one; the
//         settlement and evidence frames are then annotated `replayed: true` (no answer text, the charge is the
//         first request's; the first answer's entry is kept). With a fresh id a failing check is bad_evidence. The entry
//         is stored with its gateway record (R-K2).
//     (g) no final frame, a gap or a broken stream → the data already yielded stays yielded, then ProtocolError('cut')
//         (R-G8): the caller marks the answer cut.
//     (h) signal aborts the HTTP request.
//   result(requestId)  op 'result' (R-G8 recorded outcome).
//   recheckEvidence(entry)  R-K2 client re-check of a stored entry: signature and request_id under the entry's own
//                    gateway record (evidence keys are per boot), provider evidence via createProviderVerifiers
//                    (injected factory; NVIDIA's NRAS keys from option jwks: JWK objects, or a function
//                    ({ signal, refresh }) → JWK objects the app supplies; refresh: true asks for a fresh fetch),
//                    or injected providerVerifiers / providerVerify;
//                    no verifier → not ok ('unchecked'). Provider evidence too large for one frame (v0.2): fetched with
//                    op 'evidence.get' (fetchProviderEvidence), joined, bound to the signed provider_attestation_hash,
//                    kept in the stored entry; call it soon after the answer (the gateway keeps it for a while only).
//                    Could not fetch → 'unchecked' ('provider_unfetched'); parts not joining to the hash → 'invalid'.
//                    v0.4: also returns result 'valid' | 'invalid' | 'not_rechecked' and a reason. Needs the signed
//                    AcceptedList the evidence names, valid at its checked_at (got first: GET /v1/accepted-list, or
//                    ?version=N; options fetchList (default true) and fetch (sealed evidence.get) are independent).
//                    A verifier that could not judge (no NVIDIA keys, key set lacking the token's kid, no list,
//                    crashed) → not_rechecked, never invalid. A genuine list of that version that was not valid at
//                    checked_at → not_rechecked with reason accepted_list_expired_at_check and warning: true (show it
//                    prominently; recorded per request_id in store key RECHECK_WARNINGS for the operator report).
// Errors carry codes only, never request or answer content. A g0_* error of call() with `sent: true` came after the sealed
// body was handed to the transport (no answer, or an answer that failed its check): the request may have been carried out.
// Without it nothing of this request left the device, or the gateway said it did not open it (421).
import crypto from 'node:crypto';
import {
  ProtocolError, LIMITS, PROTOCOL_MINOR, HTTP, HYBRID_TLS_GROUPS, OPS, ANSWER_OPS, checkResult, sealRequest, createFrameReader,
  verifyEvidence, answerHasher, requestHash, newRequestId, settlementOf, createSequenceChecker, canonicalBytes,
  createEvidenceAssembler, LIMITS as P_LIMITS, verifyList, routeProjectOf, T, check, keyIdOf, parsePublicKey, canonical,
} from './protocol.js';

// A stored gateway record (verifyGatewayEvidence's output) is used only if its shape is intact: a damaged or edited
// record is treated as none, so G0 runs again (never a crash, never a half-read key).
const GatewayRecord = T.obj({ release_hash: T.hex(32), hpke_pub: T.b64(), tls_spki: T.hex(32), sig_pub: T.any(), boot_id: T.hex(16), key_id: T.hex(16), verified_at: T.int(0), list_version: T.int(1), list_expires_at: T.int(0),
  tcb_grace_until: T.opt(T.int(0)), // R-G6: the gateway was accepted inside the TCB grace (the app shows a warning)
  // Per-boot copies also keep the G0 material (release list, attestation with quote and collateral, nonce, TLS facts),
  // so a later check of that boot's evidence re-proves the boot's keys instead of trusting the stored copy (L3).
  g0: T.opt(T.obj({ list: T.any(), attestation: T.any(), nonce: T.hex(32), tls: T.any() })) });
function intactRecord(r) {
  try { check(GatewayRecord, r, 'record'); parsePublicKey(r.sig_pub); return keyIdOf(Buffer.from(r.hpke_pub, 'base64')) === r.key_id ? r : null; } catch { return null; }
}
import { verifyGatewayEvidence, checkTls, recordFresh } from './g0.js';
import { KEYS } from './store.js';
import { createNodeTransport } from './transport.js';

/** Verifier reasons that mean "could not judge" (configuration or availability), reported as not_rechecked. */
// Codes of packages/idyl-provider-verify (src/recheck.js) for "not configured / not available": jwks_missing (no
// NVIDIA keys), accepted_list_missing, accepted_list_args (fewer keys than the threshold), no_release_key; and
// jwt_key (src/nras.js: the NVIDIA keys the APP supplied have no usable key with the token's kid — NVIDIA rotates
// them within days, so a stale or older key set, not a false token; jwt_kid_unknown if it is split). Matched with
// or without the "<term>:" prefix (e.g. gpu:jwt_key).
const NOT_JUDGED = Object.freeze(['verifier_error', 'accepted_list_missing', 'release_unreadable', 'build_rule_unproven', 'accepted_list_args', 'no_release_key', 'jwks_missing', 'jwt_key', 'jwt_kid_unknown', 'jwt_key_after_refresh', 'jwt_kid_unknown_after_refresh', 'jwt_key_refresh_failed', 'jwt_kid_unknown_refresh_failed', 'jwks_missing_after_refresh', 'jwks_missing_refresh_failed', 'checked_at_outside_request_window', 'accepted_list_expired_at_check', 'accepted_list_unavailable']);
const notJudged = (reason) => NOT_JUDGED.includes(reason) || NOT_JUDGED.includes(reason.slice(reason.lastIndexOf(':') + 1));
const MAX_DOC_BYTES = 4 * 1024 * 1024;
const MAX_PLAIN_BYTES = 4096;

async function readAll(body, max) {
  const parts = [];
  let n = 0;
  for await (const c of body) {
    n += c.length;
    if (n > max) throw new ProtocolError('g0_unreachable', 'response too large');
    parts.push(Buffer.from(c));
  }
  return Buffer.concat(parts);
}

function parseJson(buf, code) {
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new ProtocolError(code, 'response is not JSON'); }
}

/** Wait for a shared promise with this caller's own AbortSignal. */
function withSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then((v) => { signal.removeEventListener('abort', onAbort); resolve(v); }, (e) => { signal.removeEventListener('abort', onAbort); reject(e); });
  });
}

/** The provider name of an evidence bundle: the route's prefix before '/' or ':' (provider-tee's route ids). */
export const providerOf = (bundleBody) => String(bundleBody?.route ?? '').split(/[/:]/)[0];

/**
 * Retry of a request refused with anchor_unavailable (R-G3.5: the gateway admits nothing new while its anchor is
 * unreachable; nothing was reserved or forwarded). The refusal is recorded under its request_id (R-G8), so each
 * retry is a NEW request with a new request_id (section 5.4). TO_SET delays.
 */
export const ANCHOR_RETRY = Object.freeze({ DELAYS_MS: Object.freeze([1_000, 3_000, 9_000]) });
/**
 * R-U8 (2026-12-31): while one gateway hands over to the next, both take connections for a moment, so the check can reach the old one and the
 * request the new one again. The pauses before the second and the third check: by then the old one takes none any more. A gateway that says
 * `reverify` opened nothing, so asking again costs nothing.
 */
export const REVERIFY_RETRY = Object.freeze({ DELAYS_MS: Object.freeze([500, 1_500]) });
const abortableSleep = (ms, signal) => new Promise((ok, no) => {
  if (signal?.aborted) return no(signal.reason ?? new Error('aborted'));
  const t = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); ok(); }, ms);
  const onAbort = () => { clearTimeout(t); no(signal.reason ?? new Error('aborted')); };
  signal?.addEventListener?.('abort', onAbort, { once: true });
});

export function createClient({ gatewayUrl, releaseKey, releaseKeys = releaseKey, threshold = 1, store, credential = null, transport = createNodeTransport(), quoteVerifier, providerVerifiers = {}, providerVerify = null, createProviderVerifiers = null, routeProjects = null, jwks = null, now = Date.now, anchorRetryDelaysMs = ANCHOR_RETRY.DELAYS_MS, reverifyDelaysMs = REVERIFY_RETRY.DELAYS_MS, minListVersion = 0, allowStagingCompose = false, allowUnlabelledCompose = false, tlsUnobservable = false, openOfferings = false } = {}) {
  // openOfferings (v0.23, R-O12): true only from an app that shows models of grade `open` (their provider reads the text) as such:
  // with their label, and the warning before the first use. Else the catalog comes without them: every app built with this
  // library speaks v0.23 to the gateway, also one whose screens know nothing of them.
  // allowStagingCompose: TEST builds only (the app passes it from its TEST-only module); G0 then accepts the TEST
  // staging compose under the same code-hash check (g0.js composeCode). Anything but true is false.
  const stagingOk = allowStagingCompose === true;
  // R-PH4. Only the web client (R-K3) and clients with the matching offline
  // verifier can use an automatically admitted deployment.
  // allowUnlabelledCompose: test fixtures only (a compose without idyl.code_sha256, report_data v1). Never in an app
  // build, TEST or real: G0 refuses such a compose by default. Anything but true is false.
  const unlabelledOk = allowUnlabelledCompose === true;
  // tlsUnobservable (the web chat in a browser only): the transport cannot report the TLS group or certificate key, so
  // the client's TLS checks are skipped (R-G4: "a browser can read neither, so in web chat confidentiality rests on the
  // HPKE envelope alone"). G0 steps 1-6, the sealing and every frame and evidence check are unchanged. Anything but
  // true is false; Desktop and the SDK never set it.
  const tlsBlind = tlsUnobservable === true;
  const proto = tlsBlind || (!providerVerify && createProviderVerifiers?.phalaStable === true) ? PROTOCOL_MINOR : 38;
  const tlsCheck = tlsBlind ? () => {} : checkTls;
  if (!Number.isSafeInteger(minListVersion) || minListVersion < 0) throw new TypeError('createClient: minListVersion must be a non-negative integer');
  if (typeof quoteVerifier !== 'function') throw new Error('createClient: quoteVerifier is required (no default; spike S3)');
  if (typeof store?.transaction !== 'function') throw new Error('createClient: store must provide transaction() (store.js)');
  if (!releaseKeys || !store || typeof gatewayUrl !== 'string') throw new Error('createClient: gatewayUrl, releaseKey(s) and store are required');
  const base = gatewayUrl.replace(/\/+$/, '');
  const groups = [...HYBRID_TLS_GROUPS];

  async function getJson(path) {
    const res = await transport.request({ method: 'GET', url: `${base}${path}`, headers: { accept: 'application/json' }, expectTls: { groups }, onTls(tls) { tlsCheck(tls, tls?.spki_sha256); } });
    if (res.status !== 200) { await res.body?.return?.(); throw new ProtocolError('g0_unreachable', `GET ${path.split('?')[0]}: HTTP ${res.status}`); }
    const doc = await readAll(res.body, MAX_DOC_BYTES).catch((e) => { throw e instanceof ProtocolError ? e : new ProtocolError('g0_unreachable', `GET ${path.split('?')[0]}: the answer broke off`); });
    return { json: parseJson(doc, 'g0_unreachable'), tls: res.tls };
  }

  // Corrupt stored state: a corrupt record is treated as no record (re-verify, fail closed). A corrupt highest
  // version is NOT treated as 0 (that would reopen rollback, R-G1): the error propagates.
  async function readRecord(key, from = store) {
    let v;
    try { v = await from.get(key); } catch (e) { if (e?.code === 'store_corrupt') return null; throw storeError(e); }
    // Gateway records (the current one and one per boot) must be intact; other values are checked where used.
    return v != null && (key === KEYS.RECORD || key.startsWith('gateway.boot.')) ? intactRecord(v) : v;
  }
  async function readHighest(from = store) {
    // minListVersion: the release-list version stamped into this build. A fresh install (empty store) or a store
    // whose floor was lowered never accepts an older list, even with the device clock set back.
    let v;
    try { v = (await from.get(KEYS.HIGHEST_LIST_VERSION)) ?? 0; } catch (e) { throw storeError(e); }
    return Number.isSafeInteger(v) && v >= 0 ? Math.max(v, minListVersion) : v;
  }
  // Store failures (corrupt highest version, lock busy) fail closed as the client-side code 'g0_store'.
  const storeError = (e) => (e?.code === 'store_corrupt' || e?.code === 'store_busy' ? new ProtocolError('g0_store', `store: ${e.code}`) : e);
  async function locked(fn) {
    try { return await store.transaction(fn); } catch (e) { throw storeError(e); }
  }

  // One verification in flight per client (R-G1): concurrent callers share it, so two verifies can never interleave
  // their writes. It runs without any caller's signal; each caller waits with its own (withSignal).
  let inflight = null;
  function verifyGateway({ signal } = {}) {
    inflight ??= doVerify().finally(() => { inflight = null; });
    return withSignal(inflight, signal);
  }

  async function doVerify() {
    const before = await readRecord(KEYS.RECORD);
    try {
      const highestSeen = await readHighest();
      const nonce = crypto.randomBytes(32).toString('hex');
      const list = await getJson(HTTP.RELEASE_LIST);
      const att = await getJson(`${HTTP.ATTESTATION}?nonce=${nonce}&code=1`);
      let quoteReport;
      try {
        quoteReport = await quoteVerifier(att.json?.quote, { collateral: att.json?.collateral ?? null }); // collateral: gateway-bundled (S3)
      } catch (e) {
        throw (e instanceof ProtocolError && e.code.startsWith('g0_')) ? e : new ProtocolError('g0_quote', 'quote verification failed');
      }
      const record = verifyGatewayEvidence({ list: list.json, highestSeen, attestation: att.json, nonce, quoteReport, tls: att.tls, releaseKeys, threshold, now: now(), allowStagingCompose: stagingOk, allowUnlabelledCompose: unlabelledOk, tlsUnobservable: tlsBlind });
      // R-G1: under the store's lock (shared by every client on this store), re-read the highest version, refuse a
      // lower list, raise the version and write the record, so no interleaving can lower it.
      await locked(async (tx) => {
        const highestNow = await readHighest(tx);
        if (record.list_version < highestNow) throw new ProtocolError('g0_list_version', 'G0: a higher release-list version was seen meanwhile');
        if (record.list_version > highestNow) await tx.set(KEYS.HIGHEST_LIST_VERSION, record.list_version);
        await tx.set(KEYS.gateway(record.boot_id), { ...record, g0: { list: list.json, attestation: att.json, nonce, tls: att.tls } }); // section 2.3: evidence is re-checked with its gateway check
        await tx.set(KEYS.RECORD, record);
      });
      verifiedHere.add(canonical(record));
      provenBoots.set(record.boot_id, record);
      return record;
    } catch (e) {
      // A failed check leaves no usable record, but never wipes one another verification stored meanwhile.
      await locked(async (tx) => {
        const cur = await readRecord(KEYS.RECORD, tx);
        if (cur && JSON.stringify(cur) === JSON.stringify(before)) await tx.set(KEYS.RECORD, null);
      });
      throw e;
    }
  }

  // Records this client verified itself, in memory (by canonical bytes). A request is sealed only to one of them: a
  // record on disk that another program wrote or edited is never trusted to send (threat model L2); after a restart
  // G0 simply runs again.
  const verifiedHere = new Set();
  // Gateway boots proven in this process: by its own G0, or by re-running G0 offline on the stored material of that
  // boot (provenGateway). Evidence of another boot (op 'result', a replay, a re-check) is judged only against a proven
  // boot's keys: a per-boot record another program wrote or edited proves nothing (threat model L3).
  const provenBoots = new Map();
  async function provenGateway(bootId) {
    if (typeof bootId !== 'string' || !/^[0-9a-f]{32}$/.test(bootId)) return null;
    if (provenBoots.has(bootId)) return provenBoots.get(bootId);
    const stored = await readRecord(KEYS.gateway(bootId));
    if (!stored?.g0) return null;
    const { list, attestation, nonce, tls } = stored.g0;
    let rec;
    try {
      const quoteReport = await quoteVerifier(attestation?.quote, { collateral: attestation?.collateral ?? null, at: stored.verified_at });
      rec = verifyGatewayEvidence({ list, highestSeen: 0, attestation, nonce, quoteReport, tls, releaseKeys, threshold, now: stored.verified_at, allowStagingCompose: stagingOk, allowUnlabelledCompose: unlabelledOk, tlsUnobservable: tlsBlind });
    } catch { return null; }
    // The stored time is chosen by whoever wrote the store: a boot is never proven under a list older than the
    // build's floor (a release withdrawn before this build cannot be revived).
    if (rec.boot_id !== bootId || rec.list_version < minListVersion) return null;
    if (provenBoots.size > 64) provenBoots.delete(provenBoots.keys().next().value);
    provenBoots.set(bootId, rec);
    return rec;
  }
  async function ensureRecord(signal) {
    const rec = await readRecord(KEYS.RECORD);
    if (recordFresh(rec, now(), LIMITS.RECORD_MAX_AGE_MS) && rec.list_version >= await readHighest() && verifiedHere.has(canonical(rec))) return rec;
    return verifyGateway({ signal });
  }

  async function post(record, request, signal, st, allowSend) {
    // R-N6. This synchronous policy is local to the caller. Recheck after each wait, including
    // the transport connection. No bytes have left for this attempt until the body is handed over.
    const checkSend = () => {
      if (allowSend === undefined || allowSend() === true) return;
      throw new ProtocolError('not_sent', 'Permission withdrawn before sending.', { request_id: request.request_id, sent: false, sentNothing: true });
    };
    checkSend();
    const { body, answer } = sealRequest({ hpkePub: Buffer.from(record.hpke_pub, 'base64'), keyId: record.key_id, request });
    const res = await transport.request({
      method: 'POST', url: `${base}${HTTP.SEALED}`, signal, answer: ANSWER_OPS.includes(request.op),
      headers: { 'content-type': HTTP.SEALED_CONTENT_TYPE, accept: HTTP.FRAMES_CONTENT_TYPE },
      expectTls: { groups, spki_sha256: record.tls_spki },
      // (b) the client's own check, called by the transport after the handshake: the sealed body is handed over
      // only as its return value, after the check passed (the transport never gets it otherwise).
      onTls(tls) { tlsCheck(tls, record.tls_spki); checkSend(); st.sent = true; return body; },
    });
    tlsCheck(res.tls, record.tls_spki);
    if (!st.sent) { await res.body?.return?.(); throw new ProtocolError('g0_tls_group', 'transport did not report TLS before sending'); }
    return { res, answer };
  }

  async function plainCode(res) {
    const j = parseJson(await readAll(res.body, MAX_PLAIN_BYTES), 'bad_frame');
    return typeof j?.code === 'string' ? j.code : null;
  }

  /**
   * call(op, payload, { signal, credential, requestId, resend, allowSend }) → async iterator (with .requestId) of every decoded, checked
   * protocol v0 frame in order ({ n, final, t, ... } exactly as frames.js defines them). Gateway error frames are
   * yielded. Client-side failures throw ProtocolError(code). The evidence frame is verified before it is yielded.
   */
  // .requestId is the id of the attempt in progress; it changes only on an anchor_unavailable retry.
  function call(op, payload, { signal, credential: cred = credential, requestId, resend = false, taskId, allowSend } = {}) {
    // taskId (v0.4): the agent task a request was made under; for op 'result' it turns on the task-figure check.
    if (taskId !== undefined && !(typeof taskId === 'string' && /^[0-9a-f]{32}$/.test(taskId))) throw new ProtocolError('bad_request', 'taskId: 32 lower-case hex characters', { request_id: requestId });
    if (taskId !== undefined && ANSWER_OPS.includes(op) && taskId !== payload?.task_id) throw new ProtocolError('bad_request', 'taskId differs from payload.task_id', { request_id: requestId });
    // R-G8: the replay check is taken only when the caller says this is a resend of a request already sent
    // (resend: true, with its requestId). Otherwise a chat with no data frames gets the full check.
    if (resend !== true && resend !== false) throw new ProtocolError('bad_request', 'resend must be a boolean');
    if (resend && requestId === undefined) throw new ProtocolError('bad_request', 'resend needs the requestId of the request sent before');
    if (requestId === undefined) requestId = newRequestId();
    const holder = {};
    const it = withAnchorRetry(op, payload, { signal, cred, requestId, resend, taskId, allowSend }, holder);
    holder.it = it;
    it.requestId = requestId;
    return it;
  }

  async function* withAnchorRetry(op, payload, { signal, cred, requestId, resend, taskId, allowSend }, holder) {
    for (let attempt = 0; ; attempt++) {
      const id = attempt === 0 ? requestId : newRequestId();
      holder.it.requestId = id;
      let retry = false;
      let first = true;
      for await (const f of run(op, payload, { signal, cred, requestId: id, resend: resend && attempt === 0, taskId, allowSend })) {
        // Only a refusal before admission, as the very first and final frame; never for op 'result' (a lookup).
        if (first && f.t === 'error' && f.final && f.code === 'anchor_unavailable' && op !== 'result' && attempt < anchorRetryDelaysMs.length) { retry = true; break; }
        first = false;
        yield f;
      }
      if (!retry) return;
      await abortableSleep(anchorRetryDelaysMs[attempt], signal);
    }
  }

  /**
   * run0 plus cleanup of the first-send key (KEYS.sent) when the chat was clearly not forwarded: no HTTP 200 (a
   * transport failure, a plain refusal), or a gateway error as the first and final frame (a refusal before
   * admission, including an abandoned anchor attempt). Otherwise the key stays until the evidence entry is stored
   * (a cut stream, even before the first token, may be fetched later with op 'result').
   */
  async function* run(op, payload, opts) {
    const st = { got200: false, sent: false };
    let refused = false;
    let first = true;
    try {
      for await (const f of run0(op, payload, { ...opts, st })) { if (first && f.t === 'error' && f.final) refused = true; first = false; yield f; }
    } catch (e) {
      // R-A10a: whether this request may have been carried out, or certainly was not: only the latter is tried again by itself.
      if (e instanceof ProtocolError && e.code.startsWith('g0_')) e.sent = st.sent;
      throw e;
    } finally {
      if (ANSWER_OPS.includes(op) && !opts.resend && (!st.got200 || refused)) await store.set(KEYS.sent(opts.requestId), null).catch(() => {});
    }
  }
  async function* run0(op, payload, { signal, cred, requestId, resend = false, taskId, st = {}, allowSend }) {
    if (!Object.hasOwn(OPS, String(op))) throw new ProtocolError('unknown_op', 'unknown op', { request_id: requestId });
    let record = await ensureRecord(signal); // (a) nothing is sent before this passes
    // v0.4: proto tells the gateway which fields and ops this client knows (the compatibility rule).
    let request = { v: 1, cred, request_id: requestId, issued_at: now(), release_hash: record.release_hash, op, payload, proto };
    const expectedId = op === 'result' ? payload?.request_id : requestId;

    // v0.4: remember the first send time of this request_id (a resend or a later op 'result' keeps the first one).
    // Only for chat (the op with evidence), only on the first send (a resend must not pose as the first), never fatal
    // (without it a later recorded copy is simply not bounded); removed once the answer's own entry is stored.
    if (ANSWER_OPS.includes(op) && !resend) { try { const sk = KEYS.sent(requestId); if (!Number.isSafeInteger(await store.get(sk))) await store.set(sk, request.issued_at); } catch { /* hint only */ } }
    let res;
    let answer;
    for (let checks = 0; ;) {
      ({ res, answer } = await post(record, request, signal, st, allowSend)); // (b), (c)
      if (res.status === 200) { st.got200 = true; break; }
      const code = await plainCode(res);
      if (res.status === 421 && code === 'reverify' && checks <= reverifyDelaysMs.length) { // (d)
        st.sent = false; // the gateway did not open that envelope
        if (checks) await abortableSleep(reverifyDelaysMs[checks - 1], signal);
        checks++;
        record = await verifyGateway({ signal });
        // The same request_id may be resent only while its envelope is inside the replay window (G7, R-G8); after
        // that a retry is a new request with a new request_id, which is the caller's choice.
        if (now() - request.issued_at > LIMITS.REPLAY_WINDOW_MS) throw new ProtocolError('envelope_expired', 'reverify took longer than the replay window', { request_id: requestId });
        request = { ...request, release_hash: record.release_hash }; // same request_id
        continue;
      }
      if (res.status === 421) throw new ProtocolError('reverify', 'gateway asked to re-verify again', { request_id: requestId });
      if (res.status === 400) throw new ProtocolError('bad_envelope', 'bad_envelope', { request_id: requestId });
      // v0.25: busy, no room for a large body now; every 503 is free and may be tried again
      if (res.status === 503) throw new ProtocolError(code === 'busy' ? 'busy' : 'draining', code === 'busy' ? 'busy' : 'draining', { request_id: requestId });
      throw new ProtocolError('bad_frame', `unexpected HTTP status ${res.status}`, { request_id: requestId });
    }
    const ctype = String(res.headers?.['content-type'] ?? '').split(';')[0].trim();
    if (ctype !== HTTP.FRAMES_CONTENT_TYPE) { await res.body?.return?.(); throw new ProtocolError('bad_frame', 'unexpected content type', { request_id: requestId }); }

    // (e) frames: decoded by createFrameReader, grammar by createSequenceChecker (both @idyl/protocol).
    const reader = createFrameReader(answer);
    const seq = createSequenceChecker({ op, request_id: expectedId, task_id: ANSWER_OPS.includes(op) ? payload?.task_id : op === 'result' ? taskId : undefined });
    const hasher = answerHasher();
    let nData = 0;
    let held = null; // chat settlement waiting for its evidence (replay marking)
    const it = res.body[Symbol.asyncIterator]();
    let done = false;
    try {
      for (;;) {
        let r;
        try { r = await it.next(); } catch (e) {
          if (signal?.aborted) throw e; // (h)
          throw new ProtocolError('cut', 'answer stream broke'); // (g)
        }
        if (r.done) { done = true; break; }
        let frames;
        try { frames = reader.push(r.value); } catch (e) {
          // (g) a frame that does not open before the final one = gap or reorder = cut answer (R-G8, envelope.js).
          if (e instanceof ProtocolError && e.code === 'bad_frame' && !reader.finalSeen) throw new ProtocolError('cut', 'answer cut (gap)');
          throw e;
        }
        for (const f of frames) {
          // I17 before grammar, so a bundle naming another request is reported as bad_evidence, not bad_frame.
          if (f.t === 'evidence' && f.bundle?.body?.request_id !== expectedId) throw new ProtocolError('bad_evidence', 'evidence names another request_id');
          seq.push(f);
          if (f.t === 'data') { hasher.add(f.d); nData += 1; }
          if (f.t === 'result') { try { checkResult(op, f.d, { proto }); } catch { throw new ProtocolError('bad_frame', 'result shape'); } }
          if (f.t === 'result' && op === 'catalog' && openOfferings !== true) f.d.offerings = f.d.offerings.filter((o) => o.min_grade !== 'open');
          if (f.t === 'evidence') await checkAndStoreEvidence(f, { record, request, op, expectedId, nData, hasher, settlement: settlementOf(seq.settlement), resend, signal });
          // A chat settlement with no data before it is held until its evidence is checked, so a replay's settlement
          // (the FIRST request's charge) is yielded marked `replayed` too and never looks like a second charge.
          if (ANSWER_OPS.includes(op) && f.t === 'settlement' && !f.final && nData === 0) { held = f; continue; }
          if (held) { if (f.replayed) held.replayed = true; const h = held; held = null; yield h; }
          yield f;
        }
      }
      reader.end(); // (g) throws ProtocolError('cut') without a final frame
      seq.end();
    } catch (e) {
      if (e instanceof ProtocolError && e.request_id === undefined) e.request_id = requestId;
      // (g) what was received stays yielded: a held settlement (the request was admitted and settled, R-B7) is
      // yielded unmarked before the error, unless the caller aborted.
      if (held && !signal?.aborted) { const h = held; held = null; yield h; }
      throw e;
    } finally {
      if (!done) await it.return?.();
    }
  }

  // (f) I17: signed by the verified gateway's evidence key and names this request. op 'chat': always bound to this
  // request and this answer (request_hash, answer_hash over the data frames, even when there were none) and to the
  // record the request was sealed to. op 'result' (a recorded outcome, possibly from an earlier boot): checked against
  // the stored gateway record whose boot_id the bundle names (section 2.3); unknown boot_id → bad_evidence.
  async function checkAndStoreEvidence(f, { record, request, op, expectedId, nData, hasher, settlement, resend, signal }) {
    let gateway = record;
    let expect;
    if (op === 'result') {
      gateway = await provenGateway(f.bundle?.body?.boot_id);
      if (!gateway) throw new ProtocolError('bad_evidence', 'evidence from a gateway boot this client never verified (or cannot prove again)');
      expect = { request_id: expectedId, boot_id: gateway.boot_id, partial: true, provider_evidence: f.provider_evidence };
    } else {
      expect = { request_id: expectedId, boot_id: record.boot_id, request_hash: requestHash(request), answer_hash: hasher.digest(), provider_evidence: f.provider_evidence };
    }
    let v = verifyEvidence(f.bundle, gateway.sig_pub, expect);
    let replayed = false;
    if (!v.ok && ANSWER_OPS.includes(op) && nData === 0 && resend) {
      // R-G8 replay form for a chat whose request_id the gateway already knows: settlement evidence(final), no
      // data, carrying the FIRST request's bundle. Its hashes bind that first request and answer, so check it as a
      // recorded outcome (op 'result'): request_id, signature, and the record of the boot it names. A real empty
      // answer already passed the full check above.
      const g = f.bundle?.body?.boot_id === record.boot_id ? record : await provenGateway(f.bundle?.body?.boot_id);
      if (!g) throw new ProtocolError('bad_evidence', 'replayed evidence from a gateway boot this client never verified');
      v = verifyEvidence(f.bundle, g.sig_pub, { request_id: expectedId, boot_id: g.boot_id, partial: true, provider_evidence: f.provider_evidence });
      gateway = g;
      replayed = v.ok;
      // The record this client already holds for this request_id must be the one replayed (canonical equality).
      const prior = replayed ? await readRecord(KEYS.evidence(expectedId)) : null;
      const same = (a, b) => Buffer.from(canonicalBytes(a)).equals(Buffer.from(canonicalBytes(b)));
      if (prior && !same(prior.bundle, f.bundle)) v = { ok: false, reason: 'replay differs from the stored bundle' };
      else if (prior && prior.settlement != null && !same(prior.settlement, settlement)) v = { ok: false, reason: 'replay differs from the stored settlement' };
    }
    if (!v.ok) throw new ProtocolError('bad_evidence', `evidence refused (${v.reason})`);
    // Client-side annotation (not a protocol field): the outcome is a recorded one, there is no answer text here.
    if (replayed) f.replayed = true;
    // R-K2 client half: keep the bundle with its gateway check and the provider evidence. A recorded copy never
    // replaces the entry of the answer this client actually received.
    const recorded = op === 'result' || replayed;
    const key = KEYS.evidence(expectedId);
    let sentAt = recorded ? null : request.issued_at;
    let storedAt = now();
    // One transaction: a concurrent op 'result' for the same id cannot slip a recorded copy (without sent_at) in.
    await locked(async (tx) => {
      const prior = recorded ? await tx.get(key) : null;
      if (prior) {
        sentAt = prior.sent_at ?? null;
        storedAt = prior.stored_at ?? storedAt;
        return;
      }
      // sent_at (v0.4): when this client first sent the request; bounds the bundle's checked_at.
      let first = null;
      try { first = await tx.get(KEYS.sent(expectedId)); } catch { /* hint only */ }
      if (Number.isSafeInteger(first)) sentAt = first;
      await tx.set(key, { request_id: expectedId, bundle: f.bundle, provider_evidence: f.provider_evidence, gateway, settlement, partial: recorded, ...(replayed ? { replayed: true } : {}), ...(sentAt != null ? { sent_at: sentAt } : {}), stored_at: storedAt });
      try { await tx.set(KEYS.sent(expectedId), null); } catch { /* hint only: never fatal */ } // the entry carries sent_at
    });
    // v0.4: fetch the AcceptedList this evidence names now, while it is likely still the gateway's current one (lists
    // are re-signed about weekly in the pilot), so a later re-check has it. In the background; failures only mean a later fetch.
    const lv = f.bundle?.body?.accepted_list_version;
    if (f.bundle.body.phala_stable && !tlsBlind) {
      if (proto < 39 || !f.bundle.body.route.startsWith('phala:')) throw new ProtocolError('bad_evidence','unsupported Phala proof');
      // R-K2. A broker discards activity, so use the frame directly. Any
      // multipart fetch is for evidence only and cannot repeat the chat.
      const entry = { request_id:expectedId, bundle:f.bundle, provider_evidence:f.provider_evidence, gateway, stored_at:storedAt, sent_at:sentAt };
      const checked = await recheckEvidenceImpl(entry,{fetch:true,fetchList:true,signal,cred:request.cred});
      if (!checked.ok) throw new ProtocolError('bad_evidence','Phala proof did not verify');
    } else if (Number.isSafeInteger(lv)) getAcceptedList(lv, { at: f.bundle.body.checked_at }).catch(() => {});
  }

  // opts.taskId: the agent task the request was made under; the recorded settlement must then report it (v0.4).
  const result = (requestId, opts) => call('result', { request_id: requestId }, opts);

  /**
   * R-K2 re-check of a stored entry → { ok: true, provider: 'valid', detail } | { ok: false, provider?, detail }.
   * Without a provider verifier for the bundle's provider, or without provider evidence, the entry is NOT ok:
   * { ok: false, provider: 'unchecked' } (the gateway part may still be fine; detail says which part failed).
   * v0.23: an answer of grade `open` → { ok: false, provider: 'none', reason: 'no_provider_proof' }: the gateway's part holds.
   * v0.2: provider evidence null in the entry → fetched first (fetch: true, the default; this goes online: G0 if
   * needed, one sealed evidence.get per part, with `credential` or the client's). Not fetched → 'provider_unfetched'
   * (+ code); parts not joining to the signed hash → 'invalid'. fetch: false keeps the old offline behaviour.
   */
  async function recheckEvidence(entry, { fetch = true, fetchList = true, signal, credential: cred } = {}) {
    return recheckEvidenceImpl(entry, { fetch, fetchList, signal, cred });
  }

  /**
   * v0.2, R-K2: provider evidence that did not fit one frame (evidence frame provider_evidence null) is fetched with
   * op 'evidence.get', part by part, joined and checked against the bundle's signed provider_attestation_hash
   * (createEvidenceAssembler), then kept in the entry. Only after the bundle itself verified. → the updated entry.
   */
  async function fetchProviderEvidence(entry, { signal, credential: cred } = {}) {
    const body = entry.bundle.body;
    const asm = createEvidenceAssembler(body);
    let part = 0;
    for (let i = 0; part !== null; i++) {
      if (i >= P_LIMITS.EVIDENCE_PARTS_MAX) throw new ProtocolError('bad_evidence', 'evidence part: too many parts');
      let d = null;
      for await (const f of call('evidence.get', { request_id: entry.request_id, part }, { signal, ...(cred !== undefined ? { credential: cred } : {}) })) {
        if (f.t === 'error') throw new ProtocolError(f.code, 'evidence.get refused', { request_id: entry.request_id });
        if (f.t === 'result') d = f.d;
      }
      if (!d) throw new ProtocolError('bad_frame', 'evidence.get: no result', { request_id: entry.request_id });
      part = asm.push(d);
    }
    const updated = { ...entry, provider_evidence: asm.value() };
    // The received entry is updated only if it is still the one this re-check started from (never another bundle).
    const key = KEYS.evidence(entry.request_id);
    // A store failure here does not undo the fetched, hash-bound evidence: the re-check goes on with it.
    await store.transaction(async (tx) => {
      const cur = await readRecord(key, tx);
      if (cur && cur.provider_evidence == null && Buffer.from(canonicalBytes(cur.bundle)).equals(Buffer.from(canonicalBytes(entry.bundle)))) await tx.set(key, { ...cur, provider_evidence: updated.provider_evidence });
    }).catch(() => {});
    return updated;
  }

  // Lists verified in this session, for verifiers that read them synchronously (createProviderVerifiers
  // ({ acceptedList: client.acceptedListFor })); filled by getAcceptedList, which the re-check calls first. Bounded.
  const seenLists = new Map();
  const remember = (version, doc) => {
    seenLists.delete(version);
    seenLists.set(version, doc);
    if (seenLists.size > 32) seenLists.delete(seenLists.keys().next().value);
    return doc;
  };
  const pinned = new Map(); // version → [doc, users]: lists a running re-check holds, never evicted meanwhile
  function acceptedListFor(version) { return pinned.get(version)?.[0] ?? seenLists.get(version) ?? null; }
  async function withPinned(doc, fn) {
    const v = doc.body.version;
    const p = pinned.get(v) ?? [doc, 0];
    p[1] += 1;
    pinned.set(v, p);
    try { return await fn(); } finally { if (--p[1] === 0) pinned.delete(v); }
  }
  // Provider verifiers (createProviderVerifiers) for one AcceptedList and one set of NVIDIA keys: that list for its own
  // version; NVIDIA's NRAS keys from the app (option `jwks`: the keys, or a function returning them, e.g. fetched by
  // the app from NVIDIA and cached: NVIDIA rotates them several times a day, so no signed list can carry them).
  // Built per (list version, keys), kept for the last few.
  const factoryCache = new Map();
  function verifiersFor(list, keys) {
    const v = list.body.version;
    const id = keys == null ? '' : crypto.createHash('sha256').update(JSON.stringify(keys)).digest('hex'); // by content
    const hit = factoryCache.get(v);
    if (hit && hit.id === id) return hit.vs;
    // Tinfoil's pinned project per route (v0.4, 2026-12-15): from this signed list's { kind: 'project' } entries;
    // the app's own `routeProjects` (function or object) only for a route the list names none for.
    const own = typeof routeProjects === 'function' ? routeProjects : (r) => (routeProjects && Object.hasOwn(routeProjects, r) ? routeProjects[r] : null);
    const projectOf = (route) => routeProjectOf(list.body, route) ?? own(route) ?? null;
    const vs = createProviderVerifiers({ releaseKeys: Array.isArray(releaseKeys) ? releaseKeys : [releaseKeys], releaseThreshold: threshold, acceptedList: (n) => (n === v ? list : acceptedListFor(n)), routeProjects: projectOf, jwks: keys });
    factoryCache.delete(v);
    factoryCache.set(v, { id, vs });
    if (factoryCache.size > 4) factoryCache.delete(factoryCache.keys().next().value);
    return vs;
  }
  async function nvidiaKeys(signal) {
    if (typeof jwks !== 'function') return jwks;
    try { return (await jwks({ signal })) ?? null; } catch (e) { if (signal?.aborted) throw e; return null; } // → jwks_missing
  }

  // A genuine list of version N (release-key signature valid at its own issue time) that was NOT valid at the
  // evidence's checked_at: the gateway checked under an expired (or not yet valid) list, a possible R-P3 breach.
  const genuine = (doc, version) => { const r = verifyList(doc, releaseKeys, { type: 'idyl.accepted-list', highestSeen: 0, threshold, now: doc?.body?.issued_at }); return r.ok && r.body.version === version; };
  /** → { doc, timeMiss }: doc valid at `at` (or null); timeMiss: a genuine version N was seen, not valid at `at`. */
  async function cachedList(version, at) {
    if (!Number.isSafeInteger(version) || version < 1) return { doc: null, timeMiss: false };
    const cached = await readRecord(KEYS.acceptedList(version));
    if (!cached) return { doc: null, timeMiss: false };
    // A cached copy is re-verified under the keys pinned NOW (a rotation may have dropped the key that signed it).
    const r = verifyList(cached, releaseKeys, { type: 'idyl.accepted-list', highestSeen: 0, threshold, now: Number.isSafeInteger(at) ? at : cached?.body?.issued_at });
    if (r.ok && r.body.version === version) return { doc: remember(version, cached), timeMiss: false };
    return { doc: null, timeMiss: Number.isSafeInteger(at) && genuine(cached, version) };
  }
  async function getCachedList(version, at) { return (await cachedList(version, at)).doc; }

  // One fetch per (version, checked_at) at a time, for callers without a signal (the prefetches when answers are
  // stored); a caller with its own signal fetches on its own so that its abort affects only itself.
  const listFetches = new Map();
  function resolveList(version, { signal, at } = {}) {
    const k = `${version}@${at ?? ''}`;
    if (!signal && listFetches.has(k)) return listFetches.get(k);
    const p = fetchAcceptedList(version, { signal, at });
    if (!signal) { listFetches.set(k, p); p.finally(() => listFetches.delete(k)).catch(() => {}); }
    return p;
  }
  /**
   * v0.4, R-K2/R-G6: the signed AcceptedList a piece of evidence names (bundle.accepted_list_version), verified against
   * the pinned release keys (threshold). From the store if this client verified it before; else GET
   * /v1/accepted-list (the gateway's current list: verified with expiry, never below the highest version seen, and
   * valid at the evidence's checked_at;
   * which is raised) and, when that is another version, GET /v1/accepted-list?version=N (v0.4: a gateway may serve
   * recent versions; checked for signature, version === N and validity at the evidence's checked_at, since the evidence is judged at its own checked_at by
   * the provider verifier). → the signed document, or null when no verified copy can be had.
   */
  async function getAcceptedList(version, opts = {}) { return (await resolveList(version, opts)).doc; }
  async function fetchAcceptedList(version, { signal, at } = {}) {
    if (!Number.isSafeInteger(version) || version < 1) return { doc: null, timeMiss: false };
    const key = KEYS.acceptedList(version);
    // `at`: the evidence's checked_at; the list must have been valid then (R-G1: an expired list is refused).
    // One rule on every path (and the provider verifiers'): verifyList at `at`, with its clock-skew allowance.
    const atOk = (doc) => !Number.isSafeInteger(at) || verifyList(doc, releaseKeys, { type: 'idyl.accepted-list', highestSeen: 0, threshold, now: at }).ok;
    let timeMiss = false;
    const found = (doc) => ({ doc, timeMiss: false });
    try {
      const c = await cachedList(version, at);
      if (c.doc) return c;
      timeMiss ||= c.timeMiss;
    } catch { /* store unavailable: fetch */ }
    const keep = async (doc) => { try { await store.set(key, doc); } catch { /* cache only */ } return remember(version, doc); };
    // The current list.
    try {
      if (signal?.aborted) throw signal.reason;
      const cur = (await getJson(HTTP.ACCEPTED_LIST)).json;
      const v = await locked(async (tx) => {
        const highest = (await tx.get(KEYS.HIGHEST_ACCEPTED_VERSION)) ?? 0;
        const r = verifyList(cur, releaseKeys, { type: 'idyl.accepted-list', highestSeen: highest, threshold, now: now() });
        if (r.ok && r.body.version > highest) await tx.set(KEYS.HIGHEST_ACCEPTED_VERSION, r.body.version);
        if (r.ok) await tx.set(KEYS.acceptedList(r.body.version), cur);
        return r;
      });
      if (v.ok) remember(v.body.version, cur);
      if (v.ok && v.body.version === version && atOk(cur)) return found(cur);
      if (v.ok && v.body.version === version) timeMiss = Number.isSafeInteger(at);
    } catch (e) { if (signal?.aborted) throw e; }
    // An earlier (or other) version, if the gateway still serves it.
    try {
      if (signal?.aborted) throw signal.reason;
      const old = (await getJson(`${HTTP.ACCEPTED_LIST}?version=${version}`)).json;
      const r = verifyList(old, releaseKeys, { type: 'idyl.accepted-list', highestSeen: 0, threshold, now: Number.isSafeInteger(at) ? at : old?.body?.issued_at });
      if (r.ok && r.body.version === version) return found(await keep(old));
      if (!r.ok && Number.isSafeInteger(at) && genuine(old, version)) timeMiss = true;
    } catch (e) { if (signal?.aborted) throw e; }
    return { doc: null, timeMiss };
  }

  async function recheckEvidenceImpl(entry, { fetch, fetchList, signal, cred }) {
    // result: 'valid' | 'invalid' | 'not_rechecked' (+ reason), next to the older { ok, provider, detail } fields.
    let proof = 'entry';
    const out = (ok, provider, detail, reason = detail, extra = {}) => ({ ok, ...(provider ? { provider } : {}), detail, ...extra, gateway_proof: proof, result: ok ? 'valid' : provider === 'invalid' || !provider ? 'invalid' : 'not_rechecked', reason });
    // The gateway part (L3): when this client can prove the entry's boot (its own G0 in this process, or G0 re-run on
    // the boot's stored material), the keys come from that proof and an entry naming other keys fails as 'signature'.
    // Otherwise the entry's own gateway record is used, as the caller vouches for it (e.g. Desktop's sealed history);
    // gateway_proof says which: 'g0' or 'entry'.
    const proven = await provenGateway(entry?.bundle?.body?.boot_id);
    const g = proven ?? entry?.gateway;
    if (proven) proof = 'g0';
    let mismatch = false;
    try { mismatch = !!proven && canonical(proven.sig_pub) !== canonical(entry?.gateway?.sig_pub ?? null); } catch { mismatch = true; }
    const v = verifyEvidence(entry?.bundle, mismatch ? null : g?.sig_pub, { request_id: entry?.request_id, boot_id: g?.boot_id, partial: true, provider_evidence: entry?.provider_evidence });
    if (!v.ok) return out(false, null, v.reason, `bundle:${v.reason}`);
    if (entry.bundle.body.proof_grade === 'open') return out(false, 'none', 'provider_none', 'no_provider_proof'); // v0.23, R-O7: nothing to verify, and it says so
    const provider = providerOf(entry.bundle.body);
    const hasVerifier = providerVerify || createProviderVerifiers || Object.hasOwn(providerVerifiers, provider);
    if (!hasVerifier) return out(false, 'unchecked', 'provider_unchecked', 'no_verifier');
    // The AcceptedList first (public signed data, plain GET unless fetchList: false; independent of `fetch`): without
    // it nothing can be judged, so the sealed evidence fetch is not spent.
    const at = entry.bundle.body.checked_at;
    const lv = entry.bundle.body.accepted_list_version;
    // Warnings (2026-12-15): not_rechecked, but never silent: a distinct reason, warning: true (shown
    // prominently), and recorded per request_id in the store (RECHECK_WARNINGS: { reason: [request_id…] }, newest
    // last, at most 1000) for the app's operator report; a second re-check of the same evidence is not counted again.
    const warn = async (reason) => {
      await locked(async (tx) => {
        const w = (await tx.get(KEYS.RECHECK_WARNINGS)) ?? {};
        const ids = Array.isArray(w[reason]) ? w[reason] : [];
        if (!ids.includes(entry.request_id)) w[reason] = [...ids, entry.request_id].slice(-1000);
        await tx.set(KEYS.RECHECK_WARNINGS, w);
      }).catch(() => {});
      return out(false, 'unchecked', 'provider_unchecked', reason, { warning: true });
    };
    // checked_at bound (chosen: not_rechecked with a warning, not invalid, since a client clock can be
    // wrong): the gateway may reuse a provider check for PROVIDER_CHECK_MAX_AGE_MS (G4), so checked_at lies between
    // sent_at − 1 h and the moment the evidence arrived, ± a margin. Outside it, old provider evidence could be
    // passed off as a fresh check (NRAS tokens re-verify at any checked_at the gateway writes). sent_at is the first
    // send time of the request_id on this device (KEYS.sent), so recorded copies and replays are bounded too; only
    // a result fetched on a device that never sent the request is not.
    if (Number.isSafeInteger(entry.sent_at) && Number.isSafeInteger(at)) {
      // margin: client/gateway skew (G7 replay window) + the verifiers' 60 s allowance for checked_at ahead of the
      // gateway clock
      const m = LIMITS.CLOCK_SKEW_MS + LIMITS.REPLAY_WINDOW_MS + 60_000;
      const lo = entry.sent_at - LIMITS.PROVIDER_CHECK_MAX_AGE_MS - m;
      const hi = (Number.isSafeInteger(entry.stored_at) ? entry.stored_at : entry.sent_at + LIMITS.TOTAL_TIMEOUT_MS) + m;
      if (at < lo || at > hi) return warn('checked_at_outside_request_window');
    }
    const got = fetchList ? await resolveList(lv, { signal, at }) : await cachedList(lv, at).catch(() => ({ doc: null, timeMiss: false }));
    const acceptedList = got.doc;
    if (!acceptedList && got.timeMiss) return warn('accepted_list_expired_at_check'); // a possible R-P3 breach
    if (!acceptedList) return out(false, 'unchecked', 'provider_unchecked', 'accepted_list_unavailable');
    let pv = providerVerify;
    let fromFactory = false;
    if (!pv && createProviderVerifiers) {
      const keys = await nvidiaKeys(signal);
      try { pv = verifiersFor(acceptedList, keys)[provider] ?? null; fromFactory = !!pv; } catch { return out(false, 'unchecked', 'provider_unchecked', 'verifier_error'); }
    }
    if (!pv && Object.hasOwn(providerVerifiers, provider)) pv = providerVerifiers[provider];
    if (!pv) return out(false, 'unchecked', 'provider_unchecked', 'no_verifier');
    if (entry.provider_evidence == null) {
      if (!fetch) return out(false, 'unchecked', 'provider_unchecked', 'evidence_not_fetched');
      try { entry = await fetchProviderEvidence(entry, { signal, credential: cred }); } catch (e) {
        if (signal?.aborted) throw e;
        if (e?.code === 'bad_evidence') return out(false, 'invalid', 'provider_evidence', 'evidence_hash');
        return out(false, 'unchecked', 'provider_unfetched', 'evidence_unavailable', { code: e?.code });
      }
    }
    let r;
    try { r = await withPinned(acceptedList, () => pv(entry.provider_evidence, entry.bundle.body, { acceptedList, tcbPolicy: acceptedList.body.tcb_policy ?? null })); } catch { r = { ok: false, reason: 'verifier_error' }; }
    let reason = typeof r?.reason === 'string' ? r.reason : 'provider';
    // The app's NVIDIA keys lack the token's key: ask the app once for fresh keys (jwks({ refresh: true })), then
    // re-run. Still missing → not_rechecked with a distinct reason the app can count and alert on (a forged token
    // can pick an unknown kid; not_rechecked is never shown as verified).
    if (r?.ok !== true && fromFactory && typeof jwks === 'function' && /(^|:)jwt_key$|(^|:)jwt_kid_unknown$|^jwks_missing$/.test(reason)) {
      let fresh = null;
      try { fresh = (await jwks({ signal, refresh: true })) ?? null; } catch (e) { if (signal?.aborted) throw e; }
      if (!fresh) reason = `${reason}_refresh_failed`;
      else {
        try { r = await withPinned(acceptedList, () => verifiersFor(acceptedList, fresh)[provider](entry.provider_evidence, entry.bundle.body, { acceptedList, tcbPolicy: acceptedList.body.tcb_policy ?? null })); } catch { r = { ok: false, reason: 'verifier_error' }; }
        reason = typeof r?.reason === 'string' ? r.reason : 'provider';
        if (r?.ok !== true && /(^|:)jwt_key$|(^|:)jwt_kid_unknown$|^jwks_missing$/.test(reason)) reason = `${reason}_after_refresh`;
      }
    }
    if (r?.ok === true) return out(true, 'valid', 'provider_valid', 'ok');
    // A verifier that could not judge (crashed, no list, no key configured) did not find the evidence false.
    if (notJudged(reason)) return out(false, 'unchecked', 'provider_unchecked', reason);
    return out(false, 'invalid', 'provider', reason);
  }

  return { verifyGateway, call, result, recheckEvidence, fetchProviderEvidence, getAcceptedList, acceptedListFor, async record() { return readRecord(KEYS.RECORD); } };
}

/**
 * v0.4: how far the provider's encryption covered the tool calls of an answer (provider-tee's TOOL_COVERAGE): from
 * the gateway-signed evidence bundle (verified when stored). null: no coverage stated. On an answer that carried tool
 * calls, null means UNKNOWN (an older gateway, or one that left it out), never "no tools".
 * Accepts a stored evidence entry, a bundle, or an evidence frame.
 */
export function toolCoverageOf(x) {
  const body = x?.bundle?.body ?? x?.body;
  return typeof body?.tool_coverage === 'string' ? body.tool_coverage : null;
}
