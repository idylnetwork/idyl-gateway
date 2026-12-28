// Excel and OpenDocument tables as rows of CSV, sheet after sheet. Values as the person sees them, but plain: dates as 2026-12-27,
// percent as 15%, numbers without separators. Of a formula its last result; the formula itself is not read.
import { attr, mainEntry, openArchive, relations } from './archive.js';
import { createWriter, cutAt, stop } from './blocks.js';
import { rowText, signsOf } from './csv.js';
import { WORDS_MAX } from './limits.js';
import { notLocked } from './read-office.js';

const COLUMNS = 16_384;
/** 'date', 'time', 'both', 'span' (hours beyond a day), 'percent' or null: what a number format makes of a number. */
export function formatKind(id, code) {
  if (code === undefined) {
    if ((id >= 14 && id <= 17) || (id >= 27 && id <= 31) || id === 36 || (id >= 50 && id <= 58)) return 'date';
    if ((id >= 18 && id <= 21) || id === 45 || id === 47 || (id >= 32 && id <= 35)) return 'time';
    return { 22: 'both', 46: 'span', 9: 'percent', 10: 'percent' }[id] ?? null;
  }
  const c = code.split(';')[0].replace(/"[^"]*"|\\.|_.|\*./g, '');
  if (/\[(h+|m+|s+)\]/i.test(c)) return 'span';
  const bare = c.replace(/\[[^\]]*\]/g, '');
  if (/general/i.test(bare)) return null;
  const [day, time] = [/[yd]/i.test(bare) || /m{3,}/i.test(bare), /[hs]/i.test(bare)];
  if (day || time) return day && time ? 'both' : day ? 'date' : 'time';
  return /%/.test(bare) ? 'percent' : null;
}
const two = (n) => String(n).padStart(2, '0');
/** 15 digits, as Excel shows them: 0.1 + 0.2 is 0.3. */
const plain = (v) => { const n = Number(v); return v.trim() === '' || !Number.isFinite(n) ? v : String(Number(n.toPrecision(15))); };
export function valueText(v, kind, from1904 = false) {
  const n = Number(v);
  if (!kind || v.trim() === '' || !Number.isFinite(n)) return plain(v);
  if (kind === 'percent') return `${Number((n * 100).toPrecision(12))}%`;
  const seconds = Math.round(n * 86_400);
  if (kind === 'span') return `${seconds < 0 ? '-' : ''}${Math.floor(Math.abs(seconds) / 3600)}:${two(Math.floor((Math.abs(seconds) % 3600) / 60))}:${two(Math.abs(seconds) % 60)}`;
  if (n < 0 || n > 2_958_466) return plain(v);
  const d = new Date((n + (from1904 ? 1462 : n < 60 ? 1 : 0) - 25_569) * 86_400_000);
  d.setTime(Math.round(d.getTime() / 1000) * 1000);
  const time = `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}${d.getUTCSeconds() ? `:${two(d.getUTCSeconds())}` : ''}`;
  const day = `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`;
  return kind === 'time' || (n < 1 && kind === 'both') ? time : kind === 'date' && seconds % 86_400 === 0 ? day : `${day} ${time}`;
}

