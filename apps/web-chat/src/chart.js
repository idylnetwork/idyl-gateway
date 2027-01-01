// A simple chart in an answer, drawn by the page from the table that the model wrote (R-CH1 to R-CH6): bar, line or pie. Our own, no library:
// numbers read as in our files (cells.js), then plain shapes with their places, then SVG nodes. No text of a model goes anywhere but into text
// nodes and one attribute. A table that makes no honest chart stays a table.
import { canBeEither, decimalSignOf, numberOf, signsOf } from '../../../packages/idyl-files/src/cells.js';
import { inline } from './markdown.js';
import { plainText } from './plain-text.js';

/** The colours are eight and none comes twice; more marks than that cannot be told apart on a screen. */
const [MOST_SERIES, MOST_BARS, MOST_POINTS, MOST_SLICES] = [8, 200, 1000, 8];
const NOTHING = /^(?:[-–—]|n\/?a)?$/i;

/** A cell without the unit behind its number: "12 kg", "20 °C". */
const bare = (v) => (numberOf(v) === null ? /^(.*\d)\s?(?:\p{L}[\p{L}/²³]{0,7}|°\p{L}?|‰)$/u.exec(v)?.[1] ?? v : v);
/** A cell as a number with its unit: "$ 12", "15 %", "12 kg"; null: no number. */
function read(v, signs) {
  const n = numberOf(bare(v), signs);
  if (n === null || (n && !(Math.abs(n) < 1e15 && Math.abs(n) > 1e-9))) return null; // none that can be told at an axis
  return { n, unit: v.replace(/(\d)e[+-]?\d+$/i, '$1').replace(/[\d\s.,'’()+\-−]/g, '') };
}

/** Words for a total. The second list: written without a space before or after them. */
const TOTAL = new RegExp(`(?:^|[^\\p{L}\\p{M}])(?:${[
  'totals?', 'sum', 'overall', 'altogether', 'gesamt\\p{L}*', 'insgesamt', 'summe', 'zusammen', 'somme', 'suma', 'soma', 'totale', 'totali', 'somma', 'totaal', 'som', 'totalt', 'summa', 'i alt', 'yhteensä', 'összesen', 'sumă', 'toplam',
  'razem', 'łącznie', 'ogółem', 'celkem', 'součet', 'spolu', 'súčet', 'ukupno', 'skupaj', 'итого', 'итог', 'всего', 'сумма', 'разом', 'усього', 'всього', 'сума', 'общо', 'σύνολο', 'jumlah', 'tổng',
  'סך הכל', 'סה["״]?כ', '(?:ال)?مجموع', '(?:ال)?[إا]جمالي', 'جمع', 'कुल', 'योग'].join('|')})(?:$|[^\\p{L}\\p{M}])|${['合計', '合计', '總計', '总计', '総計', '共计', '共計', '总和', '總和', '합계', '총계', '총합', 'รวม', '^[計计Σ]$'].join('|')}`, 'iu');
/** How many decimals a cell shows, which was read as n: "12.50" two, "1,200" none. */
function decimals(v, n) {
  const m = /[.,](\d+)\D*$/.exec(v)?.[1].length ?? 0;
  const digits = Number(v.replace(/\D/g, ''));
  return m && Math.abs(digits / 10 ** m - Math.abs(n)) <= 1e-9 * digits ? m : 0;
}
/** Is the last of these cells the sum of those before it? Whole numbers must be it exactly; decimals and percentages as near as their rounding lets them, and never more than a twentieth off. null: the last is empty and says nothing. */
function isSum(values, said) {
  const last = values.at(-1);
  if (last === null) return null;
  let [sum, off] = [0, 0];
  values.forEach((n, i) => {
    if (n === null) return;
    if (i < values.length - 1) sum += n;
    const shown = decimals(said[i], n);
    if (shown || said[i].includes('%')) off += 0.5 / 10 ** shown;
  });
  return Math.abs(sum - last) <= Math.min(off, Math.abs(last) / 20) + 1e-9 * Math.abs(last);
}
const allSums = (list) => list.includes(true) && !list.includes(false);
/** A last row that is the total of two or more rows above it, and a last column that is that of two or more before it, are not drawn: beside them the
 *  others are tiny, and in a pie they are half of it. Both must hold, a word for a total and the sum. The table keeps them. → how many rows are drawn */
function withoutTotals(series, names) {
  let count = names.length;
  if (count > 2 && TOTAL.test(names.at(-1)) && allSums(series.map((s) => isSum(s.values, s.said)))) count--;
  for (const s of series) s.values.length = s.said.length = count;
  if (series.length > 2 && TOTAL.test(series.at(-1).name) && allSums(Array.from({ length: count }, (_, i) => isSum(series.map((s) => s.values[i]), series.map((s) => s.said[i]))))) series.pop();
  return count;
}

/**
 * What a table says as a chart. A column belongs to it if each of its cells is a number, all with one unit, that of the first such column: a
 * chart has one scale. "1.200" beside "850" can be two numbers: if nothing in its column says which, there is no chart. "1,200" is a thousand and more,
 * as English has it, unless a cell of the table has a decimal comma. A pie that is none (several columns, less than nothing, too many pieces) becomes bars, and so does a line of one point.
 * @param {{ head: string[], rows: string[][], chart: 'bar'|'line'|'pie' }} b as markdown.js parses it
 * @returns {{ kind, by: string, names: string[], series: { name: string, values: (number|null)[], said: string[] }[], unit: string, before: boolean, comma: boolean, ordered: boolean }|null}
 */
export function chartOf({ head, rows, chart }) {
  if (head.length < 2 || !rows.length || rows.length > MOST_POINTS) return null;
  const text = (v) => plainText(inline(v ?? '')).replace(/\s+/g, ' ').trim();
  const cells = rows.map((r) => head.map((_, i) => text(r[i])));
  const all = signsOf();
  const numbers = cells.map((r) => r.map(bare));
  for (const r of numbers) all.row(r);
  const { signs = {} } = all.told();
  const points = head.map((_, i) => (i ? decimalSignOf(numbers.map((r) => r[i])) : null));
  const commas = points.some((x) => x === ',' || x === 'both');
  const dots = points.includes('.') && !commas; // the table writes its decimals with a point: "1.250" is one and a quarter in each of its columns
  const series = [];
  let [unit, comma] = [null, false];
  for (let i = 1; i < head.length; i++) {
    const sign = points[i];
    const own = { ...signs[i], decimal: sign === ',', points: sign === ',' };
    const values = cells.map((r) => (NOTHING.test(r[i]) ? undefined : read(r[i], own)));
    const some = values.filter(Boolean);
    if (values.includes(null) || !some.length || some.some((x) => x.unit !== some[0].unit) || (unit !== null && some[0].unit !== unit)) continue;
    if (numbers.some((r) => canBeEither(r[i]) && (r[i].includes(',') ? sign !== ',' && commas : sign !== '.' && sign !== ',' && !dots))) return null;
    unit ??= some[0].unit;
    comma ||= own.decimal;
    series.push({ name: text(head[i]), values: values.map((x) => x?.n ?? null), said: cells.map((r) => r[i]) });
  }
  if (!series.length) return null;
  const count = withoutTotals(series, cells.map((r) => r[0]));
  if (series.length > MOST_SERIES || series.length * count > MOST_POINTS) return null;
  const { values, said } = series[0];
  const pie = chart === 'pie' && series.length === 1 && count <= MOST_SLICES && values.every((n) => n >= 0) && values.some((n) => n > 0);
  const kind = pie ? 'pie' : chart === 'line' && count > 1 ? 'line' : 'bar';
  if (kind === 'bar' && series.length * count > MOST_BARS) return null;
  const names = cells.slice(0, count).map((r) => r[0]);
  return { kind, by: text(head[0]), names, series, unit, before: Boolean(unit) && said.some((v) => v.replace(/^[(+\-−\s]+/, '').startsWith(unit)), comma, ordered: names.every((v) => /\d/.test(v)) };
}

// ---- places ------------------------------------------------------------------------------------------------------
// A shape is [tag, attributes, what is in it]. All in pixels of a drawing that is as wide as the place it is for: the letters keep their size.

const [SIZE, LINE, BAR, GAP] = [12, 18, 24, 2];
/** How wide a text is, a little more rather than less: nothing can be measured before it stands on the page. */
const wide = (v) => { let n = 0; for (const c of v) n += c > '\u2e7f' ? 1.05 : /[\s.,:;'’|!iljtfI()·]/.test(c) ? 0.34 : /[r/°]/.test(c) ? 0.44 : /[mwMW@%—жмфшщыюЖМФШЩЫЮ]/.test(c) ? 0.94 : /[\p{Lu}$€£]/u.test(c) ? 0.74 : 0.62; return n * SIZE; };
function cut(v, most) {
  if (wide(v) <= most) return v;
  let out = '';
  for (const c of v) { if (wide(`${out}${c}…`) > most) break; out += c; }
  return `${out.trimEnd()}…`;
}
const px = (n) => Math.round(n * 10) / 10;
const words = (x, y, v, look = '', end = '') => ['text', { x: px(x), y: px(y), class: `ch-text${look}`, ...(end ? { 'text-anchor': end } : {}) }, v];
const rule = (x1, y1, x2, y2, look) => ['line', { x1: px(x1), y1: px(y1), x2: px(x2), y2: px(y2), class: look }];
/** A bar from the zero line: round where it ends, straight where it stands. */
function bar(x, y, w, h, look, towards) {
  const r = Math.min(4, towards === 'up' || towards === 'down' ? w / 2 : h / 2, towards === 'up' || towards === 'down' ? h : w);
  const [l, t, right, low] = [x, y, x + w, y + h].map(px);
  const q = px(r);
  const d = { up: `M${l} ${low}V${px(y + r)}q0 ${-q} ${q} ${-q}H${px(x + w - r)}q${q} 0 ${q} ${q}V${low}Z`, down: `M${l} ${t}V${px(y + h - r)}q0 ${q} ${q} ${q}H${px(x + w - r)}q${q} 0 ${q} ${-q}V${t}Z`,
    right: `M${l} ${t}H${px(x + w - r)}q${q} 0 ${q} ${q}V${px(y + h - r)}q0 ${q} ${-q} ${q}H${l}Z`, left: `M${right} ${t}H${px(x + r)}q${-q} 0 ${-q} ${q}V${px(y + h - r)}q0 ${q} ${q} ${q}H${right}Z` }[towards];
  return ['path', { d, class: look }];
}

/** Round steps from lo to hi, about `n` of them. */
function ticks(lo, hi, n = 4) {
  const raw = (hi - lo) / n || 1;
  const ten = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].find((k) => k * ten >= raw * 0.999) * ten;
  const out = [];
  for (let k = Math.floor(lo / step + 1e-9); out.length < 12; k++) { out.push(k * step); if (k * step >= hi - step * 1e-9) break; }
  return { step, list: out };
}
/** A number at the axis: 0, 2.5, 5000; from ten thousand on 20K, 3M. With the unit of the table. */
function tickText(n, { step, list }, { unit, before, comma }) {
  const most = Math.max(...list.map(Math.abs));
  const [by, letter] = /\p{L}/u.test(unit) || most < 10_000 ? [1, ''] : most < 1e6 ? [1e3, 'K'] : most < 1e9 ? [1e6, 'M'] : most < 1e12 ? [1e9, 'B'] : [1e12, 'T'];
  const places = Math.min(6, Math.max(0, -Math.floor(Math.log10(step / by) + 1e-9) + (/^25/.test(String(step / 10 ** Math.floor(Math.log10(step)) * 10)) ? 1 : 0)));
  let v = String(Number((Math.abs(n) / by).toFixed(places)));
  if (comma) v = v.replace('.', ',');
  return `${n < 0 ? '−' : ''}${before ? unit : ''}${v}${n ? letter : ''}${before || !unit ? '' : /\p{L}/u.test(unit) ? ` ${unit}` : unit}`;
}

/** What each colour stands for, in rows from the top. → { shapes, height } */
function legend(names, width, look = (i) => i + 1) {
  const shapes = [];
  let [x, y] = [0, 0];
  names.forEach((name, i) => {
    const v = cut(name || '–', width - 20);
    const w = 16 + wide(v);
    if (x && x + w > width) { x = 0; y += LINE; }
    shapes.push(['rect', { x: px(x), y: y + 3, width: 10, height: 10, rx: 3, class: `ch-fill ch-${look(i)}` }], words(x + 16, y + 12, v, ' is-name'));
    x += w + 16;
  });
  return { shapes, height: y + LINE + 8 };
}
/** What stands under the mouse: everything the table says of one name. */
const tip = ({ names, series }, i) => ['title', {}, [names[i], ...series.map((s) => (series.length > 1 ? `${s.name}: ${s.said[i] || '–'}` : s.said[i]))].filter(Boolean).join('\n')];

function upright(d, width) {
  const { names, series, kind } = d;
  const top = legend(series.map((s) => s.name), width);
  const values = series.flatMap((s) => s.values).filter((n) => n !== null);
  let [lo, hi] = [Math.min(...values), Math.max(...values)];
  if (kind === 'bar' || lo > hi || !(lo > 0 && lo > hi / 2) && !(hi < 0 && hi < lo / 2)) [lo, hi] = [Math.min(0, lo), Math.max(0, hi)];
  if (lo === hi) [lo, hi] = lo ? [Math.min(0, lo), Math.max(0, lo)] : [0, 1];
  const axis = ticks(lo, hi);
  const said = axis.list.map((n) => tickText(n, axis, d));
  const [from, to] = [axis.list[0], axis.list.at(-1)];
  const left = Math.min(width / 3, Math.max(...said.map(wide)) + 8);
  const [plot, tall] = [width - left, Math.min(220, Math.max(150, width * 0.42))];
  const slot = plot / names.length;
  if (kind === 'bar' && slot < series.length * (3 + GAP) + 2) return null;
  const longest = Math.max(...names.map(wide));
  const most = d.ordered || kind === 'bar' ? longest : Math.min(longest, 110);
  const every = Math.ceil((most + 10) / slot); // each name, or each second, third…
  if (kind === 'bar' && every > 1 && !d.ordered) return null; // names that are cut or left out say nothing: lying bars have room for them
  const y = (n) => top.height + 6 + tall * (1 - (n - from) / (to - from));
  const shapes = [...top.shapes];
  axis.list.forEach((n, i) => shapes.push(rule(left, y(n), width, y(n), n === 0 || (i === 0 && from > 0) ? 'ch-base' : 'ch-grid'), words(left - 8, y(n) + 4, said[i], ' is-tick', 'end')));
  const middle = (i) => left + slot * (i + 0.5);
  let free = 0;
  names.forEach((name, i) => {
    if (i % every) return;
    const v = cut(name, slot * every - 6);
    const half = wide(v) / 2;
    const x = Math.min(width - half, Math.max(half, middle(i))); // the outer ones move in, and one that has no room there stays away
    if (x - half < free) return;
    free = x + half + 4;
    shapes.push(words(x, top.height + tall + 24, v, '', 'middle'));
  });
  if (kind === 'bar') {
    const thick = Math.min(BAR, (slot * 0.8 - GAP * (series.length - 1)) / series.length);
    series.forEach((s, k) => s.values.forEach((n, i) => {
      if (!n) return;
      const x = middle(i) + (k - series.length / 2) * (thick + GAP) + GAP / 2;
      const [a, b] = [y(Math.max(n, 0)), y(Math.min(n, 0))];
      shapes.push(bar(x, a, thick, Math.max(1, b - a), `ch-fill ch-${k + 1}`, n > 0 ? 'up' : 'down'));
    }));
  } else {
    series.forEach((s, k) => {
      let d2 = '';
      s.values.forEach((n, i) => { if (n !== null) d2 += `${d2 && s.values[i - 1] !== null ? 'L' : 'M'}${px(middle(i))} ${px(y(n))}`; });
      shapes.push(['path', { d: d2, class: `ch-line ch-${k + 1}` }]);
    });
    series.forEach((s, k) => s.values.forEach((n, i) => {
      const alone = n !== null && (s.values[i - 1] ?? null) === null && (s.values[i + 1] ?? null) === null;
      if (n !== null && (alone || names.length <= 24)) shapes.push(['circle', { cx: px(middle(i)), cy: px(y(n)), r: 4, class: `ch-dot ch-${k + 1}` }]);
    }));
  }
  names.forEach((_, i) => shapes.push(['rect', { x: px(left + slot * i), y: top.height, width: px(slot), height: px(tall + 6), class: 'ch-band' }, [tip(d, i)]]));
  return { shapes, height: top.height + tall + 34 };
}

/** Bars that lie, each with its name before it and its number behind it. */
function lying(d, width) {
  const { names, series } = d;
  const top = legend(series.map((s) => s.name), width);
  const left = Math.min(width * 0.4, Math.max(...names.map(wide)) + 10);
  const values = series.flatMap((s) => s.values);
  const [lo, hi] = [Math.min(0, ...values), Math.max(0, ...values)];
  const behind = Math.min(width * 0.25, Math.max(...series.flatMap((s) => s.said.map(wide))) + 8);
  const zero = left + (lo < 0 ? behind : 0);
  const plot = Math.max(20, width - zero - (hi > 0 || lo === 0 ? behind : 0));
  const x = (n) => zero + (plot * (n - lo)) / (hi - lo || 1);
  const thick = series.length > 1 ? 14 : 16;
  const row = series.length * (thick + GAP) + 10;
  const shapes = [...top.shapes];
  names.forEach((name, i) => {
    const y = top.height + row * i + 5;
    shapes.push(words(left - 10, y + (row - 10) / 2 + 4, cut(name, left - 10), '', 'end'));
    series.forEach((s, k) => {
      const n = s.values[i];
      const at = y + k * (thick + GAP);
      const [a, b] = [x(Math.min(n ?? 0, 0)), x(Math.max(n ?? 0, 0))];
      if (n) shapes.push(bar(a, at, Math.max(1, b - a), thick, `ch-fill ch-${k + 1}`, n > 0 ? 'right' : 'left'));
      shapes.push(n < 0 ? words(a - 6, at + thick / 2 + 4, cut(s.said[i], behind - 6), ' is-number', 'end') : words(b + 6, at + thick / 2 + 4, cut(s.said[i], behind - 6), ' is-number'));
    });
    shapes.push(['rect', { x: 0, y: px(y - 5), width, height: row, class: 'ch-band' }, [tip(d, i)]]);
  });
  shapes.push(rule(x(0), top.height, x(0), top.height + row * names.length, 'ch-base'));
  return { shapes, height: top.height + row * names.length + 4 };
}

function pie(d, width) {
  const { names, series: [{ name, values, said }], unit } = d;
  const sum = values.reduce((a, b) => a + b, 0);
  const share = (n) => { const p = (100 * n) / sum; return p && p < 1 ? '<1%' : `${Math.round(p)}%`; };
  const parts = said.map((v, i) => (unit === '%' && Math.abs(sum - 100) < 1.5 ? v : `${v} · ${share(values[i])}`));
  const beside = width > 420;
  const size = beside ? 200 : 180;
  const r = size / 2;
  const [cx, cy] = [beside ? r : width / 2, LINE + 8 + r];
  const shapes = [words(0, 12, cut(name, width), ' is-name')];
  let from = 0;
  values.forEach((n, i) => {
    if (!n) return;
    const [a, b] = [from, from + n / sum].map((k) => 2 * Math.PI * k);
    from += n / sum;
    const at = (k) => `${px(cx + r * Math.sin(k))} ${px(cy - r * Math.cos(k))}`;
    const look = `ch-fill ch-slice ch-${i + 1}`;
    const inside = [['title', {}, `${names[i]}\n${parts[i]}`]];
    shapes.push(n / sum > 0.9999 ? ['circle', { cx, cy, r, class: look }, inside] : ['path', { d: `M${px(cx)} ${px(cy)}L${at(a)}A${r} ${r} 0 ${b - a > Math.PI ? 1 : 0} 1 ${at(b)}Z`, class: look }, inside]);
  });
  const [x, first] = beside ? [size + 32, cy - (names.length * 22) / 2] : [0, cy + r + 16];
  const numbers = parts.map((v) => cut(v, (width - x) * 0.5));
  const behind = Math.max(...numbers.map(wide));
  const room = width - x - 16 - behind - 16;
  const end = beside ? x + 16 + Math.min(room, Math.max(...names.map(wide))) + 16 + behind : width; // the numbers end in one line
  names.forEach((v, i) => {
    const y = first + 22 * i;
    shapes.push(['rect', { x, y: px(y + 4), width: 10, height: 10, rx: 3, class: `ch-fill ch-${i + 1}` }], words(x + 16, y + 13, cut(v, room), ' is-name'), words(end, y + 13, numbers[i], ' is-number', 'end'));
  });
  return { shapes, height: Math.max(cy + r, first + 22 * names.length) + 6 };
}

/** The shapes of a chart for a place so wide. */
export function drawing(d, width) {
  const made = d.kind === 'pie' ? pie(d, width) : upright(d, width) ?? lying(d, width);
  return { width, height: Math.ceil(made.height), shapes: made.shapes };
}

// ---- nodes -------------------------------------------------------------------------------------------------------

const SVG = 'http://www.w3.org/2000/svg';
const KIND = { bar: 'Bar chart', line: 'Line chart', pie: 'Pie chart' };
function node(doc, [tag, attributes, inside]) {
  const el = doc.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attributes)) el.setAttribute(k, String(v));
  if (Array.isArray(inside)) for (const x of inside) el.append(node(doc, x)); else if (inside) el.textContent = inside;
  return el;
}
/** The chart twice, for a wide place and for a narrow one, of which the style sheet shows one; null: this table makes none. For markdown.js. */
export function chartEl(doc, b) {
  const d = chartOf(b);
  if (!d) return null;
  const box = doc.createElement('div');
  box.className = 'md-chart';
  const label = `${KIND[d.kind]}: ${d.series.map((s) => s.name).filter(Boolean).join(', ')}${d.by ? ` by ${d.by}` : ''}`;
  for (const [look, width] of [['is-wide', 640], ['is-narrow', 340]]) {
    const { height, shapes } = drawing(d, width);
    box.append(node(doc, ['svg', { class: look, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': label }, shapes]));
  }
  return box;
}
