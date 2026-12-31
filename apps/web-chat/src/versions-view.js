// What a person uses to go on from an earlier place of a conversation (versions.js): "Answer again", the pencil, the place among the versions,
// and the editor, which stands in the message itself. DOM nodes only.
import { h, iconButton } from './dom.js';
import * as T from './text.js';

export const againButton = (onclick) => iconButton('again', T.ANSWER_AGAIN, onclick, { dataset: { act: 'again' } });
export const editButton = (onclick) => iconButton('edit', T.EDIT_MESSAGE, onclick, { dataset: { act: 'edit' } });

/** ‹ 1/2 › ways: versionsAt(). turn(id): shows that one. */
export function waysEl({ ids, at }, turn) {
  const to = (act, name, id) => iconButton(act, name, () => turn(id, act), { disabled: !id, dataset: { act } });
  return h('span', { class: 'wc-ways', role: 'group', 'aria-label': T.VERSION(at + 1, ids.length) }, to('back', T.VERSION_BEFORE, ids[at - 1]), h('span', { class: 'tnum', 'aria-hidden': 'true', text: `${at + 1}/${ids.length}` }), to('next', T.VERSION_AFTER, ids[at + 1]));
}

/** The person's message while they change it. editing: { text }, written along, so that a new drawing of the list loses nothing. */
export function editorEl(editing, { send, cancel, typed, alone }) {
  const go = h('button', { type: 'submit', class: 'btn-gold btn-sm', text: 'Send' });
  const box = h('textarea', { rows: 1, 'aria-label': 'Edit your message' });
  const fit = () => {
    go.disabled = !box.value.trim() && !alone;
    box.style.height = 'auto';
    box.style.height = `${box.scrollHeight}px`;
  };
  box.value = editing.text;
  box.addEventListener('input', () => { editing.text = box.value; typed(); fit(); });
  box.addEventListener('keydown', (ev) => {
    if (ev.isComposing) return;
    if (ev.key === 'Escape') { ev.preventDefault(); cancel(); }
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); if (!go.disabled) send(); }
  });
  queueMicrotask(fit); // it is in the page then
  return h('form', { class: 'wc-edit', onsubmit: (ev) => { ev.preventDefault(); send(); } }, box,
    h('div', { class: 'wc-edit-row' }, h('button', { type: 'button', class: 'btn-ghost btn-sm', onclick: cancel, text: 'Cancel' }), go));
}
