// One picture of the person changed by words (R-PQ12), at a route of kind `image`: one POST of a multipart form over a connection pinned to
// the attested key. The body encryption refuses such a form, so the provider's gateway enclave opens the picture and hands it to the model
// machine it verified, as with a recording (speech.js): the proof is the pinned channel, the grade of this one request is relay, and the
// gateway says so in its evidence. Never logged: the picture, the words, an error body.
import { BEFORE_WRITE_CODES, readBody } from './pq-transport.js';
import { ProviderError } from './errors.js';
import { httpError, unreachableError, reportResponse } from './openai-stream.js';
import { PROOF } from './constants.js';
import { multipart } from './speech.js';
import { PICTURE, pictureInfo } from '../../../packages/idyl-protocol/src/pictures.js';

const NOTHING = Object.freeze({ input_tokens: 0, output_tokens: 0 });
export const IMAGE_ANSWER_MAX_BYTES = 3 * PICTURE.MAX_BYTES;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const FILE = Object.freeze({ 'image/png': 'picture.png', 'image/jpeg': 'picture.jpg', 'image/webp': 'picture.webp' });

/** The one picture of an answer → { bytes, type, width, height }, or null: anything else is none. */
export function pictureOf(answer) {
  const b64 = Array.isArray(answer?.data) && answer.data.length === 1 ? answer.data[0]?.b64_json : null;
  const bytes = typeof b64 === 'string' && b64.length <= Math.ceil(PICTURE.MAX_BYTES / 3) * 4 && BASE64.test(b64) ? Buffer.from(b64, 'base64') : null;
  const info = bytes && pictureInfo(bytes);
  return info ? { bytes, ...info } : null;
}

/** editAt({ request, url, upstream, spki }, { prompt, size, picture: { bytes, type } }, signal, { key, onResponse }) yields what near.js image() does. */
export async function* editAt({ request, url, upstream, spki }, req, signal, { key, onResponse }) {
  if (!Buffer.isBuffer(req.picture?.bytes) || !Object.hasOwn(FILE, req.picture.type)) throw new ProviderError('rejected', NOTHING, 'field');
  const { type, body } = multipart({ model: upstream, prompt: req.prompt, response_format: 'b64_json', size: req.size }, { name: 'image', filename: FILE[req.picture.type], ...req.picture });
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
  let answer;
  try {
    answer = JSON.parse((await readBody(res.body, IMAGE_ANSWER_MAX_BYTES)).toString('utf8'));
  } catch {
    if (signal?.aborted) return void (yield cut);
    throw new ProviderError('error');
  }
  const image = pictureOf(answer);
  if (!image) throw new ProviderError('error', NOTHING); // no picture, nothing to charge
  yield { type: 'delta', image, tokens: PICTURE.UNITS };
  yield { type: 'final', usage: { input_tokens: 0, output_tokens: PICTURE.UNITS }, provider_request_id: null, proof: PROOF.CHANNEL_ONLY, hashes: {} };
}