/** Excel allows 31 characters; a file may say anything. */
const shortName = (s) => { const t = s.replace(/\s+/g, ' ').trim(); return t.slice(0, cutAt(t, 200)); };
/** Rows of one table after the other. Empty rows at the end of a sheet are not kept; those between are, so that a row has its number. */
function rowsWriter(w) {
  const parts = [];
  let waiting = [];
  let n = 0;
  let empty = 0;
  let signs = signsOf();
  return {
    parts,
    async sheet(name, hidden) {
      await this.end();
      if (parts.length) await w.nextPart();
      parts.push({ name: shortName(name), columns: [], header: 1, rows: 0, ...(hidden ? { hidden: true } : {}) });
      empty = 0;
    },
    async end() { await this.flush(); if (parts.length) Object.assign(parts.at(-1), signs.told()); signs = signsOf(); },
    /** typed: which cells are numbers of the file itself; at: the row's number, where the file says it */
    row(cells, typed, at = null, times = 1) {
      const p = parts.at(-1);
      if (at !== null && at > p.rows + empty + 1) empty = at - p.rows - 1;
      const text = rowText(cells);
      if (text === '' || text === '""') { empty += times; return; }
      signs.row(cells, typed, times);
      if (empty) { waiting.push('""\n'.repeat(empty)); n += empty; p.rows += empty; empty = 0; }
      for (let i = 0; i < times; i++) { waiting.push(`${text}\n`); n++; p.rows++; }
      if (!p.columns.length) { p.columns = cells.slice(0, 200).map((c) => String(c ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)); p.header = p.rows - times + 1; }
    },
    async flush() { if (!n) return; const [s, k] = [waiting.join(''), n]; waiting = []; n = 0; await w.addRows(s, k); },
  };
}

export async function readSheet(source, { emit, alive, most }) {
  const zip = await openArchive(source, { alive, most });
  const main = await mainEntry(zip, 'xl/workbook.xml');
  const links = await relations(zip, main);
  const sheets = [];
  let from1904 = false;
  await zip.xml(main, { open: (n, a) => {
    if (n === 'sheet') sheets.push({ name: a.name, hidden: a.state === 'hidden' || a.state === 'veryHidden', file: links.get(attr(a, 'r:id') ?? '')?.target });
    else if (n === 'workbookPr') from1904 = ['1', 'true'].includes(a.date1904);
  } });
  const linked = (type) => [...links.values()].find((r) => r.type === type && zip.has(r.target))?.target;

  const words = [];
  if (linked('sharedStrings')) {
    let word = null;
    let text = false;
    let skip = 0; // how a word is spoken stands beside it (Japanese)
    let size = 0;
    await zip.xml(linked('sharedStrings'), {
      open: (n) => { if (n === 'si') word = ''; else if (n === 'rPh') skip++; else if (n === 't') text = !skip; },
      text: (s) => { if (text) word += s; },
      close: (n) => {
        if (n === 't') text = false;
        else if (n === 'rPh') skip--;
        else if (n === 'si') { size += word.length + 8; if (size > WORDS_MAX) throw stop('too_much_memory'); words.push(word); }
      },
    });
  }
  const kinds = []; // style of a cell → formatKind
  if (linked('styles')) {
    const codes = new Map();
    let cells = false;
    await zip.xml(linked('styles'), {
      open: (n, a) => {
        if (n === 'numFmt') codes.set(Number(a.numFmtId), a.formatCode);
        else if (n === 'cellXfs') cells = true;
        else if (cells && n === 'xf') kinds.push(formatKind(Number(a.numFmtId), codes.get(Number(a.numFmtId))));
      },
      close: (n) => { if (n === 'cellXfs') cells = false; },
    });
  }

  const w = createWriter({ what: 'row', emit });
  const rows = rowsWriter(w);
  let formulas = 0;
  for (const s of sheets) {
    if (!s.file || !zip.has(s.file) || !/worksheet/.test(s.file)) continue; // a chart on a sheet of its own
    await rows.sheet(String(s.name), s.hidden);
    let cells = [];
    let typed = [];
    let at = null;
    let col = 0;
    let type = '';
    let style = 0;
    let value = '';
    let formula = false;
    let has = false;
    let take = false;
    await zip.xml(s.file, {
      open: (n, a) => {
        if (n === 'row') { [cells, typed] = [[], []]; at = Number(a.r) || null; col = 0; } else if (n === 'c') {
          const ref = /^([A-Z]{1,3})/.exec(a.r ?? '')?.[1];
          if (ref) col = [...ref].reduce((k, c) => k * 26 + c.charCodeAt(0) - 64, 0) - 1;
          if (col >= COLUMNS) throw stop('broken', 'column');
          [type, style, value, formula, has] = [a.t ?? 'n', Number(a.s) || 0, '', false, false];
        } else if (n === 'v' || n === 't') { take = true; has = true; } else if (n === 'f') formula = true;
        else if (n === 'rPh') take = false;
      },
      text: (t) => { if (take) value += t; },
      close: (n) => {
        if (n === 'v' || n === 't') take = false;
        else if (n === 'c') {
          if (formula && !has) formulas++;
          typed[col] = !['s', 'str', 'inlineStr', 'e'].includes(type);
          if (has) cells[col] = type === 's' ? words[Number(value)] ?? '' : type === 'b' ? (value === '1' ? 'TRUE' : 'FALSE') : type === 'n' ? valueText(value, kinds[style], from1904) : type === 'd' ? value.replace(/T00:00:00(\.0+)?Z?$/, '') : value;
          col++;
        } else if (n === 'row') rows.row(cells, typed, at);
      },
      after: () => rows.flush(),
    });
  }
  await rows.end();
  await zip.close();
  return { ...(await w.end()), delimiter: ',', parts: rows.parts, missing: { formulas } };
}

