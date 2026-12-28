// Pictures as input (`sight`; op image, which makes pictures, is something else). A route takes them only when the measured
// config says `sees: { cell, least, most, extra }`: the most tokens its model can count for a picture (sightTokens of the
// protocol), so that the hold covers it. A mark of the route, not of the model: another provider may drop pictures without a word.
// No route has one before a paid live test of that very route has compared the numbers with what the provider bills.
import { SIGHT, checkSight, sightPart, sightTokens } from '../../../packages/idyl-protocol/src/sight.js';
import { ProviderError } from './errors.js';

/**
 * The providers that may get a picture. To the first two the encryption covers it (R-V1): Phala's seals the whole content of a message,
 * Tinfoil's TLS ends at the attested key. The last one reads everything (grade `open`): the person said yes to that once, for pictures too (R-O6, 2026-12-28).
 */
const TAKES = ['phala', 'tinfoil', 'outside'];
const whole = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
/** Whether the `sees` of a route in the config is one, or absent. `sees_max_side`: the longest side this provider takes, where it is less than R-V4. */
export function seesOk({ provider, kind, sees, sees_max_side: side }) {
  if (side !== undefined && !(sees !== undefined && whole(side, 1, SIGHT.MAX_SIDE))) return false;
  if (sees === undefined) return true;
  return TAKES.includes(provider) && kind === undefined && !!sees && typeof sees === 'object' && Object.keys(sees).sort().join() === 'cell,extra,least,most' &&
    whole(sees.cell, 1, 4096) && whole(sees.most, 1, 1_000_000) && whole(sees.least, 1, sees.most) && whole(sees.extra, 0, 1_000_000);
}

const listOf = (request) => (Array.isArray(request?.messages) ? request.messages : []);
const isText = (p) => p?.type === 'text' && typeof p.text === 'string';
/** A content with something else than text in it (a picture, once checkSight has passed it). */
export const isShown = (content) => Array.isArray(content) && !content.every(isText);

/** R-V5: the bound of every picture of a request on a route that sees: Map(part → tokens). */
export function pictureTokens(request, sees) {
  const messages = listOf(request);
  return new Map(checkSight(messages).map((f) => [messages[f.message].content[f.part], sightTokens(sees, f.width, f.height)]));
}

/** A text part as it is sent: what stood beside the text in it was never counted, and a server may read an address there (R-V2). */
export const textPart = (p) => (Object.keys(p).length === 2 ? p : { type: 'text', text: p.text });

/**
 * The messages as a provider part sends them: each text part with its text alone, each picture checked once more, in its place, with
 * the type of its bytes. Texts with nothing beside them: the same list, untouched. A refusal when a content is no text and no list,
 * a picture cannot be used, or this route does not see (R-V1).
 */
export function sightMessages(request, route) {
  const messages = listOf(request);
  const contents = messages.map((m) => m?.content).filter((c) => c != null && typeof c !== 'string');
  const texts = contents.every((c) => Array.isArray(c) && c.every(isText));
  if (texts && contents.every((c) => c.every((p) => textPart(p) === p))) return request?.messages;
  let found = [];
  if (!texts) {
    const no = () => new ProviderError('rejected', { input_tokens: 0, output_tokens: 0 }, 'not_text');
    if (!route?.sees) throw no();
    try {
      found = checkSight(messages);
    } catch {
      throw no();
    }
  }
  const pictures = new Map(found.map((f) => [`${f.message} ${f.part}`, sightPart(messages, f)]));
  return messages.map((m, i) => (Array.isArray(m?.content) ? { ...m, content: m.content.map((p, k) => pictures.get(`${i} ${k}`) ?? textPart(p)) } : m));
}
