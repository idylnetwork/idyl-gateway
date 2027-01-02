// A picture of the conversation, large: a press on it opens it over the page; a press beside it, Escape or the cross puts it back. Nothing is
// loaded for it: it is the picture that the page has already. It goes with its conversation and with the account (keepLarge).
import { h } from './dom.js';
import * as T from './text.js';

let icons = null;
/** The page's own icons (app.js). */
export const viewIcons = (icon) => { icons = icon; };
let large = null; // { id, d }: the one that is open

/**
 * Makes a picture in the page one that opens. picture: () => { src, alt, save } | null while it is not here; save: () => void, or none.
 * → the button that stands right after the <img>: for the keyboard and a screen reader. The mouse and a finger press the picture itself, which so keeps the
 * browser's own menu ("Save image").
 */
export function opens(img, id, picture) {
  const button = h('button', { type: 'button', class: 'wc-pic-open', 'aria-label': T.OPEN_PICTURE, onclick: () => { const p = picture(); if (p?.src) openPicture(id, p); } });
  img.classList.add('wc-pic-opens');
  img.addEventListener('click', () => { // the button that stands there now: an answer is drawn anew while its picture, this <img>, stays
    const now = img.parentElement.querySelector(':scope > .wc-pic-open');
    now?.focus({ preventScroll: true }); // the keyboard is at the picture afterwards
    now?.click();
  });
  return button;
}

/** The arrow in the corner of a picture. */
export const saveButton = (save, disabled = false) => h('button', { type: 'button', class: 'wc-pic-act wc-pic-save', 'aria-label': T.DOWNLOAD, title: T.DOWNLOAD, disabled, onclick: save }, icons('download'));

function openPicture(id, { src, alt = '', save = null }) {
  keepLarge(() => false);
  let pressed = false; // it began beside the picture, too: not a press on it that ends there
  const d = h('dialog', { class: 'wc-big', 'aria-label': alt || T.A_PICTURE, onpointerdown: (e) => { pressed = e.target === d; }, onclick: (e) => { if (pressed && e.target === d) d.close(); } },
    h('img', { src, alt }),
    h('div', { class: 'wc-big-acts' },
      save ? saveButton(save) : null,
      h('button', { type: 'button', class: 'wc-pic-act wc-big-close', autofocus: true, 'aria-label': T.CLOSE_PICTURE, title: T.CLOSE_PICTURE, text: '×', onclick: () => d.close() })));
  large = { id, d };
  d.addEventListener('close', () => { d.remove(); if (large?.d === d) large = null; });
  document.body.append(d);
  d.showModal();
}

/** still: whether the picture with this id is still in the page; else the large one goes at once, with what it shows. */
export function keepLarge(still) {
  if (!large || still(large.id)) return;
  const { d } = large;
  large = null;
  d.close();
  d.remove();
}
