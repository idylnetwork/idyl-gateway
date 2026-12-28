// A person's own picture, made ready to go along with a message (pictures as input, R-V9): turned upright, at most SIDE pixels a side,
// saved again as JPEG or PNG. What is saved is only what is seen: the place, the camera's data and the small preview inside a
// photo's file stay behind. The file itself is only read here, and nothing is kept or sent.
//
//   const { type, width, height, bytes } = await prepareSight(file);      a File or Blob; throws SightError { code, message }
//
// One source for the web chat and Desktop: nothing is imported and nothing of a page is used. It needs a window (an <img> and a
// <canvas>, never put on the page) whose security policy allows `img-src data:`. `check` (optional): the protocol's readPicture, the
// reader every gateway uses; where it is not at hand (Desktop's window), whoever sends the picture checks it before sending.

/** The longest side of a picture that is sent. */
export const SIDE = 2048;
/** R-V4, the protocol's SIGHT (a test keeps them equal): how many times the shorter side the longer one may be, and the bytes of all pictures of a request. */
export const RATIO = 20;
export const BYTES = 5 * 1024 * 1024;
/** What this page can hold: the bytes of the file, and its pixels (each takes four bytes while it is read). */
const MOST_FILE = 64 * 1024 * 1024;
const MOST_PIXELS = 120_000_000;
/** A PNG larger than this becomes a JPEG: several pictures must fit into one request. */
const MOST_PNG = 1.5 * 1024 * 1024;
const QUALITY = 0.85;

/** Why a picture is not attached. Not yet approved. */
export const SAY = Object.freeze({
  type: 'Only PNG, JPEG and still WebP pictures can be attached.',
  unreadable: 'This picture can’t be read.',
  moving: 'Moving pictures can’t be attached. Use a still one.',
  shape: `This picture is too long and narrow. One side can be at most ${RATIO} times the other.`,
  large: 'This picture is too large.',
  blocked: 'This browser’s privacy settings don’t let the page prepare pictures.',
});
export class SightError extends Error {
  constructor(code) {
    super(SAY[code] ?? SAY.unreadable);
    this.name = 'SightError';
    this.code = code;
  }
}

const word = (b, i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
const be = (b, i, n) => { let v = 0; for (let k = 0; k < n; k++) v = v * 256 + b[i + k]; return v; };
const le = (b, i, n) => { let v = 0; for (let k = n - 1; k >= 0; k--) v = v * 256 + b[i + k]; return v; };
const size = (type, width, height, moving = false) => (width >= 1 && height >= 1 ? { type, width, height, moving } : null);

/**
 * What the file says it is, by its first bytes: { type, width, height (as stored, not turned), moving }, or null: no PNG, JPEG or WebP, or cut off
 * before its size. Only to refuse early and in the right words, before the browser reads the picture: the browser decides what is on it.
 */
export function lookAt(b) {
  if (b[0] === 0x89 && word(b, 0).slice(1) === 'PNG' && word(b, 12) === 'IHDR' && b.length >= 24) {
    let moving = false;
    for (let i = 8; i + 8 <= b.length && word(b, i + 4) !== 'IDAT'; i += 12 + be(b, i, 4)) moving ||= word(b, i + 4) === 'acTL';
    return size('image/png', be(b, 16, 4), be(b, 20, 4), moving);
  }
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    for (let i = 2; i + 9 <= b.length;) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return size('image/jpeg', be(b, i + 7, 2), be(b, i + 5, 2));
      if (m === 0xda || m === 0xd9) return null;
      i += m === 1 || (m >= 0xd0 && m <= 0xd7) ? 2 : 2 + be(b, i + 2, 2);
    }
    return null;
  }
  if (word(b, 0) !== 'RIFF' || word(b, 8) !== 'WEBP' || b.length < 30) return null;
  const kind = word(b, 12);
  if (kind === 'VP8X') return size('image/webp', 1 + le(b, 24, 3), 1 + le(b, 27, 3), (b[20] & 2) !== 0);
  if (kind === 'VP8 ') return size('image/webp', le(b, 26, 2) & 0x3fff, le(b, 28, 2) & 0x3fff);
  if (kind === 'VP8L') { const n = le(b, 21, 4); return size('image/webp', 1 + (n % 0x4000), 1 + (Math.floor(n / 0x4000) % 0x4000)); }
  return null;
}

