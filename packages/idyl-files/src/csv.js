// Tables as text: rows of CSV, cells taken apart by papaparse.
import { Papa } from '../vendor/parts.js';
export * from './cells.js';

/** The rows of a piece of CSV: each(cells, end) with the place behind the row; false ends it. ignoreLast: the last row may go on. @returns {number} the place behind the last whole row */
export function eachRow(text, delimiter, each, { ignoreLast = false } = {}) {
  let over = 0;
  const parser = new Papa.Parser({
    delimiter, newline: '\n', quoteChar: '"',
    step: (r) => {
      if (over < 0) return;
      const { cursor } = r.meta;
      const cells = r.data[0];
      if (!cells || cursor <= over) return;
      if (each(cells, cursor, over) === false) { over = -1 - cursor; parser.abort(); } else over = cursor;
    },
  });
  parser.parse(text, 0, ignoreLast);
  return over < 0 ? -1 - over : over;
}

/** Which character separates the cells: the one that gives the first rows the most cells, all alike. */
export function sniff(text) {
  let best = [0, ','];
  for (const d of [',', ';', '\t', '|']) {
    const widths = [];
    eachRow(text.slice(0, 64 * 1024), d, (cells) => { widths.push(cells.length); return widths.length < 50; }, { ignoreLast: true });
    if (!widths.length) eachRow(text.slice(0, 64 * 1024), d, (cells) => { widths.push(cells.length); return widths.length < 50; });
    const usual = widths.sort((a, b) => a - b)[Math.floor(widths.length / 2)] ?? 1;
    const same = widths.filter((w) => w === usual).length / (widths.length || 1);
    const score = usual > 1 ? same * 100 + Math.min(usual, 50) : 0;
    if (score > best[0]) best = [score, d];
  }
  return best[1];
}
