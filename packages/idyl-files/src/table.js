// A question to a table (R-F7): chosen columns and rows, or counted and summed, so that an answer about a million rows is short and right.
import { GROUPS_MAX, PART_MAX, ROWS_MAX } from './limits.js';
import { bad, COMPARED, CONDITIONS, partOf, piecesFrom, places, SUMS, thousands, whole } from './places.js';
import { cutAt } from './blocks.js';
import { canBeEither, cellText, DATED, decimalsOf, eachRow, EMPTY, NUMBER, numberOf, readAs, spanOf, TEXT, valueOf } from './csv.js';

/** Every cell, the empty ones at the end too: here each stands under its head. */
const rowText = (cells) => cells.map((c) => cellText(c ?? '')).join(',');

const byDigits = (a, b) => (a && b ? a.length - b.length || (a < b ? -1 : a > b ? 1 : 0) : 0); // two ids that are the same number to a computer
/** Two of valueOf(): numbers, dates, text, nothing, whichever way it goes. */
const order = (a, b, down = false) => a.kind - b.kind || (a.x < b.x ? -1 : a.x > b.x ? 1 : byDigits(a.digits, b.digits)) * (down ? -1 : 1);
const isPercent = (v) => /%\s*\)?\s*$/.test(v);
const CURRENCY = /[$€£¥₽₴₸₹]|USD|EUR|RUB/i;
const SIGN = { USD: '$', EUR: '€', RUB: '₽' };
const currencyOf = (v) => { const c = CURRENCY.exec(v)?.[0].toUpperCase(); return SIGN[c] ?? c ?? null; };
const DIGITS = /^[\d.,-]+$/; // nothing beside the number
const byLetters = (v) => v.kind === TEXT && /\d/.test(v.x);

/** Of one column: the sum without the small errors of adding decimals one by one (Neumaier), and what was no number. */
const newSum = () => ({ n: 0, not: 0, percent: 0, sum: 0, rest: 0, decimals: 0, best: null, raw: '', kinds: [0, 0, 0], letters: false });
function addTo(s, what, v, i, { read, signs, seen }) {
  if (v.trim() === '') return;
  if (what === 'count') { s.n++; return; }
  if (what === 'min' || what === 'max') {
    const x = read(v, i);
    s.kinds[x.kind]++;
    s.letters ||= byLetters(x);
    if (!s.best || order(x, s.best, what === 'max') < 0) [s.best, s.raw] = [x, v];
    return;
  }
  const x = numberOf(v, signs[i]);
  if (x === null) { s.not++; return; }
  s.n++;
  if (!DIGITS.test(v)) { if (isPercent(v)) s.percent++; seen(i, null, currencyOf(v)); }
  const t = s.sum + x;
  s.rest += Math.abs(s.sum) >= Math.abs(x) ? s.sum - t + x : x - t + s.sum;
  s.sum = t;
  if (!Number.isInteger(x * 10 ** s.decimals)) s.decimals = Math.max(s.decimals, Math.min(12, decimalsOf(x))); // the short test first: a million times
}
function told(what, s, rows) {
  const sum = s.sum + s.rest;
  if (what === 'rows') return String(rows);
  if (what === 'count') return String(s.n + s.not);
  if (what === 'sum') return Math.abs(sum) < 1e15 ? String(Number(sum.toFixed(s.decimals))) : String(sum);
  if (what === 'average') return s.n ? String(Number((sum / s.n).toPrecision(12))) : '';
  return s.raw;
}
/** The same, to be sorted by. */
const sortable = (what, s, rows) => (what === 'min' || what === 'max' ? s.best : valueOf(told(what, s, rows))) ?? { kind: EMPTY, x: '' };
const list = (v, name, most = 100) => {
  if (v == null) return [];
  if (!Array.isArray(v) || v.length > most) throw bad(`"${name}" must be a list of at most ${most}.`);
  return v;
};

/** A name or a value beside others: enough to know it by. */
const NAME = 80;
const cut = (s, most = NAME) => (s.length > most ? `${s.slice(0, cutAt(s, most - 1))}…` : s);
const fit = (lines, room) => { let n = 0; let size = 0; while (n < lines.length && (n === 0 || size + lines[n].length < room)) size += lines[n++].length + 1; return lines.slice(0, n); };

