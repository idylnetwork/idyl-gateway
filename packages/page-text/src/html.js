// R-WL3, R-X9b (2026-12-31). HTML to title, text and links in one pass from left to right: every character is looked at a fixed number of times,
// whatever a page contains, so a hostile page costs no more than its size. Nothing is run, nothing is loaded.
import { decodeEntities } from './entities.js';

const words = (s) => new Set(s.split(' '));
/** What stands inside is text for the browser, not tags. */
const RAW = words('script style title textarea xmp iframe noembed noframes');
/** Not text a person reads on the page. */
const LEFT_OUT = words('svg math object canvas video audio select template datalist head');
const VOID = words('area base br col embed hr img input link meta param source track wbr');
const BLOCK = words('address article aside blockquote body center dd details dialog dir div dl dt fieldset figcaption figure footer form header hgroup main menu nav ol p pre section summary table tbody tfoot thead tr ul');
const SIDE = words('nav footer aside');
const SIDE_ROLES = words('navigation contentinfo complementary');
/** These end without an end tag of their own: at the next of their kind, or with what they stand in. */
const ENDS_ALONE = new Map([['p', BLOCK], ['li', words('li')], ['dt', words('dt dd')], ['dd', words('dt dd')], ['tr', words('tr tbody')], ['td', words('td th tr')], ['th', words('td th tr')], ['option', words('option')]]);
const HOLDS = words('ul ol menu dl table div section');
const LINKS_TRIED = 5000; // or as many as are wanted
const LINK_TEXT = 200;
const PIECE = 65_536; // of a long text, at once
const ADDRESS_MOST = 2048;
/** The attributes that are looked at; a tag can have millions. */
const ATTRIBUTES = words('alt aria-label content hidden href http-equiv id name open property role shadowrootmode style title type');

const space = (c) => c === 32 || c === 10 || c === 9 || c === 13 || c === 12;

/** Text as it is read: runs of white space are one space, blocks begin on a new line. What comes after `most` characters is only counted. */
function writer(most) {
  const parts = [];
  let size = 0;
  let over = 0;
  let gap = 0; // line breaks to come
  let blank = false; // a space to come
  let begun = false;
  let mark = '';
  const put = (s) => {
    const before = (begun ? (gap ? '\n'.repeat(gap) : blank ? ' ' : '') : '') + mark;
    const all = before.length + s.length;
    if (size > most) over += all;
    else {
      if (before) parts.push(before);
      parts.push(s);
      size += all;
    }
    [gap, blank, begun, mark] = [0, false, true, ''];
  };
  return {
    text(s) {
      const inner = s.replace(/[\s\u00a0]+/g, ' ');
      const t = inner.trim();
      if (!t) blank ||= inner !== '';
      else {
        if (inner[0] === ' ') blank = true;
        put(t);
        blank = inner.at(-1) === ' ';
      }
    },
    kept: (s) => s && put(s), // <pre>
    lines: (n) => { gap = Math.max(gap, n); mark = ''; },
    mark: (s) => { mark = s; },
    apart: () => { blank = true; },
    cell: () => { if (!gap && begun) { if (size > most) over += 2; else { parts.push(' |'); size += 2; } blank = true; } },
    get: () => parts.join(''),
    over: () => over,
  };
}

/** Follows one element to its end: by its own end tag, or where it ends without one. */
function inside(name) {
  const until = ENDS_ALONE.get(name);
  let same = 1;
  let holds = 0;
  return {
    start(tag) {
      if (!until) { if (tag === name) same++; return false; }
      if (!holds && until.has(tag)) return true;
      if (HOLDS.has(tag)) holds++;
      return false;
    },
    end(tag) {
      if (!until) return tag === name && --same === 0;
      if (HOLDS.has(tag)) return holds-- === 0;
      return tag === name && holds === 0;
    },
  };
}

