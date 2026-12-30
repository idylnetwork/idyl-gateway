// Sealed request (R-G8) and answer frames. Wire formats of POST /v1/sealed.
//
// Request body (content-type application/vnd.idyl.sealed):
//   0x01 ‖ key_id (16) ‖ enc (1120, X-Wing) ‖ ct (HPKE AES-256-GCM)       outside the envelope: only key_id
//   HPKE info = ENVELOPE_INFO ‖ key_id; aad = the first 17 bytes.
//   plaintext = u32be(len) ‖ JSON(request) ‖ zero padding to requestBucket()        (R-G10)
// Request (inside):
//   { v: 1, cred: { kind: 'api_key'|'session', value } | null, request_id: hex16 (random 128 bit),
//     issued_at: ms, release_hash: hex32, op, payload }
//   cred may be null only for ops marked anon in ops.js.
//
// Answer body (content-type application/vnd.idyl.frames): response_nonce (32 random bytes, fresh per answer)
//   followed by a stream of u32be(len) ‖ frame ciphertext. As OHTTP (RFC 9458): secret = HPKE export(ANSWER_SECRET,
//   32); prk = HKDF-Extract(salt = enc ‖ response_nonce, secret); key = Expand(prk, ANSWER_KEY, 32),
//   nonce0 = Expand(prk, ANSWER_NONCE, 12). A replayed envelope therefore never reuses a key and nonce (R-G8: a
//   replay still gets an answer: "in progress" or the recorded result). Frame n: nonce = nonce0 XOR n,
//   aad = FRAME_AAD ‖ u32be(n) ‖ u8(final); plaintext = u32be(len) ‖ JSON(frame) ‖ zero padding to frameBucket().
//   Counters start at 0 and are contiguous; exactly one frame is final and nothing follows it; a gap, a reorder or a
//   stream that ends without a final frame is a cut answer (R-G8).
import crypto from 'node:crypto';
import { concat, fromHex, hex, sha256, u32be, xor, utf8 } from './bytes.js';
import { canonicalBytes } from './canonical.js';
import { DOMAIN, LIMITS, requestBucket, frameBucket, PROTO_ASSUMED_WHEN_ABSENT } from './constants.js';
import { hpkeSeal, hpkeOpen, aeadSeal, aeadOpen, extract, expandH } from './hpke.js';
import { canonical } from './canonical.js';
import { XWING } from './xwing.js';
import { ProtocolError } from './errors.js';
import { T, check } from './schema.js';
import { checkOpPayload, OPS } from './ops.js';
import { checkFrame } from './frames.js';

export const ENVELOPE_VERSION = 0x01;
const HDR = 1 + 16;

export const Request = T.obj({
  v: T.lit(1),
  cred: T.nullable(T.obj({ kind: T.oneOf('api_key', 'session'), value: T.nonEmpty(4096) })),
  request_id: T.hex(16),
  issued_at: T.int(0),
  release_hash: T.hex(32),
  op: T.oneOf(...Object.keys(OPS)),
  payload: T.any(),
  proto: T.opt(T.int(4, 1000)), // v0.4: the client's protocol minor version (absent: v0.3; no app below v0.3 is supported)
  // v0.28 (R-E1): which app sent it, for the counts of errors. Only to a gateway that says `error_counts` in `limits`: an older one refuses the field.
  client: T.opt(T.obj({ version: T.nonEmpty(16), system: T.nonEmpty(16) })),
});
/** The client's protocol minor version from a request (absent → PROTO_ASSUMED_WHEN_ABSENT). */
export const requestProto = (r) => (Number.isSafeInteger(r?.proto) ? r.proto : PROTO_ASSUMED_WHEN_ABSENT);

/** Full check of a request object (shape, op payload, credential presence). Throws ProtocolError. */
export function checkRequest(r) {
  check(Request, r, 'request');
  if (!r.cred && !OPS[r.op].anon) throw new ProtocolError('bad_request', `request: op ${r.op} needs a credential`);
  checkOpPayload(r.op, r.payload);
  canonical(r); // everything must be hashable for request_hash (R-K2): no NaN, unsafe integers, ...
  return r;
}

export const newRequestId = () => hex(crypto.randomBytes(LIMITS.REQUEST_ID_BYTES));

