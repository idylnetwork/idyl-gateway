// HTTP surface of the gateway enclave (idyl-protocol v0):
//   GET  /v1/attestation[?nonce=<hex32>][&code=1] → idyl-protocol's attestation JSON (G0 input); code=1: + code_sha256,
//        report_data v2 (a handler without a code hash, i.e. a test gateway whose compose names no code, ignores code=1)
//   GET  /v1/release-list, /v1/accepted-list → the signed documents ({ body, sigs }) as published
//   POST /v1/sealed (application/vnd.idyl.sealed) → 200 application/vnd.idyl.frames, or a plain JSON { code } only
//        for reverify (421), bad_envelope (400), draining (503), busy (503: no room for a body over 1 MiB, body-budget.js)
//   POST /v1/admin → operator actions on the ledger (admin.js), bearer token from a CVM secret; 404 when none is set
//   GET /v1/acme-account → { account_url, directory }: the in-enclave ACME account (for a CAA accounturi record), once known
//   GET|HEAD /, /apps/web-chat/…, /packages/…, /v1/web-manifest → the web chat's files from the image (web.js), when on
//   POST /signin/google → Google's answer for the web chat, passed to the tab that asked for it (google-return.js)
//   GET /v1/models, POST /v1/chat/completions → the OpenAI-compatible API (plain-api.js), on its own name only, when on
//   GET  /metrics → section 10 counters, served only on the internal listener (createMetricsServer), never here
// Everything else is an op inside the envelope. No URL, header, address or body is ever logged (G5).
//
// R-G4: TLS ends here, inside the enclave, and offers only hybrid post-quantum groups, except on the name the measured
// config gives the OpenAI-compatible API, when it lists another group there.

import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { Duplex } from 'node:stream';
import { MAX_ENVELOPE_BYTES } from './constants.js';
import { boundedWriter } from '../../../packages/idyl-openai/src/http.js';
import { TLS_GROUPS, TLS_MIN_VERSION, attestation } from './tee.js';
import { P, ERR, plainError } from './protocol.js';
import { keyExchangeOf } from './key-exchange.js';
import { ADMIN_PATH } from './admin.js';
import { GOOGLE_RETURN_PATH, googleReturn } from './google-return.js';
import { versionParam } from './accepted-archive.js';
import { createBodyBudget } from './body-budget.js';
import { createCrowd } from './crowd.js';
import { createTurnByAddress } from './turn-by-address.js';

const NONCE_RE = /^[0-9a-f]{64}$/; // hex32 (idyl-protocol: AttestationResponse.nonce)

function json(res, status, body) {
  const b = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': b.length, 'cache-control': 'no-store' });
  res.end(b);
}

function readBody(req, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        finish(null);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => finish(Buffer.concat(chunks)));
    req.on('error', () => finish(null));
    req.on('close', () => finish(null));
  });
}

/** Adapt an http response to the pipeline's sink. */
function responseSink(res) {
  let started = false;
  const write = boundedWriter(res);
  const closeFns = new Set();
  const sink = {
    closed: false,
    write(b) {
      if (!started) {
        started = true;
        res.writeHead(200, { 'content-type': P.HTTP.FRAMES_CONTENT_TYPE, 'cache-control': 'no-store' });
      }
      write(b);
    },
    end() {
      if (!started) {
        started = true;
        res.writeHead(200, { 'content-type': P.HTTP.FRAMES_CONTENT_TYPE, 'cache-control': 'no-store' });
      }
      res.end();
    },
    plain({ status, body }) {
      json(res, status, body);
    },
    onClose(fn) {
      closeFns.add(fn);
    },
    offClose(fn) {
      closeFns.delete(fn);
    },
  };
  res.on('close', () => {
    if (res.writableFinished) return;
    sink.closed = true;
    for (const fn of closeFns) fn();
  });
  return sink;
}

/** GET: which models can be used now ({ v, at, models: [{ id, model, tier, available, reason? }] }). */
export const STATUS_PATH = '/v1/status';

