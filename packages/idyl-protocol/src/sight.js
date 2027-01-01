// v0.25: pictures as input (`sight`; `pictures` and `image` are the ones a model makes). A picture stands in a user's message as
//   { type: 'image_url', image_url: { url: 'data:image/png|jpeg|webp;base64,<canonical>' } }      no other key
// The most money and the most tokens such a request can cost are held for the size read here, so this size must be the one that
// the model's side will see. No pixel is decoded: the structure is walked to the file's last byte, and a file that is not
// clear, or says its size twice, is refused (R-V3). Plain byte access only: the web chat runs this too.
import { ProtocolError } from './errors.js';

export const SIGHT = Object.freeze({
  /** Longest side in pixels, and how many times the shorter side it may be (R-V4). */
  MAX_SIDE: 4096,
  MAX_RATIO: 20,
  /** In one request, over all its messages: pictures, and bytes of their files. */
  MAX_PICTURES: 16,
  MAX_BYTES: 5 * 1024 * 1024,
});

const u16 = (b, i) => b[i] * 256 + b[i + 1];
const u32 = (b, i) => b[i] * 2 ** 24 + b[i + 1] * 2 ** 16 + b[i + 2] * 256 + b[i + 3];
const u16le = (b, i) => b[i] + b[i + 1] * 256;
const u24le = (b, i) => b[i] + b[i + 1] * 256 + b[i + 2] * 2 ** 16;
const u32le = (b, i) => u24le(b, i) + b[i + 3] * 2 ** 24;
const word = (b, i, n = 4) => String.fromCharCode(...b.subarray(i, i + n));

/**
 * Each walker: { type, width, height }, or the reason in one word. A piece (chunk, segment) costs the same time however small it is,
 * and 5 MiB can hold 1.3 million of them; a picture as programs write it has some hundred.
 */
const MAX_PIECES = 4096;
const STRUCTURE = 'structure';
const MOVING = 'moving';

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const isPng = (b) => PNG.every((x, i) => b[i] === x);
function crc(b, from, to) {
  let c = 0xffffffff;
  for (let i = from; i < to; i++) { c ^= b[i]; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; }
  return (c ^ 0xffffffff) >>> 0;
}
/** One size chunk, the first; picture data in one run; the end chunk last. A chunk nobody knows only if the format says it may be skipped. */
function png(b) {
  let size = null;
  let data = 0; // 0 none yet, 1 in the run, 2 after it
  let pieces = 0;
  for (let i = 8; i + 12 <= b.length;) {
    if (++pieces > MAX_PIECES) return STRUCTURE;
    const n = u32(b, i);
    const next = i + 12 + n;
    if (next > b.length) return STRUCTURE;
    for (let k = i + 4; k < i + 8; k++) if (!((b[k] >= 65 && b[k] <= 90) || (b[k] >= 97 && b[k] <= 122))) return STRUCTURE;
    const name = word(b, i + 4);
    if ((name === 'IHDR') !== (size === null)) return STRUCTURE;
    if (name === 'IHDR') {
      if (n !== 13 || crc(b, i + 4, i + 21) !== u32(b, i + 21)) return STRUCTURE;
      size = { type: 'image/png', width: u32(b, i + 8), height: u32(b, i + 12) };
    } else if (name === 'acTL' || name === 'fcTL' || name === 'fdAT') return MOVING;
    else if (name === 'IEND') return n === 0 && data > 0 && next === b.length ? size : STRUCTURE;
    else if (name === 'IDAT') { if (data === 2) return STRUCTURE; data = 1; }
    else if (b[i + 4] < 97 && name !== 'PLTE') return STRUCTURE;
    if (name !== 'IDAT' && data === 1) data = 2;
    i = next;
  }
  return STRUCTURE;
}

