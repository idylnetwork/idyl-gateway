// Tables as files, made in the browser (tested in Node; R-MF3, R-MF5): .xlsx and .csv, from rows that a model wrote or from a table of an answer.
// A cell is a number or a date only where it can be read in one way, looking at its whole column; else it stays the text that it was.
import { canBeEither, dateOf, numberOf, signsOf } from '../../../packages/idyl-files/src/cells.js';
import { inline, parse } from './markdown.js';
import { plainText } from './plain-text.js';
import { zip } from './zip.js';

const QUOTE = /[ \t]*(?=")/y;
const FORMULA = / *=/y;

/** Where a formula without quotes round it ends: a comma in its brackets, braces or texts is its own, =SUMPRODUCT(B2:B6,C2:C6). -1: it is not whole in this line. */
function formulaEnd(s, from, sign) {
  let depth = 0;
  let text = '';
  for (let i = from; i <= s.length && i - from <= 8000; i++) {
    const c = s[i];
    if (c === undefined || c === '\n' || (c === sign && !depth && !text)) return depth || text ? -1 : i;
    if (text) { if (c === text) text = ''; } else if (c === '"' || c === "'") text = c;
    else if (c === '(' || c === '{') depth++;
    else if ((c === ')' || c === '}') && --depth < 0) return -1;
  }
  return -1;
}
/** Rows of CSV, each { cells, quoted }: quoted[i], the cell stood in quotes. */
export function csvRows(text, sign = ',') {
  const rows = [];
  let row = { cells: [], quoted: [] };
  let broken = 0;
  const s = text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  const slashed = /\\"[^",;\t\n ]/.test(s); // \" with more of the cell behind it: a quote inside a cell is written so here, not as ""
  const end = () => { rows.push(row); row = { cells: [], quoted: [] }; };
  for (let i = 0; i < s.length;) {
    let cell = '';
    QUOTE.lastIndex = i;
    const quoted = s[i] === '"' || (sign !== '\t' && QUOTE.test(s));
    if (quoted) {
      for (i = s.indexOf('"', i) + 1; i < s.length; ) {
        const q = s.indexOf('"', i);
        if (q === -1) { cell += s.slice(i); i = s.length; break; }
        if (slashed && s[q - 1] === '\\') { cell += `${s.slice(i, q - 1)}"`; i = q + 1; continue; }
        cell += s.slice(i, q);
        i = q + 1;
        if (s[i] !== '"') break;
        cell += '"';
        i++;
      }
    }
    const from = i;
    FORMULA.lastIndex = i;
    const formula = !quoted && broken < 1000 && FORMULA.test(s); // not without end: each look at a broken one costs up to 8,000 signs
    const whole = formula ? formulaEnd(s, i, sign) : -1;
    if (formula && whole < 0) broken++;
    if (whole >= 0) i = whole; else while (i < s.length && s[i] !== sign && s[i] !== '\n') i++;
    const rest = s.slice(from, i);
    row.cells.push(quoted ? cell + rest.trimEnd() : rest.trim());
    row.quoted.push(quoted);
    if (s[i] === '\n' || i >= s.length) end(); else if (i === s.length - 1) { row.cells.push(''); row.quoted.push(false); end(); }
    i++;
  }
  return rows;
}
/** What stands between the cells: a comma, unless the first line has none and another one of the usual. */
function signOf(text) {
  const first = text.slice(0, 20_000).split('\n').find((l) => l.trim() && !/^# /.test(l)) ?? '';
  return first.includes(',') ? ',' : [';', '\t', '|'].find((x) => first.includes(x)) ?? ',';
}

/** A line that begins as one of a Markdown table. */
const TABLE = /^[ \t]*\|/m;
/** What a model wrote → [{ name, rows }]: rows of CSV; "# Name" after an empty line begins a sheet; or tables of Markdown, each under its heading. */
export function sheetsOf(text) {
  const blocks = TABLE.test(text) ? parse(text) : [];
  if (blocks.some((b) => b.type === 'table')) {
    const out = [];
    let name = null;
    for (const b of blocks) {
      if (b.type === 'heading') name = plainText(inline(b.text));
      if (b.type !== 'table') continue;
      out.push({ name, rows: tableRows(b) });
      name = null;
    }
    return out;
  }
  const out = [];
  let now = null;
  let empty = true;
  for (const { cells, quoted } of csvRows(text, signOf(text))) {
    const alone = cells.length === 1 && !quoted[0];
    if (alone && cells[0] === '') { empty = true; if (now?.rows.length) now.gap = (now.gap ?? 0) + 1; continue; }
    if (empty && alone && /^# ?\S/.test(cells[0])) { out.push(now = { name: cells[0].slice(1).trim(), rows: [] }); empty = false; continue; }
    if (!now) out.push(now = { name: null, rows: [] });
    while (now.gap) { now.rows.push([]); now.gap--; } // an empty line inside a sheet is an empty row
    now.rows.push(cells);
    empty = false;
  }
  return out.filter((s) => s.rows.length || s.name).map(({ name, rows }) => ({ name, rows }));
}
/** A table of an answer (markdown.js) as rows of text. */
export const tableRows = (b) => [b.head, ...b.rows].map((r) => b.head.map((_, i) => plainText(inline(r[i] ?? ''))));

// ---- cells ------------------------------------------------------------------------------------------------------

/** Newer functions: Excel's own files write them with a mark in front, _xlfn., and one without it is unknown there. */
const NEWER = new Set(`ACOT ACOTH AGGREGATE ANCHORARRAY ARABIC ARRAYTOTEXT BASE BITAND BITLSHIFT BITOR BITRSHIFT BITXOR BYCOL BYROW CHOOSECOLS CHOOSEROWS COMBINA CONCAT COT COTH CSC CSCH DAYS DECIMAL DROP ENCODEURL EXPAND FILTER FILTERXML FORMULATEXT GAMMA GAUSS
  GROUPBY HSTACK IFNA IFS IMCOSH IMCOT IMCSC IMCSCH IMSEC IMSECH IMSINH IMTAN ISFORMULA ISOMITTED ISOWEEKNUM LAMBDA LET MAKEARRAY MAP MAXIFS MINIFS MUNIT NUMBERVALUE PDURATION PERCENTOF PERMUTATIONA PHI PIVOTBY RANDARRAY REDUCE REGEXEXTRACT REGEXREPLACE REGEXTEST
  RRI SCAN SEC SECH SEQUENCE SHEET SHEETS SINGLE SORT SORTBY SWITCH TAKE TEXTAFTER TEXTBEFORE TEXTJOIN TEXTSPLIT TOCOL TOROW TRIMRANGE UNICHAR UNICODE UNIQUE VALUETOTEXT VSTACK WRAPCOLS WRAPROWS XLOOKUP XMATCH XOR
  BETA.DIST BETA.INV BINOM.DIST BINOM.DIST.RANGE BINOM.INV CEILING.MATH CEILING.PRECISE CHISQ.DIST CHISQ.DIST.RT CHISQ.INV CHISQ.INV.RT CHISQ.TEST CONFIDENCE.NORM CONFIDENCE.T COVARIANCE.P COVARIANCE.S ERF.PRECISE ERFC.PRECISE EXPON.DIST F.DIST F.DIST.RT F.INV F.INV.RT F.TEST
  FLOOR.MATH FLOOR.PRECISE FORECAST.ETS FORECAST.ETS.CONFINT FORECAST.ETS.SEASONALITY FORECAST.ETS.STAT FORECAST.LINEAR GAMMA.DIST GAMMA.INV GAMMALN.PRECISE HYPGEOM.DIST LOGNORM.DIST LOGNORM.INV MODE.MULT MODE.SNGL NEGBINOM.DIST NORM.DIST NORM.INV NORM.S.DIST NORM.S.INV
  PERCENTILE.EXC PERCENTILE.INC PERCENTRANK.EXC PERCENTRANK.INC POISSON.DIST QUARTILE.EXC QUARTILE.INC RANK.AVG RANK.EQ SKEW.P STDEV.P STDEV.S T.DIST T.DIST.2T T.DIST.RT T.INV T.INV.2T T.TEST VAR.P VAR.S WEIBULL.DIST Z.TEST`.split(/\s+/));
/** Functions that fill the cells beside them too: Excel does it only where the cell is marked as such a one. */
const FILLS = new Set('ANCHORARRAY BYCOL BYROW CHOOSECOLS CHOOSEROWS DROP EXPAND FILTER FREQUENCY GROUPBY GROWTH HSTACK LAMBDA LINEST LOGEST MAKEARRAY MAP MINVERSE MMULT MODE.MULT MUNIT PIVOTBY RANDARRAY REDUCE REGEXEXTRACT SCAN SEQUENCE SORT SORTBY TAKE TEXTSPLIT TOCOL TOROW TRANSPOSE TREND TRIMRANGE UNIQUE VSTACK WRAPCOLS WRAPROWS'.split(' '));
/** Where a function wants one value: every place, or those of the rule. A range there gives a value for each of its cells, but in Excel only where the cell is marked so. */
const ONE = new Map([['ABS SQRT INT LEN YEAR MONTH DAY HOUR MINUTE SECOND WEEKDAY WEEKNUM ISOWEEKNUM NOT TRIM CLEAN UPPER LOWER PROPER VALUE NUMBERVALUE DATEVALUE EXP LN LOG LOG10 SIGN EVEN ODD ISBLANK ISERROR ISERR ISNUMBER ISTEXT ISNONTEXT ISLOGICAL ISNA ISODD ISEVEN IFERROR IFNA ROW COLUMN CODE CHAR UNICHAR UNICODE EXACT N T LEFT RIGHT MID FIND SEARCH SUBSTITUTE REPLACE TEXT REPT ROUND ROUNDUP ROUNDDOWN TRUNC MROUND CEILING FLOOR CEILING.MATH FLOOR.MATH MOD POWER QUOTIENT DATE TIME DATEDIF EDATE EOMONTH DAYS TEXTBEFORE TEXTAFTER', () => true],
  ['IF SWITCH CHOOSE RANK RANK.EQ RANK.AVG XLOOKUP', (n) => n === 1], ['IFS', (n) => n % 2 === 1], ['COUNTIFS LET', (n) => n % 2 === 0], ['COUNTIF SUMIF AVERAGEIF LARGE SMALL', (n) => n === 2], ['SUMIFS AVERAGEIFS MAXIFS MINIFS', (n) => n > 1 && n % 2 === 1], ['VLOOKUP HLOOKUP MATCH XMATCH', (n) => n !== 2], ['INDEX', (n) => n > 1]].flatMap(([all, at]) => all.split(' ').map((x) => [x, at])));
/** Functions that count over ranges by themselves, in these places; but not through an IF. */
const COUNTS = new Map([['SUMPRODUCT', 1], ['LOOKUP', 2], ['AGGREGATE', 3], ['SUMXMY2', 1], ['SUMX2MY2', 1], ['SUMX2PY2', 1], ['MDETERM', 1]]);
function byItself(open) {
  for (let i = open.length - 1; i >= 0; i--) {
    const { call, n } = open[i];
    if (n >= COUNTS.get(call) || (call === 'INDEX' && n === 1)) return true;
    if (/^(?:IF|IFS|IFERROR|IFNA|CHOOSE|SWITCH|INDEX)$/.test(call)) return false;
  }
  return false;
}
/** Functions that count over a range as a whole, and LET, which names it: only within one of them the cell is marked. A range outside is meant for its own row or column, and without the mark each cell takes its own. */
const WHOLE = new Map([['SUM AVERAGE AVERAGEA COUNT COUNTA MAX MAXA MIN MINA MEDIAN MODE MODE.SNGL PRODUCT SUMSQ DEVSQ AVEDEV GEOMEAN HARMEAN SKEW KURT STDEV STDEV.S STDEV.P STDEVP VAR VAR.S VAR.P VARP AND OR XOR CONCAT TEXTJOIN IRR SUMPRODUCT AGGREGATE SUMXMY2 SUMX2MY2 SUMX2PY2 MDETERM', () => true],
  ['LARGE SMALL PERCENTILE PERCENTILE.INC PERCENTILE.EXC QUARTILE QUARTILE.INC QUARTILE.EXC TRIMMEAN', (n) => n === 1], ['MATCH XMATCH', (n) => n === 2], ['XLOOKUP', (n) => n === 2 || n === 3], ['LOOKUP NPV', (n) => n > 1], ['LET', (n) => n % 2 === 0]].flatMap(([all, at]) => all.split(' ').map((x) => [x, at])));
/** What asks the web, a service or another program, or runs code. */
const ASKING = String.raw`(?:WEBSERVICE|HYPERLINK|IMAGE|RTD|DDE|CALL|EXEC|REGISTER(?:\.ID)?|STOCKHISTORY|IMPORT\w*|SQL\.REQUEST|CUBE\w+|COPILOT|TRANSLATE|DETECTLANGUAGE|PY)`;
const ASKS = new RegExp(String.raw`\b${ASKING}\s*\(`, 'i');
/** The same as a word alone: MAP(A2:A9,WEBSERVICE) calls it too. */
const ASKS_ALONE = new RegExp(String.raw`^(?:_XL\w+\.)*${ASKING}$`);
/** What stands in a reference to another file or program: [a.xlsx], cmd|…, \\\\host, http:// */
const OUTSIDE = /[[\]|\\]|:\/\//;
/** A sheet's name in a formula, or the first and the last of several: 'Plan 2026'!A1, Plan!A1, 'Q1:Q4'!A1, Jan:Mar!A1 */
const SHEET = /(?:'((?:[^'[\]*?/\\]|'')+)'|(?<![\p{L}\p{N}_.])(?:(?<![!$:])([\p{L}_][\p{L}\p{N}_.]*):)?([\p{L}_][\p{L}\p{N}_.]*))!/gu;
/** The pieces of a formula, \u0001 for a sheet's name, \u0002 for several: a range, a number, a function with its bracket, a name, a text, a list in braces, a sign. */
const PIECE = /[ \n]*(?:(?<range>[\u0001\u0002]?(?:\$?[A-Z]{1,3}\$?\d+(?::\u0001?\$?[A-Z]{1,3}\$?\d+)?|\$?[A-Z]{1,3}:\$?[A-Z]{1,3}|\$?\d+:\$?\d+)(?![\w.($]))|(?<number>(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?(?![\w.]))|(?<call>[A-Z_][\w.]*)[ \n]*\(|(?<name>\u0001?[A-Z_][\w.]*)|(?<text>"")|(?<list>\{[^{}]*\})|(?<sign><>|<=|>=|[-+*/^&=<>%(),;:]))/giy;
const LIST = /^\{\s*(?:-?[\d.]+|""|TRUE|FALSE)(?:\s*[,;]\s*(?:-?[\d.]+|""|TRUE|FALSE))*\s*\}$/i;
/** How much stands in the brackets of the usual functions, least and most: Excel takes no other. A function that is not here has something in them. */
const TAKES = new Map(Object.entries({
  '0 0': 'NOW TODAY RAND PI TRUE FALSE NA', '0 1': 'ROW COLUMN SHEET SHEETS', '0 5': 'RANDARRAY',
  '1 1': 'ABS SQRT INT LEN YEAR MONTH DAY HOUR MINUTE SECOND NOT TRIM UPPER LOWER PROPER VALUE EXP LN ISBLANK ISERROR ISNUMBER ISTEXT ISNA EVEN ODD SIGN ROWS COLUMNS COUNTBLANK DATEVALUE ISOWEEKNUM UNICHAR UNICODE',
  '1 2': 'LEFT RIGHT WEEKDAY WEEKNUM LOG TRUNC', '2 2': 'ROUND ROUNDUP ROUNDDOWN IFERROR IFNA COUNTIF TEXT MOD POWER EDATE EOMONTH LARGE SMALL REPT RANDBETWEEN CEILING FLOOR DAYS QUOTIENT',
  '2 3': 'IF SUMIF AVERAGEIF MATCH FIND SEARCH RANK NETWORKDAYS WORKDAY FILTER', '1 3': 'UNIQUE', '1 4': 'SORT SEQUENCE', '2 4': 'INDEX', '3 3': 'MID DATE TIME DATEDIF', '3 4': 'VLOOKUP HLOOKUP SUBSTITUTE', '3 5': 'PMT PV FV OFFSET', '3 6': 'XLOOKUP',
  '2 255': 'CHOOSE IFS COUNTIFS SUBTOTAL SORTBY', '3 255': 'LET AGGREGATE SUMIFS AVERAGEIFS MAXIFS MINIFS SWITCH TEXTJOIN',
}).flatMap(([n, names]) => names.split(' ').map((x) => [x, n.split(' ').map(Number)])));
const columnOf = (letters) => [...letters.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
const MARKS = /^(?:_xl(?:fn|ws|pm)\.)+/i;
const SIGN = /^[-+*/^&=<>]/;
/** Whether Excel takes it: one that it does not take makes it offer to repair the whole file. code: without the "=", its texts empty. found: gets the names that LET and LAMBDA give (own), true for one that is called itself, whether the cell has to be marked (fills), and the names (words). */
function taken(code, found) {
  const { own } = found;
  if (/[^\S \n]/.test(code)) return false;
  const open = []; // for each bracket: { call, n, gives, sign }: a function, what stands in it so far, the name it gave last, the sign before it; call null: only a bracket
  let many = false; // what stands before this is a range of several cells
  const each = () => { if (!byItself(open) && open.some(({ call, n }) => WHOLE.get(call)?.(n))) found.fills = true; };
  let alone = null; // the name that is all that stands in this place so far
  let wants = true; // a value comes next, not a sign
  let last = '';
  PIECE.lastIndex = 0;
  for (const s = code.trimEnd(); PIECE.lastIndex < s.length;) {
    const g = PIECE.exec(s)?.groups;
    if (!g) return false;
    const { sign } = g;
    const before = alone;
    const within = open.at(-1);
    alone = g.name && !g.name.startsWith('\u0001') && within?.call && (last === '(' || last === ',') ? g.name.replace(MARKS, '').toUpperCase() : null;
    if (g.call) {
      if (!wants || open.length > 60) return false;
      const call = g.call.replace(MARKS, '').toUpperCase();
      if (call === 'LAMBDA' && last === ',' && within?.gives) own.set(within.gives, true);
      if (FILLS.has(call)) found.fills = true;
      open.push({ call, n: 1, sign: last });
      many = false;
      last = '(';
      continue;
    }
    if (!sign) {
      if (!wants) return false;
      if (g.name) found.words.push(g.name.replace(MARKS, '').toUpperCase());
      if (g.range && (/\u0002.*\u0001/.test(g.range) || ![...g.range.matchAll(/([A-Z]+)?\$?(\d+)?/gi)].every(([, col, row]) => (!col || columnOf(col) <= COLUMNS) && (!row || (Number(row) > 0 && Number(row) <= ROWS))))) return false;
      if ((g.list && !(LIST.test(g.list) && new Set(g.list.split(';').map((row) => row.split(',').length)).size === 1)) || (/^[rc]$/i.test(g.name ?? '') && within?.call !== 'LAMBDA' && !own.has(g.name.toUpperCase()))) return false;
      wants = false;
      many = last === ':' || Boolean(g.range?.includes(':'));
      if (many && SIGN.test(last)) each();
      last = g.range && !g.range.startsWith('\u0002') ? ':' : '';
      continue;
    }
    if (sign === '(') { if (!wants || open.length > 60) return false; open.push({ call: null, n: 1, sign: last }); many = false; }
    else if (sign === ')') {
      if (many && ONE.get(within?.call)?.(within.n)) each();
      const { call, n, sign: front } = open.pop() ?? { n: 0 };
      if (!n || (wants && !(call && (last === '(' || last === ',')))) return false; // SUM(A1,) is taken, (1+) is not
      if (call) {
        const [least, most] = TAKES.get(call) ?? [1, 255];
        const has = last === '(' ? 0 : n;
        if (has < least || has > most || (/^(?:COUNT)?IFS$/.test(call) && has % 2) || (/^(?:(?:SUM|AVERAGE|MAX|MIN)IFS|LET)$/.test(call) && has % 2 === 0)) return false;
      }
      wants = false;
      many = front === ':' || (!call && many);
      if (many && SIGN.test(front)) each();
      last = call ? ':' : '';
      continue;
    } else if (sign === ',' || sign === ';') {
      if (!within?.call || (wants && last !== '(' && last !== ',')) return false;
      if (many && ONE.get(within.call)?.(within.n)) each();
      many = false;
      const gives = within.call === 'LAMBDA' || (within.call === 'LET' && within.n % 2 === 1);
      if (gives && !before) return false;
      if (gives && !own.has(before)) own.set(before, false);
      within.gives = gives ? before : null;
      within.n++;
      wants = true;
      last = ',';
      continue;
    } else if (sign === '%') { if (wants) return false; if (many) each(); many = false; last = ''; continue; }
    else if (sign === ':') { if (wants || last !== ':' || !/^\s*(?:\u0001?\$?[A-Z]{1,3}\$?\d|[A-Z][\w.]*\()/i.test(s.slice(PIECE.lastIndex, PIECE.lastIndex + 60))) return false; wants = true; }
    else if (wants && sign !== '-' && sign !== '+') return false;
    else if (many) each();
    many = false;
    wants = true;
    last = sign;
  }
  if (many) each();
  return !wants && !open.length;
}
/** A formula as Excel's file has it; null: it reaches outside the sheets (R-MF3), or it is none that Excel would take: then it stays text. sheets: the names there are. @returns {{ f, fills } | null} fills: its cell has to be marked as one that counts over ranges and fills the cells beside it. */
function readFormula(v, sheets) {
  if (!v.startsWith('=') || v.length > 8000 || v.includes('\u0001') || v.includes('\u0002')) return null;
  const pieces = v.slice(1).split(/("(?:[^"]|"")*")/); // texts at the odd places
  if (pieces.some((p, i) => i % 2 === 0 && p.includes('"'))) return null;
  const known = new Map(sheets.map((s) => [s.toLowerCase(), s]));
  const named = []; // the sheets in the order in which they stand there, always in quotes: Q1 without them is a cell
  const code = pieces.filter((_, i) => i % 2 === 0).join('""').replace(SHEET, (_, quoted, first, name) => {
    const cell = first && !known.has(first.toLowerCase()) ? `${first}:` : ''; // B2:Plan!B9
    const all = (quoted?.replaceAll("''", "'") ?? (first && !cell ? `${first}:${name}` : name)).split(':').map((s) => known.get(s.toLowerCase()));
    named.push(all.length < 3 && all.every(Boolean) ? `'${all.join(':').replaceAll("'", "''")}'!` : null);
    return `${cell}${all.length > 1 ? '\u0002' : '\u0001'}`;
  });
  if (named.includes(null) || ASKS.test(code) || OUTSIDE.test(code)) return null;
  const semicolons = code.includes(';') && !code.includes('{');
  const own = new Map();
  const found = { own, fills: false, words: [] };
  if ((semicolons && code.includes(',')) || !taken(code, found)) return null;
  if (found.words.some((w) => ASKS_ALONE.test(w) && (w.startsWith('_') || !own.has(w)))) return null;
  let text = -1;
  let sheet = 0;
  const f = (semicolons ? code.replaceAll(';', ',') : code).replace(/(?<![\w.$\u0001\u0002])([A-Z_][\w.]*)(?:[ \n]*(\())?/gi, (all, word, bracket = '', at, whole) => {
    if (!bracket && (whole[at - 1] === ':' || whole[at + all.length] === ':')) return all; // the column in A:A
    const bare = word.replace(MARKS, '');
    const name = bare.toUpperCase();
    if (bracket ? own.get(name) : own.has(name)) return `_xlpm.${bare}${bracket}`;
    if (!bracket) return all;
    return `${name === 'FILTER' || name === 'SORT' ? '_xlfn._xlws.' : NEWER.has(name) || bare !== word ? '_xlfn.' : ''}${name}(`;
  }).replace(/""|[\u0001\u0002]/g, (m) => (m === '""' ? pieces[text += 2] : named[sheet++]));
  return { f, fills: found.fills };
}
export const formulaOf = (v, sheets = []) => readFormula(v, sheets)?.f ?? null;

const DAY = 86_400_000;
const MONEY = /^([+-]?)\s*([$€£¥₽₴₸₹])|([$€£¥₽₴₸₹])$/;
/** A cell → { n, format } for a number or a date, { text } else. signs: of its column (cells.js); plain: the model was told how to write numbers, so "1.234" is one and a bit. */
export function cellOf(v, signs = {}, plain = false) {
  const t = v.trim().replace(/^[−–](?=\d)/, '-');
  const text = { text: v };
  if (!/\d/.test(t) || t.length > 40) return text;
  const digits = t.replace(/\D/g, '');
  const sure = plain && /^-?\d+(?:\.\d+)?$/.test(t);
  if (digits.length > 15 || /^[+-]?0\d/.test(t) || /^\+\d{7,}$/.test(t) || /[a-z(]/i.test(t.replace(/\s?[ap]\.?m\.?$/i, '').replace(/(\d)T(\d)/, '$1$2'))) return text; // more digits than a number holds, "007", a telephone number, 1e5, (3)
  if (!sure && canBeEither(v, signs) && [...signs.unsure ?? [], ...signs.unsureDates ?? []].length) return { text: v, either: true };
  const n = numberOf(t, signs);
  if (n !== null) {
    const apart = /^\D*\d{1,3}(?:[.,\s'\u2019]\d{3})+(?:[.,]\d*)?\D*$/.test(t) && Math.abs(n) >= 1000;
    const after = Number.isInteger(n) && apart ? 0 : /[.,](\d+)\D*$/.exec(t)?.[1].length ?? 0;
    const number = `${apart ? '#,##0' : '0'}${after ? `.${'0'.repeat(Math.min(10, after))}` : ''}`; // as it is written
    if (t.endsWith('%')) return { n: Number((n / 100).toPrecision(15)), format: `${number}%` };
    const m = MONEY.exec(t);
    if (m) return { n, format: m[2] ? `"${m[2]}"${number}` : `${number}${/\s\S$/.test(t) ? ' ' : ''}"${m[3]}"` };
    return { n, format: number === '0' ? null : number };
  }
  const d = dateOf(t, signs);
  const m = /^(\d+)([-/.])(\d+)\2(\d+)(?:(?:T|,?\s+)\d{1,2}:\d\d(:\d\d)?)?$/.exec(t);
  if (!d || !m || d.zone || d.x < Date.UTC(1900, 2, 1)) return text;
  const { 1: first, 2: sign, 5: withSeconds } = m;
  const day = new Date(d.x).getUTCDate();
  const order = first.length === 4 ? ['yyyy', 'mm', 'dd'] : Number(first) === day && (Number(m[3]) !== day || signs.dayFirst || sign === '.') ? ['dd', 'mm', 'yyyy'] : ['mm', 'dd', 'yyyy'];
  return { n: (d.x - Date.UTC(1899, 11, 30)) / DAY, format: `${order.join(sign === '/' ? '\\/' : sign)}${d.to - d.x === DAY ? '' : ` hh:mm${withSeconds ? ':ss' : ''}`}` };
}

/** Formulas that reckon with their cells: one that only counts or looks something up is as well with text. */
const RECKONS = /\b(?:SUM|AVERAGE|MIN|MAX|MEDIAN|PRODUCT|STDEV|VAR|LARGE|SMALL|ROUND)[\w.]*\s*\(|[-+*/^]/i;
/** The cells of a formula: B2, $B$2:$C$9, B:B, Plan!B2:B9, 'Plan 2026'!B2 */
const CELLS = /(?:(?:'((?:[^']|'')+)'|(?<![\p{L}\p{N}_.])([\p{L}_][\p{L}\p{N}_.]*))!)?(?<![\w.$:])\$?([A-Z]{1,3})\$?(\d+)?(?::\$?([A-Z]{1,3})\$?(\d+)?)?(?![\w.(!])/giu;
/** Cells that a formula reckons with although they stay text, as "$1,234" where nothing tells a thousand from one and a bit: Excel's SUM passes over them (R-MF5). At most three, as they are written. */
export function textInSums(content) {
  const sheets = sheetsOf(content);
  const names = sheetNames(sheets);
  const open = sheets.map(({ rows }) => { // of each sheet: column → [row, text] of such cells
    const signs = signsOf();
    rows.slice(1).forEach((r) => signs.row(r));
    const { signs: known = {} } = signs.told();
    const by = new Map();
    rows.forEach((r, y) => y && r.forEach((v, x) => { if (cellOf(v, known[x], true).either && numberOf(v, known[x]) !== null) by.set(x + 1, [...by.get(x + 1) ?? [], [y + 1, v]].slice(0, 100)); }));
    return by;
  });
  if (!open.some((by) => by.size)) return [];
  for (const [i, { rows }] of sheets.entries()) {
    for (const v of rows.flat()) {
      if (!v.startsWith('=') || !RECKONS.test(v) || !readFormula(v, names)) continue;
      for (const [, quoted, bare, a, from, b = a, to] of v.replace(/"(?:[^"]|"")*"/g, '""').matchAll(CELLS)) {
        const sheet = quoted ?? bare;
        const by = open[sheet === undefined ? i : names.findIndex((n) => n.toLowerCase() === sheet.replaceAll("''", "'").toLowerCase())];
        const [first, last] = [from ? Number(from) : 1, to ? Number(to) : from && b === a ? Number(from) : ROWS];
        const found = [...by ?? []].filter(([x]) => x >= columnOf(a) && x <= columnOf(b)).flatMap(([, all]) => all.filter(([y]) => y >= first && y <= last).map(([, text]) => text.trim()));
        if (found.length) return found.slice(0, 3);
      }
    }
  }
  return [];
}

// ---- .xlsx ------------------------------------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
export const xml = (v) => String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const COLUMNS = 16_384;
const ROWS = 1_048_576;
const CELL = 32_767;
const columnName = (i) => { let out = ''; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + ((n - 1) % 26)) + out; return out; };
/** Names that Excel takes: at most 31 letters, none of its own signs, no two alike. */
function sheetNames(sheets) {
  const had = new Set();
  return sheets.map(({ name }, i) => {
    const base = [...String(name ?? '').replace(/[[\]:*?/\\\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').replace(/^[' ]+|[' ]+$/g, '')].slice(0, 31).join('').trim() || `Sheet${i + 1}`;
    let own = base;
    for (let n = 2; had.has(own.toLowerCase()); n++) own = `${base.slice(0, 27)} ${n}`;
    had.add(own.toLowerCase());
    return own;
  });
}
/** A sheet's width of a column, by what stands in it. */
const widthOf = (texts) => Math.min(60, Math.max(8, ...texts.map((t) => Math.max(...String(t).slice(0, 200).split('\n').map((l) => l.length)) + 2)));

/** What a cell with cm="1" says: its formula fills the cells beside it. */
const FILLED = '<metadata xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:xda="http://schemas.microsoft.com/office/spreadsheetml/2017/dynamicarray"><metadataTypes count="1"><metadataType name="XLDAPR" minSupportedVersion="120000" copy="1" pasteAll="1" pasteValues="1" merge="1" splitFirst="1" rowColShift="1" clearFormats="1" clearComments="1" assign="1" coerce="1" cellMeta="1"/></metadataTypes><futureMetadata name="XLDAPR" count="1"><bk><extLst><ext uri="{bdbb8cdc-fa1e-496e-a857-3c3f30c029c3}"><xda:dynamicArrayProperties fDynamic="1" fCollapsed="0"/></ext></extLst></bk></futureMetadata><cellMetadata count="1"><bk><rc t="1" v="0"/></bk></cellMetadata></metadata>';

/** sheets: [{ name, rows }], the first row of each its heads. formulas: whether "=…" is one. */
export function workbook(sheets, { at = new Date(), formulas = false, plain = false } = {}) {
  const all = sheets.length ? sheets : [{ name: null, rows: [] }];
  const formats = []; // the number formats that are used; a cell's style is its place here + 2: 0 plain, 1 a head
  const styleOf = (format) => { if (!format) return 0; let i = formats.indexOf(format); if (i < 0) i = formats.push(format) - 1; return i + 2; };
  const names = sheetNames(all);
  let fills = false; // whether a formula is marked as one that fills the cells beside it
  const pages = all.map(({ rows }) => {
    const signs = signsOf();
    rows.slice(1).forEach((r) => signs.row(r));
    const { signs: known = {} } = signs.told();
    const cell = (v, r, c) => {
      const at = `${columnName(c)}${r + 1}`;
      if (v === undefined || v === '') return '';
      const formula = formulas ? readFormula(v, names) : null;
      fills ||= Boolean(formula?.fills);
      if (formula) return `<c r="${at}"${r ? '' : ' s="1"'}${formula.fills ? ` cm="1"><f t="array" ref="${at}">` : '><f>'}${xml(formula.f)}</f></c>`;
      const x = r ? cellOf(v, known[c], plain) : { text: v };
      if (x.text === undefined) return `<c r="${at}" s="${styleOf(x.format)}"><v>${x.n}</v></c>`;
      return `<c r="${at}" t="inlineStr"${r ? '' : ' s="1"'}><is><t${x.text === x.text.trim() ? '' : ' xml:space="preserve"'}>${xml(x.text.slice(0, CELL))}</t></is></c>`;
    };
    const body = rows.slice(0, ROWS).map((cells, r) => `<row r="${r + 1}">${cells.slice(0, COLUMNS).map((v, c) => cell(v, r, c)).join('')}</row>`).join('');
    const wide = Math.min(COLUMNS, rows.reduce((n, r) => Math.max(n, r.length), 0));
    const sample = rows.slice(0, 1000);
    const cols = Array.from({ length: wide }, (_, c) => `<col min="${c + 1}" max="${c + 1}" width="${widthOf(sample.map((r) => (r[c]?.startsWith('=') && formulas ? '' : r[c] ?? '')))}" customWidth="1"/>`).join('');
    const pane = rows.length > 1 ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' : '';
    return `${HEAD}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${pane}${cols ? `<cols>${cols}</cols>` : ''}<sheetData>${body}</sheetData></worksheet>`;
  });
  const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const xf = (id, font) => `<xf numFmtId="${id}" fontId="${font}" fillId="0" borderId="0" xfId="0"${id ? ' applyNumberFormat="1"' : ''}${font ? ' applyFont="1"' : ''}/>`;
  const parts = {
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/>${pages.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${type}.worksheet+xml"/>`).join('')}${fills ? `<Override PartName="/xl/metadata.xml" ContentType="${type}.sheetMetadata+xml"/>` : ''}</Types>`,
    '_rels/.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${rel}"><sheets>${names.map((n, i) => `<sheet name="${xml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets><calcPr calcId="0" fullCalcOnLoad="1"/></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${pages.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${pages.length + 1}" Type="${rel}/styles" Target="styles.xml"/>${fills ? `<Relationship Id="rId${pages.length + 2}" Type="${rel}/sheetMetadata" Target="metadata.xml"/>` : ''}</Relationships>`,
    'xl/styles.xml': `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${formats.length ? `<numFmts count="${formats.length}">${formats.map((f, i) => `<numFmt numFmtId="${164 + i}" formatCode="${xml(f)}"/>`).join('')}</numFmts>` : ''}<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${formats.length + 2}">${xf(0, 0)}${xf(0, 1)}${formats.map((_, i) => xf(164 + i, 0)).join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
  };
  if (fills) parts['xl/metadata.xml'] = FILLED;
  const bytes = (s) => new TextEncoder().encode(s);
  return zip([...Object.entries(parts).map(([name, s]) => ({ name, bytes: bytes(HEAD + s) })), ...pages.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, bytes: bytes(s) }))], at);
}
/** What a model wrote for a file .xlsx. */
export const sheetFile = (content, { at } = {}) => workbook(sheetsOf(content), { at, formulas: true, plain: true });

// ---- .csv -------------------------------------------------------------------------------------------------------

/** Where a table program may see a formula begin: at the start of a cell, and behind a sign at which one with other settings takes the line apart. */
const BEGINS = /(^|[;,\t\n\r])((?:[^\S\t\n\r]|")*)(?=[=+\-@])/g;
/** In a cell that would reach outside or run something an apostrophe stands before the formula: it is text then (R-MF3). */
function tame(v) {
  const from = v.search(BEGINS);
  if (from < 0) return v;
  const rest = v.slice(from);
  const outside = rest.search(OUTSIDE);
  // Another file or program is named with a place in it: [a.xlsx]S!A1, cmd|'…'!A1, 'http://…'#$S.A1. A list with a link in it is not.
  return ASKS.test(rest) || (outside >= 0 && /!\s*['$\p{L}\p{N}_]|'\s*#/u.test(rest.slice(outside))) ? v.replace(BEGINS, "$1$2'") : v;
}
/** Rows as text. With the mark at the beginning by which Excel knows its letters: without it every script but the Latin one is spoilt there. */
export function csvText(rows, sign = ',') {
  const cell = (v) => { const t = tame(v); return /["\n\r]/.test(t) || t.includes(sign) || t !== t.trim() ? `"${t.replaceAll('"', '""')}"` : t; };
  return `\ufeff${rows.map((r) => (r.length === 1 && r[0] === '' ? '""' : r.map(cell).join(sign))).join('\r\n')}\r\n`;
}
/** What a model wrote for a file .csv or .tsv: the same rows. */
export function csvFile(content, sign = ',') {
  const [first] = TABLE.test(content) ? sheetsOf(content) : [];
  return csvText(first?.rows ?? csvRows(content.trimEnd(), sign === '\t' ? (content.includes('\t') ? '\t' : ',') : signOf(content)).map((r) => r.cells), sign);
}
