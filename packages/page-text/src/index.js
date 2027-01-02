// R-WL3, R-X9b (2026-12-31). What a model gets of a web page: its title, its text and its links. Works on bytes that somebody else has loaded:
// no request, no script, no Node module, so the gateway, the app and a browser page can all use it. What comes out is foreign text: data, never orders.
import { cutTo, readHtml } from './html.js';

/** Why a page gives nothing, or not all of it. */
export const PROBLEMS = Object.freeze(['sign_in', 'refused', 'missing', 'site_error', 'scripts', 'not_text', 'empty']);

const TEXT_TYPES = /^(?:text\/|application\/(?:json|xml|javascript|ecmascript|x-ndjson|ndjson|yaml|x-yaml|toml|graphql)$)|\+(?:json|xml|yaml)$/;
const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const latin = (bytes, most) => String.fromCharCode(...bytes.subarray(0, most));

/** 'html', 'text' or 'other', from the type the site named and the first bytes. */
export function kindOf(type, bytes) {
  const named = String(type ?? '').split(';')[0].trim().toLowerCase();
  if (HTML_TYPES.has(named)) return 'html';
  if (named && named !== 'application/octet-stream' && named !== 'text/plain') return TEXT_TYPES.test(named) ? 'text' : 'other';
  const start = latin(bytes, 1024);
  if (/^%PDF-|^PK\x03\x04|^\x89PNG|^GIF8|^\xff\xd8\xff/.test(start)) return 'other';
  if (/\x00/.test(start) && !/^(?:\xff\xfe|\xfe\xff)/.test(start)) return 'other';
  return named !== 'text/plain' && /^(?:\xef\xbb\xbf)?\s*<(?:!doctype html|html|head|body)[\s>]/i.test(start) ? 'html' : 'text';
}

/** The page's bytes as text: byte order mark, then what the site says, then what the page says, then UTF-8 if it is that, else windows-1252. */
export function decode(bytes, type) {
  const start = latin(bytes, 1024);
  const label = /^\xef\xbb\xbf/.test(start) ? 'utf-8' : /^\xff\xfe/.test(start) ? 'utf-16le' : /^\xfe\xff/.test(start) ? 'utf-16be'
    : /charset\s*=\s*["']?([\w.:-]+)/i.exec(String(type ?? ''))?.[1] ?? /<meta[^>]{0,200}?charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(start)?.[1] ?? /^<\?xml[^>]{0,100}?encoding\s*=\s*["']([\w.:-]+)/i.exec(start)?.[1];
  if (label) try { return new TextDecoder(label).decode(bytes); } catch { /* a name nobody knows */ }
  try {
    const s = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true }); // stream: a page cut inside a letter is still UTF-8
    if (bytes.at(-1) < 128 || /[^\x00-\x7f]/.test(s)) return s;
  } catch { /* not UTF-8 */ }
  return new TextDecoder('windows-1252').decode(bytes);
}

/** Without what a person cannot see on the page: control characters, signs that turn the direction, invisible letters. */
export const seen = (s) => s.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u00ad\u200b\u2060-\u2069\u202a-\u202e\ufeff\u{e0000}-\u{e007f}]/gu, '');
const tidy = (s) => seen(s).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

/**
 * @param {object} o
 * @param {Uint8Array} o.bytes     the answer's body, already unpacked (gzip, br); cut anywhere is fine
 * @param {string|null} [o.type]   its Content-Type
 * @param {string} o.url           the address it came from, after redirects
 * @param {number} [o.most]        the most characters of text
 * @param {number} [o.mostLinks]     how many links
 * @param {number} [o.mostLinkText]  the most characters of all links together
 * @param {(share: number) => void} [o.alive]  called again and again while a long page is read
 * @returns {{ kind: 'html'|'text'|'other', title: string, description: string, text: string, links: {text: string, url: string}[], moreLinks: boolean, cut: boolean, total: number, needsScripts: boolean, moved: string|null }}
 *   text: what stands in the page's middle first, menus and footers last. total: its characters before the cut. moreLinks: some links were left out. needsScripts: the page
 *   has as good as no text before its scripts run. moved: a page with nothing to read that sends its reader on at once, and where to:
 *   follow it like a redirect, with the same checks of the address.
 */
export function readPage({ bytes, type = null, url, most = 200_000, mostLinks = 200, mostLinkText = Infinity, alive = () => {} }) {
  const kind = kindOf(type, bytes);
  const none = { kind, title: '', description: '', text: '', links: [], moreLinks: false, cut: false, total: 0, needsScripts: false, moved: null };
  if (kind === 'other') return none;
  const raw = decode(bytes, type);
  if (kind === 'text') {
    const text = seen(raw).trim();
    return { ...none, text: cutTo(text, most), cut: text.length > most, total: text.length };
  }
  const p = readHtml(raw, { url, most, mostLinks, mostLinkText, alive });
  const [main, rest, side, without] = [p.main, p.rest, p.side, p.without].map(tidy);
  const read = main.length + rest.length + p.over;
  const needsScripts = p.scripts > 0 && (read < 40 || (read < 400 && /javascript/i.test(without || rest)));
  const text = [main, rest, side, needsScripts ? without : ''].filter(Boolean).join('\n\n');
  return { kind, title: tidy(p.title), description: tidy(p.description), text: cutTo(text, most), links: p.links.map((l) => ({ text: tidy(l.text), url: l.url })), moreLinks: p.moreLinks, cut: text.length + p.over > most, total: text.length + p.over, needsScripts, moved: read < 400 ? p.moved : null };
}

const SIGN_IN = /(?:^|[/.])(?:log-?in|sign-?in|sso|oauth2?|accounts)(?:[/.?]|$)/i;
const placeOf = (url) => { try { const u = new URL(url); return u.hostname + u.pathname; } catch { return ''; } };

/**
 * What the site's answer means for the reader → one of PROBLEMS, or null: the page can be read.
 * @param {{ status: number, header?: (name: string) => string|null|undefined, asked: string, url: string, page?: ReturnType<typeof readPage> }} o
 */
export function problemOf({ status, header = () => null, asked, url, page }) {
  if (header('cf-mitigated') === 'challenge') return 'refused';
  if (status === 401 || status === 407) return 'sign_in';
  if (status === 404 || status === 410) return 'missing';
  if (status === 403 || status === 429 || status === 451 || status === 999) return 'refused';
  if (status === 503 && /^just a moment|robot|captcha/i.test(page?.title ?? '')) return 'refused';
  if (status >= 500) return 'site_error';
  if (status >= 400) return 'refused';
  if (status >= 300) return 'site_error'; // moved, and does not say where to
  if (!page) return null;
  if (page.kind === 'other') return 'not_text';
  if (/^just a moment\.{0,3}$|^attention required! \| cloudflare$|^are you (?:a )?(?:robot|human)|^robot check|^access denied$/i.test(page.title) && page.total < 3000) return 'refused';
  if (SIGN_IN.test(placeOf(url)) && !SIGN_IN.test(placeOf(asked))) return 'sign_in';
  if (page.needsScripts) return 'scripts';
  return page.text ? null : 'empty';
}
