// Colours in code blocks: comments, strings, numbers, keywords, names of calls, for the languages models usually write. A small scanner of
// our own, no dependency; the same file in the web chat and in Desktop (markdown.js calls it). It only cuts the text into pieces with a kind,
// never changes it: the pieces in a row are the code, letter for letter. A language it does not know has no colours.
// Cost: one pass; each pattern starts at the place it stands at and reads forward, and what is not closed goes to the end of its line or
// text once. So any input takes linear time.

const words = (text) => new Set(text.trim().split(/\s+/));
const C_LIKE = 'break case continue default do else enum for goto if return sizeof static struct switch typedef union void volatile while const extern inline int long short char float double signed unsigned bool true false';
const JS = 'as async await break case catch class const continue debugger default delete do else export extends false finally for from function get if import in instanceof let new null of return set static super switch this throw true try typeof undefined var void while with yield';
const SQL = 'add all alter and as asc begin between by case check column commit constraint create cross database default delete desc distinct drop else end exists foreign from full function group having if in index inner insert into is join key left like limit not null offset on or order outer over partition primary references returning right rollback select set table then transaction union unique update using values view when where with int integer bigint smallint serial varchar char text date timestamp boolean numeric decimal float real true false count sum avg min max';

/** line, block: how comments begin and end; quotes: of strings on one line; long: of strings over several lines; any: keywords in capitals too */
const c = (keywords, more) => ({ line: ['//'], block: ['/*', '*/'], quotes: '"\'', keywords: words(keywords), ...more });
const hash = (keywords, more) => ({ line: ['#'], quotes: '"\'', keywords: words(keywords), ...more });
const LANGUAGES = {
  javascript: c(JS, { long: ['`'] }),
  typescript: c(`${JS} abstract any boolean declare enum implements infer interface is keyof namespace never number object override private protected public readonly satisfies string symbol type unknown`, { long: ['`'] }),
  python: hash('and as assert async await break case class continue def del elif else except False finally for from global if import in is lambda match None nonlocal not or pass raise return self True try while with yield', { long: ['"""', "'''"] }),
  java: c('abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for if implements import instanceof int interface long native new null package private protected public record return sealed short static super switch synchronized this throw throws transient true false try var void volatile while yield', { long: ['"""'] }),
  c: c(C_LIKE, { hash: true }),
  cpp: c(`${C_LIKE} auto catch class concept consteval constexpr const_cast co_await co_return co_yield decltype delete dynamic_cast explicit export friend mutable namespace new noexcept nullptr operator override private protected public reinterpret_cast requires static_cast template this throw try typeid typename using virtual`, { hash: true }),
  csharp: c('abstract as async await base bool break byte case catch char class const continue decimal default delegate do double else enum event explicit false finally float for foreach get if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly record ref return sealed set short static string struct switch this throw true try typeof uint ulong using var virtual void volatile when where while yield', { hash: true }),
  go: c('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false iota string int int8 int16 int32 int64 uint uint8 uint16 uint32 uint64 byte rune float32 float64 bool error any', { long: ['`'] }),
  rust: c('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str String Vec Option Result Some None Ok Err', { quotes: '"', chars: true }),
  php: c('abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enum extends false final finally fn for foreach function global if implements include instanceof interface isset list match namespace new null or print private protected public readonly require require_once return static switch throw trait true try unset use var while yield', { line: ['//', '#'], variables: true }),
  swift: c('actor as associatedtype async await break case catch class continue default defer deinit do else enum extension fallthrough false fileprivate final for func guard if import in init inout internal is let mutating nil open operator override private protocol public repeat rethrows return self Self some static struct subscript super switch throw throws true try typealias var weak where while', { long: ['"""'], quotes: '"' }),
  kotlin: c('abstract as break by catch class companion const constructor continue data do else enum false finally for fun get if import in init inline interface internal is lateinit null object open operator override package private protected public return sealed set suspend super this throw true try typealias val var vararg when where while', { long: ['"""'] }),
  dart: c('abstract as async await break case catch class const continue default do dynamic else enum extends extension factory false final finally for get if implements import in is late library mixin new null operator part required return set static super switch this throw true try typedef var void while with yield int double bool String List Map', { long: ['"""', "'''"] }),
  scala: c('abstract case catch class def do else enum extends false final finally for given if implicit import lazy match new null object override package private protected return sealed super then this throw trait true try type using val var while with yield', { long: ['"""'], quotes: '"' }),
  solidity: c('abstract address assembly bool break bytes bytes32 calldata case catch constant constructor continue contract delete do else emit enum error event external fallback false for function if immutable import indexed interface internal is library mapping memory modifier new override payable pragma private public pure receive require return returns revert storage string struct super this throw true try type uint uint8 uint256 int int256 unchecked using view virtual while'),
  ruby: hash('alias and begin break case class def defined do else elsif end ensure false for if in module next nil not or redo require rescue retry return self super then true undef unless until when while yield attr_accessor attr_reader puts', { at: true }),
  shell: hash('case do done elif else esac exit export fi for function if in local read return select set shift source then trap unset until while echo cd sudo', { variables: true, spaced: true }),
  powershell: hash('begin break catch class continue do else elseif end exit filter finally for foreach function if in param process return switch throw trap try until while', { variables: true, block: ['<#', '#>'], any: true }),
  sql: { line: ['--'], block: ['/*', '*/'], quotes: '\'"', keywords: words(SQL), any: true },
  json: { quotes: '"', keywords: words('true false null'), keys: true },
  yaml: hash('true false null yes no on off', { keys: true, spaced: true }),
  toml: hash('true false', { keys: true, long: ['"""', "'''"], heads: true }),
  ini: { line: [';', '#'], quotes: '"', keywords: words('true false'), keys: true, heads: true },
  css: { block: ['/*', '*/'], line: [], quotes: '"\'', keywords: words('important inherit initial unset auto none'), keys: true, at: true, dashes: true },
  scss: { block: ['/*', '*/'], line: ['//'], quotes: '"\'', keywords: words('important inherit initial unset auto none'), keys: true, at: true, variables: true, dashes: true },
  html: { markup: true },
  lua: { line: ['--'], block: ['--[[', ']]'], quotes: '"\'', keywords: words('and break do else elseif end false for function goto if in local nil not or repeat return then true until while') },
  r: hash('break else FALSE for function if in Inf NA NaN next NULL repeat return TRUE while library'),
  perl: hash('and cmp eq else elsif for foreach ge gt if last le lt my ne next no not or our package print push return shift sub undef unless until use while', { variables: true }),
  haskell: { line: ['--'], block: ['{-', '-}'], quotes: '"', keywords: words('case class data deriving do else if import in infix infixl infixr instance let module newtype of qualified then type where') },
  elixir: hash('after alias and case catch cond def defmodule defp defstruct do else end false fn for if import in nil not or quote raise receive require rescue true try unless unquote use when with', { long: ['"""'], at: true }),
  dockerfile: hash('FROM RUN CMD LABEL EXPOSE ENV ADD COPY ENTRYPOINT VOLUME USER WORKDIR ARG ONBUILD STOPSIGNAL HEALTHCHECK SHELL AS', { variables: true, spaced: true }),
  makefile: hash('define else endef endif export ifdef ifeq ifndef ifneq include override', { variables: true }),
  latex: { line: ['%'], quotes: '', keywords: words(''), backslash: true },
  diff: { diff: true },
};
const ALSO = { js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', node: 'javascript', ts: 'typescript', tsx: 'typescript', py: 'python', python3: 'python', h: 'c', 'c++': 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', arduino: 'cpp', 'c#': 'csharp', cs: 'csharp', golang: 'go', rs: 'rust', kt: 'kotlin', kts: 'kotlin', sol: 'solidity', rb: 'ruby', sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell', console: 'shell', ps1: 'powershell', pwsh: 'powershell', postgresql: 'sql', postgres: 'sql', mysql: 'sql', sqlite: 'sql', plsql: 'sql', jsonc: 'javascript', json5: 'javascript', yml: 'yaml', conf: 'ini', cfg: 'ini', env: 'ini', dotenv: 'ini', properties: 'ini', less: 'scss', sass: 'scss', xml: 'html', svg: 'html', vue: 'html', svelte: 'html', xhtml: 'html', docker: 'dockerfile', make: 'makefile', tex: 'latex', patch: 'diff', pl: 'perl', hs: 'haskell', ex: 'elixir', exs: 'elixir' };
const languageOf = (name) => { const n = name.toLowerCase(); const key = Object.hasOwn(ALSO, n) ? ALSO[n] : n; return Object.hasOwn(LANGUAGES, key) ? LANGUAGES[key] : null; };

const NAME = /[\p{L}\p{N}_$]+/uy;
const DASHED = /[\p{L}\p{N}_-]+/uy;
const NUMBER = /0[xXbBoO][\da-fA-F_]+[a-zA-Z]?\d*|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?[a-zA-Z%]{0,3}/y;
const HEX_COLOR = /#[\da-fA-F]{3,8}(?![\p{L}\p{N}_])/uy;
const VARIABLE = /\$(?:\{[^}\n]{0,200}\}|[\p{L}\p{N}_]+|[?#@*!$])/uy;
const CHARACTER = /'(?:\\(?:u\{[^}\n]{0,8}\}|.)|[^'\\\n])'/y;
const LETTER = /[\p{L}_$]/u;
const read = (pattern, text, i) => { pattern.lastIndex = i; return pattern.exec(text)?.[0] ?? null; };

