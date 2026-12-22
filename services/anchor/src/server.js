// Anchor HTTP API: GET /head, POST /checkpoint, POST /takeover, POST /recovery/challenge, POST /recovery, POST /rollback/challenge, POST /rollback. JSON in and out, bodies ≤ 8 KiB.
// Refusals answer 409 { error: code }; malformed requests 400; a channel refusal (src/attested.js) 403.
// createAnchorServer: plain HTTP on 127.0.0.1, local and development use only (main.js refuses it inside a CVM).
// Production serves the same routes behind the mutually attested channel (R-G3.6): src/attested.js.
import http from 'node:http';
import { AnchorError } from './anchor.js';

const MAX_BODY = 8192; // a recovery request carries several signatures

export function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
  res.end(text);
}

export async function readJson(req, max = MAX_BODY) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new AnchorError('bad_request', 'body too large');
    chunks.push(c);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw new AnchorError('bad_request', 'invalid JSON');
  }
}

/** The gateway's routes (writer ops and the head); the attested channel serves them only to an attested gateway. */
export const GATEWAY_ROUTES = Object.freeze(['GET /head', 'POST /checkpoint', 'POST /takeover']);
/** Routes authorised by the named humans' signatures (R-G3.8, policy (12)), not by the caller. */
export const HUMAN_ROUTES = Object.freeze(['POST /recovery/challenge', 'POST /recovery', 'POST /rollback/challenge', 'POST /rollback']);

function routes(anchor) {
  return {
    'GET /head': () => anchor.head(),
    'POST /checkpoint': (b) => anchor.checkpoint(b),
    'POST /takeover': (b) => anchor.takeover(b),
    // R-G3.8 "anchor lost": humans approve with signatures (bin/recover.js); never automatic
    'POST /recovery/challenge': () => anchor.recoveryChallenge(),
    'POST /recovery': (b) => anchor.recover(b),
    // Policy (12) pilot rollback to an older snapshot: named people sign it (bin/recover.js); never automatic
    'POST /rollback/challenge': () => anchor.rollbackChallenge(),
    'POST /rollback': (b) => anchor.rollback(b),
  };
}
const WITH_BODY = new Set(['POST /checkpoint', 'POST /takeover', 'POST /recovery', 'POST /rollback']);

/**
 * Serve one anchor route. `run(route, fn, body)` wraps the core call (the attested channel checks the caller there and
 * runs `fn` synchronously); it may throw an error with `status` (403) to refuse.
 */
export async function serveAnchorRoute(anchor, req, res, { run = (_route, fn) => fn() } = {}) {
  try {
    const url = new URL(req.url, 'http://anchor');
    const route = `${req.method} ${url.pathname}`;
    const fn = routes(anchor)[route];
    if (!fn) return send(res, 404, { error: 'not_found' });
    const body = WITH_BODY.has(route) ? await readJson(req) : undefined;
    return send(res, 200, await run(route, () => fn(body), body));
  } catch (e) {
    if (e instanceof AnchorError) return send(res, e.code === 'bad_request' ? 400 : 409, { error: e.code });
    if (e?.status === 403 && typeof e.code === 'string') return send(res, 403, { error: e.code });
    return send(res, 500, { error: 'internal' }); // e.g. the durable write failed: nothing was recorded
  }
}

export function createAnchorServer(anchor) {
  return http.createServer((req, res) => serveAnchorRoute(anchor, req, res));
}