/**
 * @param {object} o
 * @param {object} o.gateway       createGateway() result
 * @param {object} o.keys          boot keys
 * @param {Buffer} o.tlsSpki       DER SPKI of the served certificate
 * @param {object} o.quoter        tee.js quoter
 * @param {() => object|null} o.releaseList   the signed release list ({ body, sigs }) in force
 * @param {() => object|null} o.acceptedList  the signed accepted list in force (provider-tee keeps it, R-P3)
 * @param {object} [o.admin]       createAdmin() result (admin.js), or none: POST /v1/admin answers 404
 * @param {Function} [o.web]     createWebHandler() result (web.js): the web chat's static files, checked after the API
 *   routes and before the 404; none → those paths answer 404 as before
 * @param {() => object|null} [o.acmeAccount] { account_url, directory } of the ACME account whose key the enclave made
 *   (public values: what a CAA `accounturi` names, RFC 8657); null until known → 404
 * @param {{ name, hybridOnly, handle }} [o.plainApi] the OpenAI-compatible API (plain-api.js), answered only on connections
 *   to its name; a name that accepts more than hybrid TLS serves nothing else but the public GET documents
 * @param {object} [o.bodies]  the budget of all large request bodies (body-budget.js), one for sealed and plain requests
 * @param {string} [o.codeSha256]  the running code's hash (code-hash.js, main.js at boot; always set there): GET
 *   /v1/attestation?code=1. Without it code=1 is ignored and the answer is v1, which is what G0 expects from a compose
 *   without a code label; a labelled compose then fails G0 (g0_code) and the release check (code_sha256 missing).
 */
