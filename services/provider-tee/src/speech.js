// One recording to text at a route of kind `speech`, for every provider module that has it: one POST of
// a multipart form (the OpenAI shape) over a connection pinned to the attested key. The provider's gateway enclave opens the
// recording and hands it to the model machine it verified, so the proof of the answer is the pinned channel (R-K1
// channel_only) and the route's grade is relay. Never logged: the recording, the text, an error body.
import crypto from 'node:crypto';
import { BEFORE_WRITE_CODES, readBody } from './pq-transport.js';
import { ProviderError } from './errors.js';
import { httpError, unreachableError, reportResponse } from './openai-stream.js';
import { PROOF } from './constants.js';
import { DICTATION, isSpokenText } from '../../../packages/idyl-protocol/src/dictation.js';

const NOTHING = Object.freeze({ input_tokens: 0, output_tokens: 0 });
const ANSWER_MAX_BYTES = 256 * 1024;
/** More text than two minutes of speech have: it lies in the recording, not in the route. */
const tooMuch = () => Object.assign(new ProviderError('rejected', { input_tokens: 0, output_tokens: DICTATION.UNITS }), { recording: true });
const FILE = Object.freeze({ 'audio/webm': 'audio.webm', 'audio/mp4': 'audio.mp4', 'audio/ogg': 'audio.ogg' });

/** A multipart form: plain fields, then one file. A field's text cannot end its part: the boundary is random and new each time. */
export function multipart(fields, { name, filename, type, bytes }) {
  const boundary = `idyl-${crypto.randomBytes(24).toString('hex')}`;
  const field = ([k, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${value}\r\n`;
  const head = `${Object.entries(fields).map(field).join('')}--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`;
  return { type: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat([Buffer.from(head), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]) };
}

/**
 * speechAt({ request, url, upstream, spki }, { audio: { bytes, type } }, signal, { key, onResponse }) yields
 * { type: 'delta', text, tokens } once, when somebody said something, and then `final`. No delta: no word was understood.
 */
export async function* speechAt({ request, url, upstream, spki }, req, signal, { key, onResponse }) {
  if (!Buffer.isBuffer(req.audio?.bytes) || !Object.hasOwn(FILE, req.audio.type)) throw new ProviderError('rejected', NOTHING, 'field');
  const { type, body } = multipart({ model: upstream, response_format: 'json' }, { name: 'file', filename: FILE[req.audio.type], ...req.audio });
  const cut = { type: 'final', proof: PROOF.NONE_PARTIAL, provider_request_id: null };
  let res;
  try {
    res = await request(url, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': type, accept: 'application/json', 'accept-encoding': 'identity' }, body, signal, pinSpki: spki });
  } catch (e) {
    if (signal?.aborted) return void (yield cut);
    if (e?.code === 'tls_pin') throw Object.assign(new ProviderError('rejected', NOTHING, 'tls_pin'), { binding: true });
    throw BEFORE_WRITE_CODES.has(e?.code) ? unreachableError() : new ProviderError('error');
  }
  reportResponse(onResponse, res);
  if (res.status !== 200) throw httpError(res.status, await readBody(res.body, 1 << 20).catch(() => null)); // never logged (R-G10)
  let text;
  try {
    text = JSON.parse((await readBody(res.body, ANSWER_MAX_BYTES)).toString('utf8'))?.text;
  } catch (e) {
    if (signal?.aborted) return void (yield cut);
    throw e?.code === 'too_large' ? tooMuch() : new ProviderError('error');
  }
  if (typeof text !== 'string') throw new ProviderError('error');
  if (Buffer.byteLength(text = text.trim()) > DICTATION.TEXT_MAX_BYTES) throw tooMuch();
  const said = isSpokenText(text);
  if (said) yield { type: 'delta', text, tokens: DICTATION.UNITS };
  yield { type: 'final', usage: { input_tokens: 0, output_tokens: said ? DICTATION.UNITS : 0 }, provider_request_id: null, proof: PROOF.CHANNEL_ONLY, hashes: {} };
}
