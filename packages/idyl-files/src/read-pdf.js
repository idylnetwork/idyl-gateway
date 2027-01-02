// A PDF as text, page after page, by Mozilla's reader. Only the parts of the file that are needed are read; nothing is drawn here (draw-pdf.js), no
// script of the file runs, no font and nothing else is taken from outside.
import { getDocument, PDFDataRangeTransport } from '../vendor/pdf.js';
import { contentsList } from './archive.js';
import { createWriter, stop } from './blocks.js';
import { PAGE_THIN, PICTURE_POINTS, STREAM_MAX } from './limits.js';

/** Character tables for Chinese, Japanese and Korean, only when a file asks for one. */
class Tables {
  async fetch({ kind, filename }) {
    if (kind && !/cmap/i.test(kind)) throw new Error('not kept');
    const { default: tables } = await import('../vendor/cmaps.js');
    const t = tables[String(filename).replace(/\.bcmap$/, '')];
    if (!t) throw new Error('no such table');
    return Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
  }
}

/** Where the decoders of fax, JBIG2 and JPEG 2000 pictures lie; pdf.js loads one when a picture needs it. */
export const DECODERS = new URL('../vendor/', import.meta.url).href;

/** All bytes from `begin` to `end`. A source may give less at once than it is asked for; pdf.js would take that for all of it and wait for the rest for ever. */
async function whole(source, begin, end) {
  let b = new Uint8Array(await source.read(begin, end - begin));
  if (b.length === end - begin) return b;
  const all = new Uint8Array(end - begin);
  for (let n = 0; ;) {
    if (!b.length) throw stop('gone'); // the file has become shorter
    all.set(b, n);
    n += b.length;
    if (n === all.length) return all;
    b = await source.read(begin + n, all.length - n);
  }
}

class Range extends PDFDataRangeTransport {
  constructor(source, first, failed) { super(source.size, first, false); this.source = source; this.failed = failed; }
  requestDataRange(begin, end) {
    whole(this.source, begin, end).then((b) => this.onDataRange(begin, b), (e) => this.failed(e));
  }
}

