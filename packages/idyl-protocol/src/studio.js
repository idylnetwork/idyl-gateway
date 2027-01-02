// Studio (v0.38, ST15): videos made by a service outside, ordered with an id of the app's own. An order runs for minutes and outlives the request,
// the connection and the gateway; it is asked about by its id. Nothing here names the service or a host of it.
import { T } from './schema.js';
import { ProtocolError } from './errors.js';
import { PictureSize } from './pictures.js';

/** Technical bounds. Two frames and the words fit into one request. */
export const STUDIO = Object.freeze({ FRAME_BYTES: 2 * 1024 * 1024, PROMPT_MAX: 2_000, SECONDS_MAX: 120, PART_BYTES: 120 * 1024, FILE_BYTES: 64 * 1024 * 1024, MODELS_MAX: 128 });
export const STUDIO_PARTS_MAX = Math.ceil(STUDIO.FILE_BYTES / STUDIO.PART_BYTES);

const like = (re, what) => (v, p) => {
  if (typeof v !== 'string' || !re.test(v)) throw new ProtocolError('bad_request', `${p}: ${what}`);
  return v;
};
const Id = like(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'a random UUID, lower case');
const Model = like(/^[a-z0-9][a-z0-9_.-]{0,95}$/, 'a model of studio.catalog');
const Frame = (v, p) => {
  const bad = (what) => { throw new ProtocolError('bad_request', `${p}: ${what}`); };
  if (typeof v !== 'string' || v.length > 32 + Math.ceil(STUDIO.FRAME_BYTES / 3) * 4) bad('too long');
  const head = /^data:image\/(?:png|jpeg|webp);base64,/.exec(v);
  if (!head) bad('a PNG, JPEG or WebP as a data URL');
  const data = v.slice(head[0].length);
  T.b64()(data, p);
  if (!data || (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0) > STUDIO.FRAME_BYTES) bad('empty or too long');
  return v;
};

// open_yes: the person's yes in the window of this very order, which says that the provider gets the words and the frames; else consent_required. No other yes
// counts for it, and it counts for nothing else. max_price: what that window showed, price_unit x seconds; another price now: price_changed, nothing ordered.
const SubmitShape = T.obj({
  id: Id, model: Model, prompt: T.nonEmpty(STUDIO.PROMPT_MAX), duration: T.int(1, STUDIO.SECONDS_MAX), ratio: T.opt(T.nonEmpty(16)),
  reference: T.opt(Frame), lastFrame: T.opt(Frame), max_price: T.int(1), open_yes: T.opt(T.lit(true)),
});
const Submit = (v, p) => {
  SubmitShape(v, p);
  if (!v.prompt.trim()) throw new ProtocolError('bad_request', `${p}.prompt: empty`);
  if (v.lastFrame && !v.reference) throw new ProtocolError('bad_request', `${p}.lastFrame: without a first one`);
  return v;
};
export const STUDIO_PAYLOADS = {
  'studio.catalog': { payload: T.obj({}) },
  'studio.submit': { payload: Submit },
  'studio.status': { payload: T.obj({ id: Id }) },
  'studio.file': { payload: T.obj({ id: Id, index: T.int(0, STUDIO_PARTS_MAX - 1) }) },
};
export const STUDIO_OPS = Object.freeze(Object.keys(STUDIO_PAYLOADS));

// available: this account can order it now. While no orders are taken it is false at every video, and the list stays.
// name: the same at every resolution of a model in its tier. kind video: ordered with studio.submit; price_unit a second. kind image: drawn by op `image` with `offering: id` and `open_yes: true`, and only when Studio
// names it: it stands in no other list; price_unit one picture as a rule, price_most the most it can cost, needs and sizes as in `images_open`.
const ModelShape = T.obj({
  id: Model, name: T.nonEmpty(128), kind: T.oneOf('video', 'image'), tier: T.oneOf('standard', 'unrestricted'), min_grade: T.lit('open'), available: T.bool(),
  maxPrompt: T.int(1), price_basis: T.oneOf('second', 'output'), price_unit: T.int(1), supports_nsfw: T.opt(T.lit(true)),
  durations: T.opt(T.arr(T.int(1, STUDIO.SECONDS_MAX), 120)), ratios: T.opt(T.arr(T.nonEmpty(16), 16)), resolution: T.opt(T.nonEmpty(16)), reference: T.opt(T.bool()), frames: T.opt(T.bool()),
  sizes: T.opt(T.arr(PictureSize, 16)), price_most: T.opt(T.int(1)), needs: T.opt(T.int(1)),
});
const Models = (v, p) => {
  T.arr(ModelShape, STUDIO.MODELS_MAX)(v, p);
  for (const [i, m] of v.entries()) {
    const video = m.kind === 'video';
    const fits = video ? m.price_basis === 'second' && m.durations?.length > 0 && m.ratios?.length > 0 && !m.sizes && m.price_most === undefined && m.needs === undefined
      : m.price_basis === 'output' && m.sizes?.length > 0 && m.price_most !== undefined && m.needs !== undefined && !m.durations && !m.ratios;
    if (!fits) throw new ProtocolError('bad_request', `${p}[${i}]: not what a ${m.kind} has`);
  }
  return v;
};

// pending: ordered, or about to be. ready: the file was here, `charge` is what it cost. billed: the service has billed it and the file is still to come: paid,
// without a second charge when it comes; never ordered again for that. in_doubt: whether it was ordered is not known yet. failed: nothing came; `charge` is 0
// unless the service billed it all the same. retryable: nothing was ordered or billed, so a new order is no second one. error: one sentence for the person.
// file_until: until when the file can be fetched (ms): the service deletes it then, and what was paid stays paid. It stands at every `ready` and `billed`,
// in the past too; only at one that is billed and whose file can never be handed out (too large, or no video) `error` stands in its place.
// An order the gateway does not know is no state but the refusal unknown_request (ST16), and studio.status gives that refusal for nothing else.
const OrderShape = T.obj({
  id: Id, state: T.oneOf('pending', 'ready', 'billed', 'in_doubt', 'failed'), charge: T.opt(T.int(0)), file_until: T.opt(T.int(0)), retryable: T.opt(T.lit(true)), error: T.opt(T.nonEmpty(512)),
});
const Order = (v, p) => {
  OrderShape(v, p);
  if (['ready', 'billed', 'failed'].includes(v.state) !== (v.charge !== undefined)) throw new ProtocolError('bad_request', `${p}.charge: once it has ended, and only then`);
  if (v.retryable && (v.state !== 'failed' || v.charge > 0)) throw new ProtocolError('bad_request', `${p}.retryable: only for what cost nothing`);
  const until = v.file_until !== undefined;
  if (v.state === 'ready' ? !until : v.state === 'billed' ? until === (v.error !== undefined) : until) throw new ProtocolError('bad_request', `${p}.file_until: where there is a file, or one to come`);
  return v;
};
// A part of the file, or later: it is not to be had right now, at whatever index: ask again from part 0 after a while. Nothing is said about the order by it.
const PartShape = T.obj({ mime: T.oneOf('video/mp4'), count: T.int(1, STUDIO_PARTS_MAX), data: (v, p) => { T.nonEmpty(Math.ceil(STUDIO.PART_BYTES / 3) * 4)(v, p); return T.b64()(v, p); } });
const Later = T.obj({ later: T.lit(true) });
const Part = (v, p) => (v?.later === undefined ? PartShape : Later)(v, p);
export const STUDIO_RESULTS = {
  'studio.catalog': T.obj({ models: Models }),
  'studio.order': Order,
  'studio.file': Part,
};