/**
 * The picture as the browser reads it. createImageBitmap refuses a file that is broken or cut off, where an <img> shows what there is, or
 * nothing; the <img> turns a photo the way it was held, in every browser we know.
 */
async function read(bytes, type) {
  const file = new Blob([bytes], { type });
  (await createImageBitmap(file)).close();
  const url = await new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
  const img = new Image();
  img.src = url;
  await img.decode();
  return img;
}

function canvasOf(width, height) {
  const el = document.createElement('canvas');
  el.width = width;
  el.height = height;
  const x = el.getContext('2d');
  if (!x) throw new SightError('blocked');
  return { el, x };
}

/**
 * Some browsers give a page something else than what it drew, so that it cannot recognise the device. A few changed dots do no harm; all of
 * them would send a picture of nothing. Half black, half white: is it read back so?
 */
function canvasIsTrue() {
  const { x } = canvasOf(16, 16);
  x.fillStyle = '#fff';
  x.fillRect(0, 0, 16, 16);
  x.fillStyle = '#000';
  x.fillRect(0, 0, 8, 16);
  const { data } = x.getImageData(0, 0, 16, 16);
  let right = 0;
  for (let i = 0; i < 256; i++) if (Math.abs(data[i * 4] - (i % 16 < 8 ? 0 : 255)) < 16) right++;
  return right > 230;
}

/** Width and height as seen: the pixels of the file, also of one that asks to be shown smaller than it is. */
function sizeOf(img, { width, height }) {
  const [w, h] = [img.naturalWidth, img.naturalHeight];
  const [long, short] = [Math.max(width, height), Math.min(width, height)];
  const full = w >= h ? [long, short] : [short, long];
  return Math.abs(full[0] * h - full[1] * w) <= 0.02 * full[0] * h ? full : [w, h];
}

export async function prepareSight(file, { check = null } = {}) {
  if (file.size > MOST_FILE) throw new SightError('large');
  let bytes;
  try { bytes = new Uint8Array(await file.arrayBuffer()); } catch { throw new SightError('unreadable'); }
  if (!bytes.length) throw new SightError('unreadable');
  const seen = lookAt(bytes);
  if (!seen) throw new SightError('type');
  if (seen.moving) throw new SightError('moving');
  if (seen.width * seen.height > MOST_PIXELS) throw new SightError('large');
  if (Math.max(seen.width, seen.height) > RATIO * Math.min(seen.width, seen.height)) throw new SightError('shape');
  if (!canvasIsTrue()) throw new SightError('blocked');
  const img = await read(bytes, seen.type).catch(() => { throw new SightError('unreadable'); });
  const [w, h] = sizeOf(img, seen);
  const scale = Math.min(1, SIDE / Math.max(w, h));
  const [width, height] = [Math.ceil(w * scale), Math.ceil(h * scale)]; // up, so that the shape stays within RATIO
  const { el, x } = canvasOf(width, height);
  x.imageSmoothingQuality = 'high';
  x.drawImage(img, 0, 0, width, height);
  const save = async (type) => {
    const blob = await new Promise((resolve) => { el.toBlob(resolve, type, QUALITY); });
    if (blob?.type !== type) throw new SightError('blocked');
    return blob;
  };
  let out = seen.type === 'image/jpeg' ? null : await save('image/png');
  if (!out || out.size > MOST_PNG) {
    x.globalCompositeOperation = 'destination-over'; // a JPEG has nothing clear in it: on white
    x.fillStyle = '#fff';
    x.fillRect(0, 0, width, height);
    out = await save('image/jpeg');
  }
  el.width = 0; // gives its memory back at once
  if (out.size > BYTES) throw new SightError('large');
  const saved = new Uint8Array(await out.arrayBuffer());
  const now = check ? check(saved) : lookAt(saved);
  if (now?.type !== out.type || now.width !== width || now.height !== height) throw new SightError('unreadable');
  return { type: out.type, width, height, bytes: saved };
}
