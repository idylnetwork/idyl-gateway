// Small DOM and formatting helpers. DOM nodes only: a string becomes text, never HTML (the page's CSP has Trusted
// Types with no policy).
import { BRAIN_PATHS, scoreOf, scoreText } from './model-info.js';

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
  const over = (ev) => { mouse = ev.pointerType === 'mouse' ? ev : null; point(ev.target); };
  document.addEventListener('pointerover', over);
  document.addEventListener('pointermove', (ev) => { if (ev.pointerType === 'mouse') mouse = ev; }, { passive: true });
  document.addEventListener('pointerdown', over);
  document.documentElement.addEventListener('pointerleave', () => { mouse = null; hide(); });
  // Rows move under a mouse that stands still: look again at what is under it.
  document.addEventListener('scroll', () => { hide(); if (mouse) point(document.elementFromPoint(mouse.clientX, mouse.clientY)); }, true);
  document.addEventListener('keydown', hide, true);
}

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
