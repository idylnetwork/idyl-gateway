// Tables as text: rows of CSV, cells taken apart by papaparse.
import { Papa } from '../vendor/parts.js';

/** The rows of a piece of CSV: each(cells, end) with the place behind the row; false ends it. ignoreLast: the last row may go on. @returns {number} the place behind the last whole row */
export function eachRow(text, delimiter, each, { ignoreLast = false } = {}) {
  let over = 0;
  const parser = new Papa.Parser({
    delimiter, newline: '\n', quoteChar: '"',
    step: (r) => {
      if (over < 0) return;
      const { cursor } = r.meta;
      const cells = r.data[0];
      if (!cells || cursor <= over) return;
      if (each(cells, cursor, over) === false) { over = -1 - cursor; parser.abort(); } else over = cursor;
    },
  });
  parser.parse(text, 0, ignoreLast);
  return over < 0 ? -1 - over : over;
}

/** Which character separates the cells: the one that gives the first rows the most cells, all alike. */
export function sniff(text) {
  let best = [0, ','];
  for (const d of [',', ';', '\t', '|']) {
    const widths = [];
    eachRow(text.slice(0, 64 * 1024), d, (cells) => { widths.push(cells.length); return widths.length < 50; }, { ignoreLast: true });
    if (!widths.length) eachRow(text.slice(0, 64 * 1024), d, (cells) => { widths.push(cells.length); return widths.length < 50; });
    const usual = widths.sort((a, b) => a - b)[Math.floor(widths.length / 2)] ?? 1;
    const same = widths.filter((w) => w === usual).length / (widths.length || 1);
    const score = usual > 1 ? same * 100 + Math.min(usual, 50) : 0;
    if (score > best[0]) best = [score, d];
  }
  return best[1];
}

