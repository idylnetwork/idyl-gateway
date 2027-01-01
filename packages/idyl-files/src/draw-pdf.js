// Pages of a PDF as pictures, for a model that sees (R-SP3): drawn by the same reader in the same worker, without a document around it. Needs
// a browser that draws in workers. What decodes fax, JBIG2 and JPEG 2000 pictures is loaded from vendor/ when a page has one.
import { stop } from './blocks.js';
import { PAGE_BYTES, PAGE_SIDE } from './limits.js';
import { coded, DECODERS, end, open } from './read-pdf.js';

/** What pdf.js draws on beside the page itself. */
class Canvases {
  create(width, height) { const canvas = new OffscreenCanvas(width, height); return { canvas, context: canvas.getContext('2d', { willReadFrequently: true }) }; }
  reset({ canvas }, width, height) { canvas.width = width; canvas.height = height; }
  destroy(entry) { entry.canvas.width = entry.canvas.height = 0; entry.canvas = entry.context = null; }
}
/** pdf.js makes some effects with the SVG of a page; told that there is none, it reckons them itself. */
class Filters {
  addFilter() { return 'none'; }
  addAlphaFilter() { return 'none'; }
  addLuminosityFilter() { return 'none'; }
  addKnockoutFilter() { return 'none'; }
  destroy() {}
}

/** Nothing is on it: every point is the first one. */
function isBlank(context, width, height) {
  const { data } = context.getImageData(0, 0, width, height);
  for (let i = 4; i < data.length; i++) if (Math.abs(data[i] - data[i % 4]) > 8) return false;
  return true;
}
/** As a JPEG of at most PAGE_BYTES: first with less quality, then smaller. */
async function saved(canvas) {
  for (const quality of [0.8, 0.6, 0.4]) {
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    if (blob.type !== 'image/jpeg') throw stop('failed', 'no JPEG');
    if (blob.size <= PAGE_BYTES) return { width: canvas.width, height: canvas.height, data: new Uint8Array(await blob.arrayBuffer()) };
  }
  const less = new OffscreenCanvas(Math.ceil(canvas.width * 0.75), Math.ceil(canvas.height * 0.75));
  const context = less.getContext('2d', { alpha: false });
  context.imageSmoothingQuality = 'high';
  context.drawImage(canvas, 0, 0, less.width, less.height);
  return saved(less);
}

/**
 * @param {{ size, read }} source the PDF
 * @param {number[]} pages
 * @param {{ give: (page: { n, width, height, data: Uint8Array } | { n, blank: true }) => Promise<void>, alive?: () => void }} o give: in this order; a page
 *   that cannot be drawn is not given
 */
export async function drawPages(source, pages, { give, alive = () => {} }) {
  const { task, wait } = await open(source, { CanvasFactory: Canvases, FilterFactory: Filters, wasmUrl: DECODERS });
  try {
    const doc = await wait(task.promise);
    for (const n of pages) {
      alive();
      try {
        const page = await wait(doc.getPage(n));
        const { width, height } = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: PAGE_SIDE / Math.max(width, height) });
        const canvas = new OffscreenCanvas(Math.max(1, Math.round(viewport.width)), Math.max(1, Math.round(viewport.height)));
        const context = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
        await wait(page.render({ canvas: null, canvasContext: context, viewport, background: '#fff' }).promise);
        await give(isBlank(context, canvas.width, canvas.height) ? { n, blank: true } : { n, ...await saved(canvas) });
        page.cleanup();
        canvas.width = canvas.height = 0;
      } catch (e) {
        if (e?.code === 'gone' || e?.code === 'locked' || e?.code === 'too_much_memory') throw e;
      }
    }
  } catch (e) {
    throw coded(e);
  } finally {
    await end(task);
  }
}
