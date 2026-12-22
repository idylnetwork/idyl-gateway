// Code hash (lesson from the TEST upgrades): a deterministic sha256 over the code the gateway is actually
// running, computed at boot from its own image tree, and the same value computed at build time from the image's app
// layer. The measured compose names it (env.js renderCompose label idyl.code_sha256), the gateway refuses to boot
// when the label and its own tree differ, and on request it binds the value into report_data (attestation ?code=1,
// v2 preimage below; the client check is idyl-verify's).
//
// What is hashed: every regular file under /app (the image's app layer: Dockerfile COPY set plus the RUN npm ci
// node_modules; build-image.mjs puts nothing else under /app). Directories are not hashed (they carry no code);
// /data is the encrypted volume, outside /app, never hashed; nothing is written under /app at run time (root-owned,
// the app runs as uid 1000). A symlink or special file under /app refuses the hash (the build never makes one).
// The base image's layers (node itself) are covered by the FROM digest in the manifest, not by this hash.
//
// Preimage (bytes, UTF-8):
//   "idyl/gateway-code/v1\n" then, for each file sorted by its path's UTF-8 bytes:
//   "<mode: 4 octal digits> <sha256 of the content: 64 lowercase hex> <path relative to /app, '/'-separated>\n"
// code_sha256 = lowercase hex sha256 of the preimage. Same as: cd /app && find . -type f | LC_ALL=C sort | ... (the
// public VERIFY.md gives the shell form).

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { composeCodeSha256, PLACEHOLDER_CODE_SHA256, BootRefused } from './env.js';

export const CODE_HASH_DOMAIN = 'idyl/gateway-code/v1';
export const APP_ROOT = '/app';
export const CODE_SHA256_RE = /^[0-9a-f]{64}$/;
export { PLACEHOLDER_CODE_SHA256 };

const sha256hex = (b) => createHash('sha256').update(b).digest('hex');

/** files: iterable of { path (relative, '/'-separated), mode (permission bits), content: Buffer } → hex. */
export function codeHashOfFiles(files) {
  const rows = [];
  const seen = new Set();
  for (const f of files) {
    const p = f.path;
    if (typeof p !== 'string' || !p || p.startsWith('/') || /[\n\0\\]/.test(p) || p.split('/').some((n) => n === '' || n === '.' || n === '..')) throw new Error(`code hash: bad path ${JSON.stringify(p)}`);
    if (seen.has(p)) throw new Error(`code hash: duplicate path ${p}`);
    seen.add(p);
    if (!Number.isInteger(f.mode) || f.mode < 0 || f.mode > 0o7777) throw new Error(`code hash: bad mode for ${p}`);
    rows.push({ key: Buffer.from(p, 'utf8'), line: `${f.mode.toString(8).padStart(4, '0')} ${sha256hex(f.content)} ${p}\n` });
  }
  rows.sort((a, b) => Buffer.compare(a.key, b.key));
  return sha256hex(Buffer.from(`${CODE_HASH_DOMAIN}\n${rows.map((r) => r.line).join('')}`, 'utf8'));
}

/** Run time: every regular file under `root` (the image's /app). Symlinks and special files throw. */
export function codeHashOfTree(root = APP_ROOT) {
  const files = [];
  const walk = (abs, rel) => {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) throw new Error(`code hash: symlink ${rel}`);
    if (st.isDirectory()) {
      for (const n of readdirSync(abs)) walk(join(abs, n), rel ? posix.join(rel, n) : n);
    } else if (st.isFile()) files.push({ path: rel, mode: st.mode & 0o7777, content: readFileSync(abs) });
    else throw new Error(`code hash: special file ${rel}`);
  };
  walk(root, '');
  return codeHashOfFiles(files);
}

/**
 * Build time: build-image.mjs's entries (Map<path without leading '/', Buffer | null | {uid,gid,mode}>): the files
 * under `app/`, with the mode its tar gives every file (fileMode).
 */
export function codeHashOfEntries(entries, { fileMode = 0o644, root = 'app' } = {}) {
  const files = [];
  for (const [k, v] of entries) if (Buffer.isBuffer(v) && k.startsWith(`${root}/`)) files.push({ path: k.slice(root.length + 1), mode: fileMode, content: v });
  return codeHashOfFiles(files);
}

/**
 * From the app layer itself (an uncompressed ustar, as build-image.mjs writes it and as the registry serves it): the
 * regular files under `app/`. For release-entry.mjs --oci and the public VERIFY check. Any entry type other than a regular
 * file ('0') or a directory ('5') refuses (build-image.mjs writes no other; a link or pax header is not its layer).
 */