const SPECIAL = /[",\n\r]/;
export const cellText = (v) => (SPECIAL.test(v) || v !== v.trim() ? `"${v.replaceAll('"', '""')}"` : v);
/** One row, without empty cells at its end. */
export function rowText(cells) {
  let n = cells.length;
  while (n > 0 && (cells[n - 1] ?? '') === '') n--;
  let out = '';
  for (let i = 0; i < n; i++) out += (i ? ',' : '') + cellText(cells[i] ?? '');
  return n === 1 && out === '' ? '""' : out;
}

const PLAIN = /^[+-]?[.,]*\d[\d.,]*$/;
/** Without what stands around a number: "$ 12", "15 %", "(300)". */
function bare(v) {
  let s = v.trim();
  if (PLAIN.test(s)) return { s, minus: false };
  const c = s.charCodeAt(0);
  if ((c > 64 && c < 123 && !/^(USD|EUR|RUB)/i.test(s)) || (c >= 0xc0 && c < 0x2000)) return null; // it begins with a letter
  let minus = false;
  if (/^\(.*\)$/.test(s)) { minus = true; s = s.slice(1, -1); }
  s = s.replace(/(?<!\d)[\s'\u2019]+|[\s'\u2019]+(?!\d)/g, '').replace(/^([+-]?)(?:[$€£¥₽₴₸₹]|USD|EUR|RUB)/i, '$1').replace(/(?:[$€£¥₽₴₸₹]|USD|EUR|RUB|%)$/i, '').replace(/^\u2212/, '-');
  if (/[\s'\u2019]/.test(s)) { // between digits only thousands stand apart: "31 12 2026" and 5'10 are no numbers
    if (!/^[+-]?\d{1,3}([\s'\u2019]\d{3})+([.,]\d*)?$/.test(s)) return null;
    s = s.replace(/[\s'\u2019]/g, '');
  }
  return PLAIN.test(s) ? { s, minus } : null;
}
/** Thousands apart by commas, by points; no such number begins with 0. */
const [BY_COMMA, BY_POINT] = [/^[+-]?[1-9]\d{0,2}(,\d{3})+$/, /^[+-]?[1-9]\d{0,2}(\.\d{3})+$/];
const twice = (s, c) => s.indexOf(c) !== s.lastIndexOf(c);

/**
 * A cell as a number, or null: "1,234.50", "1.234,50", "$ 12", "15 %", "(300)".
 * @param {{ decimal?: boolean, points?: boolean, months?: boolean }} [signs] of its column (signsOf): a comma alone is a decimal one; a point alone stands between thousands; "01.2026" is a month
 */
export function numberOf(v, { decimal = false, points = false, months = false } = {}) {
  const t = String(v ?? '').trim();
  if (!t || t.length > 60 || (months && MONTHLY.test(t))) return null;
  if (/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(t) && !(points && BY_POINT.test(t))) return Number(t);
  const b = bare(t);
  if (!b) return null;
  let { s } = b;
  const { minus } = b;
  const [dot, comma] = [s.lastIndexOf('.'), s.lastIndexOf(',')];
  if (dot >= 0 && comma >= 0) s = dot > comma ? s.replaceAll(',', '') : s.replaceAll('.', '').replace(',', '.');
  else if (comma >= 0) s = BY_COMMA.test(s) && (twice(s, ',') || !decimal) ? s.replaceAll(',', '') : s.replace(',', '.');
  else if (BY_POINT.test(s) && (twice(s, '.') || points)) s = s.replaceAll('.', '');
  const n = /^[+-]?(\d+\.?\d*|\.\d+)$/.test(s) ? Number(s) : NaN;
  return Number.isFinite(n) ? (minus ? -n : n) : null;
}

/** "01.2026": a month, or a number. "1/2026" is a month. */
const [MONTHLY, OF_YEAR] = [/^(0[1-9]|1[0-2])\.((?:19|20)\d\d)$/, /^(0?[1-9]|1[0-2])\/((?:19|20)\d\d)$/];
/** "2010/11": November, or a season, if one of its column is "2024/25". */
const SEASON = /^\d{4}\/\d\d$/;
/** A date in numbers, with a time or without: 2026-12-01, 01.12.2026, 12/1/26 2:30 PM. */
const DATE = /^(?:(\d{4})([-/.])(\d{1,2})(?:\2(\d{1,2}))?|(\d{1,2})([-/.])(\d{1,2})\6(\d{4}|\d\d))(?:(?:T|,?\s+)(\d{1,2}):(\d\d)(?::(\d\d)(?:[.,](\d+))?)?(?:\s*([ap])\.?m\.?)?\s?(Z|[+-]\d\d:?\d\d)?)?$/i; // a zone only beside a time: 2026-10-0001 is an invoice
const [MINUTE, DAY] = [60_000, 86_400_000];
const DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
/**
 * A cell as a date, or null. A date is as long as it is written: a month, a day, a minute, a part of a second. As it is written: a time zone
 * beside it changes nothing. dayFirst, monthFirst (with points), months ("01.2026" is one), seasons ("2010/11" is one): of its column (signsOf).
 * @returns {{ x: number, to: number, zone?: string }|null} from when to when, in milliseconds
 */
export function dateOf(v, { dayFirst = false, monthFirst = false, months = false, seasons = false } = {}) {
  if (v.length > 40) return null;
  const t = v.trim();
  const only = (months ? MONTHLY.exec(t) : null) ?? OF_YEAR.exec(t);
  if (only) return { x: Date.UTC(only[2], only[1] - 1), to: Date.UTC(only[2], Number(only[1])) };
  const m = seasons && SEASON.test(t) ? null : DATE.exec(t);
  if (!m) return null;
  let [year, month, day] = [Number(m[1]), Number(m[3]), m[4] ? Number(m[4]) : null];
  if (!m[1]) {
    const [a, b] = [Number(m[5]), Number(m[7])];
    if (m[8].length === 2 && m[6] === '.' && (m[5].length < 2 || m[7].length < 2)) return null; // 1.2.26 is a version
    [day, month] = a > 12 || (b <= 12 && (m[6] === '.' ? !monthFirst : dayFirst)) ? [a, b] : [b, a];
    year = Number(m[8]) + (m[8].length > 2 ? 0 : m[8] < 70 ? 2000 : 1900);
  }
  if (year < 1800 || year > 2199 || month < 1 || month > 12 || (day !== null && (day < 1 || day > DAYS[month - 1]))) return null;
  if (!m[9]) { const x = Date.UTC(year, month - 1, day ?? 1); return { x, to: day === null ? Date.UTC(year, month) : x + DAY }; }
  const hour = m[13] ? (Number(m[9]) % 12) + (/p/i.test(m[13]) ? 12 : 0) : Number(m[9]);
  if (day === null || hour > 24 || m[10] > 59 || m[11] > 60) return null;
  const x = Date.UTC(year, month - 1, day, hour, Number(m[10]), Number(m[11] ?? 0)) + (m[12] ? Number(`0.${m[12]}`) * 1000 : 0);
  return { x, to: x + (m[12] ? 1000 / 10 ** m[12].length : m[11] ? 1000 : MINUTE), ...(m[14] ? { zone: m[14].toUpperCase() } : {}) };
}
/** What reads as a number, "2026" or "01.2026", as the year or month that it is beside dates; else null. */
export function spanOf(v) {
  const t = v.trim();
  if (/^(19|20)\d\d$/.test(t)) return { kind: DATED, x: Date.UTC(t, 0), to: Date.UTC(Number(t) + 1, 0) };
  return MONTHLY.test(t) ? { kind: DATED, ...dateOf(t, { months: true }) } : null;
}
/** "2026-12-01", or a month: "2026-12" */
const isoOf = ({ x, to }) => new Date(x).toISOString().slice(0, to - x > DAY ? 7 : 10);

const [COMMA_DECIMAL, POINT_DECIMAL, COMMA_EITHER, POINT_EITHER] = ['commas', 'points', 'comma', 'point'];
/** What one cell says of the signs of its column. */
function says(v) {
  const b = bare(v);
  if (!b) return null;
  const { s } = b;
  const [dot, comma] = [s.lastIndexOf('.'), s.lastIndexOf(',')];
  if (dot >= 0 && comma >= 0) return dot > comma ? POINT_DECIMAL : COMMA_DECIMAL;
  if (comma >= 0) return BY_COMMA.test(s) ? (twice(s, ',') ? POINT_DECIMAL : COMMA_EITHER) : twice(s, ',') ? null : COMMA_DECIMAL;
  return BY_POINT.test(s) ? (twice(s, '.') ? COMMA_DECIMAL : POINT_EITHER) : twice(s, '.') ? null : POINT_DECIMAL;
}
const APART = /^\s*(\d{1,2})([-/.])(\d{1,2})\2(\d+)/;
/** The same of a date: which of its numbers is the day. With points it is the first one, unless the column says otherwise. short: its year has two digits, so any of the three can be the year. */
function saysOfDate(v) {
  const m = APART.exec(v);
  if (!m || dateOf(v) === null) return null;
  const [a, b, dots] = [Number(m[1]), Number(m[3]), m[2] === '.'];
  return { is: a > 12 ? (dots ? 'dotDay' : 'day') : b > 12 ? (dots ? 'dotMonth' : 'month') : a === b ? null : dots ? 'dotDate' : 'date', short: m[4].length === 2 };
}
/** A number or a date as it is read in a column with these signs. */
export function readAs(v, signs) { const n = numberOf(v, signs); return n === null ? isoOf(dateOf(v, signs)) : String(n); }
/** Whether that can be read in two ways: "1,234", "$ 1.234", "3/4/2026", "01.2026". */
export function canBeEither(v, signs = {}) {
  if (MONTHLY.test(v.trim()) || [COMMA_EITHER, POINT_EITHER].includes(says(v))) return true;
  const d = saysOfDate(v);
  return Boolean(d) && (d.short || d.is === 'date' || (d.is === 'dotDate' && signs.monthFirst === true));
}
/** What a cell is when it is compared, and in which order they stand: numbers, dates, text, nothing. */
export const [NUMBER, DATED, TEXT, EMPTY] = [0, 1, 2, 3];
/** @returns {{ kind, x, to?, zone?, digits? }} to, zone: of a date; digits: of a number that is longer than one is exact */
export function valueOf(v, signs) {
  const n = numberOf(v, signs);
  if (n !== null) { const t = v.trim(); return t.length > 15 && /^\d+$/.test(t) ? { kind: NUMBER, x: n, digits: t.replace(/^0+/, '') } : { kind: NUMBER, x: n }; }
  const d = dateOf(v, signs);
  if (d !== null) return { kind: DATED, ...d };
  const x = v.trim().toLowerCase();
  return { kind: x ? TEXT : EMPTY, x };
}

/** So many cells that say it are no slip. */
const ENOUGH = 100;
/** So many cells that can be either beside one that says it: that one may be a slip. */
const SLIP = 10;
/** a, b: how many cells can only be read in the first way, in the second; both: in either. @returns {{ first: boolean, guess: boolean }} */
function settle(a, b, both, otherwise) {
  const known = (a > 0) !== (b > 0);
  return { first: known ? a > 0 : otherwise, guess: !known || (a + b < ENOUGH && both > SLIP * (a + b)) };
}
const NONE = { commas: 0, points: 0, comma: 0, point: 0, own: 0, day: 0, month: 0, date: 0, dotDay: 0, dotMonth: 0, dotDate: 0, monthly: 0, ownMonthly: 0, seasons: 0, short: null };
/** "1,234" is a thousand here and one and a bit there, "1.234" and "3/4/2026" too: every row is looked at while a file is read, for what its column says. */
export function signsOf() {
  const all = [];
  let [first, wide] = [null, 0];
  return {
    /**
     * typed: of a sheet, whether a cell is a number or a date of the file itself: it says nothing of the cells that are text; times: so many
     * rows alike, kept as one
     */
    row(cells, typed = null, times = 1) {
      first ??= cells.length;
      if (cells.length > wide) { let n = cells.length; while (n > wide && (cells[n - 1] ?? '') === '') n--; wide = n; }
      for (let i = 0; i < cells.length; i++) {
        let v = cells[i];
        if (typeof v !== 'string' || v.length > 60) continue;
        if (v.charCodeAt(0) < 33 || v.charCodeAt(0) === 160) v = v.trim();
        const [one, two] = [v.charCodeAt(1), v.charCodeAt(2)]; // the quick test first: a million times
        const known = all[i]?.points >= ENOUGH;
        const date = one === 47 || two === 47 || one === 45 || two === 45 || (!known && (one === 46 || two === 46)) ? saysOfDate(v) : null;
        let x = date?.is;
        if (!date) {
          if (!known && two === 46 && MONTHLY.test(v.trim())) x = 'monthly';
          else if (v.length === 7 && v.charCodeAt(4) === 47) x = SEASON.test(v) && (v.endsWith('/00') || Number(v.slice(5)) > 12) ? 'seasons' : null;
          else if (v.includes(',') || (!known && v.includes('.'))) x = says(v);
        }
        if (!x && !date?.short) continue;
        const c = all[i] ??= { ...NONE };
        if (typed?.[i]) { if (x === POINT_EITHER) c.own++; else if (x === 'monthly') c.ownMonthly++; continue; }
        if (x) c[x] += times;
        if (date?.short) c.short ??= v.trim();
      }
    },
    /**
     * What the cells say that can be read in one way only; if they say nothing, or both, the separator decides: semicolons go with a decimal comma
     * and the day first.
     * @param {{ delimiter?: string }} o
     * @returns {{ wide?: number, signs?: { [column]: { decimal?, points?, dayFirst?, monthFirst?, months?, seasons?, unsure?: string[], unsureDates?: string[] } } }} signs:
     *   the columns that are not as usual; unsure, unsureDates: it was a guess, so it is told: "1,234", "1.234", "03/04/2026"; wide: how many
     *   columns the widest row has, if more than the first
     */
    told({ delimiter = ',' } = {}) {
      const out = {};
      all.slice(0, 2000).forEach((c, i) => {
        const european = delimiter === ';';
        const rates = settle(c.commas + c.points + c.comma + c.point + c.ownMonthly, 0, c.monthly, false); // numbers beside "01.2026": then it is one too
        const numbers = settle(c.commas, c.points + (rates.first ? c.monthly : 0), c.comma + c.point, european);
        const dates = settle(c.day, c.month, c.date, european);
        const dots = settle(c.dotMonth, c.dotDay, c.dotDate, false);
        const both = numbers.first && c.own > 0; // a number of the file looks as such a text does: neither is read as thousands
        const doubt = c.monthly && rates.guess ? ['01.2026'] : [];
        const unsure = [...(c.comma && numbers.guess ? ['1,234'] : []), ...(c.point && (numbers.guess || both) ? ['1.234'] : []), ...(rates.first ? doubt : [])];
        const unsureDates = [...(c.date && dates.guess ? ['03/04/2026'] : []), ...(c.dotMonth && c.dotDate && dots.guess ? ['03.04.2026'] : []), ...(rates.first ? [] : doubt), ...(c.short ? [c.short] : [])];
        const o = {
          ...(numbers.first && c.commas + c.comma ? { decimal: true } : {}), ...(numbers.first && c.point && !both ? { points: true } : {}),
          ...(dates.first && c.day + c.date ? { dayFirst: true } : {}), ...(dots.first ? { monthFirst: true } : {}), ...(c.monthly && !rates.first ? { months: true } : {}), ...(c.seasons ? { seasons: true } : {}),
          ...(unsure.length ? { unsure } : {}), ...(unsureDates.length ? { unsureDates } : {}),
        };
        if (Object.keys(o).length) out[i] = o;
      });
      return { ...(wide > first ? { wide } : {}), ...(Object.keys(out).length ? { signs: out } : {}) };
    },
  };
}
export const decimalsOf = (n) => { const m = /(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(n)); return Math.max(0, (m?.[1]?.length ?? 0) - Number(m?.[2] ?? 0)); };
