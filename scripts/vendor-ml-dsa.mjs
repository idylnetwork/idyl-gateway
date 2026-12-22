#!/usr/bin/env node
// Rebuild the vendored ML-DSA-65 module (NIST FIPS 204) used by IDYL's hybrid signatures (docs/PQ-SIGNATURES.md),
// from the same pinned npm packages as ML-KEM-768 (scripts/vendor-ml-kem.mjs), and check it against the committed
// copies or write them.
//
//   node scripts/vendor-ml-dsa.mjs           rebuild in a temporary folder and compare with the committed copies
//   node scripts/vendor-ml-dsa.mjs --write   rebuild and write them
//
// A development step only (IDYL keeps zero runtime npm dependencies; the result is one committed file). The copies
// must stay byte-identical: services/node/lib/vendor/ (release-key.mjs, and the node later) and
// apps/desktop/src/main/vendor/ (IDYL Desktop checks release signatures with it). services/node/test/ml-dsa-vendor.test.js
// checks both against SHA256 below and runs the NIST ACVP ML-DSA-65 vectors on them. A third copy, for the gateway
// (services/gateway/lib/vendor/, post-quantum node sessions), is written from the node's by `npm run catalog`; after
// --write, run that too. The same test holds it to the same SHA256.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PINS, ESBUILD, LICENSE, bundle } from './vendor-ml-kem.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TARGETS = ['services/node/lib/vendor/ml-dsa-65.js', 'apps/desktop/src/main/vendor/ml-dsa-65.js'];
export const ENTRY = "export { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';";
/** SHA-256 of the committed file (header included). Change only together with a rebuild by this script. */
export const SHA256 = '704eda57f4d93f4bd7c6a26f80259eaacaeda15830f1b9556f4554c29a7c7a56';

export function header() {
  const pins = Object.entries(PINS)
    .map(([name, p]) => `//   ${name}@${p.version}  ${p.integrity}`)
    .join('\n');
  return `// ML-DSA-65 (NIST FIPS 204), vendored for IDYL's hybrid signatures (ed25519 + ML-DSA-65, docs/PQ-SIGNATURES.md).
// DO NOT EDIT: regenerate with \`node scripts/vendor-ml-dsa.mjs --write\`, which checks every input below before it builds.
//
// Built from these npm packages (MIT), by esbuild ${ESBUILD} with --bundle --format=esm --target=es2022
// --legal-comments=inline, from the one-line entry \`${ENTRY}\`:
${pins}
//
// The same bytes are at services/node/lib/vendor/ml-dsa-65.js and apps/desktop/src/main/vendor/ml-dsa-65.js.
// services/node/test/ml-dsa-vendor.test.js checks both and runs the NIST ACVP ML-DSA-65 vectors; Python's
// cryptography (OpenSSL) checks the same keys and signatures in scripts/check-ml-dsa-interop.py.
// @noble/post-quantum was self-audited by its author (0.6.1, April 2026), not independently audited. IDYL's
// signatures are hybrid: ed25519 is checked too, so a signature stays as strong as ed25519 alone even if this code
// were wrong. JavaScript does not promise constant-time execution; IDYL signs with it only where the signer's own
// machine runs the code (the owner's release key, a node's own key), never on a server that holds others' secrets.
//
/*
${LICENSE}
*/

`;
}

export function build() {
  return header() + bundle(ENTRY, 'idyl-mldsa-');
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const write = process.argv.includes('--write');
  const out = build();
  const digest = sha256(out);
  if (write) {
    for (const t of TARGETS) {
      mkdirSync(path.dirname(path.join(ROOT, t)), { recursive: true });
      writeFileSync(path.join(ROOT, t), out);
    }
    console.log(`wrote ${TARGETS.join(' and ')} (${out.length} bytes, sha256 ${digest})`);
    if (digest !== SHA256) console.log(`update SHA256 in scripts/vendor-ml-dsa.mjs to ${digest}`);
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
