#!/usr/bin/env node
// Downloads the exact Debian source packages of the container base image (base-image/debian-sources.tsv) from
// snapshot.debian.org, checking each file against the SHA-1 the archive names it by. This is how IDYL meets the
// GPL/LGPL source duty for the base image (base-image/SOURCES.md).
//   node scripts/base-image-sources.mjs --out <dir> [--only <source package>] [--urls]
// --urls prints the download URLs instead of downloading.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (n) => {
  const i = args.indexOf(n);
  return i < 0 ? undefined : args[i + 1];
};
const out = opt('--out');
const only = opt('--only');
const urlsOnly = args.includes('--urls');
if (!out && !urlsOnly) {
  console.error('usage: base-image-sources.mjs --out <dir> [--only <source package>] | --urls');
  process.exit(2);
}
const SNAP = 'https://snapshot.debian.org';
const rows = readFileSync(join(ROOT, 'base-image/debian-sources.tsv'), 'utf8').trim().split('\n').map((l) => l.split('\t'));
let failed = 0;
for (const [pkg, ver] of rows) {
  if (only && pkg !== only) continue;
  const r = await fetch(`${SNAP}/mr/package/${encodeURIComponent(pkg)}/${encodeURIComponent(ver)}/srcfiles?fileinfo=1`);
  if (r.status !== 200) {
    console.error(`FAIL ${pkg} ${ver}: snapshot answered ${r.status}`);
    failed++;
    continue;
  }
  const j = await r.json();
  for (const { hash } of j.result) {
    const name = j.fileinfo[hash][0].name;
    const url = `${SNAP}/file/${hash}`;
    if (urlsOnly) {
      console.log(`${pkg}\t${ver}\t${name}\t${url}`);
      continue;
    }
    const body = Buffer.from(await (await fetch(url)).arrayBuffer());
    if (createHash('sha1').update(body).digest('hex') !== hash) {
      console.error(`FAIL ${pkg} ${ver} ${name}: hash mismatch`);
      failed++;
      continue;
    }
    const dir = join(out, `${pkg}_${ver}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  if (!urlsOnly) console.log(`OK ${pkg} ${ver}`);
}
process.exit(failed ? 1 : 0);
