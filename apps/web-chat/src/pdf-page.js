// What a PDF needs of the browser (make-pdf.js): the two fonts of this page, and words that they have no letters for, drawn with what this device has.
import { seen } from './file-pictures.js';
import { pdfFile } from './make-pdf.js';

const SCALE = 3.5; // points of a picture for one of the paper: about 250 to an inch
const fontOf = (s, px) => `${s.italic ? 'italic ' : ''}${s.bold ? 700 : 400} ${px}px ${s.mono ? '"Geist Mono", ui-monospace, monospace' : '"Geist", system-ui, sans-serif'}`;

/** @returns {{ width, picture }} */
export function drawer(doc = document) {
  const canvas = doc.createElement('canvas');
  const c = canvas.getContext('2d', { willReadFrequently: true });
  const set = (s, px) => { c.font = fontOf(s, px); c.direction = s.rtl ? 'rtl' : 'ltr'; c.textAlign = 'left'; c.textBaseline = 'alphabetic'; };
  return {
    /** How wide a word is, for letters of the size 1. */
    width(text, s) { set(s, 100); return c.measureText(text).width / 100; },
    /** The word as a picture: how dense it is at each point (alpha); rgb only when it has colours of its own (emoji). null: nothing to see. All sizes in points of the paper. */
    picture(text, s, size) {
      const px = size * SCALE;
      set(s, px);
      const m = c.measureText(text);
      const left = Math.ceil(Math.max(0, m.actualBoundingBoxLeft)) + 1;
      const up = Math.ceil(Math.max(0, m.actualBoundingBoxAscent)) + 1;
      const width = left + Math.ceil(Math.max(0, m.actualBoundingBoxRight)) + 1;
      const height = up + Math.ceil(Math.max(0, m.actualBoundingBoxDescent)) + 1;
      if (width < 3 || height < 3) return null;
      [canvas.width, canvas.height] = [width, height]; // also makes it empty
      set(s, px);
      const ink = s.colour.map((n) => Math.round(n * 255));
      c.fillStyle = `rgb(${ink})`;
      c.fillText(text, left, up);
      const { data } = c.getImageData(0, 0, width, height);
      const alpha = new Uint8Array(width * height);
      let own = false;
      for (let i = 0; i < alpha.length; i++) {
        alpha[i] = data[4 * i + 3];
        if (alpha[i] > 200 && ink.some((n, k) => Math.abs(data[4 * i + k] - n) > 24)) own = true;
      }
      const rgb = own ? new Uint8Array(3 * alpha.length) : null;
      if (own) for (let i = 0; i < alpha.length; i++) for (let k = 0; k < 3; k++) rgb[3 * i + k] = data[4 * i + k];
      return { width, height, alpha, rgb, colour: s.colour, w: width / SCALE, h: height / SCALE, left: left / SCALE, below: (height - up) / SCALE };
    },
  };
}

/** Pictures (name → bytes) as the makers take them: a PNG or a JPEG stays as it is, another one is drawn on white. pdf: also one that is partly transparent. One that cannot be read is left out: its description stands there. */
export async function readyPictures(pictures, { pdf = false } = {}) {
  const out = new Map();
  for (const [name, bytes] of pictures) {
    const pic = seen(bytes);
    if (pic && (!pdf || pic.pdf)) { out.set(name, bytes); continue; }
    try {
      const image = await createImageBitmap(new Blob([bytes]));
      const canvas = document.createElement('canvas');
      [canvas.width, canvas.height] = [image.width, image.height];
      const c = canvas.getContext('2d');
      c.fillStyle = '#fff';
      c.fillRect(0, 0, image.width, image.height);
      c.drawImage(image, 0, 0);
      image.close();
      const blob = await new Promise((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.95); });
      if (blob) out.set(name, new Uint8Array(await blob.arrayBuffer()));
    } catch { /* not a picture that this browser knows */ }
  }
  return out;
}

const bytesOf = async (name) => {
  const r = await fetch(new URL(`../fonts/${name}.ttf`, import.meta.url));
  if (!r.ok) throw new Error('no font');
  return new Uint8Array(await r.arrayBuffer());
};
let fonts = null;
/** Markdown → the bytes of a PDF. */
export async function pdfOf(markdown, { letter = false, pictures = null } = {}) {
  fonts ??= Promise.all([bytesOf('Geist-Variable'), bytesOf('GeistMono-Variable')]);
  let text;
  let mono;
  try { [text, mono] = await fonts; } catch (e) { fonts = null; throw e; }
  // A canvas does not wait for a font that the page has not used yet: it takes another one, and the words come out wider than their place.
  await Promise.all(['Geist', 'Geist Mono'].map((f) => document.fonts.load(`10px "${f}"`))).catch(() => {});
  return pdfFile(markdown, { fonts: { text, mono }, draw: drawer(), letter, pictures: pictures && await readyPictures(pictures, { pdf: true }) });
}
