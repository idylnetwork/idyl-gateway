// The provider without a TEE (grade `open`, rules R-O1 to R-O9): the provider itself reads the text, and nothing about its machine
// is proven. An OpenAI-compatible chat API over ordinary TLS to one fixed host name. That TLS says only who answers, by a public
// certificate; the text is readable there, and at whoever stands before that host.
//
// check(): one TLS connection with the certificate checked, and nothing sent on it. There is no attestation, so there are no
// facts and no evidence, and api.js never puts this provider through G4 or any other one through here.
// chat(): one POST on a connection of its own; no redirect is followed; streaming; the count is the provider's own.
//
// What is sent (R-O5): the messages (roles, texts, pictures where the route sees, thinking, tool calls and their results), the tools' definitions, the settings and IDYL's key. No account, no salt of the account (cache-salt.js),
// no `user`, no header of the client. With a picture, for a model whose machines lose some: one mark of a few (sight-marks.js). Known limit (decided 2026-12-26): so the provider's prompt cache is one for all of our users
// on a key, and a cached count can tell one that another sent the same beginning. A salt per account would let the provider put
// one account's messages together, which is worse here.
import tls from 'node:tls';
import { pqRequest, readBody, spkiSha256, BEFORE_WRITE_CODES } from '../pq-transport.js';
import { CheckFailed, ProviderError, TransportError } from '../errors.js';
import { upstreamBody, readChatStream, reportedUsage, streamError, httpError, unreachableError, reportResponse } from '../openai-stream.js';
import { refusalCode } from '../balance.js';
import { sightMessages } from '../sight.js';
import { OWN_QUESTION } from '../sight-marks.js';
import { EFFORTS, PROOF, TRANSPORT } from '../constants.js';

const NOTHING_BILLED = { input_tokens: 0, output_tokens: 0 };
const PATH = '/v1/chat/completions';
const CHECK_CONNECT_MS = 8_000;
/** One plain DNS name: no scheme, port, path, address or upper case. */
export const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const SETTINGS = ['max_tokens', 'temperature', 'top_p', 'stop', 'tool_choice', 'response_format', 'seed', 'presence_penalty', 'frequency_penalty'];
/** Its answers name the request in a header; the stream's `id` is another one. */
const REQUEST_ID = /^req_[0-9a-f]{8,64}$/;

/**
 * Ordinary TLS 1.3 with the public roots that come with Node; the certificate must be for the host's name. Trust is set here, so
 * no variable of the environment changes it. The hybrid key exchange is offered first; nothing depends on it and nothing is claimed.
 * port, tlsOptions: tests only.
 */
export function connectPublic(u, { signal, timeoutMs = TRANSPORT.CONNECT_TIMEOUT_MS, port = 443, tlsOptions = {} } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new TransportError('aborted'));
    let done = false;
    const finish = (err, v) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      if (!err) return resolve(v);
      socket.destroy();
      reject(err);
    };
    const socket = tls.connect({
      ca: tls.rootCertificates,
      ...tlsOptions,
      host: u.hostname,
      port,
      servername: u.hostname,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.3',
      ecdhCurve: 'X25519MLKEM768:X25519:P-256',
      ALPNProtocols: ['http/1.1'],
    });
    const onAbort = () => finish(new TransportError('aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.setTimeout(timeoutMs, () => finish(new TransportError('connect_timeout')));
    socket.once('error', (e) => finish(new TransportError('connect_failed', e?.code || 'error')));
    socket.once('secureConnect', () => {
      socket.setTimeout(0);
      const cert = socket.getPeerX509Certificate();
      if (!cert || !socket.authorized) return finish(new TransportError('tls_no_certificate'));
      finish(null, { socket, info: { group: null, spki_sha256: spkiSha256(cert) } });
    });
  });
}

/** The named fields of an object, those it has. */
const pick = (o, names) => Object.fromEntries(names.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));

/** Only what R-O5 names. A picture only on a route that sees, checked once more, and never in a tool's result (sightMessages). */
function bodyOf(req, upstream, route, mark) {
  const no = (why) => new ProviderError('rejected', NOTHING_BILLED, why);
  const withFunction = (x, names, own, why) => {
    if (x === null || typeof x !== 'object' || x.function === null || typeof x.function !== 'object') throw no(why);
    return { ...pick(x, names), function: pick(x.function, own) };
  };
  const messageOf = (m) => {
    const thought = m.reasoning_content ?? m.reasoning;
    const calls = m.tool_calls ?? undefined;
    if (calls !== undefined && !Array.isArray(calls)) throw no('tool_call');
    return {
      role: m.role,
      content: m.content,
      ...(typeof thought === 'string' ? { reasoning_content: thought } : {}),
      ...(calls ? { tool_calls: calls.map((c) => withFunction(c, ['id', 'type'], ['name', 'arguments'], 'tool_call')) } : {}),
      ...pick(m, ['tool_call_id']),
    };
  };
  if (req.messages.length === 0) throw no('messages'); // it would answer, and bill it
  // As at the other providers: functions of the client alone. A tool of the provider's own (a web search) costs a fee that no token count shows (2026-12-30).
  const own = (t) => t?.type === 'function';
  if (req.tools && !req.tools.every(own)) throw no('tools');
  if (req.tool_choice !== null && typeof req.tool_choice === 'object' && !own(req.tool_choice)) throw no('tools');
  const effort = req.reasoning_effort;
  if (effort !== undefined && !EFFORTS.includes(effort)) throw no('effort');
  const only = {
    messages: sightMessages(req, route).map(messageOf),
    ...(req.tools ? { tools: req.tools.map((t) => withFunction(t, ['type'], ['name', 'description', 'parameters', 'strict'], 'tools')) } : {}),
    ...pick(req, SETTINGS),
  };
  return Buffer.from(JSON.stringify(upstreamBody(only, upstream, { ...pick(req, ['parallel_tool_calls']), ...(effort === undefined ? {} : { reasoning_effort: effort }), ...(mark ? { prompt_cache_key: mark } : {}) })));
}

