// Web chat delivery: the gateway serves the web chat's static files itself, from its own image, so the code a browser
// runs is code covered by code_sha256 (code-hash.js), which the measured compose names and the quote binds.
//   - read once at boot, into memory, from an allow-list under the app root (/app, same layout as the source tree);
//     nothing else under /app is ever served (no services/, no config/), and the disk is never read per request;
//   - paths are the files' paths in the public source tree (/apps/web-chat/index.html, /packages/idyl-protocol/src/…):
//     the bytes served are the released bytes, file for file, no build step;
//   - GET and HEAD only; strong ETag = the file's sha256 (304 on If-None-Match); every response carries the hardening
//     headers below, HTML also the CSP, whose only inline code is the import map, by hash, and the page's one worker a CSP of its own;
//   - fail closed: a symlink, special file, unknown inline script, oversized tree or missing allow-listed file throws.
//     No apps/web-chat/index.html at all → null (web chat off; the gateway serves as before).
//   GET /v1/web-manifest → [{ path, sha256, bytes }] sorted by path, so anyone can compare with a release checkout.
//   - Brotli: each compressible file is also compressed once at boot (quality 11, 9 above 1 MB; deterministic for a given Node),
//     kept when smaller, and sent with content-encoding br to a browser that accepts it. The browser undoes it before
//     anything runs, so the bytes it runs are still the manifest's; the br copy has its own ETag (RFC 9110 8.8.3).

import { createHash } from 'node:crypto';
import { brotliCompressSync, constants as Z } from 'node:zlib';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

export const WEB_INDEX = 'apps/web-chat/index.html';
export const WEB_HOME = '/apps/web-chat/';
export const WEB_MANIFEST_PATH = '/v1/web-manifest';
// Served trees (every regular file under each, recursively) and single files.
export const WEB_TREES = Object.freeze(['apps/web-chat', 'packages/idyl-protocol/src', 'packages/idyl-protocol/vendor', 'packages/idyl-files/src']);
export const WEB_SINGLE = Object.freeze([
  ...['client.js', 'g0.js', 'protocol.js', 'store.js', 'transport.js', 'quote-verifier.js', 'index.js', 'quote/dcap.js'].map((f) => `packages/idyl-verify/src/${f}`),
  ...['parts.js', 'pdf.js', 'cmaps.js', 'jbig2_nowasm_fallback.js', 'openjpeg_nowasm_fallback.js', 'LICENSES.txt'].map((f) => `packages/idyl-files/vendor/${f}`),
]);
/** The one worker of the page: it reads the files a person attaches, in the browser, and gets a policy without any connection. */
export const WEB_WORKER = 'packages/idyl-files/src/web-worker.js';
export const WEB_LIMITS = Object.freeze({ MAX_BYTES: 16 * 1024 * 1024, MAX_FILES: 1000 });
// A file with any other extension is not served (and not loaded).
export const CONTENT_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
});
// Never served, whatever the allow-list says (defence in depth: the measured config and the server code), nor the web
// chat's tests, local dev harness and vendor build inputs (its build script is .mjs, not served either).
const NEVER = /^(?:services|config|deploy|data)\//;
const SKIP = /^apps\/web-chat\/vendor\/package(?:-lock)?\.json$/;
const SKIP_DIRS = new Set(['apps/web-chat/test', 'apps/web-chat/dev', 'apps/web-chat/vendor/topup']);

// Everything off but clipboard-write (the copy buttons) and the microphone (dictation; the browser still asks the person). Only features current browsers know: ambient-light-sensor,
// bluetooth, document-domain and interest-cohort are gone or never shipped (Chromium logs "Unrecognized feature");
// web-share stays (known where the browser has it; Chromium on Linux logs it as unknown).
const PERMISSIONS_POLICY = [
  'accelerometer', 'autoplay', 'browsing-topics', 'camera', 'clipboard-read', 'display-capture',
  'encrypted-media', 'fullscreen', 'gamepad', 'geolocation', 'gyroscope', 'hid', 'identity-credentials-get',
  'idle-detection', 'local-fonts', 'magnetometer', 'midi', 'otp-credentials', 'payment',
  'picture-in-picture', 'publickey-credentials-create', 'publickey-credentials-get', 'screen-wake-lock', 'serial',
  'storage-access', 'usb', 'web-share', 'window-management', 'xr-spatial-tracking',
].map((f) => `${f}=()`).concat('clipboard-write=(self)', 'microphone=(self)').join(', ');

export const WEB_HEADERS = Object.freeze({
  'cache-control': 'no-cache',
  'x-content-type-options': 'nosniff',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'require-corp',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'strict-transport-security': 'max-age=31536000',
  'permissions-policy': PERMISSIONS_POLICY,
  'x-frame-options': 'DENY',
});

