// A file of the person becomes text (R-F2, R-F4). Runs in a process (Desktop) or a worker (web chat) of its own: worker.js.
import { bytesSource } from './source.js';
import { cleanName, isArchive, isTable, kindByBytes, kindByName, sizeLimit } from './kinds.js';
import { stop } from './blocks.js';
import { DESCRIPTION_ONE } from './limits.js';

const READERS = {
  text: async () => (await import('./read-text.js')).readText,
  csv: async () => (await import('./read-text.js')).readCsv,
  pdf: async () => (await import('./read-pdf.js')).readPdf,
  word: async () => (await import('./read-office.js')).readWord,
  slides: async () => (await import('./read-office.js')).readSlides,
  sheet: async () => (await import('./read-sheet.js')).readSheet,
  odt: async () => (await import('./read-office.js')).readOpenDocument,
  odp: async () => { const { readOpenDocument } = await import('./read-office.js'); return (s, o) => readOpenDocument(s, { ...o, slides: true }); },
  ods: async () => (await import('./read-sheet.js')).readOpenSheet,
  epub: async () => (await import('./read-office.js')).readBook,
};

/** The kind, by name and first bytes; throws the code of what is said instead (say.js). */
async function kindOf(name, source) {
  const byName = kindByName(name);
  const first = await source.read(0, Math.min(4096, source.size));
  const byBytes = kindByBytes(first);
  if (byBytes === 'ole') throw byName?.old ? stop('old', byName.old) : isArchive(byName) ? stop('locked') : stop(byName ? 'old_or_locked' : 'kind');
  if (byName?.old) { if (byBytes === null && byName.old === '.xlsx' && /\.xls$/i.test(name) && !first.includes(0)) return 'csv'; throw stop('old', byName.old); } // many programs save CSV as .xls
  if (byBytes === 'pdf') return 'pdf';
  if (byBytes === 'zip') { if (isArchive(byName)) return byName; throw stop(byName ? 'broken' : 'zip'); }
  if (byName === 'pdf' || isArchive(byName)) throw stop('broken');
  return byName ?? 'text'; // an unknown name: a text, if it is one
}

/**
 * @param {{ size: number, read: Function }} source
 * @param {{ name: string, emit: (text: string) => Promise<void>, restart?: () => Promise<void>, progress?: (share: number) => void, alive?: () => void }} o
 *   emit: a piece of a large file's text, in order; restart: what was given so far does not count; most: bytes an archive may unpack to (UNPACKED_MAX);
 *   draws: its pages can be drawn later (read-pdf.js)
 * @returns {Promise<object>} about: { v, kind, name, size, what, n, bytes, chars, blocks, contents, missing, drawn?, shape?, parts?, delimiter?, encoding?, head } and,
 *   of a small file, its `text`. Throws { code } (say.js NOT)
 */
export async function readFile(source, { name, emit, restart = null, progress = () => {}, alive = () => {}, most, draws = false }) {
  const shown = cleanName(name);
  if (!shown) throw stop('no_name');
  if (!source.size) throw stop('empty');
  const early = kindByName(shown);
  if (source.size > sizeLimit(typeof early === 'string' ? early : 'text')) throw stop(isTable(early) && early !== 'csv' ? 'sheet_too_large' : 'too_large');
  let kind = await kindOf(shown, source);
  let head = '';
  let sent = 0;
  const take = async (text) => { if (head.length < DESCRIPTION_ONE) head += text.slice(0, DESCRIPTION_ONE - head.length); sent++; await emit(text); };
  let got;
  try {
    got = await (await READERS[kind]())(source, { emit: take, progress, alive, most, draws, name: shown });
  } catch (e) {
    if (e?.code !== 'rows' || (sent && !restart)) throw e?.code === 'rows' ? stop('broken') : e;
    if (sent) await restart();
    head = '';
    kind = 'text'; // called a table, and is none
    got = await (await READERS.text())(source, { emit: take, progress, alive, most, name: shown });
  }
  if (!got.chars || (got.text?.trim() === '' && !got.drawn)) throw stop('no_text');
  return { v: 1, kind, name: shown, size: source.size, ...got, head: got.text === undefined ? head : '' };
}
export const readBytes = (bytes, o) => readFile(bytesSource(bytes), o);
