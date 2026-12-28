// The text of a file as it is kept: pieces of about BLOCK characters, each known by the place it begins at, so that one part of a
// file of 500 MB is found without reading the rest. A place is a line, a page, a slide, or a row of a sheet.
//   about.blocks: [[at, off, part, chars]]   at: the place the piece begins in; off: how many characters of that place stand in
//   the pieces before it (a line of 10 MB lies in 40 pieces); part: the sheet (0 where there are none).
// Lines end with \n, pages and slides with \f (as pdftotext writes them), rows with \n outside quotes.
import { BLOCK, TEXT_MAX, WHOLE_FILE } from './limits.js';

export const SEPARATOR = Object.freeze({ line: '\n', page: '\f', slide: '\f' });
const ENCODER = new TextEncoder();
export const utf8 = (s) => ENCODER.encode(s).length;
export const stop = (code, more) => Object.assign(new Error(code), { code, more });

export function count(s, sep) {
  let n = 0;
  for (let i = s.indexOf(sep); i >= 0; i = s.indexOf(sep, i + 1)) n++;
  return n;
}
/** Where to cut a text of more than `most` characters: never between the two halves of one character. */
export const cutAt = (s, most) => (most > 0 && most < s.length && (s.charCodeAt(most - 1) & 0xfc00) === 0xd800 ? most - 1 : most);

/**
 * Takes the text in order and gives it on in pieces. The first WHOLE_FILE bytes are held back: a small file never becomes pieces.
 * @param {{ what: 'line'|'page'|'slide'|'row', emit: (text: string) => Promise<void> }} o
 */
export function createWriter({ what, emit }) {
  const sep = SEPARATOR[what];
  const blocks = [];
  let held = []; // null once the file is known to be large
  let buffer = [];
  let waiting = 0; // characters in it
  let at = 1;
  let off = 0;
  let part = 0;
  let rows = 0; // whole rows in the buffer
  let chars = 0;
  let bytes = 0;
  let most = 0; // places of the parts before, and of this one
  const ended = [];

  async function put(text) {
    blocks.push([at, off, part, text.length]);
    chars += text.length;
    bytes += utf8(text);
    if (chars > TEXT_MAX) throw stop('too_much_inside');
    if (held) {
      held.push(text);
      if (bytes <= WHOLE_FILE) return;
      const all = held;
      held = null;
      for (const t of all) await emit(t);
    } else await emit(text);
  }
  async function flush(all) {
    if (what === 'row') {
      if (!rows || (!all && waiting < BLOCK)) return;
      const n = rows;
      const text = buffer.join('');
      [buffer, waiting, rows] = [[], 0, 0];
      await put(text);
      at += n;
      return;
    }
    if (!all && waiting < BLOCK) return;
    let s = buffer.join('');
    while (s.length >= (all ? 1 : BLOCK)) {
      let end = s.length <= BLOCK ? s.length : BLOCK;
      if (s.length > BLOCK || !all) end = s.lastIndexOf(sep, BLOCK - 1) + 1 || cutAt(s, Math.min(s.length, BLOCK));
      const text = s.slice(0, end);
      await put(text);
      const n = count(text, sep);
      off = n ? text.length - text.lastIndexOf(sep) - 1 : off + text.length;
      at += n;
      s = s.slice(end);
    }
    buffer = s ? [s] : [];
    waiting = s.length;
  }
  return {
    /** Text of lines, pages or slides, cut anywhere. */
    async add(text) {
      if (!text) return;
      buffer.push(text);
      waiting += text.length;
      if (waiting >= BLOCK) await flush(false);
    },
    /** n whole rows. */
    async addRows(text, n) {
      buffer.push(text);
      waiting += text.length;
      rows += n;
      if (waiting >= BLOCK) await flush(false);
    },
    /** The next sheet: its places count from 1 again. */
    async nextPart() {
      await flush(true);
      ended.push(at - 1);
      [at, off] = [1, 0];
      part++;
    },
    get chars() { return chars + waiting; },
    /** The place that is being written. */
    get at() { return at + (what === 'row' ? rows : count(buffer.join(''), sep)); },
    /** @returns {{ what, n: number[], bytes, chars, blocks, text?: string }} n: places of each part; text: all of a small file */
    async end() {
      await flush(true);
      most = what === 'row' || off === 0 ? at - 1 : at; // a last line without its end is a line
      return { what, n: [...ended, most], bytes, chars, blocks, ...(held ? { text: held.join('') } : {}) };
    },
  };
}

/** A kept file: block(i) gives a piece. For a small one its whole text is enough. */
export function openText(about, text) {
  const from = [0];
  for (const b of about.blocks) from.push(from.at(-1) + b[3]);
  return { about, block: async (i) => text.slice(from[i], from[i + 1]) };
}
