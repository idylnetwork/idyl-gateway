#!/usr/bin/env node
// Rebuild the vendored ML-KEM-768 module used by IDYL Sealed ISC2, from pinned
// npm packages, and check it against the committed copies or write them.
//
//   node scripts/vendor-ml-kem.mjs           rebuild in a temporary folder and compare with the two committed copies
//   node scripts/vendor-ml-kem.mjs --write   rebuild and write both copies
//
// Needs npm and the npm registry (a development step only: IDYL keeps zero runtime npm dependencies; the result is
// one committed file). Each package tarball is checked against its pinned sha512 integrity before it is used.
// The two copies must stay byte-identical: services/node/lib/vendor/ (the enclave, Node) and apps/web/assets/vendor/
// (the browser client). services/node/test/ml-kem-vendor.test.js checks both against SHA256 below and runs the NIST
// ACVP vectors on them. A third copy, for the gateway (services/gateway/lib/vendor/, post-quantum node sessions), is
// written from the node's by `npm run catalog`; after --write, run that too. The same test holds it to the same SHA256.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TARGETS = ['services/node/lib/vendor/ml-kem-768.js', 'apps/web/assets/vendor/ml-kem-768.js'];

export const PINS = Object.freeze({
  '@noble/post-quantum': { version: '0.7.1', integrity: 'sha512-+P9981IiAnVh+rmcubozzVwrEy3XsN/tMhTnvsjV9VDaYpOnNCqWqKo2FLWxbu92YHfjGIlE5XnW175UK+ln+Q==' },
  '@noble/hashes': { version: '2.4.0', integrity: 'sha512-X5XaVWZIBCT7HHZGm5I7ZQXDwLG+bGXuSrMQAW+7Zvl87h1kmc1ZB1VSRJcpUfoUrGQp4Fkoxm5kZ+Ms+aW+eA==' },
  '@noble/curves': { version: '2.4.0', integrity: 'sha512-P4/62zrgfH33CneE3Dn4WhJVA22YUU0eR51wKIan4NVRvwsA0YnPTwWGpNbpuacSujmSFLvyzpyuR30+fbq2Ew==' },
  '@noble/ciphers': { version: '2.4.0', integrity: 'sha512-AnjFn0Jv92laAkvMrghlFZq4qQCIN/4DxFV/eooqtC2YTjB7kBeLMS2T9KJX4Dn+ZVXLOwK0lSgqDtx9gvxtiw==' },
});
export const ESBUILD = '0.25.10';
/** SHA-256 of the committed file (header included). Change only together with a rebuild by this script. */
export const SHA256 = 'adaddedea2520e5b5547793d4fd594da275175cde8655f525a4e504133cc2646';

export const LICENSE = `The MIT License (MIT)

Copyright (c) 2022-2024 Paul Miller (https://paulmillr.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the “Software”), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.`;

export function header() {
  const pins = Object.entries(PINS)
    .map(([name, p]) => `//   ${name}@${p.version}  ${p.integrity}`)
    .join('\n');
  return `// ML-KEM-768 (NIST FIPS 203), vendored for IDYL Sealed ISC2. DO NOT EDIT: regenerate with
// \`node scripts/vendor-ml-kem.mjs --write\`, which checks every input below before it builds.
//
// Built from these npm packages (MIT), by esbuild ${ESBUILD} with --bundle --format=esm --target=es2022
// --legal-comments=inline, from the one-line entry \`export { ml_kem768 } from '@noble/post-quantum/ml-kem.js';\`:
${pins}
//
// The same bytes are at services/node/lib/vendor/ml-kem-768.js (the enclave) and apps/web/assets/vendor/ml-kem-768.js
// (the browser). services/node/test/ml-kem-vendor.test.js checks both and runs the NIST ACVP ML-KEM-768 vectors.
// @noble/post-quantum was self-audited by its author (0.6.1, April 2026), not independently audited. ISC2 is hybrid:
// it also runs P-256 ECDH, so a request stays as safe as ISC1 even if this code were wrong.
// JavaScript does not promise constant-time execution; see "Limits" in docs/SEALED-PROTOCOL.md section 14.
//
/*
${LICENSE}
*/

`;
}

function sh(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
}

/**
 * Bundle one entry line (for example `export { ml_kem768 } from '@noble/post-quantum/ml-kem.js';`) from the pinned
 * packages with the pinned esbuild, after checking every package's integrity. Returns esbuild's output only (no header).
 * scripts/vendor-ml-dsa.mjs builds ML-DSA-65 with the same pins.
 */
export function bundle(entry, tmpPrefix = 'idyl-noble-') {
  const dir = mkdtempSync(path.join(tmpdir(), tmpPrefix));
  try {
    const deps = Object.fromEntries(Object.entries(PINS).map(([n, p]) => [n, p.version]));
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'idyl-noble-build', private: true, type: 'module', dependencies: deps }));
    sh('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', `esbuild@${ESBUILD}`], dir);
    const lock = JSON.parse(readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
    for (const [name, p] of Object.entries(PINS)) {
      const got = lock.packages?.[`node_modules/${name}`];
      if (!got || got.version !== p.version || got.integrity !== p.integrity) {
        throw new Error(`${name}: expected ${p.version} ${p.integrity}, npm resolved ${got?.version} ${got?.integrity}`);
      }
    }
    writeFileSync(path.join(dir, 'entry.js'), `${entry}\n`);
    // esbuild has an install script that fetches its platform binary; run it explicitly for the pinned version only.
    sh('node', [path.join(dir, 'node_modules/esbuild/install.js')], dir);
    sh(path.join(dir, 'node_modules/.bin/esbuild'), ['entry.js', '--bundle', '--format=esm', '--target=es2022', '--legal-comments=inline', '--outfile=out.js', '--log-level=warning'], dir);
    return readFileSync(path.join(dir, 'out.js'), 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function build() {
  return header() + bundle("export { ml_kem768 } from '@noble/post-quantum/ml-kem.js';", 'idyl-mlkem-');
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const write = process.argv.includes('--write');
  const out = build();
  const digest = sha256(out);
  if (write) {
    for (const t of TARGETS) writeFileSync(path.join(ROOT, t), out);
    console.log(`wrote ${TARGETS.join(' and ')} (${out.length} bytes, sha256 ${digest})`);
    if (digest !== SHA256) console.log(`update SHA256 in scripts/vendor-ml-kem.mjs to ${digest}`);
  } else {
    let ok = digest === SHA256;
    console.log(`rebuilt: sha256 ${digest} (${digest === SHA256 ? 'matches' : 'DIFFERS FROM'} the pinned ${SHA256})`);
    for (const t of TARGETS) {
      const have = sha256(readFileSync(path.join(ROOT, t), 'utf8'));
      const same = have === digest;
      ok &&= same;
      console.log(`${t}: ${same ? 'identical to the rebuild' : `DIFFERENT (sha256 ${have})`}`);
    }
    process.exitCode = ok ? 0 : 1;
  }
}
