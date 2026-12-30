// NEAR AI Cloud (grade e2e): requests go through NEAR's gateway CVM (TLS bound to its attestation, every later
// connection pinned to that key) and are encrypted end to end (E2EE v4) to the signing key of an attested model CVM;
// the answer is proven by that model key's signature over the exact request and response bytes (R-K1). Ported from
// an earlier IDYL reference client, which used @nearai/inference-sdk 0.4.0's
// InferenceClient; here the SDK's standalone verifiers are driven with IDYL's transport (hybrid post-quantum TLS
// only, I8), IDYL's quote, collateral and GPU verifiers (near-verify.js) and G4's TCB policy.
//
// check(route, ctx): one fresh 32-byte nonce;
//   1. GET /v1/attestation/report?nonce&signing_algo=ed25519&include_tls_fingerprint=true (no key) over hybrid TLS:
//      gateway quote (Intel DCAP, collateral from Phala's PCCS over hybrid TLS), event log → RTMR3, compose ↔
//      MRCONFIGID, report_data = sha256(signing address ‖ TLS SPKI) ‖ nonce, and the SPKI of this very connection
//      equals the attested one (G4 binding); TCB by the AcceptedList's policy; compose images checked;
//   2. GET /v1/attestation/report?model=…&provider=near&nonce (pinned to the gateway SPKI): each model attestation is
//      one machine: TDX quote, report_data = signing address ‖ nonce, signing public key = signing address (the E2EE
//      recipient and the response signer = enclave_key), NVIDIA GPUs through NRAS v4 with the same nonce, compose-
//      manager log (its own quote, same configuration), event log, OS registers. A machine on AMD SEV-SNP instead: the
//      AMD report in its dstack attestation, AMD's certificate chain and CRL (near-snp.js), same key and nonce binding,
//      same GPU check, compose bound by HOST_DATA; accepted only under a signed AMD minimum (G4);
//   3. facts → G4: measurements near-gateway-compose, near-gateway-os (MRTD:RTMR0:RTMR1:RTMR2), near-model-compose,
//      near-model-os (SNP: the launch measurement), near-model-workload (P4 / R-P6 H2: "<route model>|<compose files running, from the quote-bound
//      compose-manager log>@sha256"); the AcceptedList pins them (R-P3).
// chat(handle, request, signal, { key }): fields checked (near-fields.js), E2EE v4 to the model key, one POST pinned to
// the gateway SPKI, SSE decrypted event by event, raw request and response bytes kept; after [DONE] the completion
// signature is fetched (bounded retries, PROOF_FETCH) and verified over those bytes → proof valid / invalid / missing.
// image(handle, { prompt, size }, signal, { key }): one picture the same way (a route of kind 'image'): one POST, the whole answer
// decrypted, a picture or nothing, then the same signature over the exact bytes.
// recheck(evidenceBody, opts): the client's offline re-verification of one machine at the evidence's checked_at (R-K2).
import { speechAt } from '../speech.js';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { prepareE2eeChatRequest, prepareE2eeV4Request, verifyModelResponse } from '@nearai/inference-sdk';
import { PICTURE, pictureInfo } from '../../../../packages/idyl-protocol/src/pictures.js';
import { pqGet, pqRequest, pqFetch, readBody, BEFORE_WRITE_CODES } from '../pq-transport.js';
import { CheckFailed, ProviderError } from '../errors.js';
import { attestGpus, fetchJwks } from '../nras.js';
import { readChatStream, httpError, unreachableError, reportResponse } from '../openai-stream.js';
import { createRecordGate, sseDataRecords, drainAfterDone, splitAtDone } from '../sse.js';

/** True when `err` is `cause` or wraps it (error.cause chain). */
function causedBy(err, cause) {
  for (let e = err, i = 0; cause && e && i < 8; e = e.cause, i++) if (e === cause) return true;
  return false;
}
import { PROOF, PROOF_FETCH, TRANSPORT } from '../constants.js';
import { createPccsCollateral } from './near-collateral.js';
import { createQuoteVerifier, verifyGateway, verifyModel, SIGNING_ALGO, E2EE_VERSION } from '../../../../packages/idyl-provider-verify/src/near-verify.js';
import { factsOf } from '../../../../packages/idyl-provider-verify/src/near.js';
import { buildEvidence } from '../../../../packages/idyl-provider-verify/src/build-rule.js';

export { recheck } from '../../../../packages/idyl-provider-verify/src/near.js';
import { nearUpstreamBody } from './near-fields.js';

