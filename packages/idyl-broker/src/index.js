// The encrypted API's local side: OpenAI requests on 127.0.0.1 → sealed requests to IDYL's gateway.
//
// Every request goes through idyl-verify's client, the one the web chat and Desktop use: the gateway's enclave is checked
// first (signed release list, hardware quote, code hash), the request is sealed to its key with hybrid post-quantum
// encryption, and the signed evidence of each answer is checked. When a check fails nothing is sent.
//
// It holds no key of its own: the program that calls it sends the IDYL key, as to any OpenAI server. It writes no request,
// answer or key anywhere; only the versions of the newest signed lists it has seen go to disk (never back to an older one).
import http from 'node:http';
import { createProviderVerifiers } from '../../idyl-provider-verify/index.js';
import { createClient, fileStore, memoryStore, KEYS, isActivityKey } from '../../idyl-verify/src/index.js';
import { ProtocolError, ERROR_CODES } from '../../idyl-verify/src/protocol.js';
import { checkSight } from '../../idyl-protocol/src/sight.js';
import { createApi, sendJson, modelNotFound, errorOf, ApiError, ROUTE_NAMES, VERIFIED, refusedByModel } from '../../idyl-openai/src/index.js';

const LASTING = new Set([KEYS.HIGHEST_LIST_VERSION, KEYS.HIGHEST_ACCEPTED_VERSION]);
const CATALOG_MS = 60_000;
/** The OpenAI libraries give up after 600 s without a byte and send the request again, charged again: an answer that is not streamed ends before that. */
const TOTAL_MS = 540_000;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Versions on disk, verification state in memory, nothing about single requests kept at all. */
export function brokerStore(dir) {
  const disk = dir ? fileStore(dir) : memoryStore();
  const mem = memoryStore();
  const ops = (d, m) => ({
    get: (key) => (LASTING.has(key) ? d : m).get(key),
    set: (key, value) => (isActivityKey(key) ? Promise.resolve() : (LASTING.has(key) ? d : m).set(key, value)),
  });
  const transaction = (fn) => disk.transaction((d) => mem.transaction((m) => fn(ops(d, m))));
  return {
    ...ops(disk, mem),
    transaction,
    raiseTo: (key, n) => (LASTING.has(key) ? disk : mem).raiseTo(key, n),
  };
}

/** A failure on this side (nothing sent, or an answer that does not hold up) or a gateway code → ApiError. */
export function brokerError(e) {
  if (e instanceof ApiError) return e;
  const code = e instanceof ProtocolError || typeof e?.code === 'string' ? e.code : null;
  if (code === 'g0_unreachable') return new ApiError(503, 'gateway_unreachable', 'The IDYL gateway cannot be reached. Nothing was sent.', { type: 'server_error', retry: true });
  if (code === 'g0_store') return new ApiError(503, 'state_unreadable', 'The broker cannot read its state folder. Nothing was sent.', { type: 'server_error', retry: false });
  if (code?.startsWith('g0_')) return new ApiError(502, 'verification_failed', `The IDYL gateway did not pass verification (${code}). Nothing was sent.`, { type: 'server_error', retry: false });
  if (code === 'bad_evidence') return new ApiError(502, 'evidence_invalid', 'The answer came without valid evidence. Do not rely on it.', { type: 'server_error', retry: false });
  if (['cut', 'bad_frame'].includes(code)) return errorOf('provider_error');
  if (code === 'reverify') return errorOf('draining');
  return code && Object.hasOwn(ERROR_CODES, code) ? errorOf(code) : errorOf('internal');
}

/**
 * @param {object} o gatewayUrl, releaseKeys, threshold, minListVersion, quoteVerifier, stateDir (none: memory only)
 * → { server, client, verify() }
 */
