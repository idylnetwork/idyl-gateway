// Files that a model made, on the screen (made.js, R-MF7): the file at its place in the answer, and the icon under an answer that saves it.
import { h, iconButton } from './dom.js';
import * as T from './text.js';

/** The whole row is the button. save(file): makes it anew and gives it to the browser. */
export function fileEl(f, icon, save) {
  return h('div', { class: 'wc-made', dataset: { made: f.id } },
    h('button', { type: 'button', class: 'wc-made-file', 'aria-label': T.DOWNLOAD_FILE(f.name), title: T.DOWNLOAD_FILE(f.name), onclick: () => save(f) }, icon('page'), h('span', { class: 'wc-made-name', dir: 'auto', text: f.name }), h('span', { class: 'wc-made-act' }, icon('download'), T.DOWNLOAD)),
    f.cut ? h('p', { class: 'muted', text: T.FILE_CUT }) : null);
}

/** An icon that opens a small menu. open(button, holder) */
export function menuButton(name, open, cls = '') {
  const holder = h('span', { class: `wc-save${cls}` });
  holder.append(iconButton('save', name, (ev) => open(ev.currentTarget, holder), { 'aria-haspopup': 'menu', 'aria-expanded': 'false' }));
  return holder;
}