/**
 * The HTML CSP: no inline code but the import maps, by hash; nothing from or to another origin; no worker. `reader`: the web chat's page,
 * which may start one worker, WEB_WORKER: 'idyl-files' is the only maker of script addresses, and it gives that address whatever it is
 * asked (packages/idyl-files/src/web-address.js, loaded first).
 */
export function cspOf(scriptHashes = [], { reader = false } = {}) {
  const scripts = ["'self'", ...scriptHashes.map((h) => `'sha256-${h}'`)].join(' ');
  return [
    "default-src 'none'",
    `script-src ${scripts}`,
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    `worker-src ${reader ? "'self'" : "'none'"}`,
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
    `trusted-types ${reader ? 'idyl-files' : "'none'"}`,
  ].join('; ');
}
/** Of the worker: it loads its own modules from here and reaches nothing else, whatever a hostile file makes of a library in it. */
export const WORKER_CSP = "default-src 'none'; script-src 'self'; connect-src 'none'; worker-src 'none'; require-trusted-types-for 'script'; trusted-types 'none'";

/**
 * The base64 sha256 of each inline import map of an HTML text. Any other inline <script> (no src), a script with both
 * src and content, or a <script> the scan cannot pair with its end tag throws (fail closed: CSP would block it anyway,
 * but a page that needs it is not the page we mean to serve).
 */
export function importMapHashes(html, name = 'html') {
  const hashes = [];
  const open = html.match(/<script\b/gi)?.length ?? 0;
  let paired = 0;
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    paired++;
    const [, attrs, body] = m;
    const hasSrc = /(?:^|\s)src\s*=/i.test(attrs);
    if (hasSrc) {
      if (body.length) throw new Error(`web: ${name}: a <script src> with inline content`);
      continue;
    }
    if (!/^\s*type\s*=\s*(["']?)importmap\1\s*$/i.test(attrs)) throw new Error(`web: ${name}: inline <script> other than an import map`);
    hashes.push(createHash('sha256').update(body, 'utf8').digest('base64'));
  }
  if (paired !== open) throw new Error(`web: ${name}: unpaired <script>`);
  return hashes;
}

const BR_MIN = 1024;
/** sendBytes: the size of one piece, and how long a client may take nothing before its connection is closed. */
export const WEB_SEND = Object.freeze({ CHUNK: 64 * 1024, STALL_MS: 60_000 });
/** Accept-Encoding allows br (q not 0). */
export function acceptsBr(v) {
  if (typeof v !== 'string') return false;
  return v.split(',').some((t) => {
    const [name, ...ps] = t.trim().split(';');
    if (name.trim().toLowerCase() !== 'br') return false;
    const q = ps.map((x) => x.trim()).find((x) => /^q=/i.test(x));
    return !q || Number(q.slice(2)) > 0;
  });
}

const extOf = (p) => {
  const b = posix.basename(p);
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(i).toLowerCase() : '';
};

/**
 * Read the allow-listed files under `root` (the image's /app). → Map<url path, entry> | null (no web chat index).
 * Entry: { path (relative), bytes: Buffer, sha256 (hex), type, headers (all but etag-dependent ones fixed here) }.
 */
export function loadWebFiles(root, { maxBytes = WEB_LIMITS.MAX_BYTES, maxFiles = WEB_LIMITS.MAX_FILES } = {}) {
  try {
    lstatSync(join(root, WEB_INDEX));
  } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null;
    throw e;
  }
  const files = new Map();
  let total = 0;
  const add = (rel, abs, st) => {
    const type = CONTENT_TYPES[extOf(rel)];
    if (!type || SKIP.test(rel)) return; // unknown extension, build input: not served
    if (NEVER.test(rel)) throw new Error(`web: refused path ${rel}`);
    if (files.size + 1 > maxFiles) throw new Error('web: too many files');
    total += st.size;
    if (total > maxBytes) throw new Error('web: files too large');
    const bytes = readFileSync(abs);
    if (bytes.length !== st.size) throw new Error(`web: ${rel} changed while read`);
    files.set(`/${rel}`, { path: rel, bytes, type, sha256: createHash('sha256').update(bytes).digest('hex') });
  };
  const visit = (rel) => {
    const abs = join(root, ...rel.split('/'));
    const st = lstatSync(abs); // missing allow-listed path throws
    if (st.isSymbolicLink()) throw new Error(`web: symlink ${rel}`);
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(rel)) return; // not read at all (never served, not counted)
      for (const n of readdirSync(abs).sort()) visit(`${rel}/${n}`);
    } else if (st.isFile()) add(rel, abs, st);
    else throw new Error(`web: special file ${rel}`);
  };
  for (const t of WEB_TREES) visit(t);
  for (const f of WEB_SINGLE) {
    const st = lstatSync(join(root, ...f.split('/')));
    if (!st.isFile()) throw new Error(`web: not a regular file ${f}`);
    visit(f);
  }
  for (const e of files.values()) {
    const headers = { 'content-type': e.type, 'content-length': e.bytes.length, etag: `"${e.sha256}"`, vary: 'accept-encoding', ...WEB_HEADERS };
    if (e.type.startsWith('text/html')) headers['content-security-policy'] = cspOf(importMapHashes(e.bytes.toString('utf8'), e.path), { reader: e.path === WEB_INDEX });
    if (e.path === WEB_WORKER) headers['content-security-policy'] = WORKER_CSP;
    e.headers = Object.freeze(headers);
    const quality = e.bytes.length > 1024 * 1024 ? 9 : 11; // the last tenth of a large file would add ten seconds to every start
    const br = e.bytes.length >= BR_MIN && !/^image\/png/.test(e.type) ? brotliCompressSync(e.bytes, { params: { [Z.BROTLI_PARAM_QUALITY]: quality, [Z.BROTLI_PARAM_SIZE_HINT]: e.bytes.length } }) : null;
    if (br && br.length < e.bytes.length) {
      e.br = br;
      e.brHeaders = Object.freeze({ ...headers, 'content-length': br.length, 'content-encoding': 'br', etag: `"${e.sha256}.br"` });
    }
    Object.freeze(e);
  }
  return files;
}