export function createHandler({ gateway, keys, tlsSpki, quoter, releaseList, acceptedList, acceptedVersion = () => null, admin = null, codeSha256: given = null, web = null, acmeAccount = () => null, plainApi = null, bodies = createBodyBudget({ refused: (why, where) => gateway.bodyRefused(why, where) }) }) {
  // A simulated quoter (tests, dev) without a given hash: the code hash its compose names. Never for a real quoter:
  // production (main.js) always passes the hash of its own /app.
  const codeSha256 = given ?? (quoter?.simulated === true ? quoter.simulatedCodeSha256 ?? null : null);
  const proofs = createTurnByAddress(); // each is made anew and costs the machine time
  const proving = new WeakSet(); // connections that wait for one: a second one behind it, sent without waiting for the first, is not kept
  const doc = (res, get) => {
    const d = get?.();
    return d ? json(res, 200, d) : json(res, 503, { code: ERR.INTERNAL });
  };
  // For the site's model list: readable from any page (no cookies, no credentials are ever read), kept by caches for a moment
  async function publicStatus(req, res) {
    let body = null;
    try {
      body = await gateway.publicStatus();
    } catch { /* 503 below: the page then shows its own list */ }
    const b = Buffer.from(JSON.stringify(body ?? { code: ERR.INTERNAL }));
    res.writeHead(body ? 200 : 503, { 'content-type': 'application/json', 'content-length': b.length, 'cache-control': body ? 'public, max-age=15' : 'no-store', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' });
    res.end(req.method === 'HEAD' ? undefined : b);
  }
  return async function handle(req, res) {
    if (gateway.leaving) res.shouldKeepAlive = false; // R-U8: the caller's next request needs a connection of its own, to the next machine
    else res.once('finish', () => gateway.leaving && req.socket?.end?.());
    try {
      const url = new URL(req.url, 'https://gateway.invalid');
      // By the name the TLS connection was made to, never by the Host header: a connection to another name cannot ask for
      // this API, and one to this name cannot reach the rest.
      const onPlain = plainApi !== null && req.socket?.idylName === plainApi.name;
      // R-E1: a browser names the page's site by itself, a program does not
      const where = onPlain ? 'api' : req.headers['sec-fetch-site'] !== undefined ? 'web' : 'app';
      if (onPlain) {
        // which key exchange this connection used, so that a customer can see whether it was post-quantum
        const kx = (req.socket.idylKeyExchange ??= keyExchangeOf(req.socket));
        if (kx) res.setHeader('x-idyl-key-exchange', kx);
      }
      if (onPlain && (await plainApi.handle(req, res, url, { enter: (limit) => bodies.enter(req, peerOf(req.socket), limit, where), lastWord: bodies.lastWord }))) return;
      const publicOnly = onPlain && !plainApi.hybridOnly;
      if (publicOnly && req.method !== 'GET') return json(res, 404, { code: 'not_found' });
      if (req.method === 'GET' && url.pathname === P.HTTP.ATTESTATION) {
        const nonce = url.searchParams.get('nonce');
        if (nonce !== null && !NONCE_RE.test(nonce)) return json(res, 400, { code: ERR.BAD_REQUEST });
        // ?code=1: report_data v2 binds the running code's hash (code-hash.js; checked by the client)
        const code = url.searchParams.get('code');
        if (code !== null && code !== '1') return json(res, 400, { code: ERR.BAD_REQUEST });
        const from = req.socket ?? req;
        if (proving.has(from)) return json(res, 503, { code: ERR.BUSY });
        proving.add(from);
        try {
          const proof = await proofs.run(peerOf(req.socket), (gone) => (res.destroyed ? gone() : res.once('close', gone)), () => attestation({ keys, tlsSpki, quoter, nonce, codeSha256, withCode: code === '1' && !!codeSha256 }));
          return proof ? json(res, 200, proof) : undefined;
        } finally {
          proving.delete(from);
        }
      }
      if (req.method === 'GET' && url.pathname === P.HTTP.RELEASE_LIST) return doc(res, releaseList);
      if (req.method === 'GET' && url.pathname === P.HTTP.ACCEPTED_LIST) {
        // v0.4: ?version=N → that signed list (archive), the current one when N is current, else 404
        const v = versionParam(url);
        if (v === null) return json(res, 400, { code: ERR.BAD_REQUEST });
        if (v === undefined || acceptedList?.()?.body?.version === v) return doc(res, acceptedList);
        const old = acceptedVersion(v);
        return old ? json(res, 200, old) : json(res, 404, { code: 'not_found' });
      }
      if (url.pathname === STATUS_PATH && (req.method === 'GET' || req.method === 'HEAD') && gateway.publicStatus) return await publicStatus(req, res);
      if (req.method === 'GET' && url.pathname === '/v1/acme-account') {
        const a = acmeAccount();
        return a ? json(res, 200, { account_url: a.account_url, directory: a.directory }) : json(res, 404, { code: 'not_found' });
      }
      if (publicOnly) return json(res, 404, { code: 'not_found' });
      if (req.method === 'POST' && url.pathname === P.HTTP.SEALED) {
        const place = bodies.enter(req, peerOf(req.socket), MAX_ENVELOPE_BYTES, where);
        try {
          const body = place.refuse ?? (await place.read());
          if (typeof body === 'string') {
            const e = plainError(body === 'busy' || body === 'late' ? ERR.BUSY : ERR.BAD_ENVELOPE); // late: it may well arrive the next time
            return bodies.lastWord(req, res, e.status, e.body);
          }
          const sink = responseSink(res);
          sink.peer = peerOf(req.socket); // login.* rate limits only (login.js); never logged or stored
          sink.where = where;
          sink.answers = req.socket.idylCrowd?.answers;
          return await gateway.handleSealed(body, sink);
        } finally {
          place.leave();
        }
      }
      if (req.method === 'POST' && url.pathname === ADMIN_PATH && admin) {
        const body = admin.mayReadBody?.(req) === false ? null : await readBody(req, admin.maxBody);
        const r = await admin.handle(req, body);
        return json(res, r.status, r.body);
      }
      if (web && !onPlain && url.pathname === GOOGLE_RETURN_PATH) return await googleReturn(req, res, readBody);
      if (web?.(req, res, url)) return;
      return json(res, 404, { code: 'not_found' });
    } catch {
      if (!res.headersSent) json(res, 500, { code: ERR.INTERNAL });
      else res.destroy();
    }
  };
}

/**
 * Section 10 counters for the operator's scraper, on a separate listener bound to the CVM's internal interface
 * only (R-G10: counts by reason and rates are metadata; never on the public port).
 */
export function createMetricsServer(gateway) {
  return http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/metrics') {
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4', 'cache-control': 'no-store' });
      return res.end(gateway.counters.render());
    }
    res.writeHead(404).end();
  });
}

