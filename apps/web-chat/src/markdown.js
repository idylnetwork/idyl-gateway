// Markdown in model answers (plain answers and task answers). A small parser of our own, no dependency.
//
// Safety, by construction:
//   - DOM nodes only, made with createElement and createTextNode. Model text never goes through innerHTML, so raw HTML
//     in an answer shows as the literal text it is.
//   - No images: `![alt](url)` becomes a link (or plain text), and nothing is loaded from the network.
//   - Links carry no href, so the window can never navigate. Only http, https and mailto become links. A click asks
//     main (idyl:pilot-open-url), which checks the scheme again, asks the user with the full URL, then opens it in the
//     system browser. Any other scheme (javascript:, data:, file:, …) stays plain text.
//   - What is stored and hashed is never touched: this only reads the text it is given (the Evidence answer hash and
//     the re-check cover the stored text, not this view of it).
// Formulas between $…$, $$…$$, \(…\) and \[…\] become MathML (math.js); a price such as "$5 and $10" does not (looksLikeMath).
// Code whose language is named gets colours (code-colors.js); its text stays the same, letter for letter.
// Cost: one pass over the lines for blocks, one forward scan per inline run with cached "next delimiter" lookups, and a
// fixed nesting limit, so any input, however hostile, renders in linear time (no regular expression backtracks over
// more than one line).

import { colors } from './code-colors.js';
import { mathDom, toMath } from './math.js';

const MAX_DEPTH = 6; // nested lists and quotes beyond this are shown as text
const MAX_COLS = 32;
const MAX_FORMULA = 5000; // a longer one stands as it was written: browsers take quadratic time for the children of one math element
const SAFE_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