/** The attributes of the tag that begins at `at` (behind its name) → [attributes, place behind '>'] */
function attributes(html, at) {
  const out = {};
  const n = html.length;
  let i = at;
  while (i < n) {
    while (i < n && (space(html.charCodeAt(i)) || html[i] === '/')) i++;
    if (i >= n || html[i] === '>') return [out, i + 1];
    const from = i++;
    while (i < n && !space(html.charCodeAt(i)) && html[i] !== '=' && html[i] !== '>' && html[i] !== '/') i++;
    const name = i - from < 40 ? html.slice(from, i).toLowerCase() : '';
    while (i < n && space(html.charCodeAt(i))) i++;
    let value = '';
    if (html[i] === '=') {
      i++;
      while (i < n && space(html.charCodeAt(i))) i++;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const end = html.indexOf(quote, i + 1);
        if (end < 0) return [out, n]; // the rest of the page belongs to this value
        value = html.slice(i + 1, end);
        i = end + 1;
      } else {
        const start = i;
        while (i < n && !space(html.charCodeAt(i)) && html[i] !== '>') i++;
        value = html.slice(start, i);
      }
    }
    if (ATTRIBUTES.has(name) && !Object.hasOwn(out, name)) out[name] = value;
  }
  return [out, n];
}

/** At most so long, and never the half of a character. */
export function cutTo(s, most) {
  if (s.length <= most) return s;
  const code = s.charCodeAt(most - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? most - 1 : most);
}
const oneLine = (s, most) => cutTo(decodeEntities(s).replace(/[\s\u00a0]+/g, ' ').trim(), most);