/** A string that ends on its line: the place after it. */
function endOfString(text, i) {
  const quote = text[i];
  let k = i + 1;
  for (; k < text.length && text[k] !== '\n'; k++) {
    if (text[k] === '\\') { if (text[k + 1] === '\n') break; k++; } else if (text[k] === quote) return k + 1;
  }
  return Math.min(k, text.length);
}
const endOf = (text, end, from) => { const at = text.indexOf(end, from); return at < 0 ? text.length : at + end.length; };
const endOfLine = (text, i) => { const at = text.indexOf('\n', i); return at < 0 ? text.length : at; };

/** → [[kind or null, piece], …], the code in pieces; null: no colours for this language. Kinds: comment, string, number, word, call, name, in, out */
export function colors(text, language) {
  const l = languageOf(language);
  if (!l) return null;
  const out = [];
  let from = 0; // of the piece without a kind that is being read
  const put = (kind, a, b) => {
    if (a > from) out.push([null, text.slice(from, a)]);
    if (b > a) out.push([kind, text.slice(a, b)]);
    from = b;
  };
  if (l.diff) lines(text, put);
  else if (l.markup) markup(text, put);
  else code(text, l, put);
  put(null, text.length, text.length);
  return out;
}

function lines(text, put) {
  for (let i = 0; i < text.length;) {
    const end = endOfLine(text, i);
    const c0 = text[i];
    if (text.startsWith('@@', i)) put('call', i, end);
    else if (text.startsWith('+++', i) || text.startsWith('---', i) || text.startsWith('diff ', i) || text.startsWith('index ', i)) put('comment', i, end);
    else if (c0 === '+') put('in', i, end);
    else if (c0 === '-') put('out', i, end);
    i = end + 1;
  }
}