// Characters that can make a URL read differently from what it is: controls, the soft hyphen, bidi marks and
// overrides, zero-width and invisible characters, the BOM. main refuses the same (ipc.js idyl:pilot-open-url).
const HIDDEN = /[\u0000-\u001f\u007f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

/** Spaces, tabs and line breaks off both ends; nothing else. */
function asciiTrim(v) {
  let a = 0;
  let b = v.length;
  while (a < b && ' \t\n\r'.includes(v[a])) a++;
  while (b > a && ' \t\n\r'.includes(v[b - 1])) b--;
  return v.slice(a, b);
}

/** The URL, normalised (u.href: a non-ASCII host in punycode), if it is safe to offer as a link (http, https,
 * mailto; no user name or password; nothing hidden), else null. */
export function safeUrl(raw) {
  const s = asciiTrim(String(raw || '')); // String.trim would drop a BOM or other hidden character: those are refused

  if (!s || s.length > 2048 || HIDDEN.test(s)) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (!SAFE_SCHEMES.has(u.protocol) || u.username || u.password) return null;
  if (u.protocol !== 'mailto:' && (!u.hostname || !s.slice(u.protocol.length, u.protocol.length + 2).startsWith('//'))) return null;
  return u.href;
}

// ---------------------------------------------------------------------------------------------------------------
// Formulas

const words = (t) => t.match(/(?<![\p{L}_\\])\p{L}{3,}/gu)?.length ?? 0;
/** Whether what stands between two signs is a formula: it has a sign of one and is no sentence, or it has no word in it. */
export function looksLikeMath(v) {
  const t = v.trim();
  if (t.length < 2) return /[^\s,.;:!?'"]/.test(t);
  if (!/[\p{L}\p{N}\\]/u.test(t)) return false;
  if (/\\[A-Za-z]|[_^]\{/.test(t)) return true;
  if (/[\\^_=<>+]/.test(t)) return words(t) < (/^\d/.test(t) ? 1 : 2); // "20+ and 30" is none
  return !/\p{L}{2}/u.test(t) || /^[A-Za-z]{2,3}$/.test(t);
}
/** The same for \[…\], which is also how a plain bracket is written: "\[1\]" and "\[x\] done" are none. */
const looksLikeMathInBrackets = (v) => /[-\\^_=<>+*/(|]/.test(v) && !/^[\d\s,;–-]+$/.test(v) && looksLikeMath(v);
/**
 * The same for one $ on each side, which is a price more often than not: "$20+", "$5," and "$a=" end nowhere. With a space inside at both
 * ends, as some models write it, it must say more: "$ x $", "$ y = 2 $", "$ \\alpha $", not "5 $ or 6 $".
 */
function looksLikeMathInDollars(v) {
  if (/[\n`]/.test(v)) return false;
  if (/^\s/.test(v) || /\s$/.test(v)) return /^\s.*\S\s$/.test(v) && looksLikeMath(v) && /\\[A-Za-z]|[_^]|^\s+[A-Za-z]\s+$|^\s+[A-Za-z]\S*\s*[=<>]/.test(v);
  return !(v.length > 1 && /(?:^|[^\\])[-+*/=<>([{]$|^[\d.,]*[.,]$/.test(v)) && looksLikeMath(v);
}
/** What follows the $ that closes: "$n$th" and "$k$s" are formulas, "$HOME:$PATH" and "$5-$10" are none. */
const closesBefore = (rest) => !/^[A-Za-z0-9$]/.test(rest) || /^(?:th|st|nd|rd|s)(?![A-Za-z0-9])/.test(rest);

const DISPLAY = [['$$', '$$'], ['\\[', '\\]']];
/** The formulas that stand on lines of their own: (i) → { v, next } or null. Where a sign closes is looked up once for all lines before it. */
function mathBlocks(lines) {
  const found = new Map(); // closing sign → { from, at: the line with it, -1: none before the next empty line, to: the last line looked at }
  const closing = (d, from) => {
    const c = found.get(d);
    if (c && c.from <= from && from <= c.to) return c.at;
    let k = from;
    while (k < lines.length && !blank(lines[k]) && !lines[k].includes(d)) k++;
    const at = k < lines.length && !blank(lines[k]) ? k : -1;
    found.set(d, { from, at, to: k });
    return at;
  };
  return (i) => {
    const line = lines[i].trimStart();
    const signs = DISPLAY.find(([open]) => line.startsWith(open));
    if (!signs) return null;
    const [open, close] = signs;
    const first = line.slice(open.length);
    const here = first.indexOf(close);
    const at = here === -1 ? closing(close, i + 1) : i;
    if (at === -1) return null;
    if (open !== close && here === -1) { // the innermost pair: no line is read twice
      const again = closing(open, i + 1);
      if (again !== -1 && again <= at) return null;
    }
    const last = here === -1 ? lines[at] : first;
    const end = last.indexOf(close);
    const after = last.slice(end + close.length).trim();
    if (!/^[.,;:]?$/.test(after)) return null; // the sentence goes on: a formula in a line
    const v = [...(here === -1 ? [first, ...lines.slice(i + 1, at)] : []), last.slice(0, end)].join('\n');
    return (open === '$$' ? looksLikeMath : looksLikeMathInBrackets)(v) ? { v, raw: lines.slice(i, at + 1).join('\n').trim(), after, next: at + 1 } : null;
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Blocks

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+#.-]{0,32})/;
/** An opening code fence, or null. A backtick fence's info string has no backtick (CommonMark): "```x``` y" is text. */
function fence(l) {
  const m = FENCE_RE.exec(l);
  if (!m) return null;
  if (m[1][0] === '`' && l.slice(l.indexOf(m[1]) + m[1].length).includes('`')) return null;
  return m;
}
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/;
/** A table's delimiter row (`| :-- | --: |`): a loop over its cells, not a pattern that can backtrack. */
/** The line above a table that asks for a chart of it (chart.js). */
const CHART = /^ {0,3}[*`]{0,2}\[chart: ?(bar|line|pie)\][*`]{0,2}\s*$/i;

function isTableSep(l) {
  if (l === undefined || !l.includes('-')) return false;
  let t = l.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  return t.split('|').every((c) => /^:?-+:?$/.test(c.trim()));
}
const blank = (l) => /^\s*$/.test(l);
/** A thematic break: three or more of one of - * _, spaces allowed, nothing else (a loop, not a backtracking pattern). */
function isHr(l) {
  const t = l.trim();
  if (l.length - l.trimStart().length > 3 || !t || !'-*_'.includes(t[0])) return false;
  let count = 0;
  for (const c of t) {
    if (c === t[0]) count++;
    else if (c !== ' ' && c !== '\t') return false;
  }
  return count >= 3;
}
/** A heading's text without its closing #s. */
function headingText(v) {
  let t = (v || '').trimEnd();
  let k = t.length;
  while (k > 0 && t[k - 1] === '#') k--;
  if (k === 0 || t[k - 1] === ' ' || t[k - 1] === '\t') t = t.slice(0, k);
  return t.trim();
}

/** Markdown text to a list of blocks (plain objects; no DOM). */
export function parse(text, depth = 0) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  return blocks(lines, depth);
}

function blocks(lines, depth) {
  const out = [];
  let i = 0;
  const n = lines.length;
  const mathAt = mathBlocks(lines);
  let chart = null; // of the table that comes next
  const startsBlock = (l, next, k) => CHART.test(l) || fence(l) || HEADING.test(l) || isHr(l) || QUOTE.test(l) || ITEM.test(l) || (l.includes('|') && isTableSep(next)) || mathAt(k);
  while (i < n) {
    const line = lines[i];
    if (blank(line)) {
      i++;
      continue;
    }
    let m = CHART.exec(line);
    if (m) {
      let k = i + 1;
      while (k < n && blank(lines[k])) k++;
      // The table is there, or is still being written: the line itself is not shown.
      if (k >= n || (lines[k].includes('|') && (k + 2 >= n || isTableSep(lines[k + 1])))) {
        chart = m[1].toLowerCase();
        i = k;
        continue;
      }
    }
    m = fence(line);
    if (m) {
      const mark = m[1];
      const body = [];
      i++;
      let closed = false;
      while (i < n) {
        const l = lines[i];
        const t = l.trimStart();
        if (l.length - t.length <= 3 && t.startsWith(mark) && t.slice(t.search(/[^`~]|$/)).trim() === '' && t[0] === mark[0]) {
          closed = true;
          i++;
          break;
        }
        body.push(l);
        i++;
      }
      out.push({ type: 'code', lang: m[2] || '', text: body.join('\n'), closed });
      continue;
    }
    m = mathAt(i);
    if (m) {
      out.push({ type: 'math', v: m.v, after: m.after, raw: m.raw });
      i = m.next;
      continue;
    }
    if (isHr(line)) {
      out.push({ type: 'hr' });
      i++;
      continue;
    }
    m = HEADING.exec(line);
    if (m) {
      out.push({ type: 'heading', level: m[1].length, text: headingText(m[2]) });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const inner = [];
      while (i < n && !blank(lines[i]) && (QUOTE.test(lines[i]) || inner.length)) {
        const q = QUOTE.exec(lines[i]);
        if (!q && startsBlock(lines[i], lines[i + 1], i)) break;
        inner.push(q ? q[1] : lines[i]);
        i++;
      }
      out.push(depth < MAX_DEPTH ? { type: 'quote', children: blocks(inner, depth + 1) } : { type: 'para', text: inner.join('\n') });
      if (i < n - 1) whole(out);
      continue;
    }
    if (ITEM.test(line)) {
      const r = list(lines, i, depth);
      out.push(r.block);
      i = r.next;
      if (i < n - 1 || (i < n && blank(lines[i - 1]))) whole(out); // an empty line ends a table too
      continue;
    }
    if (line.includes('|') && isTableSep(lines[i + 1])) {
      const head = cells(line);
      const align = cells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : ''));
      const cols = Math.min(head.length, MAX_COLS);
      i += 2;
      const rows = [];
      while (i < n && !blank(lines[i]) && lines[i].includes('|')) {
        rows.push(cells(lines[i]).slice(0, cols));
        i++;
      }
      out.push({ type: 'table', head: head.slice(0, cols), align: align.slice(0, cols), rows, ...(chart ? { chart, ...(i >= n - 1 ? { last: true } : {}) } : {}) });
      chart = null;
      continue;
    }
    const para = [line];
    i++;
    while (i < n && !blank(lines[i]) && !startsBlock(lines[i], lines[i + 1], i)) para.push(lines[i++]);
    out.push({ type: 'para', text: para.join('\n') });
  }
  return out;
}