/**
 * R-G4: TLS 1.3 only, hybrid groups only. Options:
 *   proxyProtocol  a PROXY v2 header is required first (dstack port policy pp=true, spike S1)
 *   acme           { challenge(servername) → { key, cert } | null }: a ClientHello offering ALPN "acme-tls/1" for a
 *                  name with a pending TLS-ALPN-01 challenge gets the challenge certificate and is closed after the
 *                  handshake (RFC 8737; acme.js). Same hybrid-only groups: the validator must speak them.
 *   namedCerts     Map of SNI name → certificate PEM over the same key (only with acme, which reads the ClientHello)
 *   namedGroups    Map of SNI name → its TLS groups when they differ from the hybrid-only ones (plain-api.js)
 *   places         who may hold a connection (places.js); socket.idylKnown() says that its caller has business here
 *   crowded()      told when all connections were taken and one had to go (crowd.js; without places)
 * The returned server has updateCert(certPem): new connections use the new certificate (ACME renewal; same key), and
 * stopListening() (R-U8 (7)): no new connection is taken and the idle ones are closed, the answers that run go on to their end.
 */
/**
 * K8: the admin endpoint alone, for its own port (env.js adminListenOf): POST /v1/admin as on the public port, every
 * other path 404. Served by createTlsServer over the same TLS key and certificate (hybrid-only), without PROXY.
 */
export function createAdminHandler(admin) {
  return async (req, res) => {
    try {
      const url = new URL(req.url, 'https://gateway.invalid');
      if (req.method === 'POST' && url.pathname === ADMIN_PATH && admin) {
        const body = admin.mayReadBody?.(req) === false ? null : await readBody(req, admin.maxBody);
        const r = await admin.handle(req, body);
        return json(res, r.status, r.body);
      }
      return json(res, 404, { code: 'not_found' });
    } catch {
      if (!res.headersSent) json(res, 500, { code: ERR.INTERNAL });
      else res.destroy();
    }
  };
}

/** K8: the admin port's own bounds: few connections, short header and request deadlines. */
export const ADMIN_SERVER = Object.freeze({ MAX_CONNECTIONS: 16, HEADERS_TIMEOUT_MS: 15_000, REQUEST_TIMEOUT_MS: 60_000 });

/** K8: the admin port's TLS server (hybrid-only, same key and certificate), bounded by ADMIN_SERVER. */
export function createAdminTlsServer({ key, cert, handler }) {
  const s = https.createServer({ key, cert, minVersion: TLS_MIN_VERSION, ecdhCurve: TLS_GROUPS, headersTimeout: ADMIN_SERVER.HEADERS_TIMEOUT_MS, requestTimeout: ADMIN_SERVER.REQUEST_TIMEOUT_MS }, handler);
  s.maxConnections = ADMIN_SERVER.MAX_CONNECTIONS;
  s.updateCert = (c) => s.setSecureContext({ key, cert: c, minVersion: TLS_MIN_VERSION, ecdhCurve: TLS_GROUPS });
  return s;
}

export function createTlsServer({ key, cert, handler, proxyProtocol = false, acme = null, namedCerts = null, namedGroups = null, places = null, crowded, handshakeTimeoutMs, headerTimeoutMs, maxConnections, headersTimeoutMs } = {}) {
  if (!proxyProtocol && !acme && !places) {
    const s = https.createServer({ key, cert, minVersion: TLS_MIN_VERSION, ecdhCurve: TLS_GROUPS }, handler);
    s.updateCert = (c) => s.setSecureContext({ key, cert: c, minVersion: TLS_MIN_VERSION, ecdhCurve: TLS_GROUPS });
    s.stopListening = () => s.close(); // closes what is idle; what runs goes on
    return s;
  }
  return createFrontedTlsServer({
    key,
    cert,
    handler,
    proxyProtocol,
    acme,
    namedCerts,
    namedGroups,
    places,
    crowded,
    handshakeTimeoutMs: handshakeTimeoutMs ?? TLS_HANDSHAKE_TIMEOUT_MS,
    headerTimeoutMs: headerTimeoutMs ?? PROXY_HEADER_TIMEOUT_MS,
    maxConnections: maxConnections ?? MAX_CONNECTIONS,
    headersTimeoutMs: headersTimeoutMs ?? 60_000,
  });
}