export function codeHashOfTar(tar, { root = 'app' } = {}) {
  const files = [];
  const str = (b) => b.toString('utf8').replace(/\0.*$/s, '');
  for (let off = 0; off + 512 <= tar.length; ) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const name = str(h.subarray(0, 100));
    const prefix = str(h.subarray(345, 500));
    const path = (prefix ? `${prefix}/${name}` : name).replace(/^\.\//, '');
    const mode = parseInt(str(h.subarray(100, 108)).trim(), 8);
    const size = parseInt(str(h.subarray(124, 136)).trim(), 8);
    const type = String.fromCharCode(h[156] || 0x30);
    if (!Number.isInteger(size) || size < 0) throw new Error('code hash: bad tar header');
    const body = tar.subarray(off + 512, off + 512 + size);
    if (type === '0') {
      if (path.startsWith(`${root}/`)) files.push({ path: path.slice(root.length + 1), mode: mode & 0o7777, content: Buffer.from(body) });
    } else if (type !== '5') throw new Error(`code hash: tar entry type ${type} at ${path}`);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return codeHashOfFiles(files);
}

/** The label the measured compose carries (env.js renderCompose), read from the app-compose dstack reports (GET /Info). */
export const CODE_LABEL = 'idyl.code_sha256';
export const codeLabelOf = composeCodeSha256;

/**
 * The TEST env's staging compose (deploy/gateway-tee/spikes/staging/build-compose.mjs: code inline through `configs`,
 * a symlinked node_modules, no build-image layer) carries its own label idyl.staging.code_sha256 (its recreate trigger)
 * and no release label. Such a compose is never canonical (checkCompose is byte-exact): release.mjs and check-release
 * never produce or pass one, so a signed list names it only if a signer signs an entry that did not come from
 * release.mjs, and a client's G0 refuses any attested compose carrying this label unless it is a TEST build
 * (idyl-verify createClient allowStagingCompose). The boot check is skipped for it (bootCodeCheck logs
 * code_check: staging) and ?code=1 reports the staging label's value, which is what such a TEST client expects.
 */
export function isStagingCompose(appCompose) {
  return stagingLabelOf(appCompose) !== null;
}

/** The value of a TEST staging compose's one idyl.staging.code_sha256 label, or null when it is not one. */
function stagingLabelOf(appCompose) {
  let o = appCompose;
  try {
    if (typeof o === 'string') o = JSON.parse(o);
  } catch {
    return null;
  }
  const y = o?.docker_compose_file;
  if (typeof y !== 'string' || composeCodeSha256(y) !== null || /^ *idyl\.code_sha256:/m.test(y)) return null;
  const all = [...y.matchAll(/^ {6}idyl\.staging\.code_sha256: "([0-9a-f]{64})"$/gm)];
  return all.length === 1 && all[0][1] !== PLACEHOLDER_CODE_SHA256 ? all[0][1] : null;
}

/**
 * main.js's boot step: the code under `root` must be the code the measured compose (GET /Info app_compose) names.
 * Returns the code hash; for a TEST staging compose, the staging label's value (logged; the tree is not hashed: its
 * code is inline through `configs`, and the label is that bundle's hash). Throws BootRefused:
 * code_hash_failed (with the fs error code or code-hash.js's fixed text and a path under root; never secrets),
 * code_label_missing, code_mismatch.
 */
export function bootCodeCheck(info, { root = APP_ROOT, log = () => {} } = {}) {
  if (isStagingCompose(info?.app_compose)) {
    log('code_check', { code_check: 'staging' });
    return stagingLabelOf(info.app_compose);
  }
  let codeSha256;
  try {
    codeSha256 = codeHashOfTree(root);
  } catch (e) {
    throw new BootRefused(`code_hash_failed: ${String(e?.code ?? e?.message ?? 'error').slice(0, 200)}`);
  }
  const problem = checkCodeLabel(info?.app_compose, codeSha256);
  if (problem) throw new BootRefused(`${problem}: the measured compose does not name this image's code (code_sha256 ${codeSha256})`);
  return codeSha256;
}

/**
 * Boot check: the app-compose (JSON text or object, as dstack's /Info gives it) names this code. Returns a problem
 * code or null: code_label_missing (no single well-formed label, or the placeholder), code_mismatch (another code).
 */
export function checkCodeLabel(appCompose, codeSha256) {
  let o = appCompose;
  try {
    if (typeof o === 'string') o = JSON.parse(o);
  } catch {
    return 'code_label_missing';
  }
  const label = codeLabelOf(o?.docker_compose_file);
  if (!label || label === PLACEHOLDER_CODE_SHA256) return 'code_label_missing';
  return label === codeSha256 ? null : 'code_mismatch';
}
