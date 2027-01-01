// Files that a model makes in an answer, without the DOM (tested in Node; R-MF): the tool, what it is told, and what is kept. The model writes a
// name and plain content; this page makes the file from them at each download (make-word.js, make-sheet.js, make-pdf.js). Nothing of it goes to the
// gateway beside the model's own answer, and what is kept is what the model wrote, in the answer itself: { id, name, content, at, startedAt, cut }.
import { cleanName, TEXT_EXTENSIONS, TEXT_NAMES } from '../../../packages/idyl-files/src/kinds.js';
import { csvFile, sheetFile, textInSums } from './make-sheet.js';
import { wordFile } from './make-word.js';

export const FILE_TOOL = 'make_file';
/** Models that call tools by themselves. */
export const makesFor = (offering) => Boolean(offering) && (offering.tools_mode ?? (offering.tools ? 'native' : 'none')) === 'native';

/** The tool as the model gets it: part of every request, so it is short. */
export const fileTool = () => ({
  type: 'function',
  function: {
    name: FILE_TOOL,
    description: 'Make a file the user can download from your answer. Only when they want a file. Do not repeat its content in the answer. For a chart no file: the line [chart: bar] (or line, pie) above a Markdown table.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'With its ending: .docx, .pdf, .xlsx, .csv, .txt, .md, .html, .json or another text format.' },
        content: { type: 'string', description: '.docx, .pdf: Markdown. .xlsx, .csv: comma-separated rows, heads first, numbers as 1234.5, dates as 2026-12-31, "…" around a cell with a comma; in .xlsx formulas such as =SUM(B2:B9), and "# Name" after an empty line starts another sheet. Else the text of the file.' },
      },
      required: ['name', 'content'],
    },
  },
});

