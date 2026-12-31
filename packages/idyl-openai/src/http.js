// The HTTP side both servers share: paths, the key header, body limits, JSON answers. The server gives the work:
//   models(key | null) → offerings;  authorize(key) → throws ApiError;  chat({ key, payload, … responder parts }).
// The gateway also gives a budget for large bodies (its body-budget.js); the broker, on one person's machine, has none.
// Nothing here logs. No CORS headers: a key must not sit in a web page, and the broker must not answer one.
import { ApiError, errorOf, errorHeaders } from './errors.js';
import { chatPayload } from './request.js';
import { createResponder } from './respond.js';
import { modelList, modelObject } from './models.js';

const KEY = /^idyl_sk_[A-Za-z0-9_-]{43}$/;
const MAX_BODY_BYTES = 8 * 1024 * 1024 - 64 * 1024; // the protocol's request limit, with room for its own fields
const PREFIX = '/v1/';
const NOT_OFFERED = new Set(['responses', 'completions', 'embeddings', 'images', 'audio', 'moderations', 'files', 'batches', 'assistants', 'threads', 'fine_tuning', 'realtime', 'uploads', 'vector_stores']);

export function sendJson(res, status, headers, body) {
  if (res.headersSent || res.destroyed) return;
  const b = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': b.length, 'cache-control': 'no-store', ...headers });
  res.end(b);
}
const sendError = (res, e, headers = {}) => sendJson(res, e.status, { ...headers, ...errorHeaders(e, { retryAfterSec: e.status === 429 ? headers['retry-after'] ?? 5 : null }) }, e.body());

/** The IDYL key of `Authorization: Bearer …`, or null when there is none. A header that is not an IDYL key: 401. */
export function bearerKey(req) {
  const h = req.headers.authorization;
  if (h === undefined) return null;
  const m = /^Bearer +(\S+)$/i.exec(h);
  if (!m || !KEY.test(m[1])) throw errorOf('auth_failed');
  return m[1];
}

const large = () => new ApiError(413, 'request_too_large', 'The request is larger than 8 MB.', { retry: false });
const incomplete = () => new ApiError(400, 'request_incomplete', 'The request was not received completely.', { retry: false });
function jsonOf(bytes) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ApiError(400, 'invalid_json', 'The request body is not valid JSON.', { retry: false });
  }
}
/** The body through its place in the budget. */
async function readPlace(place) {
  const got = await place.read();
  if (typeof got !== 'string') return jsonOf(got);
  if (got === 'length') throw new ApiError(411, 'length_required', 'A request over 1 MB needs a Content-Length header.', { retry: false });
  throw got === 'large' ? large() : got === 'late' || got === 'busy' ? errorOf('busy') : incomplete();
}

/** The JSON body, or ApiError 413/411/400/415. place: its place in the budget (none: read here). */
export function readJson(req, limit = MAX_BODY_BYTES, place = null) {
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') return Promise.reject(new ApiError(415, 'unsupported_media_type', 'Send JSON with Content-Type: application/json.', { retry: false }));
  if ((req.headers['content-encoding'] ?? 'identity') !== 'identity') return Promise.reject(new ApiError(415, 'unsupported_media_type', 'Send the body without compression.', { retry: false }));
  if (place) return readPlace(place);
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > limit) return reject(large());
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { req.pause(); req.removeAllListeners('data'); return reject(large()); }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(jsonOf(Buffer.concat(chunks)));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', () => reject(incomplete()));
    req.on('close', () => reject(incomplete()));
  });
}

/**
 * → handle(req, res, url, bodies?) → true when the path is part of the API (and is answered), else false.
 * bodies: { enter(limit) → place, lastWord } of the gateway's body-budget.js.
 * refused(code): told of every error answered here, before `chat` took the request.
 */
