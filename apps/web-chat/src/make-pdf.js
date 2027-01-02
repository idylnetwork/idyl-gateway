// Markdown as a PDF, made in the browser without a library (tested in Node; R-MF10). The page's own font lies in the file, so that every reader shows
// the same letters; words with letters that it does not have (Chinese, Arabic, Greek, emoji) are drawn by the browser (draw) and stand there as small
// pictures, with text that is not seen below them for the search and for copying. Nothing in the file runs or loads; a link is only followed by a click.
import { inline, parse } from './markdown.js';
import { mathText } from './plain-text.js';
import { pictureIn, sizeOn } from './file-pictures.js';

// ---- a TrueType font ------------------------------------------------------------------------------------------------

const KEPT = ['glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'prep', 'cvt ', 'fpgm']; // without the tables of its weights: what is left is the regular one
/** bytes of a .ttf → what the writer needs of it. */
export function openFont(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tables = new Map();
  for (let i = 0; i < v.getUint16(4); i++) {
    const at = 12 + 16 * i;
    tables.set(String.fromCharCode(...bytes.subarray(at, at + 4)), { sum: v.getUint32(at + 4), at: v.getUint32(at + 8), size: v.getUint32(at + 12) });
  }
  const at = (name) => tables.get(name).at;
  const units = v.getUint16(at('head') + 18);
  const wide = v.getUint16(at('hhea') + 34);
  const cmap = at('cmap');
  let map = 0;
  for (let i = 0; i < v.getUint16(cmap + 2); i++) { const sub = cmap + v.getUint32(cmap + 8 + 8 * i); if (v.getUint16(sub) === 4) map = sub; }
  const count = v.getUint16(map + 6) / 2;
  const glyphs = new Map();
  for (let i = 0; i < count; i++) {
    const [last, first, delta, range] = [map + 14, map + 16 + 2 * count, map + 16 + 4 * count, map + 16 + 6 * count].map((x) => v.getUint16(x + 2 * i));
    for (let c = first; c <= last && c < 0xffff; c++) {
      const g = range ? v.getUint16(map + 16 + 6 * count + 2 * i + range + 2 * (c - first)) : c;
      if (g) glyphs.set(c, (g + delta) & 0xffff);
    }
  }
  const kept = KEPT.filter((name) => tables.has(name)).sort();
  let place = 12 + 16 * kept.length;
  const file = new Uint8Array(kept.reduce((n, name) => n + ((tables.get(name).size + 3) & ~3), place));
  const out = new DataView(file.buffer);
  const power = Math.floor(Math.log2(kept.length));
  [0x0001, 0, kept.length, 16 << power, power, 16 * kept.length - (16 << power)].forEach((n, i) => out.setUint16(2 * i, n));
  kept.forEach((name, i) => {
    const t = tables.get(name);
    file.set(new TextEncoder().encode(name), 12 + 16 * i);
    [t.sum, place, t.size].forEach((n, k) => out.setUint32(16 + 16 * i + 4 * k, n));
    file.set(bytes.subarray(t.at, t.at + t.size), place);
    place += (t.size + 3) & ~3;
  });
  const per = (n) => Math.round((n * 1000) / units);
  return {
    file, glyph: (c) => glyphs.get(c) ?? 0,
    width: (g) => v.getUint16(at('hmtx') + 4 * Math.min(g, wide - 1)) / units,
    box: [36, 38, 40, 42].map((x) => per(v.getInt16(at('head') + x))), up: per(v.getInt16(at('hhea') + 4)), down: per(v.getInt16(at('hhea') + 6)),
  };
}

// ---- words and lines ------------------------------------------------------------------------------------------------

const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;
const FIRST_RTL = /^[^\p{L}]*(?=\p{L})[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/u;
/** Spaces; a sign of a script without spaces, with what may not begin a line behind it; a word up to its hyphen. */
const PIECES = /[ \t\n]+|[\u2e80-\u2fff\u3040-\u31ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]|[^ \t\n\u2e80-\u2fff\u3040-\u31ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]+?(?:-(?=\p{L})|(?=[ \t\n\u2e80-\u2fff\u3040-\u31ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]|$))/gu;
const NOT_FIRST = /^[\u3001\u3002\uff0c\uff01\uff1f\uff1a\uff1b\uff09\u300d\u300f\u3011\u2019\u201d]/;
// eslint-disable-next-line no-control-regex
const clean = (s) => s.normalize('NFC').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u00ad\u200b\u200e\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '').replace(/[\u00a0\u202f\u2007]/g, '\u00a0');

/** What a person sees as one sign; so an emoji of several, or a letter with its marks, stays whole. */
const cutter = globalThis.Intl?.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const signsOf = (w) => (cutter && /[^\u0020-\u02ff\u0400-\u04ff]/.test(w) ? Array.from(cutter.segment(w), (x) => x.segment) : [...w]);
/** Thai, Lao, Burmese and Khmer have no spaces: the browser knows where a word ends. */
const NO_SPACES = /[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff]/;
const byWord = globalThis.Intl?.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'word' }) : null;
/** rtl: the line itself goes from right to left; in another one the signs around such a word stand by themselves, for they belong to the line. */
const piecesOf = (text, rtl) => Array.from(text.matchAll(PIECES), (m) => m[0]).flatMap((w) => {
  if (byWord && NO_SPACES.test(w)) return Array.from(byWord.segment(w), (x) => x.segment);
  return !rtl && RTL.test(w) ? /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}\p{M}]*)$/su.exec(w).slice(1).filter(Boolean) : [w];
});
/** Nodes of markdown.js inline() → [{ text, bold, italic, struck, mono, url }] */
const spans = (nodes, look = {}) => nodes.flatMap((n) => {
  if (n.t === 'br') return [{ ...look, text: '\n' }];
  if (n.t === 'math') return [{ ...look, text: clean(mathText(n.v, n.raw)) }];
  if (n.t === 'code') return [{ ...look, mono: true, text: clean(n.v) }];
  return n.c ? spans(n.c, { ...look, ...{ strong: { bold: true }, em: { italic: true }, del: { struck: true }, link: { url: n.url } }[n.t] }) : [{ ...look, text: clean(n.v) }];
});

