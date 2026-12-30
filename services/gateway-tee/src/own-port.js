// The port of this one machine (env.js OWN_PORT, R-U7, R-U8, 2026-12-30). While one machine hands over to the next, two of the
// same app run side by side; 8443 is the gateway's, and only the machine that serves listens there. On this port each is
// reached by itself: the operator (admin, health, attestation) and the other machine (handover-take.js).
//
// TLS with this machine's own key (the one it shows the anchor), never the gateway's: the attestation answered here binds
// this key, so a client checks this very machine. No chat is taken here.
import { createBodyBudget } from './body-budget.js';
import { PLACES, createPlaces } from './places.js';
import { createHandler, createTlsServer } from './server.js';
import { standIn } from './stand-in.js';
import { spkiOfCert } from './tee.js';
import { ERR, plainError } from './protocol.js';

const SILENT_MS = 10_000; // until a request begins: a silent connection goes
const BODY_MAX = 64 << 10; // of a sealed request, which is refused here anyway

/**
 * @param {{ key, cert }} o.identity   PEM (anchor-wiring.js loadOrCreateAnchorIdentity)
 * @param {object} o.taker             handover-take.js createTaker
 * @param {object} [o.places]          settings of places.js
 * @returns {{ server, use(o) }}       use({ admin, gateway?, ...createHandler's }): what is answered from now on
 */
export function createOwnPort({ identity, taker, keys, quoter, codeSha256, proxyProtocol, places = {}, silentMs = SILENT_MS }) {
  let answer = null;
  const own = { keys, quoter, codeSha256, tlsSpki: spkiOfCert(identity.cert) };
  const server = createTlsServer({
    key: identity.key,
    cert: identity.cert,
    proxyProtocol,
    places: createPlaces(places),
    maxConnections: 2 * (places.total ?? PLACES.TOTAL), // never reached: places.js keeps to its number
    headerTimeoutMs: silentMs,
    handshakeTimeoutMs: silentMs,
    headersTimeoutMs: silentMs,
    async handler(req, res) {
      try {
        if (await taker.handle(req, res, new URL(req.url, 'https://gateway.invalid'))) return;
      } catch { /* not a URL: refused below */ }
      await answer(req, res);
    },
  });
  /** The operator is known by the token, before the body of the request is read. */
  const knowing = (admin) => admin && {
    ...admin,
    mayReadBody(req) {
      const may = admin.mayReadBody(req);
      if (may) req.socket?.idylKnown?.();
      return may;
    },
  };
  return {
    server,
    use({ admin = null, ...o }) {
      answer = createHandler({ gateway: standIn(plainError(ERR.DRAINING)), acceptedList: () => null, bodies: createBodyBudget({ free: BODY_MAX, total: 0 }), admin: knowing(admin), ...own, ...o });
    },
  };
}