/**
 * The client address for login.* limits. Behind dstack's TLS passthrough the TCP peer is always the dstack gateway
 * (spike S1: one internal platform address for every client), so the CVM's measured port policy turns on PROXY protocol
 * v2 for the gateway port and the address comes from that header (`idylPeer`). The header is written by Phala's dstack
 * gateway, outside the enclave: it is trusted for rate limiting only, never for anything else.
 */
export function peerOf(socket) {
  if (!socket) return null;
  if (Object.hasOwn(socket, 'idylPeer')) return socket.idylPeer;
  return socket.remoteAddress ?? null;
}

export const PROXY_V2_SIG = Buffer.from('0d0a0d0a000d0a515549540a', 'hex');
const PROXY_HEADER_TIMEOUT_MS = 10_000;
const PROXY_MAX_TLV = 512;
const TLS_HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_CONNECTIONS = 4096;

/**
 * Parse a PROXY protocol v2 header at the start of `buf`. → null (need more bytes) | { length, peer } where peer is
 * the source address text (IPv4 dotted, IPv6 full form) or null (LOCAL command, or a family without an address).
 * Throws on anything that is not a v2 header: v1 text and bare TLS are refused (fail closed: the port policy
 * promises a header on every connection; a connection without one did not come through the dstack gateway).
 */
export function parseProxyV2(buf) {
  if (buf.length < 16) {
    if (!PROXY_V2_SIG.subarray(0, Math.min(buf.length, 12)).equals(buf.subarray(0, Math.min(buf.length, 12)))) throw new Error('proxy: no v2 header');
    return null;
  }
  if (!buf.subarray(0, 12).equals(PROXY_V2_SIG)) throw new Error('proxy: no v2 header');
  const verCmd = buf[12];
  if (verCmd >> 4 !== 2) throw new Error('proxy: version');
  const cmd = verCmd & 0x0f;
  const famProto = buf[13];
  const len = buf.readUInt16BE(14);
  if (len > 216 + PROXY_MAX_TLV) throw new Error('proxy: header too long');
  if (buf.length < 16 + len) return null;
  const a = buf.subarray(16, 16 + len);
  let peer = null;
  if (cmd === 0x1) {
    if ((famProto & 0x0f) !== 0x1) return { length: 16 + len, peer: null };
    // PROXY over STREAM only; LOCAL, UNSPEC, DGRAM and AF_UNIX give no address: those connections share the
    // 'invalid' rate-limit group (login.js addressKey), which only ever makes limits stricter.
    const fam = famProto >> 4;
    if (fam === 0x1 && a.length >= 12) peer = [...a.subarray(0, 4)].join('.');
    else if (fam === 0x2 && a.length >= 36) peer = Array.from({ length: 8 }, (_, i) => a.readUInt16BE(i * 2).toString(16)).join(':');
  } else if (cmd !== 0x0) throw new Error('proxy: command');
  return { length: 16 + len, peer };
}

const MAX_CLIENT_HELLO = 5 + 16384;

/**
 * ALPN protocols offered in a TLS ClientHello at the start of `buf`: null = need more bytes; [] = not a parsable
 * ClientHello or no ALPN (the connection then goes the normal way, where TLS itself refuses junk).
 */
export function clientHelloAlpn(buf) {
  if (buf.length < 5) return null;
  if (buf[0] !== 0x16) return [];
  const recLen = buf.readUInt16BE(3);
  if (buf.length < 5 + recLen) return buf.length >= MAX_CLIENT_HELLO ? [] : null;
  const h = buf.subarray(5, 5 + recLen);
  try {
    if (h[0] !== 0x01) return [];
    let o = 4 + 2 + 32;
    o += 1 + h[o];
    o += 2 + h.readUInt16BE(o);
    o += 1 + h[o];
    const end = o + 2 + h.readUInt16BE(o);
    o += 2;
    while (o + 4 <= end && o + 4 <= h.length) {
      const type = h.readUInt16BE(o);
      const l = h.readUInt16BE(o + 2);
      if (type === 16) {
        const out = [];
        let p = o + 6;
        const listEnd = o + 4 + l;
        while (p < listEnd && p < h.length) {
          const n = h[p];
          out.push(h.subarray(p + 1, p + 1 + n).toString('latin1'));
          p += 1 + n;
        }
        return out;
      }
      o += 4 + l;
    }
  } catch {
    return [];
  }
  return [];
}

