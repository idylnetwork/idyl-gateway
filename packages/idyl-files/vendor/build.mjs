#!/usr/bin/env node
// Rebuilds the libraries that read files, and compares them with the committed copies, or writes them:
//   parts.js   zip.js (opens single entries of an archive), saxes (XML in pieces), papaparse (CSV in pieces)
//   pdf.js     pdf.js of Mozilla, its reader and its worker in one; with one change of ours (ROOM)
//   jbig2_nowasm_fallback.js, openjpeg_nowasm_fallback.js   for pages that are drawn: fax and JBIG2 pictures, and JPEG 2000. As plain
//              JavaScript, since the page's policy allows no WebAssembly; pdf.js asks for them by these names
//   cmaps.js   the character tables of Chinese, Japanese and Korean PDFs, loaded only when one needs them
//   LICENSES.txt
//
//   node packages/idyl-files/vendor/build.mjs           rebuild in a temporary folder and compare (exit 1 if different)
//   node packages/idyl-files/vendor/build.mjs --write
//
// A development step only: `npm ci` checks every package against the lockfile's integrity, without install scripts.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TAKEN = ['@zip.js/zip.js', 'papaparse', 'pdfjs-dist', 'saxes', 'xmlchars'];
const dir = mkdtempSync(path.join(tmpdir(), 'idyl-files-vendor-'));

/** The one change of ours: pdf.js unpacks without a bound. At both places where what it unpacks grows, it asks first (read-pdf.js: globalThis.idylRoom). */
const ROOM = [
  ['    for (; n3 < e3; ) n3 *= 2;\n    const a3 = new Uint8Array(n3);\n', '    for (; n3 < e3; ) n3 *= 2;\n    globalThis.idylRoom?.(n3);\n    const a3 = new Uint8Array(n3);\n'],
  ['        i3 += e4.byteLength;\n      }\n      if (1 === s3.length) return { decompressed:', '        i3 += e4.byteLength;\n        globalThis.idylRoom?.(i3);\n      }\n      if (1 === s3.length) return { decompressed:'],
];
function asksFirst(text) {
  for (const [theirs, ours] of ROOM) {
    if (text.split(theirs).length !== 2) throw new Error('pdf.js unpacks in another way than before: look where it grows, and change ROOM');
    text = text.replace(theirs, () => ours);
  }
  return text;
}

/** saxes ships no licence file: its word (ISC), its author and the text of that licence. */
function isc(name) {
  const { author, license, repository } = JSON.parse(readFileSync(path.join(dir, 'node_modules', name, 'package.json'), 'utf8'));
  const by = (typeof author === 'string' ? author : author?.name ?? '').replace(/\s*<[^>]*>/, '');
  return `Licence ${license}, by ${by}. Source: ${repository?.url ?? repository}

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`;
}

