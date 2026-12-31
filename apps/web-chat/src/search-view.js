// The web searches and the pages of an answer on the screen: each stands where it was asked for; a search with what was searched, its links
// and its price, a page (R-WL6) with its site as a link and its name.
import { h, fmtMicro } from './dom.js';
import * as T from './text.js';
import { siteOf } from './read.js';

const opened = new Set(); // ids of searches whose links are open, as the reader left them
/** A link of a result: foreign text, so it opens like a link of an answer, after the person saw the whole address (app.js pilotOpenUrl). */
function linkTo(url, text) {
  const open = (ev) => { ev.preventDefault(); globalThis.idyl.pilotOpenUrl(url); };
  return h('a', { class: 'md-link', role: 'link', tabindex: '0', title: url, dir: 'auto', onclick: open, onkeydown: (ev) => { if (ev.key === 'Enter') open(ev); }, text });
}
function linkEl({ title, url }) {
  const { host } = new URL(url);
  return h('li', {}, linkTo(url, title || host), h('span', { class: 'wc-search-site', text: host }));
}

/** One search of an answer; while it runs the line below the answer says it, so nothing stands here. */
export function searchEl(s) {
  if (s.state === 'searching') return null;
  if (s.state !== 'done') return h('p', { class: 'wc-search-none muted', dir: 'auto', dataset: { search: s.id }, text: T.noSearchText(s) });
  const cost = Number.isSafeInteger(s.charge) && !s.trial ? h('p', { class: 'wc-charge tnum', text: `Search ${fmtMicro(s.charge)}` }) : null;
  return h('details', { class: 'wc-looks wc-search', dataset: { search: s.id }, open: opened.has(s.id), ontoggle: (ev) => { if (ev.target.open) opened.add(s.id); else opened.delete(s.id); } },
    h('summary', { dir: 'auto', text: T.SEARCHED(s.query) }),
    s.results.length ? h('ul', {}, s.results.map(linkEl)) : h('p', { text: T.SEARCH_EMPTY }), cost);
}
/** The one that runs now, or null. */
export const searching = (m) => m.searches?.find((s) => s.state === 'searching') ?? null;

/** One page of an answer; while it is fetched the line below the answer says it. */
export function readEl(r) {
  if (r.state === 'reading') return null;
  const at = r.to ?? r.url; // where a redirect led is what was read
  if (r.state !== 'done') return h('p', { class: 'wc-read muted', dataset: { read: r.id } }, T.NOT_READ(r.state === 'stopped'), linkTo(r.url, siteOf(r.url)), T.notReadWhy(r));
  return h('p', { class: 'wc-read', dataset: { read: r.id } }, T.READ, linkTo(at, siteOf(at)), r.title ? [' ', h('span', { class: 'wc-read-name', dir: 'auto', text: r.title })] : null);
}
/** The pages that are being fetched now, as they were asked for. */
export const reading = (m) => m.reads?.filter((r) => r.state === 'reading') ?? [];
