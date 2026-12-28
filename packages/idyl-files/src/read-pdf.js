// A PDF as text, page after page, by Mozilla's reader. Only the parts of the file that are needed are read; nothing is drawn, no script
// of the file runs, no font and nothing else is taken from outside.
import { getDocument, PDFDataRangeTransport } from '../vendor/pdf.js';
import { contentsList } from './archive.js';
import { createWriter, stop } from './blocks.js';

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

class Range extends PDFDataRangeTransport {
  constructor(source, first, failed) { super(source.size, first, false); this.source = source; this.failed = failed; }
  requestDataRange(begin, end) {
    this.source.read(begin, end - begin).then((b) => this.onDataRange(begin, new Uint8Array(b)), (e) => this.failed(e));
  }
}

/** The text of a page as it stands: lines, and an empty line where a gap is. */
function pageText({ items }) {
  let out = '';
  for (const i of items) if (typeof i.str === 'string') out += i.str + (i.hasEOL ? '\n' : '');
  return out.replace(/[\f\u0000]/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export async function readPdf(source, { emit, progress, alive }) {
  let lost; // a drive that is taken out would leave pdf.js waiting for ever
  const gone = new Promise((_, reject) => { lost = reject; });
  gone.catch(() => {});
  const first = new Uint8Array(await source.read(0, Math.min(65_536, source.size)));
  const task = getDocument({
    range: new Range(source, first, lost), length: source.size, rangeChunkSize: 262_144, disableAutoFetch: true, disableStream: true,
    BinaryDataFactory: Tables, CMapReaderFactory: Tables, cMapUrl: 'none/', cMapPacked: true, useWorkerFetch: false, useWasm: false,
    disableFontFace: true, useSystemFonts: false, enableXfa: false, isOffscreenCanvasSupported: false, isImageDecoderSupported: false, stopAtErrors: false, verbosity: 0,
  });
  task.onPassword = () => { lost(stop('locked')); };
  const wait = (p) => Promise.race([p, gone]);
  try {
    const doc = await wait(task.promise);
    const w = createWriter({ what: 'page', emit });
    const contents = contentsList();
    await outline(doc, contents, wait).catch((e) => { if (e?.code) throw e; });
    const empty = [];
    const broken = [];
    for (let i = 1; i <= doc.numPages; i++) {
      let text = '';
      try {
        const page = await wait(doc.getPage(i));
        text = pageText(await wait(page.getTextContent()));
        page.cleanup();
        if (!text) empty.push(i);
      } catch (e) {
        if (e?.code === 'gone' || e?.code === 'locked') throw e;
        broken.push(i);
      }
      await w.add(`${text}\f`);
      if (i % 50 === 0) await wait(doc.cleanup());
      alive();
      progress(i / doc.numPages);
    }
    const pages = doc.numPages;
    if (broken.length === pages) throw stop('broken');
    if (empty.length + broken.length === pages) throw stop('scanned');
    return { ...(await w.end()), contents: contents.list, missing: { pages: empty, broken } };
  } catch (e) {
    if (e?.code && typeof e.code === 'string') throw e;
    throw stop(e?.name === 'PasswordException' ? 'locked' : 'broken', String(e?.message ?? e).slice(0, 200));
  } finally {
    await Promise.race([task.destroy().catch(() => {}), new Promise((r) => { setTimeout(r, 1000); })]);
  }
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
