// The OpenAI-compatible API (GET /v1/models, POST /v1/chat/completions) on one DNS name of this gateway.
//
// The request arrives over TLS that ends in this enclave, not in a sealed envelope: the client library proves nothing
// about the enclave by itself. Everything behind that is the sealed chat's own path (gateway.js handlePlain): the same
// account checks, limits, reservation, provider checks, one POST, one settlement, records with no text.
//
// Measured config, absent = this API is off and nothing below runs:
//   "plain_api": { "name": "api.example.com", "tls_groups": ["X25519MLKEM768", "X25519"] }
//   name        one of tls.also. The API answers only on connections made to this name (TLS SNI).
//   tls_groups  the key exchanges that name accepts, best first; the hybrid one is always first and always preferred.
//               ["X25519MLKEM768"]: hybrid only, like every other name. Only this name's TLS context ever has more.
// A name that accepts more than hybrid serves this API and the public documents, never the web chat, sealed requests or
// the operator's endpoint, so no other traffic can reach the weaker listener.
import { P, ERR } from './protocol.js';
import { createApi, errorOf, modelNotFound, refusedByModel, ROUTE_NAMES } from '../../../packages/idyl-openai/src/index.js';

const HYBRID = P.HYBRID_TLS_GROUPS;
const CLASSICAL_ALLOWED = Object.freeze(['X25519']);

/** The measured `plain_api` → { name, groups (OpenSSL list), hybridOnly } or null when absent. Throws on anything else. */
export function plainApiOf(config) {
  const v = config?.plain_api;
  if (v === undefined) return null;
  if (v === null || typeof v !== 'object' || Object.keys(v).sort().join() !== 'name,tls_groups') throw new Error('plain_api: { name, tls_groups }');
  const also = config.tls?.also ?? [];
  if (typeof v.name !== 'string' || !also.includes(v.name)) throw new Error('plain_api.name must be one of tls.also');
  const g = v.tls_groups;
  const classical = Array.isArray(g) ? g.slice(HYBRID.length) : null;
  if (!classical || HYBRID.some((x, i) => g[i] !== x) || new Set(g).size !== g.length || !classical.every((x) => CLASSICAL_ALLOWED.includes(x))) throw new Error('plain_api.tls_groups: the hybrid groups first, then at most X25519');
  // the web chat's own name (the first of tls.also) and Desktop's stay hybrid-only, whatever this section says
  if (classical.length > 0 && v.name === also[0]) throw new Error('plain_api: the first name of tls.also is the web chat and stays hybrid-only');
  // "/" (OpenSSL 3.5): a client that knows the hybrid group is asked for it even when it guessed another first
  return { name: v.name, groups: [HYBRID.join(':'), ...(classical.length ? [classical.join(':')] : [])].join('/'), hybridOnly: classical.length === 0 };
}

/** → handle(req, res, url, bodies) → whether it answered. bodies: the server's budget for large bodies (body-budget.js). */
export function createPlainApi({ gateway }) {
  const { perMinute, burst, refillPerSec } = gateway.rateLimit;
  const cred = (key) => ({ kind: 'api_key', value: key });

  return createApi({
    models: (key) => gateway.plainCatalog(key ? cred(key) : null),
    refused: (code) => gateway.plainRefused?.(code),
    async authorize(key) {
      const code = await gateway.plainAuth(cred(key));
      if (code) throw errorOf(code, { topups: gateway.topupsNow() });
    },
    async chat({ key, payload, stream, req, res, responder, idempotencyKey, toolsFromHistory, placeOf }) {
      if (!gateway.offers(payload.offering)) throw modelNotFound();
      // that a model does not see is for the gateway to say: there the request counts in the key's limit (R-P7)
      refusedByModel((await gateway.plainCatalog(cred(key))).find((o) => o.id === payload.offering), payload, { toolsFromHistory });
      const info = {};
      let out = null;
      // made at the first use: the request id exists only once handlePlain has made it
      const answer = () => (out ??= responder({
        requestId: () => info.request_id,
        topups: gateway.topupsNow,
        info: () => ({ ...(info.grade ? { route: ROUTE_NAMES[info.grade] ?? info.grade } : {}), ...(info.param ? { param: placeOf(info.param) } : {}), ...(info.why ? { why: info.why } : {}), ...(info.side ? { side: info.side } : {}) }),
        headers() {
          const r = info.rate;
          if (!r) return {};
          return {
            'x-ratelimit-limit-requests': String(perMinute),
            'x-ratelimit-remaining-requests': String(r.remaining),
            'x-ratelimit-reset-requests': `${Math.ceil((burst - r.remaining) / refillPerSec)}s`,
            ...(r.ok ? {} : { 'retry-after': String(r.retryAfterSec) }),
          };
        },
      }));
      const closeFns = new Set();
      const sink = {
        closed: false,
        write: (frame) => answer().frame(frame),
        end: () => answer().end(),
        plain: () => answer().fail(ERR.DRAINING),
        onClose: (fn) => closeFns.add(fn),
        offClose: (fn) => closeFns.delete(fn),
        answers: req.socket?.idylCrowd?.answers,
      };
      res.on('close', () => {
        if (res.writableFinished) return;
        sink.closed = true;
        for (const fn of closeFns) fn();
      });
      if (res.destroyed) return; // gone while the body was read: nothing was reserved
      const before = await gateway.handlePlain({ cred: cred(key), payload, sink, info, idempotencyKey, whole: !stream });
      const known = before.running ?? before.charged ?? before.usedUp;
      if (!known) return;
      info.request_id = known.request_id;
      if (before.charged) answer().frame({ t: 'settlement', charge: known.charge });
      answer().fail(before.charged ? 'already_charged' : before.usedUp ? 'idempotency_key_used_up' : 'in_progress');
    },
  });
}