/** A table row's cells: split on unescaped pipes, outer pipes dropped. */
function cells(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const out = [];
  let cur = '';
  for (let k = 0; k < s.length; k++) {
    if (s[k] === '\\' && s[k + 1] === '|') {
      cur += '|';
      k++;
    } else if (s[k] === '|') {
      out.push(cur.trim());
      cur = '';
    } else cur += s[k];
  }
  out.push(cur.trim());
  return out;
}

/** A list from line i: its items at one indent, each item's own lines parsed again (nested lists). */
function list(lines, i, depth) {
  const first = ITEM.exec(lines[i]);
  const indent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const start = ordered ? Number.parseInt(first[2], 10) : null;
  const items = [];
  let cur = null;
  const n = lines.length;
  while (i < n) {
    const l = lines[i];
    const m = ITEM.exec(l);
    if (m && m[1].length === indent && /\d/.test(m[2]) === ordered) {
      if (cur && blank(lines[i - 1])) cur.ended = true; // an empty line behind it: a table in it is whole
      cur = { lines: [m[3] || ''], pad: m[1].length + m[2].length + 1 };
      items.push(cur);
      i++;
      continue;
    }
    if (blank(l)) {
      // A blank line continues the list only if the next line is indented under it or is a next item.
      const next = lines[i + 1];
      const nm = next !== undefined ? ITEM.exec(next) : null;
      if (next !== undefined && (nm ? nm[1].length >= indent : next.length - next.trimStart().length > indent)) {
        cur.lines.push('');
        i++;
        continue;
      }
      break;
    }
    const lead = l.length - l.trimStart().length;
    if (lead > indent) {
      cur.lines.push(l.slice(Math.min(lead, cur.pad)));
      i++;
      continue;
    }
    if (m && m[1].length < indent) break;
    if (m || fence(l) || HEADING.test(l) || isHr(l) || QUOTE.test(l)) break;
    cur.lines.push(l.trimStart()); // a lazy continuation of the item's text
    i++;
  }
  const block = {
    type: 'list',
    ordered,
    start,
    items: items.map((it) => {
      const inner = depth < MAX_DEPTH ? blocks(it.lines, depth + 1) : [{ type: 'para', text: it.lines.join('\n') }];
      if (it.ended) whole(inner);
      return inner;
    }),
  };
  return { block, next: i };
}