const TEXT = 10.5;
const HEADS = [20, 16, 13.5, 12, 11, 10.5];
const [BLACK, GREY, BLUE] = [[0.1, 0.1, 0.1], [0.38, 0.38, 0.38], [0.02, 0.33, 0.7]];
const num = (n) => String(Math.round(n * 100) / 100);
const hex = (n) => n.toString(16).padStart(4, '0');

async function packed(bytes) {
  if (!globalThis.CompressionStream) return null;
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
}

/**
 * fonts: { text, mono }: the bytes of two .ttf; draw: how the browser draws words (pdf-page.js), null: there is none, then boxes stand there.
 * letter: the paper of North America, else A4. @returns {Promise<Uint8Array>}
 */
export async function pdfFile(markdown, { fonts, draw = null, letter = false, pictures: shown = null }) {
  const face = { text: openFont(fonts.text), mono: openFont(fonts.mono) };
  const used = { text: new Map(), mono: new Map() }; // glyph → its letter
  const unseen = new Map(); // letter → its number in the font of what is not seen
  const [W, H] = letter ? [612, 792] : [595.28, 841.89];
  const EDGE = 62;
  const pages = []; // { ops: [text], links: [{ box, url }], pictures: Set }
  const pictures = new Map(); // each word once: its look → { w, h, left, below, width, height, alpha, rgb } of draw.picture()
  let drawn = 0;
  let page;
  let y;
  const newPage = () => { page = { ops: [], links: [], pictures: new Set() }; pages.push(page); y = H - EDGE; };
  newPage();
  const colour = (c) => c.map(num).join(' ');
  const rect = (x, from, w, h, c) => page.ops.push(`${colour(c)} rg ${num(x)} ${num(from)} ${num(w)} ${num(h)} re f`);

  // What stands around the lines: a grey ground, a bar on the left. Each draws its part beside every line, so that it goes on over the pages.
  const around = [];
  /** Room for one line of this height; what: draws it, from its lower edge. together: so much more has to have room below it. */
  function line(h, what, together = 0) {
    if (y - h - together < EDGE - 0.01 && y < H - EDGE) newPage();
    y -= h;
    for (const f of around) f(y, h);
    what?.(y);
  }
  const gap = (h) => {
    if (y === H - EDGE) return;
    const room = Math.min(h, Math.max(0, y - EDGE));
    y -= room;
    for (const f of around) f(y, room);
  };

  const known = (w, mono) => [...w].every((c) => face[mono ? 'mono' : 'text'].glyph(c.codePointAt(0)) || c === '\u00a0');
  const measured = new Map();
  function widthOf(w, s, size) {
    const f = face[s.mono ? 'mono' : 'text'];
    if (s.drawn && draw) {
      const key = `${s.bold ? 'b' : ''}${s.italic ? 'i' : ''}${s.mono ? 'm' : ''}|${w}`;
      if (!measured.has(key)) measured.set(key, draw.width(w, s));
      return measured.get(key) * size;
    }
    let n = 0;
    for (const c of w) n += f.width(f.glyph(c === '\u00a0' ? 32 : c.codePointAt(0)));
    return n * size;
  }

  /** Spans → lines of pieces { text, look…, w }, none wider than `room`. */
  function linesOf(all, size, room) {
    const lines = [[]];
    let x = 0;
    const rtl = FIRST_RTL.test(all.map((s) => s.text).join(''));
    const next = () => { while (lines.at(-1).at(-1)?.space) lines.at(-1).pop(); lines.push([]); x = 0; };
    for (const { text, ...look } of all) for (const part of text.split(/(\n)/)) {
      if (part === '\n') { next(); continue; }
      for (let w of piecesOf(part, rtl)) {
        if (/^[ \t]+$/.test(w)) {
          const s = { ...look, text: ' ', space: true };
          if (!lines.at(-1).length || lines.at(-1).at(-1).space) continue;
          s.w = widthOf(' ', s, size);
          lines.at(-1).push(s);
          x += s.w;
          continue;
        }
        const joined = NOT_FIRST.test(w) || (!rtl && lines.at(-1).at(-1)?.rtl && !/[\p{L}\p{N}]/u.test(w));
        const s = { ...look, rtl: rtl || RTL.test(w) };
        s.drawn = s.rtl || !known(w, look.mono);
        let wide = widthOf(w, s, size);
        if (x + wide > room && x > 0 && !joined) next();
        if (x + wide > room) { // longer than a line
          let part = '';
          let sum = 0;
          for (const sign of signsOf(w)) {
            const one = widthOf(sign, s, size);
            if (x + sum + one > room && (part || x > 0)) {
              if (part) lines.at(-1).push({ ...s, text: part, w: widthOf(part, s, size) });
              next();
              [part, sum] = ['', 0];
            }
            part += sign;
            sum += one;
          }
          w = part;
          wide = widthOf(w, s, size);
        }
        lines.at(-1).push({ ...s, text: w, w: wide });
        x += wide;
      }
    }
    while (lines.at(-1).at(-1)?.space) lines.at(-1).pop();
    lines.rtl = rtl;
    return lines;
  }
  const same = (a, b) => ['bold', 'italic', 'struck', 'mono', 'url', 'drawn', 'rtl'].every((k) => (a[k] || undefined) === (b[k] || undefined));

  /** One line from x on, its letters standing on `base`. */
  function write(pieces, x, base, size, { colour: ink = BLACK, bold = false } = {}, rtl = false) {
    // What is written from right to left is one run as far as it looks the same; other drawn words stand alone, so that each is drawn once.
    const runs = [];
    let before = -1; // the last such word: what stands between two of them, but letters, goes with them
    if (!rtl) pieces = pieces.map((p) => ({ ...p }));
    if (!rtl) pieces.forEach((p, i) => {
      if (p.rtl) { if (before >= 0) for (const x of pieces.slice(before + 1, i)) if (!x.space) x.rtl = x.drawn = true; before = i; } else if (/\p{L}/u.test(p.text)) before = -1;
    });
    for (const [i, p] of pieces.entries()) {
      const last = runs.at(-1);
      const s = p.space && last && (!last.drawn || (last.rtl && pieces[i + 1]?.rtl && same({ ...last, url: null }, { ...pieces[i + 1], url: null }))) && !last.url === !p.url ? { ...last, text: p.text, w: p.w } : p.space ? { ...p, rtl } : p;
      if (last && same(last, s) && (!s.drawn || s.rtl)) { last.text += s.text; last.w += s.w; } else runs.push({ ...s });
    }
    if (rtl) x += runs.reduce((n, r) => n + r.w, 0);
    for (const r of runs) {
      if (rtl) x -= r.w;
      const c = r.url ? BLUE : ink;
      const heavy = bold || r.bold;
      if (r.drawn) picture(r, x, base, size, c, heavy);
      else {
        const f = face[r.mono ? 'mono' : 'text'];
        const mine = used[r.mono ? 'mono' : 'text'];
        const codes = [...r.text].map((ch) => { const g = f.glyph(ch === '\u00a0' ? 32 : ch.codePointAt(0)); if (!mine.has(g)) mine.set(g, ch === '\u00a0' ? ' ' : ch); return hex(g); }).join('');
        page.ops.push(`BT ${colour(c)} rg ${heavy ? `${colour(c)} RG 2 Tr ${num(size * 0.034)} w` : '0 Tr'} /${r.mono ? 'M' : 'T'} ${num(size)} Tf 1 0 ${r.italic ? '0.2' : '0'} 1 ${num(x)} ${num(base)} Tm <${codes}> Tj ET`);
      }
      if (r.url || r.struck) rect(x, base + size * (r.struck ? 0.27 : -0.13), r.w, size * 0.05, c);
      if (r.url) page.links.push({ box: [x, base - size * 0.25, x + r.w, base + size * 0.8], url: r.url });
      if (!rtl) x += r.w;
    }
  }
  /** Words that the browser draws, and below them the same as text that is not seen. */
  function picture(r, x, base, size, c, bold) {
    if (draw) {
      const key = [r.text, bold, r.italic, r.mono, c, size].join('|');
      if (!pictures.has(key)) pictures.set(key, draw.picture(r.text, { ...r, bold, colour: c }, size));
      const p = pictures.get(key);
      if (p) {
        p.name ??= `P${++drawn}`;
        page.pictures.add(p);
        page.ops.push(`q ${num(p.w)} 0 0 ${num(p.h)} ${num(x - p.left)} ${num(base - p.below)} cm /${p.name} Do Q`);
      }
    }
    // Readers of a PDF take such text as it is seen, from left to right, and turn it round themselves.
    const text = RTL.test(r.text) ? (r.text.match(/[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\s]+|[^\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]+/g) ?? []).reverse().map((part) => (RTL.test(part) ? [...part].reverse().join('') : part)).join('') : r.text;
    const signs = [...text];
    const codes = signs.map((ch) => { if (!unseen.has(ch)) unseen.set(ch, unseen.size + 1); return hex(unseen.get(ch)); }).join('');
    page.ops.push(`BT ${draw ? 3 : 0} Tr /U ${num(size)} Tf ${num((100 * r.w) / (signs.length * size))} Tz 1 0 0 1 ${num(x)} ${num(base)} Tm <${codes}> Tj 100 Tz ET`);
  }

  /** A paragraph between two edges. mark: what stands before its first line. */
  function para(all, { x, right, size = TEXT, mark = null, look = {}, align = 'left', after = 6, height = 1.45, together = 0 }) {
    const room = right - x;
    const lines = linesOf(all, size, room);
    const h = size * height;
    lines.forEach((pieces, i) => {
      const w = pieces.reduce((n, p) => n + p.w, 0);
      const from = align === 'center' ? x + (room - w) / 2 : lines.rtl ? W - x - w : x; // from the right: a mirror of the page
      line(h, (low) => {
        const base = low + h * 0.5 - size * 0.34;
        if (mark && !i) { const [s] = linesOf([{ text: mark }], size, 200); const wide = s.reduce((n, p) => n + p.w, 0); write(s, lines.rtl ? W - x + 7 : Math.max(EDGE - 24, x - 7 - wide), base, size, look); }
        write(pieces, from, base, size, look, lines.rtl);
      }, i === 0 ? Math.max(together, lines.length > 1 && lines.length < 4 ? h * (lines.length - 1) : 0) : lines.length > 3 && i === lines.length - 2 ? h : 0);
    });
    gap(after);
  }

  /** A picture as wide as it is on a screen, or as the page allows, and its description below it on the same page. */
  function shownPicture(p, at) {
    const about = p.about ? linesOf(spans(inline(p.about)), 8.5, at.right - at.x) : [];
    const below = about.length ? 4 + about.length * 8.5 * 1.35 : 0;
    const [w, h] = sizeOn(p, 72, at.right - at.x, Math.max(100, H - 2 * EDGE - below));
    if (!pictures.has(p.name)) pictures.set(p.name, { name: `P${++drawn}`, ...p.pdf, width: p.width, height: p.height });
    const pic = pictures.get(p.name);
    line(h, (low) => { page.pictures.add(pic); page.ops.push(`q ${num(w)} 0 0 ${num(h)} ${num(at.x)} ${num(low)} cm /${pic.name} Do Q`); }, below);
    if (about.length) { gap(4); para(spans(inline(p.about)), { ...at, mark: null, size: 8.5, look: { colour: GREY }, height: 1.35, after: 0 }); }
    gap(9);
  }

  function table(b, { x, right }) {
    const PAD = 5;
    const cells = [b.head, ...b.rows].map((r, i) => b.head.map((_, k) => spans(inline(r[k] ?? ''), i ? {} : { bold: true })));
    const words = (cell, size) => { const all = linesOf(cell, size, Infinity); return [Math.max(0, ...all.map((l) => l.reduce((n, p) => n + p.w, 0))), Math.max(0, ...all.flat().map((p) => p.w))]; };
    let size;
    let least;
    let most;
    const room = right - x;
    for (size of [9.5, 8.5, 7.5, 6.5]) { // many columns: smaller letters, before words are taken apart
      const all = cells.map((r) => r.map((c) => words(c, size)));
      most = b.head.map((_, k) => Math.max(...all.map((r) => r[k][0])) + 2 * PAD + 0.1);
      least = b.head.map((_, k) => Math.max(...all.map((r) => r[k][1])) + 2 * PAD + 0.1);
      if (least.reduce((n, w) => n + w, 0) <= room) break;
    }
    const sum = (all) => all.reduce((n, w) => n + w, 0);
    const share = sum(most) <= room ? 1 : (room - sum(least)) / (sum(most) - sum(least) || 1);
    const wide = share < 0 ? least.map((w) => (w * room) / sum(least)) : least.map((w, k) => w + (most[k] - w) * share);
    const rows = cells.map((r) => r.map((c, k) => { const l = linesOf(c, size, Math.max(4, wide[k] - 2 * PAD)); return l; }));
    const h = size * 1.35;
    const full = sum(wide);
    const heightOf = (all) => Math.max(1, ...all.map((c) => c.length)) * h + 2 * PAD;
    const PAGE = H - 2 * EDGE;
    const again = heightOf(rows[0]) < PAGE / 3; // the heads stand on every page
    const room1 = PAGE - (again ? heightOf(rows[0]) : 0);
    /** A row as far as it has room; the rest of it goes to the next page. */
    const row = (all, head) => {
      let from = 0;
      const total = Math.max(1, ...all.map((c) => c.length));
      do {
        const fits = Math.floor((y - EDGE - 2 * PAD) / h);
        if (fits < Math.min(total - from, heightOf(all) <= (head ? PAGE : room1) ? total : 3)) { newPage(); if (!head && again) row(rows[0], true); continue; }
        const n = Math.min(total - from, fits);
        const top = y;
        line(n * h + 2 * PAD);
        if (head) rect(x, y, full, top - y, [0.95, 0.95, 0.95]);
        let left = x;
        all.forEach((c, k) => {
          page.ops.push(`0.75 0.75 0.75 RG 0.5 w ${num(left)} ${num(y)} ${num(wide[k])} ${num(top - y)} re S`);
          c.slice(from, from + n).forEach((pieces, i) => {
            const w = pieces.reduce((m, p) => m + p.w, 0);
            const at = b.align[k] === 'right' || (c.rtl && !b.align[k]) ? left + wide[k] - PAD - w : b.align[k] === 'center' ? left + (wide[k] - w) / 2 : left + PAD;
            write(pieces, at, top - PAD - h * (i + 1) + h * 0.5 - size * 0.34, size, {}, c.rtl);
          });
          left += wide[k];
        });
        from += n;
      } while (from < total);
    };
    rows.forEach((r, i) => row(r, i === 0));
    gap(10);
  }

  function blocks(all, at) {
    all.forEach((b, i) => {
      const mark = i === 0 ? at.mark : null;
      const last = i === all.length - 1;
      switch (b.type) {
        case 'heading': { const size = HEADS[b.level - 1]; if (!mark) gap(b.level < 3 ? 10 : 6); para(spans(inline(b.text)), { ...at, mark, size, look: { bold: true }, height: 1.3, after: 5, together: 36 }); break; }
        case 'hr': line(14, (low) => rect(at.x, low + 7, at.right - at.x, 0.6, [0.75, 0.75, 0.75])); break;
        case 'math': para([{ text: clean(`${mathText(b.v, b.v)}${b.after}`) }], { ...at, mark, align: 'center' }); break;
        case 'code': {
          if (mark) para([{ text: '' }], { ...at, mark, after: 0 });
          const size = 9;
          around.push((low, h) => rect(at.x, low, at.right - at.x, h, [0.955, 0.955, 0.955]));
          line(5, null, 20);
          for (const l of clean(b.text.replace(/\t/g, '    ')).split('\n')) {
            const room = at.right - at.x - 16;
            // spaces stand as they are in code: each is a sign that does not end a line
            for (const pieces of linesOf([{ mono: true, text: l.replace(/ /g, '\u00a0') }], size, room)) line(size * 1.4, (low) => write(pieces, at.x + 8, low + size * 0.36, size));
          }
          if (y - 5 >= EDGE) line(5); // at the foot of a page: no empty ground on the next one
          around.pop();
          gap(8);
          break;
        }
        case 'quote':
          if (mark) para([{ text: '' }], { ...at, mark, after: 0 });
          around.push((low, h) => rect(at.x + 1, low, 2.2, h, [0.8, 0.8, 0.8]));
          blocks(b.children, { ...at, mark: null, x: Math.min(at.x + 14, at.right - 100), look: { colour: GREY } });
          around.pop();
          gap(6);
          break;
        case 'list':
          if (mark) para([{ text: '' }], { ...at, mark, after: 0 });
          b.items.forEach((item, k) => blocks(item.length ? item : [{ type: 'para', text: '' }], { ...at, x: Math.min(at.x + 20, at.right - 100), mark: b.ordered ? `${k + 1}.` : '•', tight: true }));
          if (last || !at.tight) gap(at.tight ? 0 : 4);
          break;
        case 'table': if (mark) para([{ text: '' }], { ...at, mark, after: 0 }); table(b, at); break;
        default: {
          const pic = pictureIn(b.text, shown);
          if (!pic?.pdf) { para(spans(inline(b.text)), { ...at, mark, after: at.tight ? 3 : 7 }); break; }
          if (mark) para([{ text: '' }], { ...at, mark, after: 0 });
          shownPicture(pic, at);
        }
      }
    });
  }
  blocks(parse(markdown), { x: EDGE, right: W - EDGE });

  // ---- the file -----------------------------------------------------------------------------------------------------
  if (pages.length > 1) pages.forEach((p, i) => {
    page = p;
    const [l] = linesOf([{ text: String(i + 1) }], 8.5, 100);
    write(l, W / 2 - l[0].w / 2, 34, 8.5, { colour: GREY });
  });
  const objects = []; // the bytes of each, from number 1 on
  const encode = (s) => new TextEncoder().encode(s);
  const add = (body) => objects.push(typeof body === 'string' ? encode(body) : body);
  const asItIs = (dict, parts) => {
    const length = parts.reduce((n, p) => n + p.length, 0);
    const head = encode(`<< ${dict} /Length ${length} >>\nstream\n`);
    const all = new Uint8Array(head.length + length + 10);
    let at = 0;
    for (const p of [head, ...parts, encode('\nendstream')]) { all.set(p, at); at += p.length; }
    return add(all);
  };
  const stream = async (dict, bytes) => {
    const small = await packed(bytes);
    return asItIs(`${dict}${small ? ' /Filter /FlateDecode' : ''}`, [small ?? bytes]);
  };
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(''); // the pages: when their numbers are known
  const maps = (all) => { // code → letter
    const list = [...all].map(([g, c]) => `<${hex(g)}> <${[...Array(c.length).keys()].map((i) => hex(c.charCodeAt(i))).join('')}>`);
    let out = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def /CMapName /Adobe-Identity-UCS def /CMapType 2 def 1 begincodespacerange <0000> <FFFF> endcodespacerange\n';
    for (let i = 0; i < list.length; i += 100) out += `${Math.min(100, list.length - i)} beginbfchar\n${list.slice(i, i + 100).join('\n')}\nendbfchar\n`;
    return encode(`${out}endcmap CMapName currentdict /CMap defineresource pop end end`);
  };
  const files = {};
  async function font(which, name, letters, more, flags) {
    const f = face[which];
    files[which] ??= await stream(`/Length1 ${f.file.length}`, f.file);
    const about = add(`<< /Type /FontDescriptor /FontName /${name} /Flags ${flags} /FontBBox [${f.box.join(' ')}] /ItalicAngle 0 /Ascent ${f.up} /Descent ${f.down} /CapHeight 710 /StemV 80 /FontFile2 ${files[which]} 0 R >>`);
    const cid = add(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${about} 0 R ${more} >>`);
    const words = await stream('', maps(letters));
    return add(`<< /Type /Font /Subtype /Type0 /BaseFont /${name} /Encoding /Identity-H /DescendantFonts [${cid} 0 R] /ToUnicode ${words} 0 R >>`);
  }
  const fontsUsed = [];
  for (const [which, id, name, flags] of [['text', 'T', 'AAAAAA+Geist', 32], ['mono', 'M', 'AAAAAB+GeistMono', 33]]) if (used[which].size) {
    const wide = [...used[which].keys()].sort((a, b) => a - b).map((g) => `${g} [${num(face[which].width(g) * 1000)}]`).join(' ');
    fontsUsed.push(`/${id} ${await font(which, name, used[which], `/CIDToGIDMap /Identity /W [${wide}]`, flags)} 0 R`);
  }
  if (unseen.size) {
    const none = await stream('', new Uint8Array(2 * unseen.size + 2));
    fontsUsed.push(`/U ${await font('text', 'AAAAAC+Geist', [...unseen].map(([c, n]) => [n, c]), `/CIDToGIDMap ${none} 0 R /DW 1000`, 32)} 0 R`);
  }
  const placed = new Map();
  for (const p of pictures.values()) if (p?.data) placed.set(p, asItIs(`/Type /XObject /Subtype /Image /Width ${p.width} /Height ${p.height} /ColorSpace ${p.space} /BitsPerComponent ${p.bits} /Filter ${p.filter}`, p.data));
  else if (p) {
    const see = await stream(`/Type /XObject /Subtype /Image /Width ${p.width} /Height ${p.height} /ColorSpace /DeviceGray /BitsPerComponent 8`, p.alpha);
    placed.set(p, await stream(p.rgb ? `/Type /XObject /Subtype /Image /Width ${p.width} /Height ${p.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask ${see} 0 R` : `/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask ${see} 0 R`, p.rgb ?? new Uint8Array(p.colour.map((n) => Math.round(n * 255)))));
  }
  const kids = [];
  for (const p of pages) {
    const links = p.links.map(({ box, url }) => add(`<< /Type /Annot /Subtype /Link /Border [0 0 0] /Rect [${box.map(num).join(' ')}] /A << /S /URI /URI (${url.replace(/[^\x21-\x7e]/g, encodeURIComponent).replace(/[\\()]/g, '\\$&')}) >> >>`));
    const content = await stream('', encode(p.ops.join('\n')));
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(W)} ${num(H)}] /Resources << /Font << ${fontsUsed.join(' ')} >> ${p.pictures.size ? `/XObject << ${[...p.pictures].map((x) => `/${x.name} ${placed.get(x)} 0 R`).join(' ')} >> ` : ''}>> /Contents ${content} 0 R${links.length ? ` /Annots [${links.map((n) => `${n} 0 R`).join(' ')}]` : ''} >>`));
  }
  objects[1] = encode(`<< /Type /Pages /Count ${kids.length} /Kids [${kids.map((n) => `${n} 0 R`).join(' ')}] >>`);
  const parts = [encode('%PDF-1.7\n%\u00e2\u00e3\n')];
  let size = parts[0].length;
  const put = (b) => { parts.push(b); size += b.length; };
  const places = objects.map((o, i) => { const at = size; put(encode(`${i + 1} 0 obj\n`)); put(o); put(encode('\nendobj\n')); return at; });
  const start = size;
  put(encode(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${places.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`));
  const file = new Uint8Array(size);
  let k = 0;
  for (const b of parts) { file.set(b, k); k += b.length; }
  return file;
}
