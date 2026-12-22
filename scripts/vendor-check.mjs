#!/usr/bin/env node
// Rebuild the three vendored crypto files of packages/idyl-protocol/vendor from pinned npm packages (integrity
// checked) with the pinned esbuild, and compare them with the committed files, byte for byte.
//   node scripts/vendor-check.mjs
// ml-kem-768.js and ml-dsa-65.js: the whole file (header included) must equal the rebuild of
// scripts/vendor-ml-kem.mjs / vendor-ml-dsa.mjs (their TARGETS name paths of IDYL's private repository; this script
// checks the copies in this tree instead). sha3.js: its comment header is followed by exactly the esbuild output.
// Needs npm and the npm registry.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as kem from './vendor-ml-kem.mjs';
import * as dsa from './vendor-ml-dsa.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const V = join(ROOT, 'packages/idyl-protocol/vendor');
const sha = (s) => createHash('sha256').update(s).digest('hex');
let ok = true;
const report = (name, same, detail) => {
  ok &&= same;
  console.log(`${same ? 'OK' : 'FAIL'} ${name}: ${detail}`);
};
for (const [name, mod] of [['ml-kem-768.js', kem], ['ml-dsa-65.js', dsa]]) {
  const built = mod.build();
  const have = readFileSync(join(V, name), 'utf8');
  report(name, built === have, `rebuild sha256 ${sha(built)}, committed ${sha(have)}`);
}
const body = kem.bundle("export { sha3_256, shake256 } from '@noble/hashes/sha3.js';", 'idyl-sha3-');
const have = readFileSync(join(V, 'sha3.js'), 'utf8');
const head = have.slice(0, have.length - body.length);
const headerOnly = head.split('\n').every((l) => l === '' || l.startsWith('//')) || /^(\/\/[^\n]*\n|\n)*\/\*[\s\S]*?\*\/\n*$/.test(head);
report('sha3.js', have.endsWith(body) && headerOnly, `esbuild output sha256 ${sha(body)}; committed file ${have.endsWith(body) ? 'ends with it' : 'does NOT end with it'}${headerOnly ? '' : ', header is not only comments'}`);
process.exit(ok ? 0 : 1);