const oneLine = (s) => s.replace(/\s+/g, ' ').trim();
const count = (n, one, many = `${one}s`) => `${thousands(n)} ${n === 1 ? one : many}`;
/** What is asked, checked against the header of the table. */
function planOf(args, header, { signs = {}, wide = 0 } = {}) {
  const names = Array.from({ length: Math.max(header.length, wide) }, (_c, i) => oneLine(header[i] ?? '')); // cells beyond the last head have a number
  const watch = new Map(); // of the columns that are compared or added: numbers with % and without, times of several zones, amounts of several currencies
  const seen = (i, zone, currency) => {
    let w = watch.get(i);
    if (!w) watch.set(i, w = { percent: false, plain: false, zone: null, zones: false, currency: null, currencies: false });
    if (zone) { w.zones ||= w.zone !== null && w.zone !== zone; w.zone = zone; }
    if (currency) { w.currencies ||= w.currency !== null && w.currency !== currency; w.currency = currency; }
    return w;
  };
  /** A cell that is compared. */
  const read = (v, i) => {
    const x = valueOf(v, signs[i]);
    const plain = x.kind !== NUMBER || DIGITS.test(v);
    const w = seen(i, x.zone, plain ? null : currencyOf(v));
    if (x.kind === NUMBER) w[!plain && isPercent(v) ? 'percent' : 'plain'] = true;
    return x;
  };
  const nameOf = (i) => cut(names[i] ?? '') || `(${i + 1})`;
  /** A column is named in one way everywhere: as it was shown, by its letter as in Excel, or by its number. */
  const at = (name, what) => {
    const s = oneLine(String(name ?? ''));
    if (!s) throw bad(`"column" is missing in "${what}".`);
    const like = (f) => names.flatMap((c, k) => (f(c.toLowerCase()) ? [k] : []));
    let found = like((c) => c === s.toLowerCase());
    if (!found.length && s.length >= NAME - 1) { const start = s.toLowerCase().replace(/…$/, ''); found = like((c) => c.startsWith(start)); } // as it was shown: cut
    if (found.length > 1) throw bad(`There are several columns “${s.slice(0, 60)}”: ${found.slice(0, 20).map((k) => `(${k + 1})`).join(', ')}. Use the number.`);
    let i = found[0] ?? -1;
    if (i < 0 && /^\(\d+\)$/.test(s)) i = Number(s.slice(1, -1)) - 1;
    if (i < 0 && /^[A-Z]{1,3}$/.test(s)) i = [...s].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
    if (!(i in names)) throw bad(`There is no column “${s.slice(0, 60)}”. The columns are: ${names.slice(0, 100).map((_c, k) => nameOf(k)).join(', ')}.`);
    return i;
  };
  const calculate = list(args.calculate, 'calculate', 20);
  const groups = (args.group_by == null || args.group_by === '' ? [] : list([args.group_by].flat(), 'group_by', 5)).map((c) => at(c, 'group_by'));
  const summing = calculate.length > 0 || groups.length > 0;
  const sort = args.sort && typeof args.sort === 'object' && args.sort.column ? args.sort : null;
  const sums = (calculate.length ? calculate : [{ what: 'count' }]).map((c) => {
    if (!SUMS.includes(c?.what)) throw bad(`"what" in "calculate" is one of ${SUMS.join(', ')}.`);
    if (c.what === 'count' && !c.column) return { what: 'rows', i: null, name: 'rows' };
    const i = at(c.column, 'calculate');
    return { what: c.what, i, name: `${c.what} of ${nameOf(i)}` };
  });
  const heads = [...groups.map(nameOf), ...sums.map((s) => s.name)];
  /** Which column of the answer the groups are sorted by: named as there, by what was calculated, or as a column of the table. */
  const place = () => {
    if (!sort || !groups.length) return groups.length;
    const s = oneLine(String(sort.column)).toLowerCase();
    const hits = new Set(heads.flatMap((h, k) => (h.toLowerCase() === s ? [k] : [])));
    if (!hits.size) sums.forEach((x, k) => { if (x.what === s || (x.what === 'rows' && s === 'count')) hits.add(groups.length + k); });
    if (!hits.size || names.some((c) => c.toLowerCase() === s)) { // "count" can be a column of the table too
      const i = at(sort.column, 'sort');
      if (groups.includes(i)) hits.add(groups.indexOf(i));
      else sums.forEach((x, k) => { if (x.i === i) hits.add(groups.length + k); });
    }
    if (hits.size !== 1) throw bad(`With "calculate", "sort" is by one column of the answer: ${heads.join(', ')}. A column of the table can be named by its number: “(2)”.`);
    return [...hits][0];
  };
  const wanted = list(args.columns, 'columns').map((c) => at(c, 'columns'));
  return {
    summing, sums, groups, heads, nameOf, signs, watch, read, seen,
    show: wanted.length ? wanted : names.slice(0, header.length + 20).map((_c, i) => i), // one long row does not fill the answer
    where: list(args.where, 'where', 20).map((w) => {
      if (!CONDITIONS.includes(w?.is)) throw bad(`"is" in "where" is one of ${CONDITIONS.join(', ')}.`);
      const [i, value] = [at(w.column, 'where'), String(w.value ?? '')];
      const asked = valueOf(value, signs[i]);
      if (COMPARED[w.is]) seen(i, asked.zone, asked.kind === NUMBER ? currencyOf(value) : null);
      return { i, is: w.is, value, asked, span: asked.kind === NUMBER ? spanOf(value) : null, spanned: false, percent: isPercent(value), now: 0, other: 0, alike: 0, mixed: false };
    }),
    down: sort ? String(sort.descending) === 'true' : summing, // the largest first, unless asked otherwise
    by: summing ? place() : sort ? at(sort.column, 'sort') : null,
  };
}
/** Numbers that are names: 00123 is not 123, 5E2 not 500, and beyond 16 digits two of them can look like one. */
const CODE = /^[+-]?(0\d|\d{16,}$|\d+e\d)/i;
const [MET, OTHER, ALIKE, MIXED] = [1, 2, 4, 8];
/** One condition: whether it is met, and what has to be told of it. A date is met as exactly as it was asked: the whole day is "= 2026-12-31". */
function meets(v, w, read) {
  if (w.is === 'contains') return v.toLowerCase().includes(w.value.toLowerCase()) ? MET : 0;
  const text = v.trim();
  if (w.is === 'empty') return text === '' ? MET : 0;
  if (w.is === 'not empty') return text === '' ? 0 : MET;
  const equal = w.is === '=' || w.is === '!=';
  const met = (same) => (same === (w.is === '=') ? MET : 0);
  if (equal && text.toLowerCase() === w.value.trim().toLowerCase()) return met(true);
  if (text === '') return equal ? met(false) : 0;
  const x = read(v, w.i);
  const span = x.kind === DATED ? w.span : null; // "2026" beside dates is that year
  if (span) w.spanned = true;
  const asked = span ?? w.asked;
  if (x.kind !== asked.kind) return equal ? met(false) : OTHER;
  const mixed = x.kind === NUMBER && isPercent(text) !== w.percent ? MIXED : 0;
  const within = x.kind === DATED && x.x >= asked.x && x.x < asked.to;
  if (!equal) return (COMPARED[w.is](within ? 0 : order(x, asked)) ? MET : 0) | mixed;
  const same = within || order(x, asked) === 0;
  return same && x.kind === NUMBER && (CODE.test(text) || CODE.test(w.value.trim())) ? met(false) | ALIKE | mixed : met(same) | mixed;
}
/** What is told of a condition is counted in the rows that hang on it alone, so that the order of the conditions makes no difference. */
function fits(cells, where, read) {
  let failed = null;
  for (const w of where) {
    w.now = meets(cells[w.i] ?? '', w, read);
    if (w.now & MET) continue;
    if (failed) return false;
    failed = w;
  }
  for (const w of where) {
    if (w.now <= MET || (failed && failed !== w)) continue;
    if (w.now & OTHER) w.other++;
    if (w.now & ALIKE) w.alike++;
    if (w.now & MIXED) w.mixed = true;
  }
  return !failed;
}
const KIND = { [NUMBER]: ['a number', 'numbers'], [DATED]: ['a date', 'dates'], [TEXT]: ['text', 'text'] };
const areNot = (n, name, kind) => `${count(n, 'cell')} in “${name}” ${n === 1 ? 'is' : 'are'} not ${KIND[kind][n === 1 ? 0 : 1]} and`;
/** What the filter did that the model has to know. */
function ofFilter({ where, nameOf }) {
  return where.filter((w) => COMPARED[w.is]).flatMap((w) => {
    const [name, value] = [nameOf(w.i), cut(w.value)];
    return [
      ...(w.other && w.asked.kind !== TEXT ? [`${areNot(w.other, name, w.asked.kind)} ${w.other === 1 ? 'does' : 'do'} not count for “${value}”.`] : []),
      ...(w.asked.kind === TEXT && !['=', '!='].includes(w.is) ? [`“${name}” was compared with “${value}” by its letters${w.other ? `; ${count(w.other, 'cell')} with a number or a date ${w.other === 1 ? 'does' : 'do'} not count` : ''}.`] : []),
      ...(w.alike ? [`${count(w.alike, 'cell')} in “${name}” ${w.alike === 1 ? 'is the same number' : 'are the same number'} as “${value}”, written in another way, and ${w.alike === 1 ? 'does' : 'do'} not count as equal.`] : []),
      ...(w.mixed ? [w.percent ? `“${value}” was compared with numbers without % in “${name}”, as ${w.asked.x}.` : `“${value}” was compared with percentages in “${name}”, as ${w.asked.x} %.`] : []),
    ];
  });
}