/** A page keeps parts it sends later in `<div hidden id="S:1">` and shows them by a script: to a person they are visible. */
const sentLater = (a) => /^S:[0-9a-f]+$/i.test(a.id ?? '');
const hidden = (tag, a) => (a.hidden !== undefined && a.hidden !== 'until-found' && !sentLater(a)) || (tag === 'dialog' && a.open === undefined) ||
  (a.style !== undefined && /(?:^|[;\s])(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(a.style.slice(0, 1000)));

/** `<meta http-equiv="refresh" content="0;url=…">`: where the page sends its reader within ten seconds, or null. */
function onward(content, base) {
  const m = /^\s*(\d{1,2})(?:\.\d*)?\s*[;,]\s*(?:url\s*=\s*)?["']?([^"']+)/i.exec(decodeEntities(content));
  if (!m || Number(m[1]) > 10) return null;
  try {
    const to = new URL(m[2].trim(), base);
    return ['https:', 'http:'].includes(to.protocol) ? to.href : null;
  } catch { return null; }
}

/**
 * @param {string} html
 * @param {{ url: string, most?: number, mostLinks?: number, mostLinkText?: number, alive?: (share: number) => void }} o  url: the page's own address, links
 *   are resolved against it. most: characters wanted, of main, rest, side and without each; over: how many more there are. mostLinkText: characters of all
 *   links together. alive: called again and again on the way through a long page; what it throws ends the reading
 * @returns {{ title: string, description: string, main: string, rest: string, side: string, without: string, over: number, links: {text: string, url: string}[], moreLinks: boolean, scripts: number, moved: string|null }}
 *   moreLinks: some were left out. main: what stands in <main> or <article>; side: menus and footers; without: what the page says to a reader without scripts
 */
export function readHtml(html, { url, most = Infinity, mostLinks = 200, mostLinkText = Infinity, alive = () => {} }) {
  const out = { main: writer(most), rest: writer(most), side: writer(most), without: writer(most) };
  const found = { main: new Map(), rest: new Map(), side: new Map(), without: new Map() };
  const meta = {};
  let refresh = '';
  const n = html.length;
  let base = url;
  let title = null;
  let scripts = 0;
  let tried = 0;
  let linked = 0; // characters of the links
  let moreLinks = false;
  let skip = null; // inside something left out
  let main = null;
  let side = null;
  let without = false; // inside <noscript>
  let pre = 0;
  let lists = 0;
  let link = null;
  const place = () => (without ? 'without' : side ? 'side' : main ? 'main' : 'rest');

  const say = (raw) => {
    if (skip) return;
    for (let from = 0; from < raw.length;) {
      let to = from + PIECE;
      if (to < raw.length) { // not in the middle of &amp;
        const sign = raw.slice(to - 40, to).lastIndexOf('&');
        if (sign >= 0) to += sign - 40;
        alive(i / n);
      }
      piece(raw.slice(from, to));
      from = to;
    }
  };
  const piece = (raw) => {
    const s = decodeEntities(raw);
    if (link && link.text.length < LINK_TEXT) link.text += cutTo(s, LINK_TEXT * 2);
    if (pre) out[place()].kept(s);
    else out[place()].text(s);
  };
  const endLink = () => {
    if (!link) return;
    const { href, where, label } = link;
    const text = (oneLine(link.text, LINK_TEXT) || oneLine(label, LINK_TEXT));
    link = null;
    const list = found[where];
    if (/^\s*(?:#|$|(?!https?:)[a-z][a-z\d+.-]*:)/i.test(href)) return; // a place on this page, or nothing of the web
    if (list.size >= mostLinks || tried >= Math.max(LINKS_TRIED, mostLinks) || linked >= mostLinkText || href.length > ADDRESS_MOST * 2) { moreLinks = true; return; }
    tried++;
    let to = decodeEntities(href).trim();
    if (URL.canParse?.(to, base) === false) return; // an error for each would take ten times as long
    try { to = new URL(to, base); } catch { return; }
    if (!['https:', 'http:'].includes(to.protocol) || to.username || to.password) return;
    if (to.href.length > ADDRESS_MOST) { moreLinks = true; return; }
    if (list.get(to.href)) return;
    linked += text.length + (list.has(to.href) ? 0 : to.href.length);
    list.set(to.href, text);
  };

  let i = 0;
  let word = 0;
  while (i < n) {
    if (i >= word) { alive(i / n); word = i + 1_000_000; }
    const open = html.indexOf('<', i);
    if (open < 0) { say(html.slice(i)); break; }
    const next = html.charCodeAt(open + 1) | 32;
    const closing = html[open + 1] === '/';
    if (html[open + 1] === '!' || html[open + 1] === '?' || (closing && !/[a-z]/i.test(html[open + 2] ?? ''))) {
      say(html.slice(i, open));
      const comment = html.startsWith('<!--', open);
      const end = comment ? (/^-?>/.test(html.slice(open + 4, open + 6)) ? html.indexOf('>', open) : html.indexOf('-->', open + 4)) : html.indexOf('>', open);
      i = end < 0 ? n : end + (comment && html[end] === '-' ? 3 : 1);
      continue;
    }
    if (!closing && !(next >= 97 && next <= 122)) { // a sign, not a tag
      say(html.slice(i, open + 1));
      i = open + 1;
      continue;
    }
    say(html.slice(i, open));
    let at = open + (closing ? 2 : 1);
    const from = at;
    while (at < n && !space(html.charCodeAt(at)) && html[at] !== '>' && html[at] !== '/') at++;
    const tag = at - from < 40 ? html.slice(from, at).toLowerCase() : '';
    const [a, behind] = attributes(html, at);
    i = behind;

    if (closing) {
      if (tag === 'noscript') { without = false; continue; }
      if (skip) { if (skip.end(tag)) skip = null; continue; }
      if (tag === 'a') endLink();
      if ((tag === 'a' || tag === 'button') && html[i] === '<' && !pre) out[place()].apart(); // links and buttons side by side stand apart on the screen
      if (tag === 'pre') { pre = Math.max(0, pre - 1); out[place()].lines(2); }
      if (tag === 'ul' || tag === 'ol' || tag === 'menu') lists = Math.max(0, lists - 1);
      if (/^h[1-6]$/.test(tag) || tag === 'p' || tag === 'table') out[place()].lines(2);
      else if (BLOCK.has(tag) || tag === 'li') out[place()].lines(1);
      if (side?.end(tag)) side = null;
      if (main?.end(tag)) main = null;
      continue;
    }

    if (RAW.has(tag)) {
      const close = new RegExp(`</${tag}(?=[\\s/>])`, 'gi');
      close.lastIndex = i;
      const end = close.exec(html)?.index ?? n;
      if (tag === 'script' && !/json/i.test(a.type ?? '')) scripts++;
      if (tag === 'title' && title === null && (!skip || skip.head)) title = oneLine(cutTo(html.slice(i, end), 4000), 300);
      i = end;
      continue;
    }
    if (tag === 'meta') {
      const name = (a.name ?? a.property ?? '').toLowerCase();
      if (!without && !refresh && /^\s*refresh\s*$/i.test(a['http-equiv'] ?? '')) refresh = (a.content ?? '').slice(0, ADDRESS_MOST * 2);
      if (a.content && ['description', 'og:description', 'og:title'].includes(name)) meta[name] ??= oneLine(cutTo(a.content, 4000), 1000);
      continue;
    }
    if (tag === 'base' && a.href && a.href.length <= ADDRESS_MOST && base === url) { // every link is read against it
      try { base = new URL(decodeEntities(a.href), url).href; } catch { /* the page's own address stays */ }
      continue;
    }
    if (skip?.head && (BLOCK.has(tag) || /^h[1-6]$/.test(tag) || tag === 'a')) skip = null; // no end of <head>: the first thing to read ends it
    if (tag === 'noscript' && (!skip || skip.head)) {
      without = true;
      continue;
    }
    if (skip) { if (!VOID.has(tag) && skip.start(tag)) skip = null; else continue; }
    side?.start(tag);
    main?.start(tag);
    if (tag === 'template' ? a.shadowrootmode === undefined : LEFT_OUT.has(tag) || (!VOID.has(tag) && hidden(tag, a))) {
      if (!(tag === 'svg' && html[behind - 2] === '/')) skip = Object.assign(inside(tag), tag === 'head' ? { head: true } : {});
      continue;
    }
    const role = (a.role ?? '').toLowerCase();
    if (!main && (tag === 'main' || tag === 'article' || role === 'main')) main = inside(tag);
    if (!side && (SIDE.has(tag) || SIDE_ROLES.has(role)) && !VOID.has(tag)) side = inside(tag);
    const w = out[place()];
    if (tag === 'a') {
      endLink();
      if (a.href !== undefined) link = { href: a.href, text: '', label: a['aria-label'] ?? a.title ?? '', where: place() };
    } else if (tag === 'img') {
      if (link && a.alt) link.label ||= cutTo(a.alt, LINK_TEXT * 2);
    } else if (/^h[1-6]$/.test(tag)) {
      w.lines(2);
      w.mark('#'.repeat(Number(tag[1])) + ' ');
    } else if (tag === 'li') {
      w.lines(1);
      w.mark('  '.repeat(Math.min(Math.max(lists - 1, 0), 6)) + '- ');
    } else if (tag === 'td' || tag === 'th') w.cell();
    else if (tag === 'br') w.lines(1);
    else if (tag === 'hr') w.lines(2);
    else if (BLOCK.has(tag)) {
      if (tag === 'ul' || tag === 'ol' || tag === 'menu') lists++;
      w.lines(tag === 'p' || tag === 'pre' || tag === 'table' || tag === 'blockquote' ? 2 : 1);
      if (tag === 'pre') { pre++; if (html[i] === '\n') i++; }
    }
  }
  endLink();

  const links = new Map();
  for (const where of ['main', 'rest', 'side']) for (const [to, text] of found[where]) {
    if (links.get(to)) continue;
    if (links.size < mostLinks) links.set(to, text);
    else moreLinks = true;
  }
  return {
    title: title || meta['og:title'] || '',
    description: meta.description ?? meta['og:description'] ?? '',
    main: out.main.get(), rest: out.rest.get(), side: out.side.get(), without: out.without.get(),
    over: out.main.over() + out.rest.over() + out.side.over(),
    links: [...links].map(([to, text]) => ({ text, url: to })),
    moreLinks,
    scripts,
    moved: onward(refresh, base),
  };
}