try {
  for (const f of ['package.json', 'package-lock.json', 'entry-parts.js', 'entry-pdf.js', 'before-pdf.js']) copyFileSync(path.join(HERE, f), path.join(dir, f));
  execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'ignore' });
  const { packages } = JSON.parse(readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
  const pin = (n) => `//   ${n}@${packages[`node_modules/${n}`].version}  ${packages[`node_modules/${n}`].integrity}`;
  const head = (title, names) => `// ${title} DO NOT EDIT: regenerate with \`node packages/idyl-files/vendor/build.mjs --write\`.\n// Licences: LICENSES.txt. Packages (npm, integrity-checked by npm ci):\n${names.map(pin).join('\n')}\n\n`;
  const bundle = (entry, more = []) => {
    execFileSync(path.join(dir, 'node_modules/.bin/esbuild'), [entry, '--bundle', '--format=esm', '--target=es2022', '--platform=browser', '--legal-comments=none', '--log-level=error', '--outfile=out.js', ...more], { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] });
    return readFileSync(path.join(dir, 'out.js'), 'utf8');
  };
  const cmaps = path.join(dir, 'node_modules/pdfjs-dist/cmaps');
  const tables = readdirSync(cmaps).filter((f) => f.endsWith('.bcmap')).sort().map((f) => `  ${JSON.stringify(f.slice(0, -6))}: '${readFileSync(path.join(cmaps, f)).toString('base64')}',`);
  const licences = TAKEN.map((n) => {
    const at = path.join(dir, 'node_modules', n);
    const file = readdirSync(at).find((f) => /^licen[cs]e/i.test(f));
    const { license } = JSON.parse(readFileSync(path.join(at, 'package.json'), 'utf8'));
    return `${n} ${packages[`node_modules/${n}`].version} (${license})\n\n${file ? readFileSync(path.join(at, file), 'utf8').trim() : isc(n)}`;
  });
  // What stands inside those packages and is somebody else's: named here, since the packages do not say it at one place.
  const at = (f) => readFileSync(path.join(dir, 'node_modules', f), 'utf8').trim();
  const core = packages['node_modules/core-js'].version;
  if (!at('pdfjs-dist/legacy/build/pdf.min.mjs').includes(`core-js/blob/v${core}/LICENSE`)) throw new Error('pdf.js has another core-js inside than package.json names');
  licences.push(`core-js ${core} (MIT), inside pdf.js\n\n${at('core-js/LICENSE')}`);
  licences.push(`The JavaScript that loads qcms (MIT), inside pdf.js; qcms itself is not here\n\n${at('pdfjs-dist/wasm/LICENSE_PDFJS_QCMS')}\n\n${at('pdfjs-dist/wasm/LICENSE_QCMS')}`);
  licences.push(`OpenJPEG (BSD-2-Clause) in openjpeg_nowasm_fallback.js, and the JavaScript that loads it\n\n${at('pdfjs-dist/wasm/LICENSE_PDFJS_OPENJPEG')}\n\n${at('pdfjs-dist/wasm/LICENSE_OPENJPEG')}`);
  licences.push(`The JBIG2 and fax decoder of PDFium (BSD-3-Clause, Apache-2.0) in jbig2_nowasm_fallback.js, and the JavaScript that loads it\n\n${at('pdfjs-dist/wasm/LICENSE_PDFJS_JBIG2')}\n\n${at('pdfjs-dist/wasm/LICENSE_JBIG2')}`);
  licences.push(`sax 1.2.4 (ISC), of which saxes is a fork\n\n${at('sax/LICENSE')}`);
  licences.push(`The character tables in cmaps.js\n\n${readFileSync(path.join(cmaps, 'LICENSE'), 'utf8').trim()}`);
  const out = {
    'parts.js': head('ZIP, XML and CSV for reading attached files.', ['@zip.js/zip.js', 'saxes', 'xmlchars', 'papaparse']) + bundle('entry-parts.js'),
    'pdf.js': head('PDF for reading attached files.', ['pdfjs-dist']) + asksFirst(bundle('entry-pdf.js', ['--external:node:*', '--external:fs', '--external:url', '--external:module', '--external:@napi-rs/canvas'])),
    'cmaps.js': `${head('Character tables for PDFs in Chinese, Japanese and Korean, from pdfjs-dist.', ['pdfjs-dist'])}export default {\n${tables.join('\n')}\n};\n`,
    ...Object.fromEntries([['jbig2_nowasm_fallback.js', 'Fax and JBIG2 pictures in PDFs.'], ['openjpeg_nowasm_fallback.js', 'JPEG 2000 pictures in PDFs.']].map(([f, title]) => [f, head(title, ['pdfjs-dist']) + at(`pdfjs-dist/wasm/${f}`) + '\n'])),
    'LICENSES.txt': `${licences.join(`\n\n${'-'.repeat(78)}\n\n`)}\n`,
  };
  for (const [name, text] of Object.entries(out)) {
    if (process.argv.includes('--write')) writeFileSync(path.join(HERE, name), text);
    let kept = null;
    try { kept = readFileSync(path.join(HERE, name), 'utf8'); } catch { /* not there */ }
    if (kept === text) process.stdout.write(`${name}: ${text.length} characters, as committed\n`);
    else {
      process.exitCode = 1;
      process.stderr.write(`${name} differs from what the pinned packages give\n`);
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