/** request_hash of the evidence bundle (R-K2): sha256 of the canonical request without its credential. */
export const requestHash = (r) => hex(sha256(canonicalBytes({ ...r, cred: undefined })));

function pad(json, bucketOf, max) {
  const n = 4 + json.length;
  const size = bucketOf(n);
  if (!size || size > max) throw new ProtocolError('bad_request', 'too large');
  const out = Buffer.alloc(size);
  out.writeUInt32BE(json.length, 0);
  json.copy(out, 4);
  return out;
}
function unpad(pt, code = 'bad_envelope') {
  if (pt.length < 4) throw new ProtocolError(code, 'short plaintext');
  const len = pt.readUInt32BE(0);
  if (4 + len > pt.length) throw new ProtocolError(code, 'bad length');
  if (pt.subarray(4 + len).some((b) => b !== 0)) throw new ProtocolError(code, 'padding not zero');
  let v;
  try { v = JSON.parse(pt.subarray(4, 4 + len).toString('utf8')); } catch { throw new ProtocolError(code, 'not JSON'); }
  return v;
}

export const RESPONSE_NONCE_BYTES = 32;
const answerBase = (ctx, enc) => ({ secret: ctx.export(DOMAIN.ANSWER_SECRET, 32), enc: Buffer.from(enc) });

/** Frame key and nonce0 for one answer: fresh per response_nonce, so a replay never reuses them. */
export function frameKeys(answer, responseNonce) {
  if (!answer?.secret || !answer?.enc || responseNonce?.length !== RESPONSE_NONCE_BYTES) throw new Error('frameKeys: bad input');
  const prk = extract(concat(answer.enc, responseNonce), answer.secret);
  return { key: expandH(prk, Buffer.from(DOMAIN.ANSWER_KEY), 32), nonce: expandH(prk, Buffer.from(DOMAIN.ANSWER_NONCE), 12) };
}

/**
 * Client: seal a request to the verified gateway key. `eseed` (64 bytes) only for test vectors.
 * Returns { body: Buffer, answer: { secret, enc } } — keep `answer` (secret) to open the frames.
 */
export function sealRequest({ hpkePub, keyId, request, eseed }) {
  checkRequest(request);
  const kid = fromHex(keyId, 16, 'key_id');
  const header = concat(Buffer.from([ENVELOPE_VERSION]), kid);
  const pt = pad(Buffer.from(JSON.stringify(request), 'utf8'), requestBucket, LIMITS.MAX_REQUEST_BYTES);
  const { enc, ct, ctx } = hpkeSeal(hpkePub, concat(DOMAIN.ENVELOPE_INFO, kid), header, pt, eseed);
  return { body: concat(header, enc, ct), answer: answerBase(ctx, enc) };
}

/** Gateway: the key_id of a sealed body, or throws ProtocolError('bad_envelope'). */
export function envelopeKeyId(body) {
  const b = Buffer.from(body);
  if (b.length < HDR + XWING.CT + 16 || b[0] !== ENVELOPE_VERSION) throw new ProtocolError('bad_envelope', 'bad envelope header');
  return hex(b.subarray(1, HDR));
}

/**
 * Gateway: open a sealed body with this boot's HPKE secret. Throws ProtocolError: 'bad_envelope' (cannot open or
 * malformed outside), 'bad_request' (opened, but the request is malformed — answer it sealed with `answer`).
 * Returns { request, answer, requestHash }. G7's checks (window, release, request_id) are the gateway's.
 */
export function openRequest(body, { hpkeSecret }) {
  const b = Buffer.from(body);
  const kid = fromHex(envelopeKeyId(b), 16);
  if (b.length - HDR - XWING.CT - 16 > LIMITS.MAX_REQUEST_BYTES) throw new ProtocolError('bad_envelope', 'too large');
  let opened;
  try {
    opened = hpkeOpen(hpkeSecret, b.subarray(HDR, HDR + XWING.CT), concat(DOMAIN.ENVELOPE_INFO, kid), b.subarray(0, HDR), b.subarray(HDR + XWING.CT));
  } catch {
    throw new ProtocolError('bad_envelope', 'cannot open');
  }
  const answer = answerBase(opened.ctx, b.subarray(HDR, HDR + XWING.CT));
  let request;
  try { request = unpad(opened.pt); } catch (e) { throw new ProtocolError('bad_request', e.message, { answer }); }
  try { checkRequest(request); } catch (e) { throw new ProtocolError(e.code === 'unknown_op' ? 'unknown_op' : 'bad_request', e.message, { answer, request_id: typeof request?.request_id === 'string' ? request.request_id : undefined }); }
  return { request, answer, requestHash: requestHash(request) };
}