// ---------------------------------------------------------------------------------------------------------------
// Inline

/**
 * Inline text to nodes: { t: 'text'|'code'|'math'|'strong'|'em'|'del'|'link'|'br', … }. One forward scan; each delimiter's
 * "next occurrence" is cached, so a run of unclosed openers costs one lookup in total, not one each.
 */
export function inline(text, depth = 0, noLinks = false) {
  const s = String(text ?? '');
  const out = [];
  let buf = '';
  const flush = () => {
    if (buf) out.push({ t: 'text', v: buf });
    buf = '';
  };
  const cache = new Map(); // delimiter → { from, at }
  const next = (d, from) => {
    const c = cache.get(d);
    if (c && c.from <= from && (c.at === -1 || c.at >= from)) return c.at;
    const at = s.indexOf(d, from);
    cache.set(d, { from, at });
    return at;
  };
  let parens = null; // '(' index → its ')' index, one pass with a stack (a line break clears it)
  const closeParen = (at) => {
    if (!parens) {
      parens = new Map();
      const st = [];
      for (let k = 0; k < s.length; k++) {
        if (s[k] === '(') st.push(k);
        else if (s[k] === ')' && st.length) parens.set(st.pop(), k);
        else if (s[k] === '\n') st.length = 0;
      }
    }
    return parens.get(at) ?? -1;
  };
  const nest = (v, plain = noLinks) => (depth < MAX_DEPTH ? inline(v, depth + 1, plain) : [{ t: 'text', v }]);
  const word = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
  let dollars = null; // where a $ stands that no backslash takes its meaning from, one pass
  let passed = 0;
  const nextDollar = (from) => {
    if (!dollars) {
      dollars = [];
      for (let k = 0; k < s.length; k++) if (s[k] === '\\') k++; else if (s[k] === '$') dollars.push(k);
    }
    while (dollars[passed] < from) passed++;
    return dollars[passed] ?? -1;
  };
  /** A formula from i on, between these signs. */
  const math = (open, close, ok) => {
    const from = i + open.length;
    const at = close === '$' ? nextDollar(from) : next(close, from);
    if (at === -1) return false;
    if (open !== close) { // the innermost pair: no text is read twice
      const again = next(open, from);
      if (again !== -1 && again < at) return false;
    }
    const v = s.slice(from, at);
    if (!ok(v, at + close.length)) return false;
    flush();
    i = at + close.length;
    out.push({ t: 'math', v, raw: open + v + close, display: close === '$$' || close === '\\]' });
    return true;
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '(' && math('\\(', '\\)', looksLikeMath)) continue;
    if (c === '\\' && s[i + 1] === '[' && math('\\[', '\\]', looksLikeMathInBrackets)) continue;
    if (c === '$' && s[i + 1] === '$') {
      let k = i;
      while (s[k] === '$') k++;
      if (k === i + 2 && math('$$', '$$', (v, end) => s[end] !== '$' && looksLikeMath(v))) continue;
      buf += s.slice(i, k); // "$$$": how dear a place is
      i = k;
      continue;
    }
    if (c === '$' && !/[A-Za-z0-9]/.test(s[i - 1] ?? '') && math('$', '$', (v, end) => closesBefore(s.slice(end, end + 4)) && looksLikeMathInDollars(v))) continue;
    if (c === '\\' && i + 1 < s.length && /[!-/:-@[-`{-~]/.test(s[i + 1])) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    if (c === '\n') {
      flush();
      out.push({ t: 'br' });
      i++;
      continue;
    }
    if (c === '`') {
      let k = i;
      while (s[k] === '`') k++;
      const tick = s.slice(i, k);
      const at = next(tick, k);
      if (at === -1) {
        buf += tick;
        i = k;
        continue;
      }
      flush();
      let v = s.slice(k, at).replace(/\n/g, ' ');
      if (v.length > 2 && v.startsWith(' ') && v.endsWith(' ')) v = v.slice(1, -1);
      out.push({ t: 'code', v });
      i = at + tick.length;
      continue;
    }
    const pair = (d, t) => {
      if (!s.startsWith(d, i) || /\s/.test(s[i + d.length] ?? ' ')) return false;
      if (d[0] === '_' && word(s[i - 1])) return false;
      const at = next(d, i + d.length);
      if (at === -1 || at === i + d.length || /\s/.test(s[at - 1])) return false;
      if (d[0] === '_' && word(s[at + d.length])) return false;
      flush();
      out.push({ t, c: nest(s.slice(i + d.length, at)) });
      i = at + d.length;
      return true;
    };
    if ((c === '*' || c === '_') && s.startsWith(c + c + c, i) && !/\s/.test(s[i + 3] ?? ' ')) {
      // ***both***: bold and italic at once
      const at = next(c + c + c, i + 3);
      if (at > i + 3 && !/\s/.test(s[at - 1])) {
        flush();
        out.push({ t: 'strong', c: [{ t: 'em', c: nest(s.slice(i + 3, at)) }] });
        i = at + 3;
        continue;
      }
    }
    if ((c === '*' || c === '_' || c === '~') && (pair(c + c, c === '~' ? 'del' : 'strong') || (c !== '~' && pair(c, 'em')))) continue;
    if (!noLinks && (c === '[' || (c === '!' && s[i + 1] === '['))) {
      const o = c === '!' ? i + 1 : i;
      const close = next(']', o + 1);
      if (close !== -1 && s[close + 1] === '(') {
        // The closing parenthesis, nested pairs allowed (`javascript:alert(1)`): matched once for the whole text.
        const end = closeParen(close + 1);
        if (end !== -1) {
          let url = asciiTrim(s.slice(close + 2, end));
          const sp = url.search(/[ \t\n\r]/); // ASCII spaces only: \s would also cut at a hidden character
          if (sp !== -1) url = url.slice(0, sp); // a title after the URL is dropped
          if (url.startsWith('<') && url.endsWith('>')) url = url.slice(1, -1);
          const label = s.slice(o + 1, close);
          const safe = safeUrl(url);
          flush();
          if (safe) out.push({ t: 'link', url: safe, c: nest(label || url, true) }); // a label holds no link of its own
          else out.push(...nest(label || url)); // unsafe scheme or no URL: the words only, never a link
          i = end + 1;
          continue;
        }
      }
    }
    if (!noLinks && c === '<') {
      const end = next('>', i + 1);
      const inner = end === -1 ? '' : s.slice(i + 1, end);
      const safe = /^[a-z][a-z0-9+.-]*:[^\s<>]*$/i.test(inner) ? safeUrl(inner) : null;
      if (safe) {
        flush();
        out.push({ t: 'link', url: safe, c: [{ t: 'text', v: inner }] });
        i = end + 1;
        continue;
      }
    }
    if (!noLinks && (c === 'h' || c === 'H') && !word(s[i - 1]) && /^https?:\/\//i.test(s.slice(i, i + 8))) {
      let k = i;
      // Ends at ASCII whitespace or <>"`; another hidden character stays in, so the URL is refused.
      while (k < s.length && !(/[\s<>"`]/.test(s[k]) && (/[ \t\n\r\f\v]/.test(s[k]) || !HIDDEN.test(s[k])))) k++;
      const run = k;
      // Trailing punctuation is not part of the URL; a ")" only when the URL has more ")" than "(" (wiki/A_(b) keeps it).
      let opens = 0;
      let closes = 0;
      for (let q = i; q < k; q++) {
        if (s[q] === '(') opens++;
        else if (s[q] === ')') closes++;
      }
      while (k > i && /[.,;:!?)\]'*_~]/.test(s[k - 1])) {
        if (s[k - 1] === ')') {
          if (closes <= opens) break;
          closes--;
        }
        k--;
      }
      const safe = safeUrl(s.slice(i, k));
      if (safe) {
        flush();
        out.push({ t: 'link', url: safe, c: [{ t: 'text', v: s.slice(i, k) }] });
        i = k;
        continue;
      }
      buf += s.slice(i, run); // not a link: the whole run is text, never scanned again
      i = run;
      continue;
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// DOM

const defaultOpts = () => {
  const api = globalThis.idyl;
  return {
    openUrl: (url) => api?.pilotOpenUrl?.(url),
    copy: (text) => api?.copy?.(text),
    tableCorner: (b) => api?.tableCorner?.(b), // what stands at the corner of a table, if anything does
    chart: (doc, b) => api?.chart?.(doc, b), // a drawing of a table that has `chart`; null: it makes none
  };
};

/** A formula drawn, or, where math.js does not know a command in it, as the model wrote it. */
function formula(doc, { v, raw, after = '', display = false }) {
  const nodes = v.length > MAX_FORMULA ? null : toMath(v + after);
  if (!nodes) return [doc.createTextNode(raw)];
  const els = mathDom(doc, nodes, { display });
  if (!display) return els;
  const box = doc.createElement('span'); // wider than the page: it scrolls, not the page
  box.className = 'md-math';
  box.append(...els);
  return [box];
}

function inlineDom(doc, nodes, opts, parent) {
  let cut = 0; // of the text after a formula: the comma that already stands with it
  for (const [k, nd] of nodes.entries()) {
    if (nd.t === 'text') parent.append(doc.createTextNode(nd.v.slice(cut)));
    else if (nd.t === 'br') parent.append(doc.createElement('br'));
    else if (nd.t === 'math') {
      const els = formula(doc, nd);
      const sign = !nd.display && nodes[k + 1]?.t === 'text' ? /^[.,;:!?)\]]{1,3}/.exec(nodes[k + 1].v)?.[0] : null;
      if (sign) {
        const keep = doc.createElement('span'); // no line begins with a comma
        keep.className = 'md-keep';
        keep.append(els.pop(), doc.createTextNode(sign));
        els.push(keep);
      }
      parent.append(...els);
      cut = sign?.length ?? 0;
      continue;
    }
    else if (nd.t === 'code') {
      const el = doc.createElement('code');
      el.className = 'md-code-inline';
      el.textContent = nd.v;
      parent.append(el);
    } else if (nd.t === 'link') {
      const a = doc.createElement('a');
      a.className = 'md-link';
      a.setAttribute('role', 'link');
      a.setAttribute('tabindex', '0');
      a.setAttribute('title', nd.url);
      const open = (e) => {
        e?.preventDefault?.();
        e?.stopPropagation?.();
        opts.openUrl(nd.url);
      };
      a.addEventListener('click', open);
      a.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') open(e);
      });
      inlineDom(doc, nd.c, opts, a);
      parent.append(a);
    } else {
      const el = doc.createElement(nd.t === 'strong' ? 'strong' : nd.t === 'em' ? 'em' : 'del');
      inlineDom(doc, nd.c, opts, el);
      parent.append(el);
    }
    cut = 0;
  }
  return parent;
}

function codeBlock(doc, b, opts) {
  const box = doc.createElement('div');
  box.className = 'md-code';
  const head = doc.createElement('div');
  head.className = 'md-code-head';
  const lang = doc.createElement('span');
  lang.className = 'md-code-lang';
  lang.textContent = b.lang || 'text';
  const btn = doc.createElement('button');
  btn.className = 'md-copy';
  btn.setAttribute('type', 'button');
  btn.setAttribute('aria-label', `Copy ${b.lang || 'code'}`);
  btn.textContent = 'Copy';
  btn.addEventListener('click', async () => {
    try {
      await opts.copy(b.text); // the raw code, exactly as in the answer
      btn.textContent = 'Copied';
    } catch {
      btn.textContent = 'Not copied';
    }
    setTimeout(() => (btn.textContent = 'Copy'), 1500);
  });
  head.append(lang, btn);
  const pre = doc.createElement('pre');
  const code = doc.createElement('code');
  const parts = b.lang ? colors(b.text, b.lang) : null;
  if (parts) for (const [kind, piece] of parts) {
    if (!kind) { code.append(doc.createTextNode(piece)); continue; }
    const el = doc.createElement('span');
    el.className = `code-${kind}`;
    el.textContent = piece;
    code.append(el);
  } else code.textContent = b.text;
  pre.append(code);
  box.append(head, pre);
  return box;
}

function blockDom(doc, b, opts) {
  switch (b.type) {
    case 'code':
      return codeBlock(doc, b, opts);
    case 'math': {
      const p = doc.createElement('p');
      p.append(...formula(doc, { ...b, display: true }));
      return p;
    }
    case 'hr':
      return doc.createElement('hr');
    case 'heading': {
      const el = doc.createElement(`h${Math.min(6, b.level + 2)}`); // under the page's own headings
      el.className = `md-h md-h${b.level}`;
      return inlineDom(doc, inline(b.text), opts, el);
    }
    case 'quote': {
      const el = doc.createElement('blockquote');
      for (const c of b.children) el.append(blockDom(doc, c, opts));
      return el;
    }
    case 'list': {
      const el = doc.createElement(b.ordered ? 'ol' : 'ul');
      if (b.ordered && b.start !== 1) el.setAttribute('start', String(b.start));
      for (const item of b.items) {
        const li = doc.createElement('li');
        // A one-paragraph item holds its text directly (no paragraph margins).
        if (item.length === 1 && item[0].type === 'para') inlineDom(doc, inline(item[0].text), opts, li);
        else for (const c of item) li.append(blockDom(doc, c, opts));
        el.append(li);
      }
      return el;
    }
    case 'table': {
      const wrap = doc.createElement('div');
      wrap.className = 'md-table';
      const table = doc.createElement('table');
      const row = (cellsOf, tag) => {
        const tr = doc.createElement('tr');
        b.head.forEach((_, k) => {
          const td = doc.createElement(tag);
          if (b.align[k]) td.setAttribute('data-align', b.align[k]);
          inlineDom(doc, inline(cellsOf[k] ?? ''), opts, td);
          tr.append(td);
        });
        return tr;
      };
      const thead = doc.createElement('thead');
      thead.append(row(b.head, 'th'));
      const tbody = doc.createElement('tbody');
      for (const r of b.rows) tbody.append(row(r, 'td'));
      table.append(thead, tbody);
      wrap.append(table);
      const corner = opts.tableCorner?.(b);
      let whole = wrap;
      if (corner) {
        whole = doc.createElement('div');
        whole.className = 'md-table-box';
        whole.append(wrap, corner);
      }
      const drawn = b.chart ? opts.chart?.(doc, b) : null;
      if (!drawn) return whole;
      const fold = doc.createElement('details'); // the numbers themselves, one press away
      fold.className = 'md-chart-table';
      const title = doc.createElement('summary');
      title.textContent = 'Table';
      fold.append(title, whole);
      drawn.append(fold);
      return drawn;
    }
    default: {
      const p = doc.createElement('p');
      return inlineDom(doc, inline(b.text), opts, p);
    }
  }
}

/** Fills `el` with the rendered text (its old children go). opts.writing: more of it is still to come. */
export function renderInto(el, text, opts = {}) {
  const doc = el.ownerDocument;
  const o = { ...defaultOpts(), ...opts };
  const frag = doc.createDocumentFragment();
  for (const b of o.writing ? written(text) : parse(text)) frag.append(blockDom(doc, b, o));
  el.replaceChildren(frag);
  return el;
}

/** The element an answer's text is shown in: `div.chat-text.is-md`, rendered from the stored text. */
export function markdownEl(doc, text, opts) {
  const el = doc.createElement('div');
  el.className = 'chat-text is-md';
  return renderInto(el, text, opts);
}

/** Two parsed blocks say the same. */
const same = (a, b) =>
  a === b || (!!a && !!b && typeof a === 'object' && typeof b === 'object' && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => same(a[k], b[k])));

/** The table for a chart that the answer is still writing: at the end of it, or before one last line, which may become a row. */
function growing(blocks) {
  for (const b of blocks.slice(-2).reverse()) {
    const items = b.items?.slice(-2) ?? []; // a "-" alone may become a rule or a row: until then the item before it is the last one
    const table = b.last ? b : growing(b.children ?? (items.at(-1)?.length ? items.at(-1) : items.flat()));
    if (table) return table;
  }
  return null;
}
/** More lines stand behind the last of these blocks: a table in it gets no more rows. */
function whole(blocks) {
  const table = growing(blocks.slice(-1));
  if (table) delete table.last;
}
/**
 * The blocks of an answer that is being written. A chart is drawn once its table is whole, until then the table stands there: a row more can change
 * what a chart says or whether there is one, and the two would take turns.
 */
function written(text) {
  const blocks = parse(text);
  const table = growing(blocks);
  if (table) delete table.chart;
  return blocks;
}
const timers = new WeakMap();
/**
 * While an answer streams: renders now if the last render was a while ago, else once at the end of the interval with
 * the latest text (a long answer is not parsed again for every word). The pause counts from the end of a render and
 * grows with what it took, so that the window stays free however long the answer is. Only the blocks from the first one
 * that changed are made again.
 */
export function streamInto(el, text, { everyMs = 60, now = () => Date.now(), later = setTimeout } = {}) {
  const st = timers.get(el) || { last: -Infinity, took: 0, timer: null, text: '', blocks: [], end: null };
  timers.set(el, st);
  st.text = text;
  if (st.timer) return;
  const draw = () => {
    const from = now();
    const blocks = written(st.text);
    let keep = 0;
    // Each block is one child. Somebody else drew here since: all of it.
    if (st.end && el.lastChild === st.end && el.childNodes.length === st.blocks.length) while (keep < blocks.length && same(blocks[keep], st.blocks[keep])) keep++;
    const doc = el.ownerDocument;
    const frag = doc.createDocumentFragment();
    for (const b of blocks.slice(keep)) frag.append(blockDom(doc, b, defaultOpts()));
    if (keep) {
      while (el.childNodes.length > keep) el.removeChild(el.lastChild);
      el.append(frag);
    } else el.replaceChildren(frag);
    st.blocks = blocks;
    st.end = el.lastChild;
    st.last = now();
    st.took = st.last - from;
  };
  const wait = st.last + Math.max(everyMs, 4 * st.took) - now();
  if (wait <= 0) return void draw();
  st.timer = later(() => {
    st.timer = null;
    draw();
  }, wait);
}