/**
 * { sheet, columns, where, group_by, calculate, sort, offset, limit, header_row }
 * @returns {Promise<{ head, lines: string[], part, matched: number|null, groups: number|null, not: { name, n }[], unsure?: { name, like, as, date?: true }[], read?: { value, as }[], more?: string[], next: number|null, listed?: true }>}
 *   head, lines: CSV; matched: how many rows fit, null: not counted to the end; not: cells that were no numbers; unsure, read: how a number or a date was read that can be either, of a column, of "where"; more: what else the model has to know; next: the row to go on from; listed: the lines are rows of the table
 */
export async function table({ about, block }, args = {}, alive = () => {}, room = PART_MAX) {
  if (about.what !== 'row') throw bad('This file is not a table. Use attached_read or attached_search.');
  const part = partOf(about, args.sheet);
  const headerRow = whole(args.header_row, 1, 'header_row') ?? about.parts?.[part]?.header ?? 1;
  const from = Math.max(whole(args.offset, 1, 'offset') ?? 1, headerRow + 1);
  const most = Math.min(whole(args.limit, 1, 'limit') ?? 50, ROWS_MAX);
  let plan = null;
  for (const b of piecesFrom(about, part, headerRow).slice(0, 1)) {
    let here = b.at;
    eachRow(await block(b.i), about.delimiter, (cells) => { if (here++ < headerRow) return true; plan = planOf(args, cells, about.parts?.[part]); return false; });
  }
  if (!plan) throw bad(`The table has only ${places('row', about.n[part] ?? 0)}.`);
  const all = plan.summing || plan.by !== null;
  const byColumn = (a, b) => order(a[2], b[2], plan.down) || a[0] - b[0];
  let letters = false; // it was sorted by the letters of texts with digits
  const groups = new Map();
  let rows = []; // [its number, its cells, what it is sorted by]
  let matched = 0;
  let next = null;
  for (const b of piecesFrom(about, part, all ? headerRow : from)) {
    alive();
    let here = b.at - 1;
    eachRow(await block(b.i), about.delimiter, (cells) => {
      here++;
      if (here <= headerRow || (!all && here < from) || (cells.length === 1 && cells[0] === '') || !fits(cells, plan.where, plan.read)) return true;
      if (!all && rows.length === most) { next = here; return false; }
      matched++;
      if (!plan.summing) {
        const key = all ? plan.read(cells[plan.by] ?? '', plan.by) : null;
        letters ||= key !== null && byLetters(key);
        rows.push([here, cells, key]);
        if (all && rows.length > 4 * most + 1000) rows = rows.sort(byColumn).slice(0, most);
        return true;
      }
      const key = plan.groups.length === 1 ? cells[plan.groups[0]] ?? '' : JSON.stringify(plan.groups.map((i) => cells[i] ?? ''));
      let g = groups.get(key);
      if (!g) {
        if (groups.size >= GROUPS_MAX) throw bad(`There are more than ${thousands(GROUPS_MAX)} groups. Choose another column, or fewer rows with "where".`);
        groups.set(key, g = { key: plan.groups.map((i) => cells[i] ?? ''), rows: 0, sums: plan.sums.map(newSum) });
      }
      g.rows++;
      for (let k = 0; k < g.sums.length; k++) { const { what, i } = plan.sums[k]; if (i !== null) addTo(g.sums[k], what, cells[i] ?? '', i, plan); }
      return true;
    });
    if (next !== null) break;
  }
  /** columns: whose numbers were added; compared: whose cells were compared */
  const notes = ({ columns = [], compared = [], more = [] }) => {
    const where = plan.where.filter((w) => COMPARED[w.is]);
    const doubt = (i, dates) => {
      const { unsure: numbers = [], unsureDates = [] } = plan.signs[i] ?? {};
      return [...numbers.map((like) => [like, {}]), ...(dates ? unsureDates : []).map((like) => [like, { date: true }])].map(([like, o]) => ({ name: plan.nameOf(i), like, as: readAs(like, plan.signs[i]), ...o }));
    };
    const known = new Set([...compared, ...where.map((w) => w.i)]);
    const unsure = [...[...known].flatMap((i) => doubt(i, true)), ...[...new Set(columns)].filter((i) => !known.has(i)).flatMap((i) => doubt(i, false))];
    const read = where.filter((w) => !w.spanned && canBeEither(w.value, plan.signs[w.i])).map((w) => ({ value: cut(w.value), as: readAs(w.value, plan.signs[w.i]) }));
    const ordered = new Set(compared);
    const mixed = [...plan.watch].flatMap(([i, w]) => [
      ...(w.percent && w.plain && ordered.has(i) ? [`“${plan.nameOf(i)}” has numbers with % and without: 15 % was compared as 15.`] : []),
      ...(w.zones ? [`“${plan.nameOf(i)}” has times of different time zones. They were compared as they are written.`] : []),
      ...(w.currencies ? [`“${plan.nameOf(i)}” has amounts in different currencies. They were taken as plain numbers.`] : []),
    ]);
    const told = [...ofFilter(plan), ...mixed, ...more];
    return { ...(unsure.length ? { unsure } : {}), ...(read.length ? { read } : {}), ...(told.length ? { more: told } : {}) };
  };
  const sortedByLetters = (name) => `“${name}” was sorted by its letters, not as numbers or dates.`;
  if (!plan.summing) {
    if (all) rows = rows.sort(byColumn).slice(0, most);
    const lines = [];
    const head = cut(rowText(['row', ...plan.show.map(plan.nameOf)]), room / 2);
    let size = head.length;
    for (const [n, cells] of rows) {
      const line = rowText([String(n), ...plan.show.map((i) => cells[i] ?? '')]).slice(0, room - head.length);
      if (lines.length && size + line.length > room) { next = all ? null : n; break; }
      size += line.length + 1;
      lines.push(line);
    }
    return { head, lines, part, matched: next === null ? matched : null, groups: null, not: [], ...notes({ compared: plan.by === null ? [] : [plan.by], more: letters ? [sortedByLetters(plan.nameOf(plan.by))] : [] }), next, listed: true };
  }
  if (!plan.groups.length && !groups.size) groups.set('', { key: [], rows: 0, sums: plan.sums.map(newSum) });
  let list = [...groups.values()];
  const more = [];
  if (plan.groups.length) {
    const k = plan.by - plan.groups.length;
    const col = plan.groups[plan.by];
    const keyed = list.map((g) => [g, k < 0 ? plan.read(g.key[plan.by], col) : sortable(plan.sums[k].what, g.sums[k], g.rows)]);
    list = keyed.sort((a, b) => order(a[1], b[1], plan.down)).map(([g]) => g);
    if (k < 0 && keyed.some(([, x]) => byLetters(x))) more.push(sortedByLetters(plan.nameOf(col)));
  }
  plan.sums.forEach(({ what, i }, k) => {
    const all = list.map((g) => g.sums[k]);
    const sum = (f) => all.reduce((n, s) => n + f(s), 0);
    if (what === 'min' || what === 'max') {
      const kind = Math.min(...all.map((s) => s.best?.kind ?? EMPTY));
      const left = sum((s) => (s.best ? s.kinds.slice(s.best.kind + 1).reduce((n, x) => n + x, 0) : 0));
      if (left) more.push(`${areNot(left, plan.nameOf(i), kind)} ${left === 1 ? 'was' : 'were'} left out.`);
      if (all.some((s) => s.best?.kind === TEXT && s.letters)) more.push(sortedByLetters(plan.nameOf(i)));
    } else if (what === 'sum' || what === 'average') {
      const [n, percent] = [sum((s) => s.n), sum((s) => s.percent)];
      if (percent && percent < n) more.push(`Only ${thousands(percent)} of ${thousands(n)} numbers in “${plan.nameOf(i)}” ${percent === 1 ? 'is a percentage' : 'are percentages'}: 15 % was added as 15.`);
    }
  });
  const out = list.map((g) => [...g.key.map((k) => cut(k, 1000)), ...plan.sums.map(({ what }, k) => told(what, g.sums[k], g.rows))]);
  const not = plan.sums.map(({ what, i }, k) => ({ name: i === null ? '' : plan.nameOf(i), n: what === 'sum' || what === 'average' ? [...groups.values()].reduce((n, g) => n + g.sums[k].not, 0) : 0 })).filter((x) => x.n);
  const head = cut(rowText(plan.heads), room / 2);
  return { head, lines: fit(out.slice(0, most).map(rowText), room - head.length), part, matched, groups: plan.groups.length ? groups.size : null, not, ...notes({
    columns: plan.sums.filter((x) => x.what === 'sum' || x.what === 'average').map((x) => x.i),
    compared: [...plan.sums.filter((x) => x.what === 'min' || x.what === 'max').map((x) => x.i), ...(plan.by < plan.groups.length ? [plan.groups[plan.by]] : [])], more: [...new Set(more)],
  }), next: null };
}