const isJpeg = (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
/**
 * Segments, each with its length; one size (baseline, extended or progressive), before the picture data; nothing after the end.
 * The other size markers, the one of a hierarchical file (DE) and a later number of lines (DC) are read differently from one
 * decoder to the next, and so is a marker without length outside the picture data.
 */
function jpeg(b) {
  let size = null;
  let scans = false;
  let pieces = 0;
  for (let i = 2; ;) {
    if (++pieces > MAX_PIECES || b[i] !== 0xff) return STRUCTURE;
    while (b[i + 1] === 0xff) i++; // fill bytes
    const m = b[i + 1];
    if (m === 0xd9) return scans && i + 2 === b.length ? size : STRUCTURE;
    const n = u16(b, i + 2);
    const next = i + 2 + n;
    if (!(n >= 2 && next <= b.length)) return STRUCTURE; // also where the file ends before it
    if (m === 0xc0 || m === 0xc1 || m === 0xc2) {
      if (size || ![1, 3, 4].includes(b[i + 9]) || n !== 8 + 3 * b[i + 9] || b[i + 4] !== 8) return STRUCTURE;
      size = { type: 'image/jpeg', width: u16(b, i + 7), height: u16(b, i + 5) };
    } else if (m === 0xda) {
      if (!size) return STRUCTURE;
      scans = true;
    } else if (m === 0xe2 && n >= 6 && word(b, i + 4) === 'MPF\0') return STRUCTURE; // several pictures in one file
    else if (!((m >= 0xe0 && m <= 0xef) || m === 0xfe || m === 0xdb || m === 0xc4 || m === 0xdd)) return STRUCTURE;
    i = next;
    // the picture data: to the next marker that is not an escaped byte or a restart
    if (m === 0xda) while (i < b.length && !(b[i] === 0xff && b[i + 1] !== 0 && !(b[i + 1] >= 0xd0 && b[i + 1] <= 0xd7))) i++;
  }
}

const isWebp = (b) => b.length >= 12 && word(b, 0) === 'RIFF' && word(b, 8) === 'WEBP';
const WEBP_OTHER = ['ICCP', 'ALPH', 'EXIF', 'XMP '];
/** One frame: alone, or after a canvas of the same size with the known chunks beside it. The length in the header is the file's. */
function webp(b) {
  if (u32le(b, 4) + 8 !== b.length) return STRUCTURE;
  let canvas = null;
  let frame = null;
  let i = 12;
  let pieces = 0;
  while (i + 8 <= b.length) {
    if (++pieces > MAX_PIECES) return STRUCTURE;
    const name = word(b, i);
    const n = u32le(b, i + 4);
    const at = i + 8;
    i = at + n + (n % 2);
    if (i > b.length) return STRUCTURE;
    if (name === 'ANIM' || name === 'ANMF') return MOVING;
    if (name === 'VP8X') {
      if (canvas || frame || at !== 20 || n !== 10) return STRUCTURE;
      if (b[at] & 2) return MOVING;
      canvas = { width: 1 + u24le(b, at + 4), height: 1 + u24le(b, at + 7) };
    } else if (name === 'VP8 ' || name === 'VP8L') {
      const size = name === 'VP8L' ? lossless(b, at, n) : lossy(b, at, n);
      if (frame || !size) return STRUCTURE;
      frame = { type: 'image/webp', ...size };
    } else if (!canvas || !WEBP_OTHER.includes(name)) return STRUCTURE;
  }
  if (i !== b.length || !frame) return STRUCTURE;
  return !canvas || (canvas.width === frame.width && canvas.height === frame.height) ? frame : STRUCTURE;
}
/** A first frame that is shown, with its start code and no wish to be enlarged. */
function lossy(b, at, n) {
  if (n < 10 || (b[at] & 1) !== 0 || (b[at] & 0x10) === 0 || b[at + 3] !== 0x9d || b[at + 4] !== 1 || b[at + 5] !== 0x2a) return null;
  const width = u16le(b, at + 6);
  const height = u16le(b, at + 8);
  return width < 0x4000 && height < 0x4000 ? { width, height } : null;
}
function lossless(b, at, n) {
  if (n < 5 || b[at] !== 0x2f || b[at + 4] >= 0x20) return null; // the top three bits: version 0
  return { width: 1 + (u16le(b, at + 1) & 0x3fff), height: 1 + (((b[at + 2] >> 6) | (b[at + 3] << 2) | (b[at + 4] << 10)) & 0x3fff) };
}

const look = (b) => (isPng(b) ? png(b) : isJpeg(b) ? jpeg(b) : isWebp(b) ? webp(b) : 'type');

/** { type: 'image/png' | 'image/jpeg' | 'image/webp', width, height } of a still picture whose structure is clear, else null. Never throws. */
export function readPicture(bytes) {
  const found = bytes instanceof Uint8Array ? look(bytes) : null;
  return found?.width >= 1 && found.height >= 1 ? found : null;
}

const WHY = Object.freeze({
  role: 'a picture stands only in a message of the user',
  kind: 'a content or a part that is neither text nor a picture, or a picture with a field too many',
  link: 'a link; the picture itself must be in the request',
  base64: 'not canonical base64',
  type: 'not a PNG, JPEG or WebP picture',
  structure: 'the structure of the file is not clear',
  moving: 'a moving picture',
  side: `a side is not 1 to ${SIGHT.MAX_SIDE} pixels long`,
  shape: `one side is more than ${SIGHT.MAX_RATIO} times the other`,
  count: `more than ${SIGHT.MAX_PICTURES} pictures`,
  bytes: `more than ${SIGHT.MAX_BYTES} bytes of pictures`,
});
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (o, ...keys) => Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));
const isText = (p) => isObj(p) && p.type === 'text' && typeof p.text === 'string';

