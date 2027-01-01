// v0.21: pictures (op 'image'). A picture comes back as data frames { image: { i, of, data } }: part i of `of`, base64 of
// the picture's bytes cut at PICTURE.PART_BYTES. Nothing else may be in such an answer. What the bytes are is read from the
// bytes themselves (pictureInfo), never from a word of the sender.
import { ProtocolError } from './errors.js';
import { T, check } from './schema.js';
import { fromB64 } from './bytes.js';

export const PICTURE = Object.freeze({
  /** One picture in the ledger's units: price_out is the price of 1M units, so it is the price of one picture. */
  UNITS: 1_000_000,
  /** Longest prompt, UTF-16 units. */
  PROMPT_MAX: 4000,
  /** Largest picture, and its longest side. MADE_SIDE: of one that is received; the open way may make a larger one than was asked for (v0.37). */
  MAX_BYTES: 6 * 1024 * 1024,
  MAX_SIDE: 2048,
  MADE_SIDE: 4096,
  /** Raw bytes of one part: a multiple of 3 (no padding inside), its base64 fits one frame. */
  PART_BYTES: 144 * 1024,
});
export const PICTURE_PARTS_MAX = Math.ceil(PICTURE.MAX_BYTES / PICTURE.PART_BYTES);

/** "1024x1024": both sides 64 to MAX_SIDE. */
export const PictureSize = (v, p) => {
  const m = typeof v === 'string' ? /^([1-9]\d{1,3})x([1-9]\d{1,3})$/.exec(v) : null;
  if (!m || [m[1], m[2]].some((n) => Number(n) < 64 || Number(n) > PICTURE.MAX_SIDE)) throw new ProtocolError('bad_request', `${p}: a size such as 1024x1024`);
  return v;
};

const Part = T.obj({ image: T.obj({ i: T.int(0, PICTURE_PARTS_MAX - 1), of: T.int(1, PICTURE_PARTS_MAX), data: T.b64() }) });

/** The data frames' d of one picture (Buffer or Uint8Array), in order. */
export function splitPicture(bytes) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length === 0 || b.length > PICTURE.MAX_BYTES) throw new ProtocolError('bad_request', 'picture size');
  const of = Math.ceil(b.length / PICTURE.PART_BYTES);
  return Array.from({ length: of }, (_, i) => ({ image: { i, of, data: b.subarray(i * PICTURE.PART_BYTES, (i + 1) * PICTURE.PART_BYTES).toString('base64') } }));
}

/** push(d) for every data frame, in order; end() → { bytes, type, width, height }. Throws bad_frame on anything else. */
export function createPictureAssembler() {
  const parts = [];
  let of = null;
  let size = 0;
  const bad = (why) => { throw new ProtocolError('bad_frame', `picture: ${why}`); };
  return {
    push(d) {
      try { check(Part, d, 'image'); } catch (e) { bad(e.message); }
      const x = d.image;
      if (of === null) of = x.of;
      if (x.of !== of || x.i !== parts.length || x.i >= of) bad('parts out of order');
      const raw = fromB64(x.data);
      if (x.i < of - 1 ? raw.length !== PICTURE.PART_BYTES : raw.length === 0 || raw.length > PICTURE.PART_BYTES) bad('part size');
      size += raw.length;
      if (size > PICTURE.MAX_BYTES) bad('too large');
      parts.push(raw);
    },
    end() {
      if (of === null || parts.length !== of) bad('parts missing');
      const bytes = Buffer.concat(parts);
      const info = pictureInfo(bytes, PICTURE.MADE_SIDE);
      if (!info) bad('not a picture');
      return { bytes, ...info };
    },
  };
}

/** { type: 'image/jpeg' | 'image/png' | 'image/webp', width, height } read from the bytes, or null for anything else and for a side longer than `most`. */
export function pictureInfo(bytes, most = PICTURE.MAX_SIDE) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found = b.length < 32 ? null : png(b) ?? jpeg(b) ?? webp(b);
  return found && found.width >= 1 && found.height >= 1 && found.width <= most && found.height <= most ? found : null;
}
const ascii = (b, at, s) => [...s].every((c, i) => b[at + i] === c.charCodeAt(0));
function png(b) {
  if (b[0] !== 0x89 || !ascii(b, 1, 'PNG\r\n\x1a\n') || !ascii(b, 12, 'IHDR')) return null;
  return { type: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}
function jpeg(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null;
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i += 1; continue; } // fill byte
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { type: 'image/jpeg', width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
    if (m === 0xda || m === 0xd9) return null; // pixels before any size
    const n = b.readUInt16BE(i + 2);
    if (n < 2) return null;
    i += 2 + n;
  }
  return null;
}
function webp(b) {
  if (!ascii(b, 0, 'RIFF') || !ascii(b, 8, 'WEBP')) return null;
  const out = (width, height) => ({ type: 'image/webp', width, height });
  if (ascii(b, 12, 'VP8X')) return out(1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3));
  if (ascii(b, 12, 'VP8L') && b[20] === 0x2f) { const v = b.readUInt32LE(21); return out(1 + (v & 0x3fff), 1 + ((v >>> 14) & 0x3fff)); }
  if (ascii(b, 12, 'VP8 ') && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return out(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
  return null;
}