/** The text of a page as it stands: lines, and an empty line where a gap is. */
function pageText({ items }) {
  let out = '';
  for (const i of items) if (typeof i.str === 'string') out += i.str + (i.hasEOL ? '\n' : '');
  return out.replace(/[\f\u0000]/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * The file, opened by pdf.js. Only the parts of it that are needed are read, and nothing is taken from outside.
 * @returns {{ task, wait, over }} wait(promise): that, or { code } where the file is locked or gone meanwhile; over(): it has come to that
 */
export async function open(source, more = {}) {
  let lost; // a drive that is taken out would leave pdf.js waiting for ever
  let over = false;
  const gone = new Promise((_, reject) => { lost = (e) => { over = true; reject(e); }; });
  gone.catch(() => {});
  // Asked by pdf.js before it unpacks more (vendor/build.mjs). It would go on without the stream, so the end is said here as well.
  const most = more.wasmUrl ? 4 * PICTURE_POINTS : STREAM_MAX; // where pages can be drawn, a picture may be as large as pdf.js takes one
  globalThis.idylRoom = (size) => { if (size > most) { const e = stop('too_much_inside'); lost(e); throw e; } };
  const first = await whole(source, 0, Math.min(65_536, source.size));
  const task = getDocument({
    range: new Range(source, first, lost), length: source.size, rangeChunkSize: 262_144, disableAutoFetch: true, disableStream: true,
    BinaryDataFactory: Tables, CMapReaderFactory: Tables, cMapUrl: 'none/', cMapPacked: true, useWorkerFetch: false, useWasm: false,
    disableFontFace: true, useSystemFonts: false, enableXfa: false, isOffscreenCanvasSupported: false, isImageDecoderSupported: false, stopAtErrors: false, verbosity: 0, maxImageSize: PICTURE_POINTS,
    ...more,
  });
  task.onPassword = () => { lost(stop('locked')); };
  return { task, wait: (p) => Promise.race([p, gone]), over: () => over };
}
/** Of what pdf.js or a source throws: an error with a code of say.js. */
export const coded = (e) => (typeof e?.code === 'string' && e.code ? e : stop(e?.name === 'PasswordException' ? 'locked' : 'broken', String(e?.message ?? e).slice(0, 200)));
export const end = (task) => Promise.race([task.destroy().catch(() => {}), new Promise((r) => { setTimeout(r, 1000); })]);

/** draws: whoever asks can draw pages (draw-pdf.js): a file of pictures only is not refused, and those pages are named in `drawn`. */
export async function readPdf(source, { emit, progress, alive, draws = false }) {
  const { task, wait, over } = await open(source, draws ? { wasmUrl: DECODERS } : {});
  try {
    const doc = await wait(task.promise);
    const w = createWriter({ what: 'page', emit });
    const contents = contentsList();
    await outline(doc, contents, wait).catch((e) => { if (e?.code) throw e; });
    const empty = [];
    const thin = [];
    let shape = 0; // of the pages that may be drawn, the one nearest to a square: how long its short side is to its long one
    const broken = [];
    for (let i = 1; i <= doc.numPages; i++) {
      let text = '';
      try {
        const page = await wait(doc.getPage(i));
        text = pageText(await wait(page.getTextContent()));
        page.cleanup();
        const little = text.length < 4 * PAGE_THIN && text.replace(/\s/g, '').length < PAGE_THIN;
        if (little) (text ? thin : empty).push(i);
        if (little && draws) { const { width, height } = page.getViewport({ scale: 1 }); shape = Math.max(shape, Math.min(width, height) / Math.max(width, height)); }
      } catch (e) {
        if (['gone', 'locked', 'too_much_inside'].includes(e?.code)) throw e;
        broken.push(i);
      }
      await w.add(`${text}\f`);
      if (i % 50 === 0) await wait(doc.cleanup());
      alive();
      progress(i / doc.numPages);
    }
    const pages = doc.numPages;
    if (broken.length === pages) throw stop('broken');
    if (!draws && empty.length + broken.length === pages) throw stop('scanned');
    let drawn = draws ? empty : [];
    // A scan often has a stamp as text on every page. Looked at are the first and the last such page: to look at all would unpack every picture.
    if (draws && thin.length && 2 * (empty.length + thin.length) >= pages && await hasPicture(await wait(doc.getPage(thin[0])), wait) && await hasPicture(await wait(doc.getPage(thin.at(-1))), wait)) drawn = [...empty, ...thin].sort((a, b) => a - b);
    return { ...(await w.end()), contents: contents.list, missing: { pages: draws ? [] : empty, broken }, ...(drawn.length ? { drawn, shape } : {}) };
  } catch (e) {
    throw coded(e);
  } finally {
    // pdf.js is still busy with what was too much, or waits for what does not come, and would only add an error of its own: whoever started this
    // reader ends it now.
    if (!over()) await end(task);
  }
}

/** Its numbers for "draw a picture" (OPS paintImageMaskXObject, paintImageXObject, paintInlineImageXObject). */
const PAINTS = [83, 85, 86];
/** A page has pictures as large as a page is, in one piece or in strips: half a million points, 700 by 800. */
async function hasPicture(page, wait) {
  let list;
  try { list = await wait(page.getOperatorList()); } catch (e) { if (e?.code) throw e; return false; } // its text was read all the same
  const { fnArray, argsArray } = list;
  let points = 0;
  fnArray.forEach((fn, i) => { if (PAINTS.includes(fn)) { const [a, w, h] = argsArray[i]; points += (a?.width ?? w) * (a?.height ?? h); } });
  page.cleanup();
  return points >= 500_000;
}

/** The PDF's own table of contents. */
async function outline(doc, contents, wait) {
  const list = await wait(doc.getOutline());
  const walk = async (items, level) => {
    for (const x of items ?? []) {
      if (contents.list.length >= 300 || level > 3) return;
      const dest = typeof x.dest === 'string' ? await wait(doc.getDestination(x.dest)) : x.dest;
      const ref = Array.isArray(dest) ? dest[0] : null;
      const page = Number.isInteger(ref) ? ref + 1 : ref ? await wait(doc.getPageIndex(ref)).then((i) => i + 1, () => null) : null;
      if (page) contents.add(String(x.title ?? ''), page, level);
      await walk(x.items, level + 1);
    }
  };
  await walk(list, 1);
}