/**
 * What was found in the file of a part. The gateway, the count, the hold and the provider's part each ask for it, and a look at 5 MiB
 * takes the thread everybody shares tens of milliseconds. Good only for the very text it was found in; gone with the part.
 */
const looked = new WeakMap();

/** The picture of one part, or the reason. `left`: the bytes the request may still hold. */
function readPart(p, left) {
  if (!isObj(p) || p.type !== 'image_url' || !only(p, 'type', 'image_url') || !isObj(p.image_url) || !only(p.image_url, 'url') || typeof p.image_url.url !== 'string') return 'kind';
  const { url } = p.image_url;
  if (!url.startsWith('data:')) return 'link';
  const head = /^data:([a-z0-9.+/-]{0,100});base64,/i.exec(url.slice(0, 120));
  if (!head) return 'base64';
  if (!head[1].toLowerCase().startsWith('image/')) return 'type';
  const text = url.slice(head[0].length);
  const size = (text.length / 4) * 3 - (text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0);
  if (size > left) return 'bytes';
  const before = looked.get(p);
  if (before?.url === url) return before.found;
  const bytes = text === '' || text.length % 4 ? null : Buffer.from(text, 'base64');
  if (!bytes || bytes.toString('base64') !== text) return 'base64';
  const found = look(bytes);
  if (typeof found === 'string') return found;
  const { width, height } = found;
  if (Math.min(width, height) < 1 || Math.max(width, height) > SIGHT.MAX_SIDE) return 'side';
  if (Math.max(width, height) > SIGHT.MAX_RATIO * Math.min(width, height)) return 'shape';
  looked.set(p, { url, found: { ...found, size } });
  return looked.get(p).found;
}

/**
 * The pictures of a request's messages in their order: [{ message, part, type, width, height }], [] when there are none.
 * Throws picture_refused with `param` (the place) and `why` (a key of WHY) at the first part that cannot be used, and at a content
 * that is neither text nor a list nor nothing: a server may read a picture's address there too. The type is the one of the bytes,
 * whatever the data URL calls it. No refusal repeats anything of the request.
 */
export function checkSight(messages) {
  const out = [];
  let left = SIGHT.MAX_BYTES;
  for (const [message, m] of (Array.isArray(messages) ? messages : []).entries()) {
    if (m?.content == null || typeof m.content === 'string') continue;
    if (!Array.isArray(m.content)) throw new ProtocolError('picture_refused', WHY.kind, { param: `messages[${message}].content`, why: 'kind' });
    for (const [part, p] of m.content.entries()) {
      if (isText(p)) continue;
      const refuse = (why) => { throw new ProtocolError('picture_refused', WHY[why], { param: `messages[${message}].content[${part}]`, why }); };
      if (isObj(p) && p.type === 'image_url' && m.role !== 'user') refuse('role');
      if (out.length === SIGHT.MAX_PICTURES) refuse('count');
      const found = readPart(p, left);
      if (typeof found === 'string') refuse(found);
      const { size, ...picture } = found;
      left -= size;
      out.push({ message, part, ...picture });
    }
  }
  return out;
}

/**
 * v0.37: the pictures of an `image` request (data URLs) in their order: [{ type, width, height, data }], data: the base64 of the file. By the
 * rules of a picture in a chat (readPart). Throws picture_refused with `param` and `why`; `max`: how many this way takes.
 */
export function checkPictures(urls, { max = SIGHT.MAX_PICTURES } = {}) {
  let left = SIGHT.MAX_BYTES;
  return urls.map((url, i) => {
    const refuse = (why) => { throw new ProtocolError('picture_refused', WHY[why], { param: `pictures[${i}]`, why }); };
    if (i >= max) refuse('count');
    const found = readPart({ type: 'image_url', image_url: { url } }, left);
    if (typeof found === 'string') refuse(found);
    left -= found.size;
    return { type: found.type, width: found.width, height: found.height, data: url.slice(url.indexOf(',') + 1) };
  });
}

/** The part as it is sent on: with the type of its bytes, and nothing beside the picture. `found`: its row of checkSight. */
export function sightPart(messages, found) {
  const { url } = messages[found.message].content[found.part].image_url;
  return { type: 'image_url', image_url: { url: `data:${found.type};base64,${url.slice(url.indexOf(',') + 1)}` } }; // canonical: what encoding the bytes anew gives
}

/** R-V5: the most input tokens a picture of this size can count on a route with this bound. */
export function sightTokens({ cell, least, most, extra }, width, height) {
  return Math.min(most, Math.max(least, Math.ceil(width / cell) * Math.ceil(height / cell))) + extra;
}