/** Its stream sends several tokens in one piece: about four bytes are one. Only for an answer the provider gave no count for (R-B2). */
const tokensIn = (ev) => {
  const called = (ev.tool_calls ?? []).map((c) => `${c?.function?.name ?? ''}${c?.function?.arguments ?? ''}`);
  return Math.max(1, Math.ceil(Buffer.byteLength([ev.reasoning, ev.text, ...called].join('')) / 4));
};

/** host: from the measured config (`open_provider.host`). */
export function createModule({ host, connect = connectPublic } = {}) {
  if (typeof host !== 'string' || !HOST_RE.test(host)) throw new Error('open provider: host must be one plain DNS name');
  const origin = `https://${host}`;
  return {
    name: 'outside',
    marksSend: true, // chat calls onSend itself: the connection is made first
    async check(route) {
      try {
        const { socket } = await connect(new URL(origin), { timeoutMs: CHECK_CONNECT_MS });
        socket.on('error', () => {});
        socket.destroySoon(); // closed the orderly way
      } catch (e) {
        throw new CheckFailed('fetch', e instanceof TransportError ? e.code : 'error');
      }
      return { handle: { upstream: route.upstream_model } };
    },

    /** Our own small picture with one mark (sight-marks.js) → the tokens the provider counts for it. Nothing of a person is in it. */
    async countOwnPicture(handle, mark, { key, signal }) {
      const res = await pqRequest(`${origin}${PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json', 'accept-encoding': 'identity' },
        body: Buffer.from(JSON.stringify({ model: handle.upstream, max_tokens: 1, reasoning_effort: 'none', prompt_cache_key: mark, messages: OWN_QUESTION })),
        signal,
        connect,
      });
      const said = await readBody(res.body, 1 << 16);
      return res.status === 200 ? JSON.parse(said).usage?.prompt_tokens : undefined;
    },

    chat(handle, req, signal, { key, onResponse, onSend, route, mark }) {
      return (async function* () {
        const body = bodyOf(req, handle.upstream, route, mark);
        let res;
        const writeMs = () => {
          try {
            onSend?.(); // the gateway's last look and its durable "forwarded" mark (R-O4, R-B4 a), directly before the first byte
            return Infinity;
          } catch {
            return 0;
          }
        };
        try {
          res = await pqRequest(`${origin}${PATH}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'text/event-stream', 'accept-encoding': 'identity' },
            body,
            signal,
            connect,
            writeMs,
            idleTimeoutMs: TRANSPORT.ANSWER_IDLE_TIMEOUT_MS,
          });
        } catch (e) {
          if (signal?.aborted) {
            yield { type: 'final', proof: PROOF.NONE_PARTIAL, provider_request_id: null };
            return;
          }
          if (e?.code === 'write_refused') throw new ProviderError('rejected', NOTHING_BILLED, 'not_marked');
          throw BEFORE_WRITE_CODES.has(e?.code) ? unreachableError() : new ProviderError('error'); // after the first byte: what was billed is not known
        }
        reportResponse(onResponse, res);
        if (res.status !== 200) {
          const said = await readBody(res.body, 1 << 20).catch(() => null); // goes no further (R-G10)
          const e = httpError(res.status, said);
          if (e.balance && refusalCode(said) === 'insufficient_credits') e.balance = 'empty';
          throw e;
        }
        const said = res.headers['x-request-id'];
        const id = typeof said === 'string' && REQUEST_ID.test(said) ? said : null;
        const it = readChatStream(res.body, { signal });
        let r;
        for (;;) {
          r = await it.next();
          if (r.done) break;
          yield { ...r.value, tokens: tokensIn(r.value) };
        }
        const { done, hash, state } = r.value;
        const cut = signal?.aborted === true;
        if (!done && !cut) throw streamError(state);
        yield { type: 'final', ...reportedUsage(state), provider_request_id: id ?? state.id, ...(cut ? {} : { finish_reason: state.finish }), proof: cut ? PROOF.NONE_PARTIAL : PROOF.NONE, hashes: { response_sha256: hash } };
      })();
    },
  };
}
