// Tinfoil (grade e2e): the request goes straight to one attested model enclave over hybrid PQ TLS pinned to the
// key the enclave's attestation endorses (no Tinfoil gateway or router; as an earlier IDYL reference client).
// The proof of each answer is that pinned channel: proof `channel_only` (R-K1). Ported from the reference:
// discovery is untrusted (it only proposes hosts), attestation decides; GPU through NVIDIA NRAS bound to the same nonce.
//
// Per machine (replica host), check():
//   1. nonce (32 random bytes) → GET https://<host>/.well-known/tinfoil-attestation?nonce=<hex> over hybrid TLS
//      (records the connection's TLS group and SPKI);
//   2. verifyDocument (packages/idyl-provider-verify, shared with the client re-check): @tinfoilsh/verifier
//      verifyV3At(doc, nonce, { project }, now): CPU quote (AMD SEV-SNP or Intel TDX), Sigstore provenance of code,
//      config and platform, freshness, policy (measurements vs the release), nonce binding;
//      config from Tinfoil's public registry and the catalog's project (reference: VerificationCheck);
//   3. binding: the endorsed TLS key fingerprint = the SPKI of the connection the document came over (and every later
//      connection is pinned to it);
//   4. GPU: the device evidence's sha256 = the hash endorsed in the CPU evidence; every NVIDIA GPU, same nonce,
//      verified by NRAS v4 (src/nras.js);
//   5. facts → G4 (evaluateMachine, packages/idyl-provider-verify/src/g4.js): measurements tinfoil-config-digest
//      (R-P6: config digest pinned) and tinfoil-code-digest, checked against the AcceptedList.
// A route of kind `speech` goes to Tinfoil's router enclave instead, because the model hosts take no connection from outside
// (relay grade): the same steps for that one host, with verifyRouter and no GPU.
// chat(): one POST over a fresh connection pinned to that SPKI; streaming; usage from the last chunk.
import crypto from 'node:crypto';
import { pqGet, pqRequest, readBody, pqFetch, BEFORE_WRITE_CODES } from '../pq-transport.js';
import { CheckFailed, ProviderError } from '../errors.js';
import { attestGpus } from '../nras.js';
import { sightMessages } from '../sight.js';
import { upstreamBody, readChatStream, reportedUsage, streamError, httpError, unreachableError, reportResponse } from '../openai-stream.js';
import { PROOF, TRANSPORT } from '../constants.js';
import { speechAt } from '../speech.js';
import { TINFOIL_ROUTER_IDENTITY } from '../../../../packages/idyl-protocol/src/lists.js';
import { verifyDocument, verifyRouter, defaultTinfoilVerifier, PROJECT_RE } from '../../../../packages/idyl-provider-verify/src/tinfoil.js';

export { snpCpu, parseDocument, gpuEvidenceOf, verifyDocument, verifyRouter } from '../../../../packages/idyl-provider-verify/src/tinfoil.js';

export const CATALOG_URL = 'https://inference-gateway.tinfoil.sh/catalog';
const HOST_RE = /^[a-z0-9-]+\.tinfoil\.containers\.tinfoil\.dev$/;
/** The router's one public name. */
export const ROUTER_HOST = 'inference.tinfoil.sh';
const MAX_REPLICAS = 3;
const MAX_HOSTS_TRIED = 12;
const ATTESTATION_CONNECT_MS = 8_000;
const CATALOG_TTL_MS = 10 * 60_000;

// Tinfoil account API (https://docs.tinfoil.sh/api-reference/account/list-requests.md, read 2026-12-15): admin key,
// newest first, 100 per page, cursor paging. The window is wide (±60 s) and the matcher applies the real skew.
const BILLING_URL = 'https://api.tinfoil.sh/api/billing/requests';
const USAGE_WINDOW_MS = 60_000;
const USAGE_MAX_PAGES = 20;

// reasoning_effort values a request may carry (as NEAR and Phala); any other is refused before any POST.
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'max', 'xhigh'];

