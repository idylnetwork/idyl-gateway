// Transport interface (R-G4, I8: every connection to the gateway is hybrid post-quantum and pinned).
//   request({ method, url, headers, signal, expectTls, onTls }) →
//     { status, headers, body: AsyncIterable<Buffer>, tls: { group, spki_sha256 } | null }
//   expectTls = { groups: [...], spki_sha256?: hex }: the transport MUST check it during the handshake, before any
//   byte of the request is written, and throw ProtocolError('g0_tls_group' | 'g0_tls_spki') on mismatch. The client
//   also re-checks the returned tls (defence in depth). The transport never receives the request body: it gets the
//   bytes to write only as the return value of onTls(tls), which it calls after the handshake (tls = null on plain
//   http). onTls runs the client's own TLS check and throws when it fails, so the body cannot exist on the wire before
//   the checks passed, even with a transport that ignores expectTls (section 4: nothing is sent; R-G4). Tests inject
//   a fake transport.
//   Timeouts (TRANSPORT_LIMITS): connect+handshake, and idle time while waiting for the response or between chunks;
//   an idle timeout during the body breaks the stream (the client marks the answer cut).
//
// createNodeTransport(): node:tls + node:http over a socket we connect and check first.
//   - Offers ONLY HYBRID_TLS_GROUPS (ecdhCurve), TLS 1.3 only. A hybrid-only offer fails the handshake against a
//     classical-only server (spike S4: Node 22.22.3 / OpenSSL 3.5.6, and Electron 45 / BoringSSL).
//     Reading the group back (S4): Electron's BoringSSL reports getEphemeralKeyInfo() = { type: 'TLSGroup',
//     name: 'X25519MLKEM768' }: when a name is reported it MUST be in HYBRID_TLS_GROUPS, else the socket is
//     destroyed (g0_tls_group). Node 22 / OpenSSL returns {} for the hybrid group: then the sole-offer handshake is
//     the proof, and tls.group is reported as the one hybrid group offered. Never report an unknown group as hybrid.
//   - SPKI: sha256 of the peer certificate's DER SubjectPublicKeyInfo (getPeerX509Certificate().publicKey exported
//     as spki/der; S4: getPeerCertificate().pubkey is NOT the DER SPKI).
//   - Plain http: URLs have no TLS: tls is null, and a request with expectTls is refused before connecting.
import tls from 'node:tls';
import http from 'node:http';
import crypto from 'node:crypto';
import { ProtocolError, HYBRID_TLS_GROUPS } from './protocol.js';

/** Named transport timeouts (client side; not "[to set]" values of the logic). */
export const TRANSPORT_LIMITS = Object.freeze({
  /** TCP connect + TLS handshake. */
  CONNECT_TIMEOUT_MS: 15_000,
  /** No byte for this long while waiting for the response or between body chunks. Above the gateway's 60 s
   * first-token limit (R-B3), so a slow first token is reported by the gateway, not cut by the client. */
  READ_IDLE_TIMEOUT_MS: 90_000,
  /** The same once an answer has begun (R-B3): the gateway ends one after 5 minutes without anything from the model and
   * says so with its settlement; the client waits a little longer, so that it hears it. */
  ANSWER_IDLE_TIMEOUT_MS: 330_000,
  /** An open connection says so every so often, so that no router on the way forgets it while the model is silent. */
  KEEP_ALIVE_MS: 30_000,
});

