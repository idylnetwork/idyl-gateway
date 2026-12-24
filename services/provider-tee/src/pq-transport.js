// Outbound transport of the provider modules: every connection IDYL's gateway makes on the provider side is TLS 1.3
// with ONLY hybrid post-quantum groups offered (I8, G4 "hybrid PQ TLS"; policy 2026-12-15: the connection between
// IDYL's gateway and every provider is hybrid post-quantum). A server that cannot do the hybrid fails the handshake
// (no classical fallback). Optional SPKI pinning to an attested key (Tinfoil enclave, NEAR gateway, Phala gateway):
// the pin is checked during the handshake, before any request byte is written.
//
// Reading the group back (spike S4): Node 22 / OpenSSL returns {} from
// getEphemeralKeyInfo() for the hybrid group, so the sole hybrid offer is the proof; a group that IS reported must be
// hybrid, else the socket is destroyed.
//
// API:
//   pqRequest(url, { method, headers, body, signal, pinSpki, connect, writeMs }) → { status, headers, body: AsyncIterable<Buffer>,
//     tls: { group, spki_sha256 } }  (streaming; body is consumed by the caller; abort via signal destroys the socket)
//   pqFetch(input, init) → WHATWG Response (for libraries that take a fetch: they then get hybrid-only TLS)
//   readBody(body, max) → Buffer
// `connect` is injectable (tests): (url, opts) → Promise<{ socket, info }>.
import tls from 'node:tls';
import http from 'node:http';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { HYBRID_TLS_GROUPS, TRANSPORT } from './constants.js';
import { TransportError } from './errors.js';

/** sha256 hex of a certificate's DER SubjectPublicKeyInfo (Tinfoil's tlsPublicKeyFP and NEAR's SPKI pins use it). */
export function spkiSha256(x509) {
  return crypto.createHash('sha256').update(x509.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
}

/** Connect with hybrid-only TLS 1.3; resolves after the group and the optional pin were checked. */
export function connectHybrid(u, { signal, pinSpki = null, timeoutMs = TRANSPORT.CONNECT_TIMEOUT_MS, tlsOptions = {} } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new TransportError('aborted'));
    let done = false;
    const finish = (err, v) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) {
        socket.destroy();
        reject(err);
      } else resolve(v);
    };
    const socket = tls.connect({
      ...tlsOptions,
      host: u.hostname,
      port: Number(u.port || 443),
      servername: u.hostname,
      ecdhCurve: HYBRID_TLS_GROUPS.join(':'),
      minVersion: 'TLSv1.3',
      ALPNProtocols: ['http/1.1'],
    });
    const onAbort = () => finish(new TransportError('aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.setTimeout(timeoutMs, () => finish(new TransportError('connect_timeout')));
    socket.once('error', (e) => finish(new TransportError('connect_failed', e?.code || 'error')));
    socket.once('secureConnect', () => {
      socket.setTimeout(0);
      const cert = socket.getPeerX509Certificate();
      if (!cert) return finish(new TransportError('tls_no_certificate'));
      const eph = socket.getEphemeralKeyInfo?.() ?? {};
      if (eph.name != null && !HYBRID_TLS_GROUPS.includes(eph.name)) return finish(new TransportError('tls_group'));
      if (eph.name == null && HYBRID_TLS_GROUPS.length !== 1) return finish(new TransportError('tls_group'));
      const info = { group: eph.name ?? HYBRID_TLS_GROUPS[0], spki_sha256: spkiSha256(cert) };
      if (pinSpki != null && info.spki_sha256 !== String(pinSpki).toLowerCase()) return finish(new TransportError('tls_pin'));
      finish(null, { socket, info });
    });
  });
}

/**
 * One HTTP/1.1 request over a fresh hybrid-only TLS connection (no pooling: a pinned connection is never shared with
 * another pin). Resolves when the response headers arrived.
 * writeMs() is asked once the connection stands, directly before the first byte of the request: how long the whole request may
 * take to leave. 0 or less: nothing is written ('write_refused'). Not all handed to the system by then: the connection is cut, so
 * the server never has a whole request ('write_late').
 */
export async function pqRequest(url, { method = 'GET', headers = {}, body = null, signal, pinSpki = null, connect = connectHybrid, idleTimeoutMs = TRANSPORT.READ_IDLE_TIMEOUT_MS, writeMs = null } = {}) {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new TransportError('not_https');
  const { socket, info } = await connect(u, { signal, pinSpki });
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (e) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(e);
    };
    const bodyBuf = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : new Uint8Array(body));
    const h = { host: u.host, ...headers };
    if (bodyBuf) h['content-length'] = String(bodyBuf.length);
    const req = http.request({
      method,
      path: u.pathname + u.search,
      headers: h,
      host: u.hostname,
      createConnection: () => socket,
    });
    const onAbort = () => {
      req.destroy(new TransportError('aborted'));
      fail(new TransportError('aborted'));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.setTimeout(idleTimeoutMs, () => {
      req.destroy(new TransportError('read_timeout'));
      fail(new TransportError('read_timeout'));
    });
    req.once('error', (e) => fail(e instanceof TransportError ? e : new TransportError('request_failed', e?.code || 'error')));
    req.once('response', (res) => {
      settled = true;
      res.once('close', () => signal?.removeEventListener('abort', onAbort));
      resolve({ status: res.statusCode, headers: res.headers, body: res, tls: info, destroy: () => req.destroy() });
    });
    if (writeMs) {
      const ms = Math.min(writeMs(), 2 ** 31 - 1); // a longer timer would fire at once
      if (!(ms > 0)) {
        fail(new TransportError('write_refused'));
        req.destroy();
        return;
      }
      const timer = setTimeout(() => {
        const e = new TransportError('write_late');
        fail(e);
        socket.destroy(); // what is still queued never leaves
        req.destroy(e);
      }, ms);
      req.once('finish', () => clearTimeout(timer));
      req.once('close', () => clearTimeout(timer));
    }
    req.end(bodyBuf ?? undefined);
  });
}

