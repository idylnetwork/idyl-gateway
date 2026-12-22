#!/usr/bin/env node
// Rebuild the web chat's one vendored browser module (browser-deps.js) from the pinned packages in package-lock.json,
// and compare it with the committed copy, or write it.
//
//   node apps/web-chat/vendor/build.mjs           rebuild in a temporary folder and compare (exit 1 if different)
//   node apps/web-chat/vendor/build.mjs --write   rebuild and write browser-deps.js
//
// A development step only (needs npm and the npm registry): `npm ci` checks every tarball against the lockfile's
// sha512 integrity, without install scripts; esbuild (pinned in the same lockfile) bundles entry.js for the browser,
// unminified, so the served file stays readable. One bundle on purpose: Buffer must be one class for both IDYL's
// protocol code and the DCAP library (Buffer.isBuffer across two copies would be false).
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'browser-deps.js');

export function header(lock) {
  const pins = Object.entries(lock.packages)
    .filter(([k]) => k.startsWith('node_modules/') && !k.includes('/@esbuild/'))
    .map(([k, v]) => `//   ${k.slice('node_modules/'.length)}@${v.version}  ${v.integrity}`)
    .join('\n');
  return `// Vendored browser dependencies of the IDYL web chat. DO NOT EDIT: regenerate with
// \`node apps/web-chat/vendor/build.mjs --write\` (entry: entry.js; pins: package-lock.json; esbuild bundle, ESM,
// es2022, browser, licences inline; elliptic's package.json reduced to its version). Licences are kept inline below.
// Packages (npm, integrity-checked by npm ci):
${pins}

`;
}

// Run inside the temporary folder (its node_modules): esbuild's API, for the one plugin above.
const ESBUILD_RUN = `const fs = require('fs');
const versionOnly = { name: 'version-only', setup(b) {
  b.onLoad({ filter: /[\\\\/]node_modules[\\\\/]elliptic[\\\\/]package\\.json$/ }, (a) => ({ contents: JSON.stringify({ version: JSON.parse(fs.readFileSync(a.path, 'utf8')).version }), loader: 'json' }));
} };
require('esbuild').build({ entryPoints: ['entry.js'], bundle: true, format: 'esm', target: 'es2022', platform: 'browser', legalComments: 'inline', logLevel: 'error', outfile: 'out.js', plugins: [versionOnly] })
  .catch(() => process.exit(1));
`;

function build() {
  const dir = mkdtempSync(path.join(tmpdir(), 'idyl-web-vendor-'));
  try {
    for (const f of ['package.json', 'package-lock.json', 'entry.js']) copyFileSync(path.join(HERE, f), path.join(dir, f));
    execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'ignore' });
    // elliptic reads its own package.json for a version string only; bundling that file would carry its author's
    // address and repository URL into the served code (the public export refuses personal addresses). It gets
    // { version } alone.
    writeFileSync(path.join(dir, 'run-esbuild.cjs'), ESBUILD_RUN);
    execFileSync(process.execPath, ['run-esbuild.cjs'], { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] });
    const lock = JSON.parse(readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
    return header(lock) + readFileSync(path.join(dir, 'out.js'), 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const out = build();
if (process.argv.includes('--write')) {
  writeFileSync(OUT, out);
  console.log(`wrote ${path.relative(process.cwd(), OUT)} (${out.length} bytes)`);
} else {
  const same = readFileSync(OUT, 'utf8') === out;
  console.log(same ? 'browser-deps.js: same as a fresh build' : 'browser-deps.js: DIFFERS from a fresh build');
  process.exit(same ? 0 : 1);
}
