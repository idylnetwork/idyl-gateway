// A conversation as one file, made in the browser (tested in Node): Markdown, or, with pictures or made files in it, a ZIP of all of them.
// What stands there is what the person sees: the shown version of each answer, no thinking, nothing the gateway added.
import { pieces } from './pictures.js';
import { viewOf } from './steps.js';
import { onlyPicture } from './sight.js';
import { nothingIn } from './versions.js';
import { zip } from './zip.js';

export { zip };

const ENDING = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
/** Text of others inside a link or a line of its own. */
const flat = (text) => String(text ?? '').replace(/\s+/g, ' ').replace(/[\\[\]*_`<>]/g, '\\$&').trim();
const link = (url, name) => `[${flat(name || url)}](<${url.replace(/[<>\s]/g, encodeURIComponent)}>)`;
/** Of a title: letters and digits of every script. */
export const fileTitle = (title) => [...String(title).replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-/, '')].slice(0, 60).join('').replace(/-$/, '') || 'conversation';

/**
 * conv: as it is kept; pictures: Map of id → { bytes, type (or it stands in the message) }; files: Map of id → madeFile() of the files a model made; nameOf(message): the model of an answer, or null where the page names none.
 * → { name, type, data }
 */
export function conversationFile(conv, { pictures = new Map(), files: made = new Map(), nameOf = () => null, at = new Date() } = {}) {
  const files = [];
  const had = new Set(); // names of made files, as a Mac or Windows compares them: "Report.docx" is "report.docx" there
  const isNew = (name) => { const key = name.normalize('NFC').toLowerCase(); return !had.has(key) && had.add(key); };
  const day = (t) => new Date(t).toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short' });
  const pictureOf = ({ id, type }, name) => {
    const has = pictures.get(id);
    if (!has) return '*A picture that is not kept.*';
    const file = `pictures/${files.length + 1}.${ENDING[has.type ?? type] ?? 'img'}`;
    files.push({ name: file, bytes: has.bytes });
    return `![${flat(name).slice(0, 200)}](${file})`;
  };
  const fileOf = ({ id, name }) => {
    const has = made.get(id);
    if (!has) return `*${flat(name)}*`;
    const clean = has.name;
    let file = `files/${clean}`;
    for (let n = 2; !isNew(file); n++) file = `files/${n}-${clean}`;
    files.push({ name: file, bytes: typeof has.data === 'string' ? new TextEncoder().encode(has.data) : has.data });
    return `[${flat(name)}](<${file}>)`;
  };
  const parts = [`# ${flat(conv.title)}`];
  for (const m of conv.messages) {
    if (m.role !== 'user' && (nothingIn(m) || (m.pending && !m.content))) continue;
    const said = m.role === 'user'
      ? [...(m.shown ?? []).map((p) => pictureOf(p, 'Picture')), m.files?.length ? `Files: ${m.files.map((f) => flat(f.name)).join(', ')}` : '', onlyPicture(m) ? '' : m.content]
      : pieces(viewOf(m)).flatMap(({ text, picture, search, read, made: file }) => [text.trim(),
        picture ? (picture.state === 'done' || pictures.has(picture.id) ? pictureOf(picture, picture.prompt) : '') : '',
        search?.state === 'done' ? [`Searched the web: ${flat(search.query)}`, ...search.results.map((r) => `- ${link(r.url, r.title)}`)].join('\n') : '',
        read?.state === 'done' ? `Read ${link(read.to ?? read.url, read.title)}` : '',
        file ? fileOf(file) : '']);
    if (m.label === 'cut') said.push('*Cut off.*');
    parts.push(['---', `**${m.role === 'user' ? 'You' : flat(nameOf(m)) || 'IDYL'}** · ${day(m.at)}`, ...said].filter(Boolean).join('\n\n'));
  }
  const text = `${parts.join('\n\n')}\n`;
  const name = `idyl-${fileTitle(conv.title)}`;
  if (!files.length) return { name: `${name}.md`, type: 'text/markdown;charset=utf-8', data: text };
  return { name: `${name}.zip`, type: 'application/zip', data: zip([{ name: `${name}.md`, bytes: new TextEncoder().encode(text) }, ...files], at) };
}