/** Read a whole body up to max bytes (throws TransportError('too_large')). */
export async function readBody(body, max = TRANSPORT.MAX_DOC_BYTES) {
  const parts = [];
  let n = 0;
  for await (const c of body) {
    n += c.length;
    if (n > max) {
      body.destroy?.();
      throw new TransportError('too_large');
    }
    parts.push(Buffer.from(c));
  }
  return Buffer.concat(parts);
}

/**
 * fetch-compatible wrapper over pqRequest: libraries that accept a `fetch` (provider SDKs, collateral fetchers) get
 * hybrid-only TLS. Redirects are never followed (a redirect is returned as is; callers treat non-2xx as failure).
 * init.pinSpki (non-standard) pins the peer.
 */
export function createPqFetch({ connect = connectHybrid, pinSpki: defaultPin = null } = {}) {
  return async function pqFetch(input, init = {}) {
    const isReq = typeof Request !== 'undefined' && input instanceof Request;
    const url = isReq ? input.url : String(input);
    const method = init.method ?? (isReq ? input.method : 'GET');
    const hdrs = new Headers(isReq ? input.headers : undefined);
    for (const [k, v] of new Headers(init.headers ?? {})) hdrs.set(k, v);
    let body = init.body ?? null;
    if (body == null && isReq && input.body) body = Buffer.from(await input.arrayBuffer());
    if (body != null && !(Buffer.isBuffer(body) || typeof body === 'string')) {
      body = Buffer.from(await new Response(body).arrayBuffer());
    }
    const headers = {};
    for (const [k, v] of hdrs) headers[k] = v;
    const signal = init.signal ?? (isReq ? input.signal : undefined);
    const r = await pqRequest(url, { method, headers, body, signal, pinSpki: init.pinSpki ?? defaultPin, connect });
    const out = new Headers();
    for (const [k, v] of Object.entries(r.headers)) {
      if (Array.isArray(v)) for (const x of v) out.append(k, x);
      else if (v != null) out.set(k, String(v));
    }
    const nullBody = method === 'HEAD' || r.status === 204 || r.status === 304;
    const res = new Response(nullBody ? null : Readable.toWeb(r.body), { status: r.status, headers: out });
    Object.defineProperty(res, 'url', { value: url });
    Object.defineProperty(res, 'tls', { value: r.tls });
    return res;
  };
}

export const pqFetch = createPqFetch();

/**
 * True when a transport failure means "the service did not answer" (connect refused or timed out, socket error, read
 * timeout, our own timeout). A refused TLS group, a pin mismatch, a non-https URL or an oversize body is NOT: those are
 * failures of their own (section 7 keeps cached results only while an attestation service is down).
 */
const NET_ERRORS = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE']);
export function serviceUnreachable(e) {
  // a socket-level error counts only when it is a network one; a TLS refusal, a certificate error or a malformed HTTP
  // answer is a failure of its own
  if (e?.code === 'connect_failed' || e?.code === 'request_failed') {
    const detail = String(e?.message ?? '').split(': ')[1] ?? '';
    return NET_ERRORS.has(detail);
  }
  return ['connect_timeout', 'read_timeout', 'aborted'].includes(e?.code) || e?.name === 'TimeoutError' || e?.name === 'AbortError';
}

/** GET a JSON or binary document over hybrid TLS; non-2xx → TransportError('http_<status>'). */
export async function pqGet(url, { signal, pinSpki, headers = {}, max = TRANSPORT.MAX_DOC_BYTES, connect = connectHybrid, connectTimeoutMs } = {}) {
  const conn = connectTimeoutMs ? (u, o) => connect(u, { ...o, timeoutMs: connectTimeoutMs }) : connect;
  const r = await pqRequest(url, { method: 'GET', headers: { accept: '*/*', ...headers }, signal, pinSpki, connect: conn });
  if (r.status < 200 || r.status > 299) {
    r.body.resume();
    throw new TransportError(`http_${r.status}`);
  }
  return { bytes: await readBody(r.body, max), headers: r.headers, tls: r.tls };
}

export async function pqGetJson(url, opts) {
  const { bytes } = await pqGet(url, { ...opts, headers: { accept: 'application/json', ...(opts?.headers ?? {}) } });
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new TransportError('not_json');
  }
}

/**
 * Transport error codes raised before any request byte is written (connect, TLS group, pin): the provider received
 * nothing, so nothing was billed (R-B0). Any other failure may come after the body was sent: usage unknown.
 */
export const BEFORE_WRITE_CODES = Object.freeze(new Set(['not_https', 'connect_timeout', 'connect_failed', 'tls_no_certificate', 'tls_group', 'tls_pin']));
