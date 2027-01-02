// Pictures in a Word or PDF file that is made here (make-word.js, make-pdf.js; tested in Node). A paragraph `![description](name)` whose name is
// among the pictures handed over with the text is that picture; every other one stays its description, as on the screen. Nothing is loaded.

const LINE = /^!\[((?:\\[^]|[^\]\\])*)\]\(([^\s()]+)\)$/;
/** What stands there when nobody described it. */
export const NO_WORDS = 'Picture';
/** Such a paragraph. about: words of a person or a model, so nothing in them is a sign of Markdown. */
export const pictureLine = (about, name) => `![${String(about ?? '').replace(/\s+/g, ' ').replace(/[\\[\]*_`<>$~]/g, '\\$&').trim() || NO_WORDS}](${name})`;

/** The picture that this paragraph is: { name, about, … of seen() }, about: Markdown, '' for none; null: it is none of these. */
export function pictureIn(text, pictures) {
  const [, about, name] = (pictures?.size && LINE.exec(text.trim())) || [];
  const pic = name && seen(pictures.get(name));
  return pic ? { ...pic, name, about: about === NO_WORDS ? '' : about } : null;
}

const four = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const two = (b, i) => (b[i] << 8) | b[i + 1];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * A PNG or a JPEG, not unpacked. → { kind: 'png' | 'jpeg', bytes, width, height, pdf } or null: another kind, or broken. pdf: how it goes into a PDF
 * as it is { space, bits, filter, data }; null: only drawn anew (one that is partly transparent, or comes in rounds).
 */
export function seen(bytes) {
  if (!bytes || bytes.length < 24) return null;
  const pic = PNG.every((n, i) => bytes[i] === n) ? png(bytes) : bytes[0] === 0xff && bytes[1] === 0xd8 ? jpeg(bytes) : null;
  return pic && pic.width > 0 && pic.height > 0 ? { ...pic, bytes } : null;
}

function png(b) {
  const [width, height, bits, colour, rounds] = [four(b, 16), four(b, 20), b[24], b[25], b[28]];
  const data = [];
  let palette = null;
  let clear = colour === 4 || colour === 6;
  for (let i = 8; i + 12 <= b.length;) {
    const n = four(b, i);
    const name = String.fromCharCode(...b.subarray(i + 4, i + 8));
    if (i + 12 + n > b.length) return null; // it ends too early
    const part = b.subarray(i + 8, i + 8 + n);
    if (name === 'PLTE') palette = part;
    else if (name === 'tRNS') clear = true;
    else if (name === 'IDAT') data.push(part);
    i += 12 + n;
  }
  if (!data.length || ![0, 2, 3, 4, 6].includes(colour) || (colour === 3 && (!palette?.length || palette.length % 3 || palette.length > 768))) return null;
  const parts = colour === 2 ? 3 : 1;
  const space = colour === 3 ? `[/Indexed /DeviceRGB ${palette.length / 3 - 1} <${[...palette].map((n) => n.toString(16).padStart(2, '0')).join('')}>]` : colour === 2 ? '/DeviceRGB' : '/DeviceGray';
  return { kind: 'png', width, height, pdf: clear || rounds ? null : { space, bits, filter: `/FlateDecode /DecodeParms << /Predictor 15 /Colors ${parts} /BitsPerComponent ${bits} /Columns ${width} >>`, data } };
}

function jpeg(b) {
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      const parts = b[i + 9];
      return { kind: 'jpeg', width: two(b, i + 7), height: two(b, i + 5), pdf: b[i + 4] === 8 && (parts === 1 || parts === 3) ? { space: parts === 1 ? '/DeviceGray' : '/DeviceRGB', bits: 8, filter: '/DCTDecode', data: [b] } : null };
    }
    i += 2 + (m === 0x01 || (m >= 0xd0 && m <= 0xd7) ? 0 : two(b, i + 2));
  }
  return null;
}

/** Its size on the paper: as on a screen (96 points to an inch), and never larger than this room. unit: how many of the caller's units an inch has. */
export function sizeOn({ width, height }, unit, wide, high) {
  const k = Math.min(unit / 96, wide / width, high / height);
  return [width * k, height * k];
}
