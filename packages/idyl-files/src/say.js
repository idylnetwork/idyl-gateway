// What a person reads when a file is not attached, or something of it is missing. One source for Desktop and the web chat. Not yet approved.
import { FILES_IN_MESSAGE, FILE_MAX, READING_MOST, SHEET_FILE_MAX } from './limits.js';

/** "12 KB", "840 B", "1.5 GB" */
export function sizeText(n) {
  const b = Math.max(0, Number(n) || 0);
  const one = (v) => String(Math.round(v * 10) / 10);
  if (b < 1000) return `${b} B`;
  if (b < 999_950) return `${one(b / 1000)} KB`;
  return b < 999_950_000 ? `${one(b / 1_000_000)} MB` : `${one(b / 1_000_000_000)} GB`;
}

export const NOT = Object.freeze({
  too_many: () => `Attach at most ${FILES_IN_MESSAGE} files to one message.`,
  folder: (n) => `“${n}” is a folder. Attach the files in it.`,
  no_name: () => 'A file has no usable name.',
  empty: (n) => `“${n}” is empty.`,
  too_large: (n) => `“${n}” is larger than ${sizeText(FILE_MAX)}.`,
  sheet_too_large: (n) => `“${n}” is larger than ${sizeText(SHEET_FILE_MAX)}. Save the sheet you need as .csv and attach that.`,
  old: (n, as) => `“${n}” is in a format IDYL can’t read. Save it as ${as} and attach that.`,
  locked: (n) => `“${n}” is protected by a password. Save it without one and attach that.`,
  old_or_locked: (n) => `“${n}” is in an old format or protected by a password. Save it anew without a password and attach that.`,
  zip: (n) => `“${n}” is an archive. Unpack it and attach the files you need.`,
  kind: (n) => `“${n}” is not a kind of file IDYL can read. Text, code, tables, PDF, Word, Excel and PowerPoint files can be attached.`,
  scanned: (n) => `“${n}” has no text: its pages are pictures. IDYL can’t read those yet.`,
  no_text: (n) => `“${n}” has no text to read.`,
  broken: (n) => `“${n}” is damaged or not what its name says. It can’t be read.`,
  gone: (n) => `“${n}” can’t be read any more. It was moved or deleted, or its drive was taken out.`,
  no_access: (n) => `IDYL may not read “${n}”.`,
  too_much_inside: (n) => `“${n}” unpacks to more than this computer should hold. It was not attached.`,
  too_long: (n) => `“${n}” took too long to read. It was not attached.`,
  too_much_memory: (n) => `“${n}” needs more memory than IDYL gives a file. It was not attached.`,
  no_room: (n) => `There is not enough free space to keep “${n}”.`,
  failed: (n) => `“${n}” could not be read.`,
});
/** @returns {string} the sentence for a reader's code */
export const notAttached = (code, name, more) => (NOT[code] ?? NOT.failed)(name || 'This file', more);
/** The codes a reader may give; anything else counts as 'failed'. */
export const isCode = (code) => typeof code === 'string' && Object.hasOwn(NOT, code);

/** Micro-USD for the eye: two digits that count, rounded up; never less than a tenth of a cent. */
export function upTo(micro) {
  const step = Math.max(1000, 10 ** Math.max(0, String(Math.ceil(micro)).length - 2));
  const cents = (Math.ceil(micro / step) * step) / 10_000;
  return `$${(cents / 100).toFixed(cents % 1 ? 3 : 2)}`;
}
/** Less than this, a tenth of a cent, is not worth a word. */
export const WORTH_SAYING = 1000;
/** A price in a line above the box, or null. pictures: what those that go along cost beside the files, micro: with each request; again: the model may create pictures. */
function costLine({ along, more, inParts, task }, pictures = null) {
  const each = along + (pictures?.micro ?? 0);
  const large = pictures ? 'large files' : 'large ones';
  if (each < WORTH_SAYING) return more ? `${inParts ? 'Large files' : 'Questions to a table'}: up to ${upTo(more)} a message.` : null;
  const again = pictures?.again && !task && pictures.micro >= WORTH_SAYING ? ' When the model creates a picture, it reads yours again.' : '';
  return `${pictures ? 'Files and pictures' : 'Files'}: up to ${upTo(each)} ${task ? 'a step, within the limit of the task' : 'a message'}${more ? `, ${inParts ? large : 'questions to a table'} up to ${upTo(more)} more` : ''}.${again}`;
}
/** The line above the box while files are said there: one line of cost, with the pictures in it. word: talk.js filesWord(); null: there is none. */
export const aboveLine = (word, pictures = null) => (!word?.above ? null : word.parts ? [word.parts.cut, word.parts.cost && costLine(word.parts.cost, pictures)].filter(Boolean).join(' ') : word.above);
/** Notes under the box: two at once, the rest behind a word. all: the person asked for them. */
export const NOTES = 2;
export const firstNotes = (notes, all = false) => (all || notes.length <= NOTES ? { shown: notes, more: null } : { shown: notes.slice(0, NOTES), more: `and ${notes.length - NOTES} more` });
const names = (list) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list[0]);
/**
 * Above the box, before a message with files goes (R-F10, R-F8). null: nothing worth saying. parts: the same for aboveLine().
 * @param {{ along: number, looks: number, inParts: boolean, cut: { name, has }[], task: boolean, again?: boolean }} o micro-USD at most: along: of what
 *   goes with each request; looks: of reading in one answer
 */
export function goesLine({ along, looks, inParts, tables = false, cut, task }) {
  const more = (inParts || tables) && !task ? Math.max(looks, READING_MOST) : 0; // a task has its own limit
  const words = cut.length ? `This model can’t read further: it gets ${names(cut.slice(0, 3).map((c) => `${c.has} of “${c.name}”`))}${cut.length > 3 ? `, and only the beginning of ${cut.length - 3} more` : ''}.` : null;
  const parts = { along, more, inParts, task };
  const cost = costLine(parts);
  return words || cost ? { cut: words, cost, micro: (along >= WORTH_SAYING ? along : 0) + more, parts } : null;
}
/** Under an answer that stopped reading at the limit, and on the button. */
export const LIMIT_TEXT = 'The limit for reading in one answer is reached. What was read so far is kept for your next message.';
export const GO_ON_BUTTON = 'Go on reading';
/** What goes to the model when the person clicks "Go on reading". */
export const GO_ON = 'Go on reading the attached files where you stopped, and complete your answer.';
/** What stands under an answer that stopped reading at the limit, null: it did not. Drawn as every other end that can go on, and in its place. */
export const readingEnd = (m) => (!m.pending && m.limit && m.looks?.length ? { why: LIMIT_TEXT, button: GO_ON_BUTTON, text: GO_ON } : null);
export const looksTitle = (n, live) => (live ? 'Reading attached files' : `Read attached files ${n === 1 ? 'once' : `${n} times`}`);
