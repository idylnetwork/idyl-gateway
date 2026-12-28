// Pictures a person attaches, on the screen: the ones that wait in the message box, the ones in a sent message, the button, and the mark
// of a model that sees. What is sent and what it costs is sight.js; making a picture ready is sight-prepare.js.
import { h, fmtMicro } from './dom.js';
import { prepareSight, SightError } from './sight-prepare.js';
import { readPicture } from '../../../packages/idyl-protocol/src/sight.js';
import { kindByName } from '../../../packages/idyl-files/src/kinds.js';
import { kept, seesNow } from './sight.js';
import * as T from './text.js';

const NS = 'http://www.w3.org/2000/svg';
/** Outline icons on a 24 x 24 grid: a paperclip, an eye, a cross. */
const ICONS = {
  clip: ['M18.8 11.5l-7.9 7.9a5.2 5.2 0 0 1-7.3-7.3l8.7-8.7a3.6 3.6 0 0 1 5.1 5.1l-8.7 8.6a1.9 1.9 0 0 1-2.6-2.6l7.8-7.8'],
  eye: ['M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z', 'M12 9.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6z'],
  cross: ['M7 7l10 10M17 7L7 17'],
};
function icon(name) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of ICONS[name]) { const p = document.createElementNS(NS, 'path'); p.setAttribute('d', d); svg.append(p); }
  return svg;
}

/** Beside a model's name in every list; null for one that takes no pictures now. No text: the closed list repeats an option's text. */
export const sightMark = (o) => (seesNow(o) ? h('span', { class: 'wc-sees', role: 'img', 'aria-label': T.SEES, dataset: { tip: T.SEES } }, icon('eye')) : null);

/** The most something costs, for the eye: two digits that count, rounded up. */
export const upTo = (micro) => { const step = 10 ** Math.max(0, String(Math.ceil(micro)).length - 2); return fmtMicro(Math.ceil(micro / step) * step); };

/** The one button in the message box, for files and pictures. files: takes what was chosen. */
export function attachButton({ files }) {
  const input = h('input', { type: 'file', multiple: true, hidden: true, onchange: () => { files([...input.files]); input.value = ''; } });
  return h('span', { id: 'attach', class: 'wc-attach mo-yield', hidden: true }, h('button', { type: 'button', 'aria-label': T.ATTACH, title: T.ATTACH, onclick: () => input.click() }, icon('clip')), input);
}

/** A file that is for the pictures' list. An SVG is a text. */
export const isPictureFile = (f) => String(f?.type).startsWith('image/') && !kindByName(f.name);
/** The files of a paste; no picture when it is a text: a word processor puts a picture of it beside the text. A copied file brings its name as text. */
export function pastedFiles(data) {
  const files = [...(data?.files ?? [])];
  const text = data?.getData('text/plain').trim();
  return text && !files.some((f) => text.includes(f.name)) ? files.filter((f) => !isPictureFile(f)) : files;
}

/**
 * The pictures of the message being written, in `row`, their part of the row that they share with the files: [{ id, name, reading } | { id, name, type, w, h, bytes, kept }]. Files are made ready one after the
 * other, each in its place. say(sentence): why one was not attached. limits(): of this gateway.
 */
export function createDraft({ row, changed, say, limits, newId = () => globalThis.crypto.randomUUID() }) {
  let list = [];
  let chain = Promise.resolve();
  const put = (next) => { list = next; draw(); changed(); };
  const drop = (id) => {
    const at = [...row.children].findIndex((el) => el.dataset.sight === id);
    say(null);
    put(list.filter((x) => x.id !== id));
    (row.children[Math.min(at, list.length - 1)]?.querySelector('button') ?? row.closest('form').querySelector('textarea')).focus({ preventScroll: true });
  };
  function draw() {
    const had = new Map([...row.children].map((el) => [el.dataset.sight, el]));
    row.replaceChildren(...list.map((x) => {
      const old = had.get(x.id);
      if (old && (old.dataset.reading === '') === Boolean(x.reading)) return old;
      return h('span', { class: 'wc-sight', role: 'listitem', dataset: { sight: x.id, ...(x.reading ? { reading: '' } : {}) } },
        x.reading ? h('span', { class: 'sr', text: T.PREPARING(x.name) }) : h('img', { src: x.kept.src, alt: x.name, title: x.name }),
        h('button', { type: 'button', 'aria-label': T.REMOVE_PICTURE(x.name), title: T.REMOVE, onclick: () => drop(x.id) }, icon('cross')));
    }));
  }
  async function ready(id, file) {
    if (!list.some((x) => x.id === id)) return; // removed meanwhile
    let got = null;
    let why = null;
    try {
      const p = await prepareSight(file, { check: readPicture });
      const has = kept(p.type, p.bytes);
      const { max_side, max_bytes } = limits();
      if (!has || Math.max(p.width, p.height) > max_side) throw new SightError('large');
      if (list.reduce((n, x) => n + (x.kept?.size ?? 0), 0) + has.size > max_bytes) why = T.SIGHT_WHY.bytes;
      else got = { type: p.type, w: p.width, h: p.height, bytes: p.bytes, kept: has };
    } catch (e) { why = e instanceof SightError ? e.message : new SightError('unreadable').message; }
    if (!list.some((x) => x.id === id)) return;
    if (why) say(T.NOT_ATTACHED(file.name, why));
    put(got ? list.map((x) => (x.id === id ? { id, name: x.name, ...got } : x)) : list.filter((x) => x.id !== id));
  }
  return {
    get list() { return list; },
    get reading() { return list.some((x) => x.reading); },
    add(files) {
      if (!files.length) return;
      const room = Math.max(0, limits().max_pictures - list.length);
      const news = files.slice(0, room).map((file) => ({ id: newId(), name: file.name || T.A_PICTURE, reading: true, file }));
      if (files.length > room) say(T.SIGHT_WHY.count);
      put([...list, ...news.map(({ file, ...x }) => x)]);
      for (const { id, file } of news) chain = chain.then(() => ready(id, file));
    },
    /** Takes them out, to be sent; or puts them back, each under a new id: what was kept of the message that was taken back may go. refusedIn: the conversation in which a gateway did not take the message for its pictures; it says nothing of another one's. */
    take() { const all = list; if (all.length) put([]); return all; },
    back(all, { refusedIn = null } = {}) { put(all.map((x) => ({ ...x, id: newId(), refusedIn: refusedIn ?? x.refusedIn }))); },
    clear() { if (list.length) put([]); },
  };
}

/** The pictures of a sent message. have: Map id → kept() or null (gone); on: the ids that go along with the next message. */
export const shownEl = (m, have, on) => h('div', { class: `wc-shown${m.shown.length > 1 ? ' is-many' : ''}` }, m.shown.map((p) => {
  const has = have.get(p.id);
  if (!has) return h('p', { class: 'wc-shown-none', dataset: { shown: p.id }, text: has === null ? T.PICTURE_GONE : T.PREPARING(p.name || T.A_PICTURE) });
  return h('figure', { class: on.has(p.id) ? '' : 'is-out', dataset: { shown: p.id } },
    h('img', { src: has.src, alt: p.name || T.A_PICTURE, title: p.name || null, width: has.width, height: has.height }),
    on.has(p.id) ? null : h('figcaption', { title: T.PICTURE_NOT_SENT.title, text: T.PICTURE_NOT_SENT.text }));
}));
