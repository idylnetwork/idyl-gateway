// Which kind of file this is, by its name and its first bytes (R-F2). No imports but the numbers: Desktop's window loads a copy.
import { FILE_MAX, NAME_MAX, SHEET_FILE_MAX } from './limits.js';

/** Text and code files. */
export const TEXT_EXTENSIONS = Object.freeze(['txt', 'text', 'md', 'markdown', 'mdx', 'rst', 'adoc', 'json', 'jsonl', 'ndjson', 'json5', 'geojson', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'properties', 'env', 'log', 'xml', 'xsd', 'xsl', 'svg', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte', 'astro', 'py', 'pyi', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'groovy', 'gradle', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'fs', 'php', 'swift', 'm', 'mm', 'r', 'jl', 'lua', 'pl', 'pm', 'dart', 'ex', 'exs', 'erl', 'hs', 'clj', 'el', 'lisp', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'sql', 'graphql', 'gql', 'proto', 'tf', 'hcl', 'nix', 'cmake', 'mk', 'diff', 'patch', 'tex', 'bib', 'sol', 'move', 'zig', 'nim', 'v', 'sv', 'vhd', 'asm', 's', 'ipynb', 'lock', 'srt', 'vtt', 'ics', 'vcf', 'eml', 'reg', 'csproj', 'sln', 'plist']);
/** Files known by their whole name, without an extension. */
export const TEXT_NAMES = Object.freeze(['makefile', 'dockerfile', 'containerfile', 'readme', 'license', 'changelog', 'gemfile', 'rakefile', 'procfile', 'vagrantfile', 'justfile', '.gitignore', '.dockerignore', '.editorconfig', '.prettierrc', '.eslintrc', '.npmrc', '.nvmrc', '.env']);

const BY_EXTENSION = new Map([
  ...TEXT_EXTENSIONS.map((x) => [x, 'text']),
  ['csv', 'csv'], ['tsv', 'csv'], ['tab', 'csv'],
  ['pdf', 'pdf'],
  ['docx', 'word'], ['docm', 'word'], ['dotx', 'word'],
  ['pptx', 'slides'], ['pptm', 'slides'], ['ppsx', 'slides'],
  ['xlsx', 'sheet'], ['xlsm', 'sheet'], ['xltx', 'sheet'],
  ['odt', 'odt'], ['ods', 'ods'], ['odp', 'odp'],
  ['epub', 'epub'],
]);
/** Files we know and do not read, with the way out (say.js). */
const OLD = new Map([['doc', '.docx'], ['dot', '.docx'], ['rtf', '.docx'], ['pages', '.docx'], ['xls', '.xlsx'], ['xlsb', '.xlsx'], ['numbers', '.xlsx'], ['ppt', '.pptx'], ['pps', '.pptx'], ['key', '.pptx']]);

export const isTable = (kind) => kind === 'csv' || kind === 'sheet' || kind === 'ods';
export const isArchive = (kind) => ['word', 'slides', 'sheet', 'odt', 'ods', 'odp', 'epub'].includes(kind);
/** What the person and the model read. */
export const KIND_WORD = Object.freeze({ text: 'text', csv: 'table (CSV)', pdf: 'PDF', word: 'Word document', slides: 'presentation', sheet: 'Excel table', odt: 'text document', ods: 'table', odp: 'presentation', epub: 'book (EPUB)' });

/** The name as shown: no control or direction-override characters. */
export function cleanName(name) {
  return String(name ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/ +/g, ' ')
    .trim()
    .slice(0, NAME_MAX);
}

const extension = (name) => {
  const n = String(name || '').toLowerCase();
  const dot = n.lastIndexOf('.');
  return dot > 0 ? n.slice(dot + 1) : '';
};

/** 'text' | 'csv' | 'pdf' | … by the name alone; { old: '.docx' } for a format that has to be saved anew; null: not known (it may still be text). */
export function kindByName(name) {
  if (TEXT_NAMES.includes(String(name || '').toLowerCase())) return 'text';
  const x = extension(name);
  return BY_EXTENSION.get(x) ?? (OLD.has(x) ? { old: OLD.get(x) } : null);
}

export const sizeLimit = (kind) => (kind === 'sheet' || kind === 'ods' ? SHEET_FILE_MAX : FILE_MAX);

const starts = (b, ...bytes) => bytes.every((x, i) => b[i] === x);
/** What the first bytes say, whatever the name: 'pdf', 'zip', 'ole' (old Office, or one with a password), or null. */
export function kindByBytes(b) {
  for (let i = 0; i + 5 <= Math.min(b.length, 1024); i++) if (b[i] === 0x25 && starts(b.subarray(i), 0x25, 0x50, 0x44, 0x46, 0x2d)) return 'pdf'; // "%PDF-", some have rubbish before it
  if (starts(b, 0x50, 0x4b, 0x03, 0x04) || starts(b, 0x50, 0x4b, 0x05, 0x06)) return 'zip';
  if (starts(b, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) return 'ole';
  return null;
}
/** The kind, by the name and the first bytes (4 KB are plenty), or { not: why it is not read (say.js), more? }. An unknown name: a text, if it is one. */
export function kindFrom(name, first) {
  const byName = kindByName(name);
  const byBytes = kindByBytes(first);
  if (byBytes === 'ole') return byName?.old ? { not: 'old', more: byName.old } : { not: isArchive(byName) ? 'locked' : byName ? 'old_or_locked' : 'kind' };
  if (byName?.old) return byBytes === null && byName.old === '.xlsx' && /\.xls$/i.test(name) && !first.includes(0) ? 'csv' : { not: 'old', more: byName.old }; // many programs save CSV as .xls
  if (byBytes === 'pdf' && !((byName === 'text' || byName === 'csv') && first[0] !== 0x25)) return 'pdf'; // a text may speak of "%PDF-"
  if (byBytes === 'zip') return isArchive(byName) ? byName : { not: byName ? 'broken' : 'zip' };
  return byName === 'pdf' || isArchive(byName) ? { not: 'broken' } : byName ?? 'text';
}
