// The model list of the message box (R-FC1): a button, and over the box a panel with Simple and Pro at its top and the models under
// them. No browser lets a switch stand in a select's own menu, so the list is the page's, with the roles and keys of Desktop's
// (apps/desktop/src/renderer/pilot/picker.js): arrows, Home, End and first letters move, Enter or Space picks, Escape or Tab closes,
// Shift+Tab goes up to the switch. To its owner the button is like a select: `value`, and a `change` event after a pick.
// Layout and keys only: which rows there are and what a pick or the other view does is app.js.
import { h } from './dom.js';

const VIEWS = { simple: ['Simple', 'Choose between Everyday and Best.'], pro: ['Pro', 'See all models, scores and token prices.'] };

/** @param {{ onTouch: () => void, onChange: (ev: Event) => void, onView: (view: string) => void }} o */
export function modelList({ onTouch, onChange, onView }) {
  const name = h('span', { id: 'model-name' });
  const tags = h('span', { class: 'wc-model-tags' });
  const button = h('button', { id: 'model', type: 'button', value: '', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-controls': 'model-list', onchange: onChange }, name, tags);
  const switches = Object.entries(VIEWS).map(([view, [text, what]]) => {
    const title = `${what} Switching views keeps your model and price.`;
    return h('button', { type: 'button', id: `view-${view}`, title, 'aria-description': title, onclick: () => { onView(view); if (!panel.contains(document.activeElement)) list.focus({ preventScroll: true }); }, text }); // Safari gives a clicked button no focus
  });
  const views = h('div', { id: 'model-view', class: 'wc-model-view', role: 'group', 'aria-label': 'Model list', hidden: true }, switches);
  const now = h('p', { id: 'model-now', class: 'wc-model-now', hidden: true });
  const list = h('div', { id: 'model-list', class: 'wc-model-list', role: 'listbox', tabindex: '-1', 'aria-label': 'Model' });
  const panel = h('div', { id: 'model-panel', class: 'wc-model-panel', hidden: true }, views, now, list);
  const isOpen = () => !panel.hidden;
  const options = () => [...list.querySelectorAll('[role=option]')];

  let active = null; // the row the keys are on
  function mark(row, scroll = true) {
    active?.classList.remove('is-active');
    active = row ?? null;
    if (!active) return list.removeAttribute('aria-activedescendant');
    active.classList.add('is-active');
    list.setAttribute('aria-activedescendant', active.id);
    if (!scroll) return undefined;
    // The first of a group brings what stands over it into view too.
    const over = active.parentNode.querySelector('[role=option]') === active ? [active.parentNode.previousElementSibling?.matches('.wc-part') && active.parentNode.previousElementSibling, active.parentNode.firstChild] : [];
    for (const el of [...over, active]) if (el) el.scrollIntoView({ block: 'nearest' });
    return undefined;
  }

  /** Over the message box, its right edge at the button's; where a low window has no room there, over the box itself. */
  function place() {
    const box = button.closest('form').getBoundingClientRect();
    const inside = panel.offsetParent.getBoundingClientRect();
    const main = button.closest('main');
    const top = (main && getComputedStyle(main).overflowY !== 'visible' ? Math.max(0, main.getBoundingClientRect().top) : 0) + 8; // a low phone window scrolls there and cuts
    const over = box.top - 8 - top >= 240;
    const bottom = over ? box.top - 8 : Math.min(box.bottom, globalThis.innerHeight) - 8;
    panel.style.maxHeight = `${Math.round(Math.max(160, Math.min(660, bottom - top)))}px`;
    panel.style.bottom = `${Math.round(inside.bottom - bottom)}px`;
    const right = Math.max(box.left + panel.offsetWidth, Math.min(box.right, button.getBoundingClientRect().right));
    panel.style.right = `${Math.round(inside.right - right)}px`;
  }

  function open(at) {
    if (isOpen() || button.disabled) return;
    panel.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    place();
    const rows = options();
    mark(at === 'last' ? rows.at(-1) : rows.find((r) => r.value === button.value) ?? rows[0]);
    list.focus({ preventScroll: true });
    document.addEventListener('pointerdown', outside, true);
    globalThis.addEventListener('resize', place);
  }
  function close(refocus = true) {
    if (!isOpen()) return;
    panel.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    mark(null);
    typed = '';
    document.removeEventListener('pointerdown', outside, true);
    globalThis.removeEventListener('resize', place);
    if (refocus) button.focus({ preventScroll: true });
  }
  const outside = (ev) => { if (!panel.contains(ev.target) && !button.contains(ev.target)) close(false); };
  function pick(row) {
    if (!row || row.disabled) return;
    close();
    if (row.value === button.value) return;
    button.value = row.value;
    button.dispatchEvent(new Event('change', { bubbles: true }));
  }

  button.addEventListener('pointerdown', () => onTouch());
  button.addEventListener('click', () => (isOpen() ? close() : (onTouch(), open())));
  button.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    ev.preventDefault();
    onTouch();
    open(ev.key === 'ArrowUp' ? 'last' : undefined);
  });
  panel.addEventListener('mousedown', (ev) => { if (!views.contains(ev.target.closest('button'))) ev.preventDefault(); }); // the focus stays where the keys work, also after a click beside the switch
  list.addEventListener('click', (ev) => pick(ev.target.closest('[role=option]')));

  /** Two columns in Simple: up and down stay in the column. */
  const next = (rows, i, key) => {
    const pairs = rows.length > 1 && rows[0].offsetTop === rows[1].offsetTop;
    const step = { ArrowDown: pairs ? 2 : 1, ArrowUp: pairs ? -2 : -1, ArrowRight: pairs ? 1 : 0, ArrowLeft: pairs ? -1 : 0 }[key];
    return (i + step + rows.length) % rows.length;
  };
  let typed = '';
  let typedAt = 0;
  const typing = (ev) => Boolean(typed) && ev.timeStamp - typedAt < 700; // a space then belongs to the name, else it picks
  list.addEventListener('keydown', (ev) => {
    const rows = options();
    const i = Math.max(0, rows.indexOf(active));
    if (ev.key.startsWith('Arrow')) mark(rows[next(rows, i, ev.key)]);
    else if (ev.key === 'Home') mark(rows[0]);
    else if (ev.key === 'End') mark(rows.at(-1));
    else if (ev.key === 'Enter' || (ev.key === ' ' && !typing(ev))) pick(active);
    else if (ev.key === 'Tab') {
      if (!ev.shiftKey || views.hidden) return close(false); // on to what follows
      switches.at(-1).focus();
    } else if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      typed = typing(ev) ? typed + ev.key.toLowerCase() : ev.key.toLowerCase();
      typedAt = ev.timeStamp;
      const from = typed.length > 1 ? i : i + 1;
      const hit = [...rows.slice(from), ...rows.slice(0, from)].find((r) => r.textContent.trim().toLowerCase().startsWith(typed));
      if (hit) mark(hit);
    } else return undefined;
    if (ev.key.length > 1) typed = '';
    ev.preventDefault();
    return undefined;
  });
  views.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowDown' && !(ev.key === 'Tab' && !ev.shiftKey && ev.target === switches.at(-1))) return;
    ev.preventDefault();
    list.focus();
  });
  panel.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    ev.stopPropagation(); // the list closes, nothing around it
    close();
  });
  panel.addEventListener('focusout', (ev) => { if (ev.relatedTarget && !panel.contains(ev.relatedTarget) && ev.relatedTarget !== button) close(false); });

  return {
    button, panel, open, close,
    /**
     * What the list shows now. An open one stays open, with its place and the row the keys are on; rows that are the same are not touched.
     * @param {{ value: string, text: string, label: string, view: string|null, now?: string|null, tags?: Node[], rows: Node[] }} o view: null, the list has only one
     */
    show(o) {
      button.value = o.value;
      button.disabled = !o.rows.length;
      button.title = o.text;
      button.setAttribute('aria-label', o.label);
      name.textContent = o.text;
      tags.replaceChildren(...(o.tags ?? []));
      views.hidden = !o.view;
      switches.forEach((b) => b.setAttribute('aria-pressed', String(b.id === `view-${o.view}`)));
      now.hidden = !o.now;
      now.textContent = o.now ?? '';
      const other = panel.classList.contains('is-simple') !== (o.view === 'simple');
      panel.classList.toggle('is-simple', o.view === 'simple');
      const fresh = h('div', {}, o.rows);
      fresh.querySelectorAll('[role=option]').forEach((r, i) => { r.id = `model-o${i}`; });
      const at = active?.value;
      const { scrollTop } = list;
      active?.classList.remove('is-active'); // a mark of ours, not a difference
      const same = fresh.childNodes.length === list.childNodes.length && [...fresh.childNodes].every((n, i) => n.isEqualNode(list.childNodes[i]));
      if (!same) list.replaceChildren(...fresh.childNodes);
      if (!isOpen()) return;
      place();
      const row = options().find((r) => r.value === (other ? o.value : at)) ?? options()[0];
      mark(row, other);
      if (!other) list.scrollTop = scrollTop;
    },
  };
}