/** Request options that turn on a Tinfoil paid extra or anything beyond plain model Q&A (refused before any POST). */
export function paidExtra(req) {
  for (const k of ['web_search_options', 'web_search', 'file_search', 'documents', 'attachments', 'plugins', 'modalities', 'audio']) if (req?.[k] !== undefined) return true;
  if (Array.isArray(req?.tools) && req.tools.some((t) => t?.type !== 'function')) return true;
  return false;
}

const hex = (b) => Buffer.from(b).toString('hex');

export function createModule({ fetch = pqFetch, get = pqGet, request = pqRequest, verifier = null, nras = attestGpus, random = crypto.randomBytes } = {}) {
  let catalog = null; // { at, models: Map(id → { project, hosts }) }

  async function loadCatalog(now) {
    if (catalog && now - catalog.at < CATALOG_TTL_MS) return catalog.models;
    let j;
    try {
      const { bytes } = await get(CATALOG_URL);
      j = JSON.parse(bytes.toString('utf8'));
    } catch {
      throw new CheckFailed('fetch', 'catalog_unavailable');
    }
    const models = new Map();
    for (const [id, e] of Object.entries(j ?? {})) {
      if (!PROJECT_RE.test(e?.project ?? '')) continue;
      const hosts = (Array.isArray(e.hosts) ? e.hosts : []).filter((h) => typeof h === 'string' && HOST_RE.test(h));
      if (hosts.length) models.set(id, { project: e.project, hosts });
    }
    catalog = { at: now, models };
    return models;
  }

  async function checkHost(host, project, ctx, router = false) {
    const nonce = random(32);
    const at = ctx.now();
    let fetched;
    try {
      fetched = await get(`https://${host}/.well-known/tinfoil-attestation?nonce=${hex(nonce)}`, { max: 32 * 1024 * 1024, connectTimeoutMs: ATTESTATION_CONNECT_MS });
    } catch {
      return null; // unreachable replica (many accept only Tinfoil's gateway): skipped, never replaced by it
    }
    const facts = { machine: host, tls: { group: fetched.tls.group } };
    try {
      const how = { verifier: verifier ?? (await defaultTinfoilVerifier()), nonce, when: new Date(at), tcbPolicy: ctx.tcbPolicy };
      const v = router ? await verifyRouter(fetched.bytes, how) : await verifyDocument(fetched.bytes, {
        ...how,
        project,
        gpu: (arch, list, nonceHex) => nras({ nonce: nonceHex, arch, evidenceList: list, fetch, now: ctx.now }),
      });
      Object.assign(facts, v.facts, { nonce: { ...v.facts.nonce, at }, binding: v.tlsFp === fetched.tls.spki_sha256 });
      return {
        facts,
        handle: { host, spki: v.tlsFp, upstream: null },
        data: { host, project, nonce: hex(nonce), document: Buffer.from(fetched.bytes).toString('base64'), ...(router ? {} : { nras: v.gpuTokens }), ...(v.gpuKeys ? { nras_keys: v.gpuKeys } : {}), ...(v.gpuCrl ? { nras_crl: v.gpuCrl } : {}) },
      };
    } catch (e) {
      return { error: e instanceof CheckFailed ? e : new CheckFailed('internal', 'verify_error'), facts };
    }
  }

  return {
    name: 'tinfoil',
    marksSend: true, // chat calls onSend only after the pinned connection is established
    async check(route, ctx) {
      if (route.kind === 'speech') {
        if (route.project !== TINFOIL_ROUTER_IDENTITY.project) throw new CheckFailed('measurement', 'project_not_pinned');
        const r = await checkHost(ROUTER_HOST, route.project, ctx, true);
        if (!r) throw new CheckFailed('fetch', 'router_unreachable');
        if (r.handle) r.handle.upstream = route.upstream_model;
        return { machines: [r] };
      }
      const models = await loadCatalog(ctx.now());
      const m = models.get(route.upstream_model);
      if (!m) throw new CheckFailed('fetch', 'model_not_in_catalog');
      // G4 measurement / R-P6: the Tinfoil project (whose config digest the attestation proves) is pinned per route in
      // the measured route config; the catalog only says where replicas are. Unpinned or different → fail closed.
      if (typeof route.project !== 'string') throw new CheckFailed('measurement', 'project_not_pinned');
      if (m.project !== route.project) throw new CheckFailed('measurement', 'catalog_project_mismatch');
      // Every listed replica in parallel (bounded by the gateway's 60 s call limit); unreachable ones are skipped.
      // Up to MAX_REPLICAS that answered are kept, each checked on its own (R-P2: one entry per machine seen).
      const settled = await Promise.all(m.hosts.slice(0, MAX_HOSTS_TRIED).map((h) => checkHost(h, m.project, ctx)));
      const results = settled.filter(Boolean).slice(0, MAX_REPLICAS);
      for (const r of results) if (r.handle) r.handle.upstream = route.upstream_model;
      if (results.length === 0) throw new CheckFailed('fetch', 'no_reachable_replica');
      return { machines: results };
    },

    chat(handle, req, signal, { key, route, onResponse, onSend, cacheSalt }) {
      return (async function* () {
        // Policy 2026-12-15 (11): Tinfoil is used for model question and answer only; a paid extra (web search,
        // documents, any non-function tool) is refused before any POST, so Tinfoil's export covers all it bills.
        if (paidExtra(req)) throw new ProviderError('rejected', { input_tokens: 0, output_tokens: 0 }, 'paid_extra');
        const effort = req?.reasoning_effort;
        if (effort !== undefined && !EFFORTS.includes(effort)) throw new ProviderError('rejected', { input_tokens: 0, output_tokens: 0 }, 'effort');
        const messages = sightMessages(req, route); // pictures only on a route that sees; without any, the same list
        const body = Buffer.from(JSON.stringify(upstreamBody({ ...req, messages }, handle.upstream, { ...(effort === undefined ? {} : { reasoning_effort: effort }), ...(cacheSalt ? { cache_salt: cacheSalt } : {}) })));
        // R-B4, R-FC4: a refusal by our own checks or a failed connection never spent a trial slot.
        // The first byte may leave only after the gateway made the forward durable.
        const writeMs = () => {
          try {
            onSend?.();
            return Infinity;
          } catch {
            return 0;
          }
        };
        let res;
        try {
          res = await request(`https://${handle.host}/v1/chat/completions`, {
            method: 'POST',
            headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'text/event-stream' },
            body,
            signal,
            writeMs,
            pinSpki: handle.spki, // G4 binding: every connection pinned to the attested key, checked before the body
            idleTimeoutMs: TRANSPORT.ANSWER_IDLE_TIMEOUT_MS,
          });
        } catch (e) {
          if (signal?.aborted) {
            yield { type: 'final', proof: PROOF.NONE_PARTIAL, provider_request_id: null };
            return;
          }
          if (e?.code === 'write_refused') throw new ProviderError('rejected', { input_tokens: 0, output_tokens: 0 }, 'not_marked');
          // Connect-stage failures happen before the POST is written: nothing sent, nothing billed. Any later failure
          // may come after the body was sent, so usage stays unknown.
          if (e?.code === 'tls_pin') {
            const err = new ProviderError('rejected', { input_tokens: 0, output_tokens: 0 }, 'tls_pin');
            err.binding = true; // G4 binding failed at request time: api drops the route's entries
            throw err;
          }
          throw BEFORE_WRITE_CODES.has(e?.code) ? unreachableError() : new ProviderError('error');
        }
        reportResponse(onResponse, res); // (R-P7: the API reads rate-limit headers per key)
        if (res.status !== 200) {
          const said = await readBody(res.body, 1 << 20).catch(() => null); // never logged (R-G10)
          // 4xx (incl. 429): refused before inference, nothing billed. 5xx: the provider may have started, usage unknown.
          throw httpError(res.status, said);
        }
        const it = readChatStream(res.body, { signal });
        let r;
        for (;;) {
          r = await it.next();
          if (r.done) break;
          yield r.value;
        }
        const { done, hash, state } = r.value;
        if (signal?.aborted) {
          yield { type: 'final', ...reportedUsage(state), provider_request_id: state.id, proof: PROOF.NONE_PARTIAL, hashes: { response_sha256: hash } };
          return;
        }
        if (!done) throw streamError(state);
        yield { type: 'final', ...reportedUsage(state), provider_request_id: state.id, finish_reason: state.finish, proof: PROOF.CHANNEL_ONLY, hashes: { response_sha256: hash } };
      })();
    },

    speech: (handle, req, signal, ctx) => speechAt({ request, url: `https://${handle.host}/v1/audio/transcriptions`, upstream: handle.upstream, spki: handle.spki }, req, signal, ctx),

    /**
     * R-B4 (b), policy 2026-12-15 (9): the provider's usage record for one forwarded request, matched by key +
     * model + time (the ledger's matcher). q: { route, provider_key_id, forwarded_at, billing: { adminKey, publicIds:
     * { <key id>: <Tinfoil key public_id> }, match }, alert }. → usage | null (not found yet / fetch failed: the
     * ledger retries) | 'unmatchable' (ambiguous: the ledger moves on at 15 min) | 'unsupported' (no admin key, matcher or public id).
     */
    async usageRecord({ route, provider_key_id, forwarded_at, billing, alert = () => {} } = {}) {
      const b = billing ?? {};
      const publicId = b.publicIds?.[provider_key_id];
      if (typeof b.adminKey !== 'string' || !b.adminKey || typeof b.match !== 'function' || typeof publicId !== 'string' || !/^[0-9a-f]{64}$/.test(publicId)) return 'unsupported';
      if (!Number.isSafeInteger(forwarded_at) || forwarded_at <= 0) return 'unsupported'; // retrying would not help
      const q = new URLSearchParams({ start: new Date(forwarded_at - USAGE_WINDOW_MS).toISOString(), end: new Date(forwarded_at + USAGE_WINDOW_MS).toISOString(), model: route.upstream_model, key_id: publicId });
      const rows = [];
      let cursor = null;
      for (let page = 0; page < USAGE_MAX_PAGES; page++) {
        if (cursor) q.set('cursor', cursor);
        let bytes;
        try {
          ({ bytes } = await get(`${BILLING_URL}?${q}`, { headers: { authorization: `Bearer ${b.adminKey}`, accept: 'application/json' } }));
        } catch (e) {
          // status code only (never the key, the URL or the body): a 401/403 means the admin key is wrong or lacks rights
          alert('usage_record_fetch_failed', { route: route.id, status: typeof e?.code === 'string' ? e.code.slice(0, 16) : 'error' });
          return null;
        }
        let j;
        try {
          j = JSON.parse(Buffer.from(bytes).toString('utf8'));
        } catch {
          alert('usage_record_fetch_failed', { route: route.id, status: 'bad_json' });
          return null;
        }
        if (!Array.isArray(j?.requests)) {
          alert('usage_record_fetch_failed', { route: route.id, status: 'bad_shape' });
          return null;
        }
        rows.push(...j.requests);
        cursor = typeof j.next_cursor === 'string' && j.next_cursor ? j.next_cursor : null;
        if (!cursor) break;
        if (page === USAGE_MAX_PAGES - 1) {
          alert('usage_record_too_many_rows', { route: route.id }); // not all rows seen: never guess
          return null;
        }
      }
      const m = b.match(rows, { model: route.upstream_model, forwarded_at });
      // Policy 2026-12-15 (13): an ambiguous match never resolves by waiting → 'unmatchable' (the ledger applies
      // R-B4 (c)/(d) 15 min after the forward); same contract as the ledger's provider-records.js usageRecordResult.
      if (m?.ambiguous) {
        alert('usage_record_ambiguous', { route: route.id, rows: m.ambiguous });
        return 'unmatchable';
      }
      return m?.usage ?? null;
    },
  };
}
