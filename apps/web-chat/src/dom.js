// Small DOM and formatting helpers. DOM nodes only: a string becomes text, never HTML (the page's CSP has Trusted
// Types with no policy).
import { BRAIN_PATHS, SECTIONS, scoreOf, scoreText } from './model-info.js';

const SVG = 'http://www.w3.org/2000/svg';

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false && c !== '') el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

export function mark(size = 26) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 64 64');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG, 'path');
  p.setAttribute('d', 'M42 16.68 A20 20 0 1 1 22 16.68');
  p.setAttribute('fill', 'none');
  p.setAttribute('stroke', 'currentColor');
  p.setAttribute('stroke-width', '5');
  p.setAttribute('stroke-linecap', 'round');
  const c = document.createElementNS(SVG, 'circle');
  c.setAttribute('cx', '32');
  c.setAttribute('cy', '13');
  c.setAttribute('r', '5');
  c.setAttribute('class', 'sun');
  svg.append(p, c);
  return svg;
}

/** Outline icons on a 24 x 24 grid: two sheets, a check mark, a padlock closed over one and open. */
const LOCK = 'M7 11h10a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2z';
const ICONS = { private: [LOCK, 'M8.5 11V7.5a3.5 3.5 0 0 1 7 0V11', 'M9.5 15.5l1.8 1.8 3.3-3.6'], open: [LOCK, 'M8.5 11V7.5a3.5 3.5 0 0 1 6.8-1.2'], copy: ['M10 8h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z', 'M5 16a1 1 0 0 1-1-1V6a2 2 0 0 1 2-2h9a1 1 0 0 1 1 1'], done: ['M5 12.5l4.5 4.5L19 7.5'], save: ['M12 4.5v10', 'M8 11l4 4 4-4', 'M5 15.5V18a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 18v-2.5'], again: ['M19.5 12a7.5 7.5 0 1 1-2.2-5.3L20 9.4', 'M20 4.5v4.9h-4.9'], edit: ['M5 19l.9-4L16.2 4.7a1.6 1.6 0 0 1 2.3 0l.8.8a1.6 1.6 0 0 1 0 2.3L9 18.1z', 'M14.2 6.7l3.1 3.1'], back: ['M14.5 6l-6 6 6 6'], next: ['M9.5 6l6 6-6 6'] };
function outline(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of ICONS[name]) {
    const p = document.createElementNS(SVG, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

/** A click on `b` copies `value`: a check mark in `icon` confirms it for two seconds, or a word says that it did not work. Gives what stands beside the button. */
function copies(b, icon, value) {
  const said = h('span', { class: 'sr', role: 'status' });
  const failed = h('small', { hidden: true, text: 'Select and copy by hand' });
  let timer = null;
  b.addEventListener('click', async () => {
    let ok = true;
    try { await globalThis.navigator.clipboard.writeText(value); } catch { ok = false; }
    clearTimeout(timer);
    icon.replaceChildren(outline(ok ? 'done' : 'copy'));
    b.classList.toggle('is-copied', ok);
    failed.hidden = ok;
    said.textContent = ok ? 'Copied' : failed.textContent;
    timer = setTimeout(() => { icon.replaceChildren(outline('copy')); b.classList.remove('is-copied'); failed.hidden = true; said.textContent = ''; }, 2000);
  });
  return [failed, said];
}

/**
 * A short value that a click copies, with a small icon right after its end; the end of the value and the icon stay
 * together when it wraps. A check mark confirms it for two seconds.
 */
export function copyValue(value) {
  const icon = h('span', { class: 'wc-copy-icon' }, outline('copy'));
  const b = h('button', { type: 'button', class: 'wc-copy', 'aria-label': `Copy ${value}`, title: 'Copy' },
    h('code', {}, value.slice(0, -4), h('span', { class: 'wc-copy-end' }, value.slice(-4), icon)));
  return h('span', { class: 'wc-copyable' }, b, copies(b, icon, value));
}

/** The small icon under an answer: a click copies all of it, as the model wrote it. */
export function copyAnswer(text) {
  const icon = h('span', { class: 'wc-copy-icon' }, outline('copy'));
  const b = h('button', { type: 'button', class: 'wc-copy-answer', title: 'Copy', 'aria-label': 'Copy' }, icon);
  return h('span', { class: 'wc-copyable' }, b, copies(b, icon, text));
}

/** A small button of an icon alone, under a message. */
export const iconButton = (icon, name, onclick, props = {}) => h('button', { type: 'button', class: 'wc-act', title: name, 'aria-label': name, onclick, ...props }, outline(icon));

/** The padlock of a kind of models: closed, or open where the provider itself reads the text. */
export const lockIcon = (section) => h('span', { class: 'wc-lock' }, outline(section));

/** The heading of a part of a model list (model-info.js SECTIONS): the sentence under it is always there, a tap or the mouse says the rest. */
export function partHead(section, heading = {}, simple = false) {
  const s = SECTIONS[section];
  return h('div', { class: `wc-part is-${section}`, dataset: simple ? null : { tip: s.tip } },
    h('div', { class: 'wc-part-title' }, lockIcon(section), h('strong', { text: s.title, ...heading }), simple && section === 'private' ? null : h('span', { class: 'wc-part-tag', text: s.tag })),
    h('p', { text: s.note }));
}

/** The brain and an offering's intelligence score, explained on hover and to screen readers; null without a score. */
export function scoreBadge(o) {
  const n = scoreOf(o);
  if (n === null) return null;
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of BRAIN_PATHS) {
    const p = document.createElementNS(SVG, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  // The number is drawn by the stylesheet, so that the closed model list, which repeats an option's text, shows only the name.
  return h('span', { class: 'wc-score', role: 'img', 'aria-label': scoreText(o), dataset: { n, tip: scoreText(o) } }, svg);
}

/**
 * Explanations for [data-tip]: shown at once under the mouse or after a tap, unlike the browser's own title. One box for
 * the page, in the top layer (above the open model list and the gateway window) where the browser has popovers.
 */
export function installTips() {
  const box = h('div', { class: 'wc-tip', role: 'tooltip', popover: 'manual', hidden: !('popover' in HTMLElement.prototype) });
  let at = null;
  const hide = () => { if (!at) return; at = null; if (box.hidePopover) box.hidePopover(); else box.hidden = true; };
  const show = (el) => {
    if (el === at) return;
    hide();
    at = el;
    box.textContent = el.dataset.tip;
    if (!box.isConnected) document.body.append(box); // the page may have drawn itself anew
    if (box.showPopover) box.showPopover(); else box.hidden = false;
    const r = el.getBoundingClientRect();
    const { innerWidth: w } = globalThis;
    box.style.left = `${Math.max(8, Math.min(r.left + r.width / 2 - box.offsetWidth / 2, w - box.offsetWidth - 8))}px`;
    box.style.top = `${r.top - box.offsetHeight - 8 >= 8 ? r.top - box.offsetHeight - 8 : r.bottom + 8}px`;
  };
  const point = (target) => { const el = target?.closest?.('[data-tip]'); if (el) show(el); else hide(); };
  let mouse = null;
  const over = (ev) => {
    mouse = ev.pointerType === 'mouse' ? ev : null;
    if (!mouse && ev.target.closest?.('option, [role=option]')) hide(); // a finger on a row picks it, and the list goes: no hint stays behind
    else point(ev.target);
  };
  document.addEventListener('pointerover', over);
  document.addEventListener('pointermove', (ev) => { if (ev.pointerType === 'mouse') mouse = ev; }, { passive: true });
  document.addEventListener('pointerdown', over);
  document.documentElement.addEventListener('pointerleave', (ev) => { if (ev.pointerType !== 'mouse') return; mouse = null; hide(); }); // a finger leaves with every tap: its hint stays until the next one
  // Rows move under a mouse that stands still: look again at what is under it.
  document.addEventListener('scroll', () => { hide(); if (mouse) point(document.elementFromPoint(mouse.clientX, mouse.clientY)); }, true);
  document.addEventListener('keydown', hide, true);
  document.addEventListener('change', hide, true); // a list closes under the mouse
}

/**
 * Marks the page with what the person last used, <html data-input="mouse|touch|pen|keys">: the focus ring is for the
 * keyboard, and browsers show it on a list or a text field after a click too (styles/web-chat.css). Typing in a text
 * field, a shortcut or scrolling with the arrows after a click is not moving around with the keyboard.
 */
export function installInputMark() {
  const root = document.documentElement;
  const text = 'textarea, input:not([type=checkbox], [type=radio], [type=button], [type=submit])';
  document.addEventListener('pointerdown', (ev) => { root.dataset.input = ev.pointerType || 'mouse'; }, true);
  document.addEventListener('keydown', (ev) => {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const at = ev.target instanceof Element ? ev.target : root;
    if (ev.key === 'Tab' || (/^(Enter|Escape| )$/.test(ev.key) && !at.matches(text)) || (ev.key.startsWith('Arrow') && at.matches('select, option, [role=menuitem], [role=listbox], [aria-haspopup=listbox], [type=radio]'))) root.dataset.input = 'keys';
  }, true);
}
/** A choice made with the mouse goes on to `el`; not with the keyboard (it would lose its place) or a finger (it would open the phone's keyboard). */
export const focusAfterMouse = (el) => { if (document.documentElement.dataset.input === 'mouse') setTimeout(() => el?.focus({ preventScroll: true })); };

export const $ = (sel) => document.querySelector(sel);

/** Micro-USD as dollars: at least two decimals, up to six. */
export function fmtMicro(micro) {
  if (!Number.isFinite(micro)) return '—';
  const n = Math.round(micro);
  const abs = Math.abs(n);
  let frac = String(abs % 1_000_000).padStart(6, '0').replace(/0+$/, '');
  if (frac.length < 2) frac = frac.padEnd(2, '0');
  return `${n < 0 ? '-' : ''}$${Math.floor(abs / 1_000_000).toLocaleString('en-US')}.${frac}`;
}

/**
 * A balance for the eye: two decimals, rounded down, so that it never shows more than there is. Under a cent "<$0.01", zero "$0.00",
 * below zero "−$1.24". Charges and prices stay exact (fmtMicro): most of them are smaller than a cent.
 */
export function fmtBalance(micro) {
  if (micro === null || micro === undefined || !Number.isFinite(Number(micro))) return '—';
  const n = Math.round(Number(micro));
  if (n > 0 && n < 10_000) return '<$0.01';
  const cents = Math.abs(Math.floor(n / 10_000));
  return `${n < 0 ? '−' : ''}$${Math.floor(cents / 100).toLocaleString('en-US')}.${String(cents % 100).padStart(2, '0')}`;
}

/** What is owed (above zero), as fmtBalance shows that balance, without its minus: rounded away from zero, never less than is owed. */
export const fmtOwed = (micro) => fmtBalance(-micro).slice(1);