export function createApi({ models, authorize, chat, refused = null, now = Date.now }) {
  return async function handle(req, res, url, bodies = null) {
    if (!url.pathname.startsWith(PREFIX)) return false;
    const path = url.pathname.slice(PREFIX.length).replace(/\/$/, '');
    const isModels = path === 'models' || path.startsWith('models/');
    const isChat = path === 'chat/completions';
    if (!isModels && !isChat && !NOT_OFFERED.has(path.split('/')[0])) return false;
    let place = null;
    try {
      if (!isModels && !isChat) throw new ApiError(404, 'not_offered', `/v1/${path.split('/')[0]} is not offered. Use /v1/chat/completions.`, { retry: false });
      const want = isModels ? 'GET' : 'POST';
      if (req.method !== want) throw new ApiError(405, 'method_not_allowed', `Use ${want} for this address.`, { retry: false });
      const key = bearerKey(req);
      if (isModels) {
        if (key) await authorize(key);
        const offerings = await models(key);
        if (path === 'models') return sendJson(res, 200, {}, modelList(offerings)), true;
        let id = null;
        try { id = decodeURIComponent(path.slice('models/'.length)); } catch { /* not a model id */ }
        const o = offerings.find((x) => x.id === id);
        if (!o) throw modelNotFound();
        return sendJson(res, 200, {}, modelObject(o)), true;
      }
      if (!key) throw errorOf('auth_failed');
      place = bodies?.enter(MAX_BODY_BYTES) ?? null; // R-V4a: before sign-in and before the body
      if (place?.refuse) throw place.refuse === 'busy' ? errorOf('busy') : large();
      await authorize(key); // before the body: a caller with no valid key makes no work
      const idempotencyKey = req.headers['idempotency-key'] ?? null;
      if (idempotencyKey !== null && !/^[\x20-\x7e]{1,255}$/.test(idempotencyKey)) throw new ApiError(400, 'invalid_value', 'Idempotency-Key is up to 255 plain characters.', { param: 'Idempotency-Key', retry: false });
      const { payload, model, stream, includeUsage, toolsFromHistory, picture, placeOf } = chatPayload(await readJson(req, MAX_BODY_BYTES, place));
      await chat({
        key, payload, stream, req, res, idempotencyKey, toolsFromHistory, picture, placeOf,
        responder: (more) => createResponder({ out: outOf(res), model, stream, includeUsage, maxTokens: payload.max_tokens ?? null, now, ...more }),
      });
    } catch (e) {
      const err = e instanceof ApiError ? e : errorOf('internal');
      refused?.(err.code);
      if (res.headersSent) res.destroy();
      else if (place && !req.complete) bodies.lastWord(req, res, err.status, err.body(), errorHeaders(err)); // answered first, closed after
      else sendError(res, err, err.status === 413 ? { connection: 'close' } : {});
    } finally {
      place?.leave();
    }
    return true;
  };
}

export const modelNotFound = () => new ApiError(404, 'model_not_found', 'There is no model with this id. See GET /v1/models.', { param: 'model', retry: false });

/** What of an answer may wait in memory for a client that does not read it. A small piece costs seven times its bytes; a picture is written at once, 11 MB. */
export const MAX_UNSENT = Object.freeze({ PIECES: 8_192, BYTES: 16 * 1024 * 1024 });
/** → write(piece); past MAX_UNSENT the connection ends, as if the client had left. */
export function boundedWriter(res) {
  let waiting = 0;
  return (piece) => {
    waiting++;
    res.write(piece, () => waiting--);
    if (waiting > MAX_UNSENT.PIECES || res.writableLength > MAX_UNSENT.BYTES) res.destroy();
  };
}

function outOf(res) {
  const write = boundedWriter(res);
  const open = () => !res.destroyed && !res.writableEnded;
  return {
    json: (status, headers, body) => sendJson(res, status, headers, body),
    begin: (headers) => { if (open()) res.writeHead(200, headers); },
    event: (text) => { if (open()) write(text); },
    end: () => { if (open()) res.end(); },
  };
}