export const BASE = 'https://cloud-api.near.ai/v1';
/** Machines (model CVMs) kept per check (R-P2: one entry per machine seen). */
export const MAX_MACHINES = 8;
/** The whole encrypted answer: the picture in base64, then in hex. */
export const IMAGE_ANSWER_MAX_BYTES = 3 * PICTURE.MAX_BYTES;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const NOTHING = Object.freeze({ input_tokens: 0, output_tokens: 0 });
const hex = (b) => Buffer.from(b).toString('hex');
const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const lower = (s) => String(s ?? '').toLowerCase().replace(/^0x/, '');

export const gatewayReportUrl = (nonce, base = BASE) => `${base}/attestation/report?nonce=${nonce}&signing_algo=${SIGNING_ALGO}&include_tls_fingerprint=true`;
export const modelReportUrl = (model, nonce, base = BASE) =>
  `${base}/attestation/report?model=${encodeURIComponent(model)}&provider=near&nonce=${nonce}&include_tls_fingerprint=false&signing_algo=${SIGNING_ALGO}`;

const parseJson = (bytes, reason) => {
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new CheckFailed('fetch', reason);
  }
};

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * createModule(deps) — every dependency injectable for offline tests:
 *   get(url, opts) (pqGet), request(url, opts) (pqRequest), fetch (pqFetch: NRAS, PCCS), collateral ({ forKey }),
 *   nras(args) (attestGpus), jwks(now) → NVIDIA keys, random(n), e2ee.prepare (SDK prepareE2eeChatRequest), e2ee.image (prepareE2eeV4Request),
 *   verifyResponse (SDK verifyModelResponse), sleep(ms), qvl (dcap-qvl module), base (API base URL).
 */