const TAG = /<\/?[A-Za-z][\w:.-]*|<![A-Za-z]+/y;
const ATTRIBUTE = /[A-Za-z_:@#.*[(][\w:.@#()[\]*-]*/y;
function markup(text, put) {
  let inTag = false;
  for (let i = 0; i < text.length;) {
    if (!inTag) {
      const at = text.indexOf('<', i);
      if (at < 0) return;
      i = at;
      if (text.startsWith('<!--', i)) { const end = endOf(text, '-->', i + 4); put('comment', i, end); i = end; continue; }
      const tag = read(TAG, text, i);
      if (!tag) { i++; continue; }
      put('word', i, i + tag.length);
      i += tag.length;
      inTag = true;
      continue;
    }
    const c0 = text[i];
    if (c0 === '>') { put('word', text[i - 1] === '/' ? i - 1 : i, i + 1); inTag = false; i++; continue; }
    if (c0 === '"' || c0 === "'") { const end = endOf(text, c0, i + 1); put('string', i, end); i = end; continue; }
    const name = read(ATTRIBUTE, text, i);
    if (name) { put('name', i, i + name.length); i += name.length; } else i++;
  }
}

function code(text, l, put) {
  const starts = [...(l.line ?? []), ...(l.block ? [l.block[0]] : [])];
  let lineStart = true; // only spaces so far
  for (let i = 0; i < text.length;) {
    const c0 = text[i];
    if (c0 === '\n') { lineStart = true; i++; continue; }
    if (c0 === ' ' || c0 === '\t') { i++; continue; }
    const first = lineStart;
    lineStart = false;
    if (starts.length && starts.some((s) => text.startsWith(s, i)) && !(l.spaced && c0 === '#' && i > 0 && !/\s/.test(text[i - 1]))) { // in a shell a # inside a word is none
      const end = l.block && text.startsWith(l.block[0], i) ? endOf(text, l.block[1], i + l.block[0].length) : endOfLine(text, i);
      put('comment', i, end);
      i = end;
      continue;
    }
    const long = l.long?.find((q) => text.startsWith(q, i));
    if (long) {
      let end = text.indexOf(long, i + long.length);
      while (end > 0 && text[end - 1] === '\\' && text[end - 2] !== '\\') end = text.indexOf(long, end + 1);
      end = end < 0 ? text.length : end + long.length;
      put('string', i, end);
      i = end;
      continue;
    }
    if (l.chars && c0 === "'") { const it = read(CHARACTER, text, i); if (it) { put('string', i, i + it.length); i += it.length; continue; } }
    if (l.quotes?.includes(c0)) {
      const end = endOfString(text, i);
      put(l.keys && /^[ \t]*[:=]/.test(text.slice(end, end + 8)) ? 'name' : 'string', i, end);
      i = end;
      continue;
    }
    if (l.hash && first && c0 === '#') { const v = read(/#[ \t]*[a-z]*/y, text, i); put('word', i, i + v.length); i += v.length; continue; }
    if (l.heads && first && c0 === '[') { const end = endOfLine(text, i); put('word', i, end); i = end; continue; }
    if (l.variables && c0 === '$') { const it = read(VARIABLE, text, i); if (it) { put('name', i, i + it.length); i += it.length; continue; } }
    if (l.dashes && c0 === '#') { const it = read(HEX_COLOR, text, i); if (it) { put('number', i, i + it.length); i += it.length; continue; } }
    if ((l.at && c0 === '@') || (l.backslash && c0 === '\\')) { const it = read(l.dashes ? DASHED : NAME, text, i + 1); if (it) { put('word', i, i + 1 + it.length); i += 1 + it.length; continue; } }
    if (c0 >= '0' && c0 <= '9') { const it = read(NUMBER, text, i); put('number', i, i + it.length); i += it.length; continue; }
    if (LETTER.test(c0) || c0 > '\u007f' || (l.dashes && c0 === '-')) {
      const it = read(l.dashes || (l.keys && l.line?.[0] === '#') ? DASHED : NAME, text, i);
      if (!it) { i++; continue; }
      const end = i + it.length;
      const next = text.slice(end, end + 2);
      if (l.keywords.has(it) || (l.any && l.keywords.has(it.toLowerCase()))) { if (text[i - 1] !== '.') put('word', i, end); } else if (l.keys && (/^:(?:\s|$)/.test(next) || (first && /^ ?=/.test(next)) || (l.dashes && next[0] === ':' && first))) put('name', i, end);
      else if (next[0] === '(' && !l.dashes) put('call', i, end);
      i = end;
      continue;
    }
    i++;
  }
}