const KINDS = new Map([['docx', 'word'], ['pdf', 'pdf'], ['xlsx', 'sheet'], ['csv', 'csv'], ['tsv', 'csv']]);
const NEWER = { doc: 'docx', xls: 'xlsx' };
const endingOf = (name) => { const dot = name.lastIndexOf('.'); return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''; };
/** 'word' | 'pdf' | 'sheet' | 'csv' | 'text', by the ending; null: not made here. */
export const kindOf = (name) => KINDS.get(endingOf(name)) ?? (TEXT_EXTENSIONS.includes(endingOf(name)) || TEXT_NAMES.includes(name.toLowerCase()) ? 'text' : null);
/** The name as it is shown and saved: no folder, no sign that a system refuses, nothing hidden (R-MF3). */
export function savedName(raw) {
  const last = cleanName(raw).split(/[\\/]/).at(-1).replace(/[:*?"<>|]/g, '-').replace(/[. ]+$/, '').trim();
  if (!last || /^\.+$/.test(last)) return 'file.txt';
  const ending = endingOf(last);
  if (NEWER[ending]) return `${last.slice(0, -ending.length)}${NEWER[ending]}`;
  return ending || TEXT_NAMES.includes(last.toLowerCase()) ? last : `${last}.txt`;
}

/** The texts under "name" and "content" of a call that broke off: as far as they came. */
function halfArgs(text) {
  const out = {};
  const key = /\s*[{,]\s*"(name|content)"\s*:\s*"/y;
  for (let at = 0; ;) {
    key.lastIndex = at;
    const m = key.exec(text);
    if (!m) return out;
    let i = key.lastIndex;
    const from = i;
    while (i < text.length && text[i] !== '"') {
      const n = text[i] !== '\\' ? 1 : text[i + 1] === 'u' ? 6 : 2;
      if (i + n > text.length) break; // half a sign
      i += n;
    }
    try { out[m[1]] = JSON.parse(`"${text.slice(from, i)}"`).replace(/[\ud800-\udbff]$/, ''); } catch { return out; }
    at = i + 1;
  }
}
/** A call's arguments → { name, content }; whole: false where the answer ended inside them, cut: true then on it. null: not usable. */
export function fileArgs(text, whole = true) {
  let a;
  let cut = false;
  try { a = JSON.parse(text); } catch { if (whole) return null; a = halfArgs(text); cut = true; }
  if (typeof a?.content !== 'string' || !a.content.trim() || (typeof a.name !== 'string' && !cut)) return null;
  return { name: savedName(a.name ?? ''), content: a.content, ...(cut ? { cut } : {}) };
}
/** The name in a call that is still being written, for the line below the answer; null: not there yet. */
export const nameSoFar = (text) => { const { name } = halfArgs(text.slice(0, 500)); return name && text.includes('"content"') ? savedName(name) : null; };

/** The text of a file without the fence that some models put around the whole of it. */
const bare = (text) => { const m = /^\s*(`{3,}|~{3,})[\w+.-]*[ \t]*\n([\s\S]*?)\n?\1\s*$/.exec(text); return m && !m[2].includes(m[1]) ? m[2] : text; };
export const contentOf = ({ name, content }) => (/^(md|markdown|mdx)$/.test(endingOf(name)) ? content : bare(content));

export const FILE_RESULT = Object.freeze({
  done: 'Done. The user sees the file here, with a button to download it. Now finish with one short sentence in the language the user wrote in; no link.',
  again: 'You have made this file already: the user has it.',
  bad_call: 'Not made: the call needs "name" and "content", both text, and the content cannot be empty.',
  kind: 'Not made: a file with this ending cannot be made here. Possible are .docx, .pdf, .xlsx, .csv and every text format.',
  /** Once in an answer: then the file is made as it is written. */
  numbers: (cells) => `Not made yet: a formula counts with cells that stay text and would be left out, because ${cells.map((c) => `"${c}"`).join(', ')} can be read in two ways. Call it again with the whole file and every number plain, such as 1234.5: no thousands separator and no currency sign in the cell; put the currency into the column's head.`,
  json: (why) => `Not made: the content is not valid JSON (${why}). Call it again with valid JSON.`,
});
/** Cells that a formula of it would leave out, at most three (make-sheet.js). */
export const leftOut = (file) => (kindOf(file.name) === 'sheet' ? textInSums(contentOf(file)) : []);
/** What stops this file, in words for the model; null: nothing. */
export function whyNot(file) {
  if (!kindOf(file.name)) return FILE_RESULT.kind;
  if (/^(json|geojson|ipynb)$/.test(endingOf(file.name)) && !file.cut) try { JSON.parse(contentOf(file)); } catch (e) { return FILE_RESULT.json(String(e.message).slice(0, 200)); }
  return null;
}

/** Whole or as far as it came: every file of an answer is there for the person and for the model. */
export const madeFiles = (m) => m.made ?? [];
/** What an earlier call is told in the messages that follow. */
export const earlierFile = (f) => (f.cut ? 'Only the beginning arrived: the answer ended there. The user has this much of the file.' : 'Done.');
/** An earlier answer for a model without the tool: its files stand in its text. */
export function withFiles(m) {
  let out = '';
  let from = 0;
  for (const f of madeFiles(m)) {
    out += `${m.content.slice(from, f.at)}\n\n[File ${f.name}${f.cut ? ', only its beginning' : ''}]\n${f.content}\n[End of the file]\n\n`;
    from = f.at;
  }
  return (out + m.content.slice(from)).trim();
}

/** letter: the paper of North America, else A4. pdf(markdown, { letter }): makes that one (pdf-page.js: it needs the browser). → { name, type, data }. Text that a browser could open as a page goes as plain bytes: our page never shows it (R-MF3). */
export async function madeFile(file, { letter = false, at = new Date(), pdf } = {}) {
  const { name } = file;
  const content = contentOf(file);
  const kind = kindOf(name);
  if (kind === 'word') return { name, type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data: wordFile(content, { letter, at }) };
  if (kind === 'pdf') return { name, type: 'application/pdf', data: await pdf(content, { letter }) };
  if (kind === 'sheet') return { name, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: sheetFile(content, { at }) };
  if (kind === 'csv') return { name, type: 'text/csv;charset=utf-8', data: csvFile(content, endingOf(name) === 'tsv' ? '\t' : ',') };
  return { name, type: endingOf(name) === 'txt' ? 'text/plain;charset=utf-8' : 'application/octet-stream', data: content };
}
