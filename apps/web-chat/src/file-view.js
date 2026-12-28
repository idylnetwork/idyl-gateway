// Attached files on the screen: the ones that wait in the message box, in one row with the pictures (sight-view.js), the ones of a sent
// message, and the looks of an answer into them. Reading and keeping them is files.js.
import { h } from './dom.js';
import { folded } from '../../../packages/idyl-files/src/fold.js';
import { cleanName } from '../../../packages/idyl-files/src/kinds.js';
import { FILES_IN_MESSAGE } from '../../../packages/idyl-files/src/limits.js';
import { looksTitle, NOT, sizeText } from '../../../packages/idyl-files/src/say.js';
import * as T from './text.js';

const NS = 'http://www.w3.org/2000/svg';
const ICONS = { page: 'M6 3.5h7.5L18.5 8.5V20.5H6zM13.5 3.5v5h5M9.5 12.5h5.5M9.5 16h4', cross: 'M7 7l10 10M17 7L7 17', part: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM12 8v5M12 16v.3' };
function icon(name) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(NS, 'path');
  p.setAttribute('d', ICONS[name]);
  svg.append(p);
  return svg;
}
const shown = new WeakMap(); // chip → what it says of its file
let partly = new Map(); // file id → what the model picked now does not get of it
/** What is missing of a file, for every model or for the one picked now, is a small sign on it, with the words in its name and tip (R-F8, R-F10). */
function sign(el) {
  const { f, about } = shown.get(el);
  const words = [f.note, partly.get(f.id)].filter(Boolean).join(' ');
  const what = el.querySelector('.wc-file-what');
  const old = what.querySelector('.wc-file-part');
  if ((old?.getAttribute('aria-label') ?? '') === words) return;
  old?.remove();
  if (words) { what.append(h('span', { class: 'wc-file-part', role: 'img', 'aria-label': words }, icon('part'))); what.dataset.tip = `${about} · ${words}`; what.removeAttribute('title'); } else { delete what.dataset.tip; what.title = about; }
}
/** What the signs on these files say, a sentence for each: for a screen reader, which does not see a sign appear. */
export const signsOf = (files) => files.map((f) => [f.name, [f.note, partly.get(f.id)].filter(Boolean).join(' ')]).filter(([, words]) => words).map(([name, words]) => `${name}: ${words}`);
/** map: file id → a sentence on what the model picked now does not get of it. On every file that is on the page. */
export function setPartly(map = new Map()) {
  partly = map;
  for (const el of document.querySelectorAll('.wc-file')) sign(el);
}
function chip(f, { remove = null, gone = false } = {}) {
  const meta = gone ? T.FILE_GONE : f.reading ? T.READING(f.share) : sizeText(f.size);
  const about = f.reading ? f.name : `${f.name} · ${meta}`;
  const el = h('span', { class: `wc-file${gone ? ' is-gone' : ''}`, ...(remove ? { role: 'listitem' } : {}), dataset: { file: f.id, ...(f.reading ? { reading: '' } : {}) } },
    h('span', { class: 'wc-file-what', title: about }, icon('page'), h('span', { class: 'wc-file-name', dir: 'auto', text: f.name }), h('span', { class: 'wc-file-size tnum', text: meta })),
    remove ? h('button', { type: 'button', 'aria-label': T.REMOVE_PICTURE(f.name), title: T.REMOVE, onclick: remove }, icon('cross')) : null);
  shown.set(el, { f, about });
  sign(el);
  return el;
}

/** The files of a sent message. gone: the ids of those that are not kept here any more. */
export const filesEl = (m, gone) => h('div', { class: 'wc-files', 'aria-label': T.ATTACHED_FILES }, m.files.map((f) => chip(f, { gone: gone.has(f.id) })));

const opened = new Set(); // ids of answers whose looks are open, as the reader left them
/** The looks of an answer into attached files, with what it wrote between them, folded above it (R-F9). text(t): draws words of the model. */
export function looksEl(m, text) {
  if (!m.looks?.length) return null;
  return h('details', { class: 'wc-looks', open: opened.has(m.id), ontoggle: (ev) => { if (ev.target.open) opened.add(m.id); else opened.delete(m.id); } },
    h('summary', { text: looksTitle(m.looks.length, false) }),
    h('ul', {}, folded(m).inside.map((x) => (x.look ? h('li', { dir: 'auto', text: x.look }) : h('li', { class: 'wc-looks-said' }, text(x.said))))));
}

/**
 * The files of the message being written: records (files.js), while one is read { id, name, reading: true, share }.
 * cells: their part of the row. files: createFiles(). say(sentence): why one was not attached.
 */
export function createFileDraft({ cells, files, changed, say }) {
  let list = [];
  const box = () => cells.closest('form').querySelector('textarea');
  const put = (next) => { list = next; draw(); changed(); };
  function drop(id) {
    const at = list.findIndex((x) => x.id === id);
    files.drop(id).catch(() => { /* swept later */ });
    say(null);
    put(list.filter((x) => x.id !== id));
    (cells.children[Math.min(at, list.length - 1)]?.querySelector('button') ?? box()).focus({ preventScroll: true });
  }
  function draw() {
    const had = new Map([...cells.children].map((el) => [el.dataset.file, el]));
    cells.replaceChildren(...list.map((x) => {
      const old = had.get(x.id);
      if (!old || (old.dataset.reading === '') !== Boolean(x.reading)) return chip(x, { remove: () => drop(x.id) });
      if (x.reading) old.querySelector('.wc-file-size').textContent = T.READING(x.share);
      return old;
    }));
  }
  async function read(id, file) {
    let got = null;
    try {
      got = await files.add(file, { id, onShare: (share) => { const x = list.find((y) => y.id === id); if (x) { x.share = share; draw(); } } });
    } catch (e) { if (e?.code !== 'cancelled' && list.some((x) => x.id === id)) say(e.message); }
    if (!list.some((x) => x.id === id)) return; // taken out meanwhile, or signed out
    if (got && list.some((x) => x.hash === got.hash)) { // the same text twice
      say(T.FILE_AGAIN(got.name));
      files.drop(id).catch(() => { /* swept later */ });
      got = null;
    }
    put(got ? list.map((x) => (x.id === id ? got : x)) : list.filter((x) => x.id !== id));
  }
  return {
    get list() { return list.filter((x) => !x.reading); },
    get reading() { return list.some((x) => x.reading); },
    get any() { return list.length > 0; },
    add(all) {
      if (!all.length) return;
      const news = all.slice(0, Math.max(0, FILES_IN_MESSAGE - list.length)).map((file) => ({ file, id: globalThis.crypto.randomUUID(), name: cleanName(file.name) || 'File', reading: true, share: 0 }));
      if (news.length < all.length) say(NOT.too_many());
      put([...list, ...news.map(({ file, ...x }) => x)]);
      for (const { id, file } of news) read(id, file);
    },
    /** Takes them out, to be sent; or puts them back. */
    take() { const all = list; if (all.length) put([]); return all; },
    back(all) { put([...all, ...list]); },
    /** These are not here any more. */
    without(ids) { put(list.filter((x) => !ids.includes(x.id))); },
    /** What was being read is given up: → the names. */
    giveUp() { const names = list.filter((x) => x.reading).map((x) => x.name); if (names.length) put(list.filter((x) => !x.reading)); return names; },
    clear() { if (list.length) put([]); },
  };
}