/** sha256 hex of an X509Certificate's DER SPKI. */
export function spkiSha256(x509) {
  return crypto.createHash('sha256').update(x509.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
}

function connectTls(u, { signal, tlsOptions, connectTimeoutMs }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const socket = tls.connect({
      ...tlsOptions,
      host: u.hostname,
      port: Number(u.port || 443),
      servername: u.hostname,
      ecdhCurve: HYBRID_TLS_GROUPS.join(':'),
      minVersion: 'TLSv1.3',
      ALPNProtocols: ['http/1.1'],
    });
    const onAbort = () => { socket.destroy(); reject(signal.reason); };
    socket.setTimeout(connectTimeoutMs, () => { socket.destroy(); reject(new ProtocolError('g0_unreachable', 'TLS connect timed out')); });
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('error', (e) => { signal?.removeEventListener('abort', onAbort); reject(new ProtocolError('g0_unreachable', `TLS connect failed (${e.code || 'error'})`)); });
    socket.once('secureConnect', () => {
      signal?.removeEventListener('abort', onAbort);
      socket.setTimeout(0);
      const cert = socket.getPeerX509Certificate();
      if (!cert) { socket.destroy(); reject(new ProtocolError('g0_tls_spki', 'no peer certificate')); return; }
      // The group (header, S4): a reported name must be hybrid; no name ({}) → the sole hybrid offer is the proof.
      const eph = socket.getEphemeralKeyInfo?.() ?? {};
      if (eph.name != null && !HYBRID_TLS_GROUPS.includes(eph.name)) { socket.destroy(); reject(new ProtocolError('g0_tls_group', 'negotiated TLS group is not hybrid')); return; }
      if (HYBRID_TLS_GROUPS.length !== 1 && eph.name == null) { socket.destroy(); reject(new ProtocolError('g0_tls_group', 'TLS group cannot be identified')); return; }
      resolve({ socket, info: { group: eph.name ?? HYBRID_TLS_GROUPS[0], spki_sha256: spkiSha256(cert) } });
    });
  });
}

function checkExpected(info, expectTls, socket) {
  if (!expectTls) return;
  const ok = (code, cond) => { if (!cond) { socket?.destroy(); throw new ProtocolError(code, `transport: ${code}`); } };
  ok('g0_tls_group', !!info && Array.isArray(expectTls.groups) && expectTls.groups.includes(info.group) && HYBRID_TLS_GROUPS.includes(info.group));
  if (expectTls.spki_sha256 != null) ok('g0_tls_spki', info.spki_sha256 === expectTls.spki_sha256);
}

/**
 * Real transport. tlsOptions: extra node:tls options (e.g. `ca` in a test); never used to widen the groups.
 * armIdleTimeout(req, ms, onTimeout): how the read-idle timeout is armed (default: req.setTimeout, idle-based); a
 * test injects its own clock to fire it exactly when it wants, so no real timer races a loaded machine.
 */
export function createNodeTransport({ tlsOptions = {}, connectTimeoutMs = TRANSPORT_LIMITS.CONNECT_TIMEOUT_MS, readIdleTimeoutMs = TRANSPORT_LIMITS.READ_IDLE_TIMEOUT_MS, answerIdleTimeoutMs = TRANSPORT_LIMITS.ANSWER_IDLE_TIMEOUT_MS, armIdleTimeout = (req, ms, onTimeout) => req.setTimeout(ms, onTimeout) } = {}) {
  return {
    async request({ method, url, headers = {}, signal, expectTls, onTls, answer = false }) { // answer: the response is an answer that is being written
      const u = new URL(url);
      let socket = null;
      let info = null;
      if (u.protocol === 'https:') {
        ({ socket, info } = await connectTls(u, { signal, tlsOptions, connectTimeoutMs }));
        checkExpected(info, expectTls, socket); // before any request byte is written
      } else if (u.protocol === 'http:') {
        if (expectTls) throw new ProtocolError('g0_tls_group', 'transport: plain http cannot meet a TLS expectation');
      } else {
        throw new ProtocolError('g0_unreachable', 'transport: unsupported URL scheme');
      }
      let body;
      try { body = onTls ? onTls(info) : undefined; } catch (e) { socket?.destroy(); throw e; } // the only source of the body
      return new Promise((resolve, reject) => {
        const opts = { method, host: u.hostname, port: u.port || (socket ? 443 : 80), path: `${u.pathname}${u.search}`, headers, signal };
        if (socket) opts.createConnection = () => socket;
        const timedOut = () => req.destroy(new ProtocolError('g0_unreachable', 'transport: read timed out'));
        const req = http.request(opts, (res) => {
          if (answer) armIdleTimeout(req, answerIdleTimeoutMs, timedOut);
          resolve({ status: res.statusCode, headers: res.headers, body: res, tls: info });
        });
        // Idle timeout for the whole exchange (response headers and every body chunk): destroy → the body breaks.
        armIdleTimeout(req, readIdleTimeoutMs, timedOut);
        if (answer) req.once('socket', (s) => s.setKeepAlive(true, TRANSPORT_LIMITS.KEEP_ALIVE_MS));
        req.once('error', (e) => reject(e.name === 'AbortError' ? e : new ProtocolError('g0_unreachable', `HTTP request failed (${e.code || 'error'})`)));
        req.end(body);
      });
    },
  };
}