/** SNI host name in a ClientHello (lower case), or null. */
function clientHelloSni(buf) {
  try {
    const h = buf.subarray(5, 5 + buf.readUInt16BE(3));
    let o = 4 + 2 + 32;
    o += 1 + h[o];
    o += 2 + h.readUInt16BE(o);
    o += 1 + h[o];
    const end = o + 2 + h.readUInt16BE(o);
    o += 2;
    while (o + 4 <= end) {
      const type = h.readUInt16BE(o);
      const l = h.readUInt16BE(o + 2);
      if (type === 0 && h[o + 6] === 0) return h.subarray(o + 9, o + 9 + h.readUInt16BE(o + 7)).toString('latin1').toLowerCase();
      o += 4 + l;
    }
  } catch {}
  return null;
}

/**
 * Hybrid-only TLS (same groups and version as above) run in this process over a front that reads the PROXY v2
 * header (when proxyProtocol) and peeks at the ClientHello (when acme), then hands a TLS socket that carries
 * `idylPeer` to the HTTP server, or answers a TLS-ALPN-01 challenge. Returns a net.Server (listen/close as usual).
 */
function createFrontedTlsServer({ key, cert, handler, proxyProtocol, acme, namedCerts, namedGroups, places, crowded, handshakeTimeoutMs, headerTimeoutMs, maxConnections, headersTimeoutMs }) {
  // namedGroups: only the OpenAI-compatible API's name can have more than the hybrid groups (plain-api.js plainApiOf)
  const ctx = (c, name = null) => tls.createSecureContext({ key, cert: c, minVersion: TLS_MIN_VERSION, ecdhCurve: (name !== null && namedGroups?.get(name)) || TLS_GROUPS });
  let secureContext = ctx(cert);
  // extra names (extra-names.js): SNI → context over the same key and the same hybrid-only settings; others: `cert`
  const named = new Map([...(namedCerts ?? [])].map(([n, c]) => [n, ctx(c, n)]));
  const challengeContexts = new WeakMap(); // challenge object → its TLS context
  const httpServer = http.createServer({ headersTimeout: headersTimeoutMs, requestTimeout: Math.max(300_000, headersTimeoutMs), connectionsCheckingInterval: Math.min(30_000, Math.max(100, headersTimeoutMs / 2)) }, handler);
  // Node checks headersTimeout/requestTimeout only for a server that emitted 'listening'; this one never listens
  // (connections are handed over), so start that tracking here (slow-header clients were never closed).
  httpServer.emit('listening');
  const crowd = places ? null : createCrowd({ most: maxConnections, full: crowded });
  if (crowd) httpServer.on('request', (req, res) => {
    const c = req.socket.idylCrowd;
    c?.runs(1);
    res.once('close', () => c?.runs(-1));
  });
  const pending = new Set();
  const server = net.createServer((raw) => {
    let buf = Buffer.alloc(0);
    let peer;
    let stage = proxyProtocol ? 'proxy' : acme ? 'hello' : 'done';
    if (!proxyProtocol) peer = undefined;
    const place = places?.enter(raw);
    if (!proxyProtocol) place?.from(raw.remoteAddress);
    // from here on it counts for its address, long before its first TLS message is whole: that may stop halfway
    let inCrowd = proxyProtocol ? null : crowd?.enter(raw, raw.remoteAddress);
    if (raw.destroyed) return;
    pending.add(raw); // not yet handed over: close() destroys these
    raw.once('close', () => pending.delete(raw));
    const timer = setTimeout(() => raw.destroy(), stage === 'proxy' ? headerTimeoutMs : handshakeTimeoutMs);
    raw.once('close', () => clearTimeout(timer));
    raw.on('error', () => raw.destroy());
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'proxy') {
        let h;
        try {
          h = parseProxyV2(buf);
        } catch {
          clearTimeout(timer);
          return raw.destroy();
        }
        if (!h) return;
        peer = h.peer;
        place?.from(peer);
        inCrowd = crowd?.enter(raw, peer ?? raw.remoteAddress);
        if (raw.destroyed) return;
        buf = buf.subarray(h.length);
        stage = acme ? 'hello' : 'done';
      }
      let challenge = null;
      let sni = null;
      if (stage === 'hello') {
        const alpn = clientHelloAlpn(buf);
        if (alpn === null) return;
        sni = clientHelloSni(buf);
        if (alpn.length === 1 && alpn[0] === 'acme-tls/1') challenge = acme.challenge(sni) ?? null;
        stage = 'done';
      }
      clearTimeout(timer);
      raw.off('data', onData);
      raw.pause();
      handOver(raw, buf, peer, challenge, sni, place, inCrowd);
    };
    if (stage === 'done') {
      clearTimeout(timer);
      handOver(raw, buf, peer, null, null, place, inCrowd);
    } else raw.on('data', onData);
  });

  function handOver(raw, rest, peer, challenge, sni = null, place = null, inCrowd = null) {
    const stream = new Duplex({
      read() {
        raw.resume();
      },
      write(c, _e, cb) {
        raw.write(c, cb);
      },
      final(cb) {
        raw.end();
        cb();
      },
      destroy(err, cb) {
        raw.destroy();
        cb(err);
      },
    });
    if (rest.length) stream.push(rest);
    raw.on('data', (c) => {
      if (!stream.push(c)) raw.pause();
    });
    raw.on('end', () => stream.push(null));
    raw.on('close', () => stream.destroy());
    let context = named.get(sni) ?? secureContext;
    if (challenge) {
      // built once per challenge, not per connection (review: CPU amplification during the validation window)
      if (!challengeContexts.has(challenge)) challengeContexts.set(challenge, tls.createSecureContext({ key: challenge.key, cert: challenge.cert, minVersion: TLS_MIN_VERSION, ecdhCurve: TLS_GROUPS }));
      context = challengeContexts.get(challenge);
    }
    const socket = new tls.TLSSocket(stream, { isServer: true, secureContext: context, requestCert: false, ALPNProtocols: challenge ? ['acme-tls/1'] : undefined });
    if (peer !== undefined) socket.idylPeer = peer;
    if (place) socket.idylKnown = place.known;
    if (inCrowd) socket.idylCrowd = inCrowd;
    socket.idylName = named.has(sni) ? sni : null; // which certificate and groups this connection got
    socket.on('error', () => socket.destroy());
    // A hand-built TLSSocket has no handshake timeout (https.Server's 120 s does not apply): bound it here (review).
    const hs = setTimeout(() => socket.destroy(), handshakeTimeoutMs);
    socket.once('close', () => clearTimeout(hs));
    pending.delete(raw);
    if (challenge) {
      // RFC 8737: the validator only completes the handshake; nothing is served on this connection.
      socket.once('secure', () => {
        clearTimeout(hs);
        socket.end();
      });
      return;
    }
    socket.once('secure', () => clearTimeout(hs));
    httpServer.emit('connection', socket);
  }

  server.maxConnections = maxConnections + (crowd ? maxConnections >> 4 : 0); // a little more for those that have not shown their address yet
  server.updateCert = (c) => {
    secureContext = ctx(c);
  };
  server.updateNamedCert = (name, c) => {
    named.set(name, ctx(c, name));
  };
  const netClose = server.close.bind(server);
  server.stopListening = () => {
    netClose();
    httpServer.closeIdleConnections();
  };
  // close(): stop the HTTP side first (idle keep-alive sockets closed now, timeout-check interval cleared), then
  // stop accepting; plain https.Server.close() behaves the same.
  server.close = (cb) => {
    httpServer.close(); // also closes idle keep-alive sockets (Node >= 19) and stops the timeout checks
    for (const raw of pending) raw.destroy(); // still in the header / ClientHello stage
    setTimeout(() => httpServer.closeAllConnections(), 1_000).unref(); // handshakes/requests that never finish
    return netClose(cb);
  };
  return server;
}

/** Plain HTTP, local development and tests only; never used in the CVM (main.js has no path to it). */
export function createDevServer(handler) {
  return http.createServer(handler);
}