/** [{ path, sha256, bytes }] sorted by path (UTF-8 bytes), for GET /v1/web-manifest and out-of-band checks. */
export function webManifest(files) {
  return [...files.values()]
    .map((e) => ({ path: e.path, sha256: e.sha256, bytes: e.bytes.length }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
}

const notModified = (inm, etag) => typeof inm === 'string' && inm.split(',').some((t) => {
  const v = t.trim();
  return v === '*' || v === etag || v === `W/${etag}`; // If-None-Match uses the weak comparison (RFC 9110 13.1.2)
});

/** URL path → allow-list key, or null: decoded once; no dot segment, backslash, NUL or empty segment. */
function keyOf(pathname) {
  let p;
  try {
    p = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (!p.startsWith('/') || /[\\\0]/.test(p)) return null;
  if (p.slice(1).split('/').some((s) => s === '' || s === '.' || s === '..')) return null;
  return p;
}

/**
 * A body in pieces, each written only once the client has taken the ones before: a client that asks and never reads
 * holds one piece in memory, not a file of a megabyte per request. One that takes nothing for `stallMs` is cut off.
 */
export function sendBytes(req, res, bytes, { chunk = WEB_SEND.CHUNK, stallMs = WEB_SEND.STALL_MS } = {}) {
  let at = 0;
  const timer = setTimeout(() => req.socket.destroy(), stallMs);
  timer.unref();
  const done = () => {
    clearTimeout(timer);
    res.off('drain', more);
  };
  function more() {
    timer.refresh();
    while (at < bytes.length) {
      const piece = bytes.subarray(at, at + chunk);
      at += piece.length;
      if (!res.write(piece)) return; // 'drain' continues
    }
    res.off('drain', more);
    res.end(); // the timer stays until 'finish': the last piece can stall too
  }
  res.on('drain', more);
  res.once('finish', done);
  res.once('close', done);
  more();
}

/**
 * (req, res, url) → true when handled (a response was written), false otherwise (the caller's 404). `files`: the
 * loadWebFiles() result; null → nothing is handled.
 */
export function createWebHandler(files) {
  if (!files) return () => false;
  const manifest = Buffer.from(JSON.stringify(webManifest(files)));
  return function web(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const head = req.method === 'HEAD';
    if (url.pathname === WEB_MANIFEST_PATH) {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': manifest.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin' });
      res.end(head ? undefined : manifest);
      return true;
    }
    if (url.pathname === '/' || url.pathname === WEB_HOME.slice(0, -1)) {
      res.writeHead(302, { location: WEB_HOME, 'content-length': 0, ...WEB_HEADERS });
      res.end();
      return true;
    }
    const key = url.pathname === WEB_HOME ? `/${WEB_INDEX}` : keyOf(url.pathname);
    const e = key === null ? undefined : files.get(key);
    if (!e) return false;
    const br = e.br && acceptsBr(req.headers['accept-encoding']);
    const headers = br ? e.brHeaders : e.headers;
    if (notModified(req.headers['if-none-match'], headers.etag)) {
      const { 'content-length': _, 'content-encoding': __, ...h } = headers;
      res.writeHead(304, h);
      res.end();
      return true;
    }
    res.writeHead(200, headers);
    if (head) res.end();
    else sendBytes(req, res, br ? e.br : e.bytes);
    return true;
  };
}