export function createModule({
  get = pqGet,
  request = pqRequest,
  fetch = pqFetch,
  collateral = null,
  nras = attestGpus,
  jwks = null,
  random = crypto.randomBytes,
  e2ee = { prepare: prepareE2eeChatRequest, image: prepareE2eeV4Request },
  verifyResponse = verifyModelResponse,
  sleep = defaultSleep,
  qvl,
  base = BASE,
} = {}) {
  const coll = collateral ?? createPccsCollateral({ fetch });

  async function check(route, ctx) {
    const nonce = hex(random(32));
    const at = ctx.now();
    const quotes = createQuoteVerifier({ collateralFor: (k) => coll.forKey(k), at, qvl });

    let gw;
    try {
      gw = await get(gatewayReportUrl(nonce, base));
    } catch {
      throw new CheckFailed('fetch', 'gateway_unreachable');
    }
    const gwJson = parseJson(gw.bytes, 'gateway_json');
    const g = await verifyGateway({ json: gwJson, nonce, observedSpki: gw.tls.spki_sha256, quotes, tcbPolicy: ctx.tcbPolicy, at });

    let mr;
    try {
      // Pinned to the attested gateway key: the pin is checked in the handshake, before the request is written.
      mr = await get(modelReportUrl(route.upstream_model, nonce, base), { pinSpki: g.spki, headers: { 'x-no-aliasing': 'true' } });
    } catch {
      throw new CheckFailed('fetch', 'model_report_unreachable');
    }
    const mJson = parseJson(mr.bytes, 'model_json');
    const list = Array.isArray(mJson?.model_attestations) ? mJson.model_attestations : [];
    // Machines share one model key, so an unverified machine could serve a request encrypted to a verified key (I2):
    // every machine reported is verified, or the check fails closed.
    if (list.length > MAX_MACHINES) throw new CheckFailed('fetch', 'too_many_machines');
    if (list.length === 0) throw new CheckFailed('fetch', 'no_model_attestation');
    const group = gw.tls.group === mr.tls.group ? mr.tls.group : `mixed:${gw.tls.group}/${mr.tls.group}`;
    const binding = lower(mr.tls.spki_sha256) === g.spki; // the gateway binding itself was verified in verifyGateway

    const machines = await Promise.all(
      list.map(async (raw) => {
        const pre = { machine: lower(raw?.info?.instance_id) || lower(raw?.signing_address) || null, enclave_key: lower(raw?.signing_address) || undefined, tls: { group } };
        try {
          const m = await verifyModel({
            raw,
            nonce,
            quotes,
            tcbPolicy: ctx.tcbPolicy,
            at,
            model: route.upstream_model,
            gpu: (inputs) => nras({ nonce: inputs.nonce, arch: inputs.arch, evidenceList: inputs.evidenceList, fetch, now: ctx.now }),
          });
          return { m, raw };
        } catch (e) {
          return { error: e instanceof CheckFailed ? e : new CheckFailed('internal', 'verify_error'), facts: pre, key: lower(raw?.signing_address) };
        }
      }),
    );
    // One key, several CVMs: a request encrypted to a key may be served by any CVM holding it, so a key is usable only
    // if EVERY machine showing it passed. A cryptographic failure of one fails all machines sharing its key here; a
    // measurement outside the AcceptedList is judged by G4 in the core (core change for shared keys).
    const failedKeys = new Map();
    for (const r of machines) if (r.error && r.key) failedKeys.set(r.key, r.error);
    for (const r of machines) {
      const e = !r.error && failedKeys.get(r.m.key);
      if (e) Object.assign(r, { error: new CheckFailed(e.term, `shared_key:${e.reason}`), facts: { machine: r.m.instance, enclave_key: r.m.key, tls: { group } } });
    }
    // The reference refuses the model when any of its model TEEs fails (every model attestation must pass), whatever
    // key it holds: one failing machine fails the route's whole check here too.
    const first = machines.find((r) => r.error)?.error;
    if (first) {
      for (const r of machines) if (!r.error) Object.assign(r, { error: new CheckFailed(first.term, `other_machine:${first.reason.replace(/^(shared_key|other_machine):/, '')}`), facts: { machine: r.m.instance, enclave_key: r.m.key, tls: { group } } });
    }
    const collateralUsed = Object.fromEntries(quotes.collateral);
    for (const r of machines) if (!r.error) r.facts = factsOf({ g, m: r.m, nonce, echoed: lower(r.raw.request_nonce), at, group, binding });
    // R-P3 build rule: values the signed list does not name. Only here is anything fetched (near-builds.js), so a machine whose
    // values are all listed never waits for it. Whether they are accepted is still G4's word, with every other term. A machine that is
    // still being judged is `pending`: neither used nor failed, and ctx.later is called when it is known.
    if (ctx.builds) {
      const ready = machines.filter((r) => !r.error);
      const judged = await ctx.builds.judgeAll(ready.map((r) => ({ key: r.m.key, facts: r.facts, g, m: r.m })), { entries: ctx.entries ?? [], route: { model: route.upstream_model }, later: ctx.later });
      ready.forEach((r, i) => (judged[i] ? Object.assign(r.facts, judged[i]) : (r.pending = true)));
    }
    return {
      machines: machines.map((r) => {
        if (r.error) return r;
        if (r.pending) return { pending: true, facts: r.facts };
        const { m, raw } = r;
        const build = buildEvidence(r.facts.releases ?? {});
        return {
          facts: r.facts,
          handle: { base, spki: g.spki, key: m.key, signer: m.signer, upstream: route.upstream_model },
          data: {
            v: 1,
            base,
            model: route.upstream_model,
            nonce,
            gateway: { report: gwJson, spki: lower(gw.tls.spki_sha256), group: gw.tls.group },
            attestation: raw,
            nras: m.gpu.tokens,
            ...(m.gpu.keys ? { nras_keys: m.gpu.keys } : {}), // replaces the whole JWKS (never used by the client)
            ...(m.gpu.crl ? { nras_crl: m.gpu.crl } : {}),
            collateral: collateralUsed,
            ...(build ? { build } : {}), // what was compared with and the proofs, so that an app can judge the same again
          },
        };
      }),
    };
  }

  /** One signature lookup: the signature, null (not there yet / unavailable) or 'stop' (will not appear). */
  async function lookupSignature(handle, id, key) {
    let r;
    try {
      r = await request(`${handle.base}/signature/${encodeURIComponent(id)}?signing_algo=${SIGNING_ALGO}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
        pinSpki: handle.spki,
      });
    } catch {
      return null;
    }
    let bytes;
    try {
      bytes = await readBody(r.body, 1 << 20);
    } catch {
      return null;
    }
    if (r.status === 404 || r.status === 429 || r.status >= 500) return null;
    if (r.status !== 200) return 'stop'; // 401/403/400: retrying cannot help
    let j;
    try {
      j = JSON.parse(bytes.toString('utf8'));
    } catch {
      return null;
    }
    if (typeof j?.error_code === 'string') return null; // signature not available yet
    if (typeof j?.text !== 'string' || typeof j?.signature !== 'string' || typeof j?.signing_address !== 'string' || !['provider_tee', 'gateway'].includes(j?.signature_kind)) return null;
    return { kind: j.signature_kind, signedText: j.text, signature: j.signature, signer: { signingAlgo: j.signing_algo, signingAddress: j.signing_address } };
  }

  /** R-K1: bounded retries (PROOF_FETCH), then verify over the raw bytes. → { proof, signer? } */
  async function proofFor(handle, id, key, requestBody, responseBody, signal) {
    if (!id) return { proof: PROOF.MISSING };
    const t0 = Date.now();
    let last = null;
    for (let i = 0; i < PROOF_FETCH.ATTEMPTS; i++) {
      if (i > 0) {
        const delay = PROOF_FETCH.FIRST_DELAY_MS * i;
        if (Date.now() - t0 + delay > PROOF_FETCH.MAX_TOTAL_MS || signal?.aborted) break;
        await sleep(delay);
      }
      const s = await lookupSignature(handle, id, key);
      if (s === 'stop') break;
      if (s) last = s;
      if (s?.kind === 'provider_tee') break; // a gateway-only signature may be followed by the model's: try again
    }
    if (!last || last.kind !== 'provider_tee') return { proof: PROOF.MISSING }; // gateway-only is never `valid`
    if (last.signer.signingAlgo !== SIGNING_ALGO || lower(last.signer.signingAddress) !== handle.key) return { proof: PROOF.INVALID };
    try {
      verifyResponse({ requestBody: new Uint8Array(requestBody), responseBody: new Uint8Array(responseBody), signature: last, attestation: { signer: handle.signer } });
    } catch {
      return { proof: PROOF.INVALID };
    }
    return { proof: PROOF.VALID, signer: handle.key };
  }

  // Not used by any route of the release. Before it is: send `cacheSalt` (cache-salt.js), as the other two do; now it is dropped.
  function chat(handle, req, signal, { key, onResponse }) {
    return (async function* () {
      const plain = nearUpstreamBody(req, handle.upstream); // refuses unsupported fields before anything is sent
      let prepared;
      let requestBody;
      try {
        const r0 = new Request(`${handle.base}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(plain) });
        prepared = await e2ee.prepare({ request: r0, modelKey: { signingAlgo: SIGNING_ALGO, publicKey: handle.key }, version: E2EE_VERSION });
        requestBody = Buffer.from(await prepared.request.arrayBuffer());
      } catch {
        throw new ProviderError('error', NOTHING); // nothing sent
      }
      const headers = {};
      for (const [k, v] of prepared.request.headers) headers[k] = v;
      if (headers['x-encryption-version'] !== String(E2EE_VERSION) || lower(headers['x-model-pub-key']) !== handle.key) throw new ProviderError('error', NOTHING);
      Object.assign(headers, { authorization: `Bearer ${key}`, accept: 'text/event-stream', 'accept-encoding': 'identity' });

      let res;
      try {
        res = await request(`${handle.base}/chat/completions`, { method: 'POST', headers, body: requestBody, signal, pinSpki: handle.spki, idleTimeoutMs: TRANSPORT.ANSWER_IDLE_TIMEOUT_MS });
      } catch (e) {
        if (signal?.aborted) {
          yield { type: 'final', proof: PROOF.NONE_PARTIAL, provider_request_id: null };
          return;
        }
        if (e?.code === 'tls_pin') {
          const err = new ProviderError('rejected', NOTHING, 'tls_pin');
          err.binding = true; // G4 binding failed at request time: api drops the route's entries
          throw err;
        }
        // Before the body was written: nothing billed. Later: the provider may have started, usage unknown (R-B0).
        throw BEFORE_WRITE_CODES.has(e?.code) ? unreachableError() : new ProviderError('error');
      }
      reportResponse(onResponse, res); // (R-P7: the API reads rate-limit headers per key)
      if (res.status !== 200) {
        const said = await readBody(res.body, 1 << 20).catch(() => null); // never logged (R-G10)
        // 4xx (incl. 429): refused before inference, nothing billed. 5xx: usage unknown.
        throw httpError(res.status, said);
      }

      // Keep the raw (encrypted) bytes exactly as received: the model signs their hash. The SDK gets them through a
      // record gate (src/sse.js): it never sees a partial record, so a cut ends the stream cleanly without its end.
      const raw = [];
      const released = [];
      const gate = createRecordGate('sse');
      let transportError = null;
      let drainCut = false;
      const release = () => {
        res.body?.destroy?.();
        res.destroy?.();
      };
      const tap = async function* () {
        const src = res.body[Symbol.asyncIterator]();
        try {
          for (;;) {
            let step;
            try {
              step = await src.next(); // only a failure to read the source is a transport error
            } catch (e) {
              transportError = e; // the connection failed: a cut, whatever the SDK makes of it
              throw e;
            }
            if (step.done) break;
            const b = Buffer.from(step.value);
            raw.push(b);
            let out;
            try {
              out = gate.push(b);
            } catch (e) {
              transportError = e; // an endless record: the stream is refused as broken, not as a mismatch
              throw e;
            }
            if (out) {
              // The answer ends at [DONE]: only the bytes up to it reach the SDK. The rest of the response (in this
              // read or later ones) is read for the signed hash only, bounded: a provider holding the connection open
              // is not waited for (then the answer counts as cut).
              const cutAt = splitAtDone(out, 'sse', gate.released === out.length);
              const pass = cutAt ? cutAt.head : out;
              released.push(pass);
              yield pass;
              if (cutAt) {
                const d = await drainAfterDone(src, (x) => raw.push(x), { already: cutAt.tail.length + gate.pending() });
                if (!d.complete) drainCut = true;
                release();
                return;
              }
            }
          }
          let last;
          try {
            last = gate.end();
          } catch (e) {
            transportError = e;
            throw e;
          }
          if (last) {
            released.push(last);
            yield last;
          }
        } finally {
          await src.return?.().catch(() => {});
        }
      };
      let decrypted;
      try {
        const ct = Array.isArray(res.headers?.['content-type']) ? res.headers['content-type'][0] : res.headers?.['content-type'];
        const enc = new Response(Readable.toWeb(Readable.from(tap())), { status: 200, headers: { 'content-type': ct ?? '' } });
        decrypted = await prepared.decryptResponse(enc);
      } catch {
        res.destroy?.();
        throw new ProviderError('error');
      }
      // R-K1: an event that fails decryption/authentication mid-stream means the answer does not match its proof.
      let verifyFailed = false;
      const plainBody = (async function* () {
        try {
          for await (const c of decrypted.body) yield c;
        } catch (e) {
          // Every record the SDK saw was complete (the gate), so any failure is a mismatch (invalid), except:
          // the connection failed, or the SDK reports the authenticated end missing (`encrypted_end`) while no end
          // record was ever passed to it (the stream was cut before it, or [DONE] came without it). An end record that
          // was passed and failed, or a cut between a valid end and [DONE], counts as invalid (fail closed).
          const v = e?.name === 'VerificationError' ? e : e?.cause?.name === 'VerificationError' ? e.cause : null;
          const endSent = sseDataRecords(released).some((d) => {
            try {
              const j = JSON.parse(d);
              return !!j && typeof j === 'object' && Object.hasOwn(j, 'encrypted_end');
            } catch {
              return false;
            }
          });
          const endMissing = v?.failure?.details?.field === 'encrypted_end' && !endSent;
          // An authenticated `encrypted_abort` is the provider failing mid-answer: an error, not a mismatch.
          const providerAbort = e?.name === 'ApiError' && e.failure?.code === 'api.stream_aborted';
          if (!causedBy(e, transportError) && !signal?.aborted && !endMissing && !providerAbort) verifyFailed = true;
          release(); // the SDK stopped: close the connection now (the tap may be parked in a read)
          throw e;
        }
      })();
      const it = readChatStream(plainBody, { signal });
      let r;
      try {
        for (;;) {
          r = await it.next();
          if (r.done) break;
          yield r.value;
        }
      } catch (e) {
        release();
        if (verifyFailed && !signal?.aborted) {
          yield { type: 'final', usage: e?.usage, provider_request_id: null, proof: PROOF.INVALID, hashes: { request_sha256: sha256hex(requestBody), response_sha256: sha256hex(Buffer.concat(raw)) } };
          return;
        }
        throw e;
      } finally {
        if (!r?.done) release(); // the consumer stopped early (or a failure): never leave the connection open
      }
      const { done, state } = r.value;
      if (drainCut && !signal?.aborted) throw new ProviderError('error', state.usage ?? undefined); // response never ended
      const responseBody = Buffer.concat(raw);
      const hashes = { request_sha256: sha256hex(requestBody), response_sha256: sha256hex(responseBody) };
      if (signal?.aborted) {
        yield { type: 'final', usage: state.usage ?? undefined, provider_request_id: state.id, proof: PROOF.NONE_PARTIAL, hashes };
        return;
      }
      if (!done) throw new ProviderError('error', state.usage ?? undefined);
      const p = await proofFor(handle, state.id, key, requestBody, responseBody, signal);
      yield { type: 'final', usage: state.usage ?? undefined, provider_request_id: state.id, finish_reason: state.finish, proof: p.proof, ...(p.signer ? { signer: p.signer } : {}), hashes };
    })();
  }

  /** One picture. Yields { type: 'delta', image: { bytes, type, width, height }, tokens } once, then `final` as chat does. */
  async function* image(handle, req, signal, { key, onResponse }) {
    const url = `${handle.base}/images/generations`;
    let prepared;
    let requestBody;
    const headers = {};
    try {
      const plain = { model: handle.upstream, prompt: req.prompt, n: 1, size: req.size, response_format: 'b64_json' };
      const r0 = new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(plain) });
      prepared = await e2ee.image({ request: r0, modelKey: { signingAlgo: SIGNING_ALGO, publicKey: handle.key } });
      requestBody = Buffer.from(await prepared.request.arrayBuffer());
      for (const [k, v] of prepared.request.headers) headers[k] = v;
    } catch {
      throw new ProviderError('error', NOTHING); // nothing sent
    }
    if (headers['x-encryption-version'] !== String(E2EE_VERSION) || lower(headers['x-model-pub-key']) !== handle.key) throw new ProviderError('error', NOTHING);
    Object.assign(headers, { authorization: `Bearer ${key}`, accept: 'application/json', 'accept-encoding': 'identity' });
    const cut = { type: 'final', proof: PROOF.NONE_PARTIAL, provider_request_id: null };
    let res;
    try {
      res = await request(url, { method: 'POST', headers, body: requestBody, signal, pinSpki: handle.spki });
    } catch (e) {
      if (signal?.aborted) return void (yield cut);
      if (e?.code === 'tls_pin') throw Object.assign(new ProviderError('rejected', NOTHING, 'tls_pin'), { binding: true });
      throw BEFORE_WRITE_CODES.has(e?.code) ? unreachableError() : new ProviderError('error');
    }
    reportResponse(onResponse, res);
    if (res.status !== 200) throw httpError(res.status, await readBody(res.body, 1 << 20).catch(() => null)); // never logged (R-G10)
    let responseBody;
    try {
      responseBody = await readBody(res.body, IMAGE_ANSWER_MAX_BYTES);
    } catch {
      if (signal?.aborted) return void (yield cut);
      throw new ProviderError('error');
    }
    const hashes = { request_sha256: sha256hex(requestBody), response_sha256: sha256hex(responseBody) };
    let answer;
    try {
      const enc = new Response(responseBody, { status: 200, headers: { 'content-type': 'application/json' } });
      answer = await (await prepared.decryptResponse(enc)).json();
    } catch {
      // Whole, and not from the key we sent to: it does not match its proof (R-K1).
      if (!signal?.aborted) yield { type: 'final', provider_request_id: null, proof: PROOF.INVALID, hashes };
      else yield cut;
      return;
    }
    const b64 = Array.isArray(answer?.data) && answer.data.length === 1 ? answer.data[0]?.b64_json : null;
    const bytes = typeof b64 === 'string' && b64.length <= Math.ceil(PICTURE.MAX_BYTES / 3) * 4 && BASE64.test(b64) ? Buffer.from(b64, 'base64') : null;
    const info = bytes && pictureInfo(bytes);
    if (!info) throw new ProviderError('error', NOTHING); // no picture, nothing to charge
    yield { type: 'delta', image: { bytes, ...info }, tokens: PICTURE.UNITS };
    const id = typeof answer.id === 'string' ? answer.id : null;
    const p = await proofFor(handle, id, key, requestBody, responseBody, signal);
    yield { type: 'final', usage: { input_tokens: 0, output_tokens: PICTURE.UNITS }, provider_request_id: id, proof: p.proof, ...(p.signer ? { signer: p.signer } : {}), hashes };
  }

  /** One recording: NEAR's gateway enclave opens it (its body encryption refuses this endpoint), so the route is relay grade. */
  const speech = (handle, req, signal, ctx) => speechAt({ request, url: `${handle.base}/audio/transcriptions`, upstream: handle.upstream, spki: handle.spki }, req, signal, ctx);

  return { name: 'near', check, chat, image, speech };
}