export function createBroker({ gatewayUrl, releaseKeys, threshold = 1, minListVersion = 0, quoteVerifier, stateDir = null, transport, clientOptions = {}, totalMs = TOTAL_MS, catalogMs = CATALOG_MS }) {
  const client = createClient({ createProviderVerifiers, gatewayUrl, releaseKeys, threshold, minListVersion, quoteVerifier, store: brokerStore(stateDir), ...(transport ? { transport } : {}), ...clientOptions });
  const credential = (key) => (key ? { kind: 'api_key', value: key } : null);

  async function models(key) {
    let offerings = null;
    try {
      for await (const f of client.call('catalog', {}, { credential: credential(key) })) {
        if (f.t === 'error') throw errorOf(f.code);
        if (f.t === 'result') offerings = f.d.offerings;
      }
    } catch (e) {
      throw brokerError(e);
    }
    if (!offerings) throw errorOf('internal');
    known = { at: Date.now(), ids: new Map(offerings.map((o) => [o.id, o])) };
    return offerings;
  }
  let known = { at: 0, ids: new Map() };

  const api = createApi({
    models,
    authorize: async () => {}, // the gateway checks the key, inside the sealed request
    async chat({ key, payload, stream, res, responder, idempotencyKey, toolsFromHistory, picture, placeOf }) {
      if (idempotencyKey !== null) throw new ApiError(400, 'unsupported_parameter', 'Idempotency-Key works in the direct API only.', { param: 'Idempotency-Key', retry: false });
      try { checkSight(payload.messages); } catch (e) { throw errorOf('picture_refused', { param: placeOf(e.param), why: e.why }); } // the gateway's sealed refusal does not say why
      if (!known.ids.has(payload.offering) && Date.now() - known.at > CATALOG_MS / 60) await models(null);
      if (!known.ids.has(payload.offering)) throw modelNotFound();
      // what a model supports changes with its routes: an old list neither refuses these fields nor lets them be dropped
      const { tools, reasoning_effort } = payload.params ?? {};
      if ((tools || reasoning_effort !== undefined || picture) && Date.now() - known.at >= catalogMs) await models(null);
      refusedByModel(known.ids.get(payload.offering), payload, { toolsFromHistory, picture });
      const stop = new AbortController();
      res.on('close', () => { if (!res.writableFinished) stop.abort(); });
      const frames = client.call('chat', payload, { credential: credential(key), signal: stop.signal });
      let record = false; // the answer's signed record passed
      let proof = null; // what it says of the provider's end-of-answer proof
      let grade; // of the route that served, from the signed record; an older gateway does not state it
      const asked = ['stop', 'response_format'].find((p) => payload.params?.[p] !== undefined) ?? null;
      let refused = null;
      let out = null;
      const answer = () => (out ??= responder({
        requestId: () => frames.requestId,
        info: () => ({ ...(refused === 'bad_request' && asked ? { param: asked } : ['no_sight', 'picture_refused'].includes(refused) ? { param: picture } : {}), evidence: !record ? 'none' : VERIFIED.has(proof) ? 'verified' : 'unverified', ...(ROUTE_NAMES[grade] ? { route: ROUTE_NAMES[grade] } : {}) }),
      }));
      let late = false;
      const timer = stream ? null : setTimeout(() => { late = true; stop.abort(); answer().fail('total_timeout'); }, totalMs);
      try {
        for await (const f of frames) {
          if (f.t === 'evidence') { record = true; proof = f.bundle?.body?.proof; grade = f.bundle?.body?.proof_grade; } // yielded only after its signature and hashes passed
          if (f.t === 'error') refused = f.code;
          answer().frame(f);
        }
      } catch (e) {
        if (stop.signal.aborted) return;
        return answer().fail(brokerError(e));
      } finally {
        clearTimeout(timer);
      }
      if (late) return;
      answer().end();
    },
  });

  const server = http.createServer(async (req, res) => {
    // a web page that points a name of its own at 127.0.0.1 is refused here; it could not send a key anyway
    const host = String(req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
    if (!LOOPBACK.has(host)) return sendJson(res, 403, {}, new ApiError(403, 'not_local', 'This server answers only on this computer.').body());
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { return sendJson(res, 400, {}, errorOf('bad_request').body()); }
    if (await api(req, res, url)) return;
    sendJson(res, 404, {}, new ApiError(404, 'not_found', 'Not found. The API is under /v1.').body());
  });
  return { server, client, verify: () => client.verifyGateway() };
}