const frameNonce = (nonce, n) => xor(nonce, concat(Buffer.alloc(8), u32be(n)));
const frameAad = (n, final) => concat(DOMAIN.FRAME_AAD, u32be(n), Buffer.from([final ? 1 : 0]));

/**
 * Gateway: a writer that numbers, pads and seals frames. write(frame) → Buffer to send (the first one starts with
 * the response_nonce). `responseNonce` only for test vectors; by default 32 fresh random bytes.
 */
export function createFrameWriter(answer, { responseNonce = crypto.randomBytes(RESPONSE_NONCE_BYTES) } = {}) {
  const k = frameKeys(answer, Buffer.from(responseNonce));
  let n = 0;
  let done = false;
  return {
    write(frame) {
      if (done) throw new Error('frame writer: final frame already written');
      const f = { ...frame, n, final: !!frame.final };
      checkFrame(f);
      const pt = pad(Buffer.from(JSON.stringify(f), 'utf8'), frameBucket, LIMITS.MAX_FRAME_BYTES);
      const ct = aeadSeal(k.key, frameNonce(k.nonce, n), frameAad(n, f.final), pt);
      const out = n === 0 ? concat(responseNonce, u32be(ct.length), ct) : concat(u32be(ct.length), ct);
      n += 1;
      if (f.final) done = true;
      return out;
    },
    get count() { return n; },
    get done() { return done; },
  };
}

/**
 * Client: a reader for the frame stream. push(bytes) → frames decoded so far (in order); end() throws
 * ProtocolError('cut') when no final frame arrived. Any frame that fails to open or is out of order throws
 * ProtocolError('bad_frame').
 */
export function createFrameReader(answer) {
  let buf = Buffer.alloc(0);
  let n = 0;
  let finalSeen = false;
  let k = null;
  return {
    push(chunk) {
      buf = Buffer.concat([buf, Buffer.from(chunk)]);
      const out = [];
      if (!k) {
        if (buf.length < RESPONSE_NONCE_BYTES) return out;
        k = frameKeys(answer, buf.subarray(0, RESPONSE_NONCE_BYTES));
        buf = buf.subarray(RESPONSE_NONCE_BYTES);
      }
      if (finalSeen && buf.length) throw new ProtocolError('bad_frame', 'data after the final frame');
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len > LIMITS.MAX_FRAME_BYTES + 16 || len < 16) throw new ProtocolError('bad_frame', 'frame length');
        if (buf.length < 4 + len) break;
        if (finalSeen) throw new ProtocolError('bad_frame', 'data after the final frame');
        const ct = buf.subarray(4, 4 + len);
        buf = buf.subarray(4 + len);
        let pt = null;
        let final = false;
        for (const fl of [false, true]) {
          try { pt = aeadOpen(k.key, frameNonce(k.nonce, n), frameAad(n, fl), ct); final = fl; break; } catch { /* try the other flag */ }
        }
        if (!pt) throw new ProtocolError('bad_frame', `frame ${n} does not open (gap, reorder or forgery)`);
        const f = unpad(pt, 'bad_frame');
        try { checkFrame(f); } catch (e) { throw new ProtocolError('bad_frame', e.message); }
        if (f.n !== n || f.final !== final) throw new ProtocolError('bad_frame', 'frame counter or final flag mismatch');
        n += 1;
        if (final) finalSeen = true;
        out.push(f);
      }
      if (finalSeen && buf.length) throw new ProtocolError('bad_frame', 'data after the final frame');
      return out;
    },
    end() {
      if (buf.length) throw new ProtocolError('cut', 'stream ended inside a frame');
      if (!finalSeen) throw new ProtocolError('cut', 'stream ended without a final frame');
    },
    get finalSeen() { return finalSeen; },
  };
}

export { utf8 };