export async function readOpenSheet(source, { emit, alive, most }) {
  const zip = await openArchive(source, { alive, most });
  await notLocked(zip);
  const w = createWriter({ what: 'row', emit });
  const rows = rowsWriter(w);
  let cells = [];
  let typed = [];
  let times = 1;
  let wide = 1;
  let text = null; // the paragraphs of a cell
  let value = null;
  let inner = 0; // a table in a cell, or a note: not read
  let jobs = [];
  const run = async () => { const all = jobs; jobs = []; for (const j of all) await j(); await rows.flush(); };
  await zip.xml('content.xml', {
    open: (n, a) => {
      if (inner || n === 'annotation' || (n === 'table' && text)) { inner++; return; }
      if (n === 'table') { const name = String(attr(a, 'name') ?? ''); jobs.push(() => rows.sheet(name)); } else if (n === 'table-row') { [cells, typed] = [[], []]; times = Math.min(1_048_576, Number(attr(a, 'number-rows-repeated')) || 1); } else if (n === 'table-cell' || n === 'covered-table-cell') {
        wide = Math.min(COLUMNS, Number(attr(a, 'number-columns-repeated')) || 1);
        text = [];
        const type = attr(a, 'value-type');
        value = type === 'date' ? String(attr(a, 'date-value')).replace(/T00:00:00$/, '').replace('T', ' ') : type === 'percentage' ? valueText(String(attr(a, 'value')), 'percent') : type === 'float' || type === 'currency' ? plain(String(attr(a, 'value'))) : type === 'boolean' ? String(attr(a, 'boolean-value')).toUpperCase() : null;
      } else if (n === 'p' && text) text.push('');
      else if (n === 's' && text?.length) text[text.length - 1] += ' '.repeat(Math.min(1000, Number(attr(a, 'c')) || 1));
      else if ((n === 'tab' || n === 'line-break') && text?.length) text[text.length - 1] += ' ';
    },
    text: (s) => { if (!inner && text?.length) text[text.length - 1] += s; },
    close: (n) => {
      if (inner) { inner--; return; }
      if (n === 'table-cell' || n === 'covered-table-cell') {
        const v = value ?? text.join('\n');
        text = null;
        const own = value !== null;
        if (cells.length + wide > COLUMNS) wide = Math.max(0, COLUMNS - cells.length);
        for (let i = 0; i < wide; i++) { cells.push(v); typed.push(own); }
      } else if (n === 'table-row') { const [c, k, t] = [cells, typed, times]; jobs.push(async () => { rows.row(c, k, null, t); }); }
    },
    after: run,
  });
  await rows.end();
  await zip.close();
  return { ...(await w.end()), delimiter: ',', parts: rows.parts, missing: {} };
}
