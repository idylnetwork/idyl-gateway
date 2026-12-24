// The logo of IDYL's own token comes from outside the signed code, so it is one plain picture or nothing: a small square PNG of which every byte
// is accounted for. No animation, no text, no colour profile, nothing after its end; its pixels unpack to exactly the size it states.
import { crc32, inflateSync } from 'node:zlib';

export const LOGO_MAX_BYTES = 16 * 1024;
export const LOGO_SIDE = Object.freeze({ min: 64, max: 512 });
const MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PIXELS = Object.freeze(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']); // the only chunks taken, in this order
const CHANNELS = { 2: 3, 3: 1, 6: 4 }; // colour, palette, colour with transparency; 8 bits each

/** [[type, data, whole chunk], …] of a file whose lengths and checksums are right, or null. */
function chunksOf(b) {
  if (!b.subarray(0, 8).equals(MAGIC)) return null;
  const out = [];
  for (let at = 8; at < b.length;) {
    if (b.length - at < 12) return null;
    const end = at + 12 + b.readUInt32BE(at);
    if (end > b.length || crc32(b.subarray(at + 4, end - 4)) !== b.readUInt32BE(end - 4)) return null;
    out.push([b.toString('latin1', at + 4, at + 8), b.subarray(at + 8, end - 4), b.subarray(at, end)]);
    at = end;
  }
  return out;
}

/** What is wrong with a logo's bytes, or null. */
export function logoProblem(b) {
  if (!Buffer.isBuffer(b) || b.length < 57) return 'not a PNG';
  if (b.length > LOGO_MAX_BYTES) return `${b.length} bytes, but at most ${LOGO_MAX_BYTES} (16 KiB) are taken: save it smaller, with a palette of 256 colours or fewer pixels`;
  const list = chunksOf(b);
  if (!list) return 'not a PNG, or damaged';
  const order = list.map(([type]) => PIXELS.indexOf(type));
  if (order.includes(-1)) return `more in it than a picture (${list[order.indexOf(-1)][0].replace(/[^A-Za-z]/g, '?')})`;
  const count = (type) => list.filter((c) => c[0] === type).length;
  if (order.some((x, i) => i > 0 && x < order[i - 1]) || order[0] !== 0 || order.at(-1) !== 4 || ['IHDR', 'IEND'].some((x) => count(x) !== 1) || count('PLTE') > 1 || count('tRNS') > 1 || count('IDAT') < 1) return 'its parts are not in order';
  const head = list[0][1];
  if (head.length !== 13 || list.at(-1)[1].length !== 0) return 'not a PNG, or damaged';
  const [w, h] = [head.readUInt32BE(0), head.readUInt32BE(4)];
  if (w !== h || w < LOGO_SIDE.min || w > LOGO_SIDE.max) return `${w} x ${h} pixels, but it has to be a square of ${LOGO_SIDE.min} to ${LOGO_SIDE.max}`;
  const channels = CHANNELS[head[9]];
  if (head[8] !== 8 || !channels || head[10] || head[11] || head[12]) return 'another kind of PNG than 8 bits a channel, colour or palette, not interlaced';
  const palette = list.find((c) => c[0] === 'PLTE')?.[1];
  const clear = list.find((c) => c[0] === 'tRNS')?.[1];
  const colours = palette ? palette.length / 3 : 0;
  if (palette ? head[9] !== 3 || !Number.isInteger(colours) || colours < 1 || colours > 256 : head[9] === 3) return 'its palette';
  if (clear && (head[9] === 3 ? clear.length < 1 || clear.length > colours : head[9] !== 2 || clear.length !== 6)) return 'its transparency';
  const line = 1 + w * channels;
  const packed = Buffer.concat(list.filter((c) => c[0] === 'IDAT').map((c) => c[1]));
  let raw;
  try {
    const r = inflateSync(packed, { maxOutputLength: line * h, info: true });
    if (r.engine.bytesWritten !== packed.length) return 'more in it than a picture';
    raw = r.buffer;
  } catch {
    return 'its pixels do not unpack';
  }
  if (raw.length !== line * h) return 'its pixels do not unpack';
  for (let y = 0; y < h; y++) if (raw[y * line] > 4) return 'its pixels do not unpack';
  return null;
}

/** The same picture without what a logo may not carry (text, time, profile, …), for the operator's tool; null: not a PNG. */
export function bareLogo(b) {
  const list = Buffer.isBuffer(b) && b.length > 8 ? chunksOf(b) : null;
  return list && Buffer.concat([MAGIC, ...list.filter((c) => PIXELS.includes(c[0])).map((c) => c[2])]);
}
