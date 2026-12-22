// dstack OS image check, as the reference client verifies Phala (its osImage): the reference downloads the OS image a
// dstack CVM measured (os-image-hash, RTMR3) from download.dstack.org, checks that the image's manifest hashes to
// that value and every file it lists to its line, and refuses a development image (metadata.json is_dev !== false). IDYL does the same for
// Phala's gateway and model worker, over hybrid post-quantum TLS (download.dstack.org accepts it, checked 2026-12-16),
// the archive held in memory (about 21 MB). Accepted verdicts are cached per hash for the process lifetime, and so are
// refusals reached after the manifest matched the hash; a failed download or bytes not tied to the hash are held 60 s.
// Like the reference, the boot measurement is not reconstructed from the image (boot_measurement_reconstruction:
// not_run); the gateway's OS registers are pinned by the AcceptedList (phala-gateway-os); the worker's registers are
// pinned nowhere (as in the reference): its image is judged by this check alone.
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { pqGet } from '../pq-transport.js';

export const OS_IMAGE_URL = 'https://download.dstack.org/os-images';
const MAX_ARCHIVE = 64 << 20; // compressed
const MAX_UNPACKED = 256 << 20;
const CACHE_MAX = 64;
const DEADLINE_MS = 300_000; // the whole download (the reference's limit); the transport's idle timeout is per read
const UNAVAILABLE_MS = 60_000; // a failed download is not retried for this long (one check tries several sessions)
const gunzip = promisify(zlib.gunzip);
/** Refusals reached only after the manifest matched the measured hash: final for that hash. file_mismatch also covers
 * a file corrupted on the server under an intact manifest: refused until restart (fail closed; an availability cost). */
const FINAL = new Set(['file_mismatch', 'manifest_format', 'metadata_unlisted', 'metadata_format', 'dev_image']);
const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');

export class OsImageError extends Error {
  constructor(reason) {
    super(`dstack OS image: ${reason}`);
    this.reason = reason;
  }
}
const fail = (reason) => {
  throw new OsImageError(reason);
};

/** Regular files of a tar archive (ustar/GNU, no extensions): Map(name → Buffer). Fails closed on anything else. */
export function untar(buf) {
  const files = new Map();
  let off = 0;
  for (;;) {
    if (off + 512 > buf.length) fail('archive_format');
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) return files; // end of archive
    const field = (a, n) => h.subarray(a, a + n).toString('latin1').replace(/\0.*$/s, '');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (parseInt(field(148, 8).trim(), 8) !== sum) fail('archive_format');
    const sizeText = field(124, 12).trim();
    if (!/^[0-7]{1,11}$/.test(sizeText)) fail('archive_format');
    const size = parseInt(sizeText, 8);
    const type = String.fromCharCode(h[156]);
    const magic = h.subarray(257, 265).toString('latin1');
    // POSIX ustar ("ustar\0" "00") has a name prefix at 345; GNU ("ustar  \0") keeps other fields there
    const prefix = magic === 'ustar\x0000' ? field(345, 155) : '';
    if (magic !== 'ustar\x0000' && magic !== 'ustar  \0' && !h.subarray(257, 265).every((b) => b === 0)) fail('archive_format');
    const name = (prefix ? `${prefix}/` : '') + field(0, 100);
    const body = off + 512;
    if (body + size > buf.length) fail('archive_format');
    if (type === '0' || type === '\0') {
      const n = name.replace(/^\.\//, '');
      if (files.has(n)) fail('archive_duplicate');
      files.set(n, buf.subarray(body, body + size));
    } else if (type !== '5') fail('archive_entry_type'); // links, pax/GNU long-name headers: refused, never guessed
    off = body + Math.ceil(size / 512) * 512;
  }
}

/** The verdict for one archive (pure; inflated off the event loop). → { os_image_hash, version, is_dev: false, files_verified } */
export async function verifyOsArchive(gz, hash) {
  if (!/^[0-9a-f]{64}$/.test(hash)) fail('hash_format');
  let tar;
  try {
    tar = await gunzip(gz, { maxOutputLength: MAX_UNPACKED });
  } catch {
    fail('archive_format');
  }
  const files = untar(tar);
  const manifest = files.get('sha256sum.txt');
  if (!manifest || sha256hex(manifest) !== hash) fail('manifest_mismatch');
  let n = 0;
  const listed = new Set();
  for (const line of manifest.toString('utf8').split('\n').filter((l) => l.trim())) {
    const [sum, raw, extra] = line.trim().split(/\s+/);
    const file = String(raw ?? '').replace(/^\.\//, '');
    if (extra !== undefined || !/^[0-9a-f]{64}$/.test(sum ?? '') || !file || file.includes('/') || file.startsWith('.') || listed.has(file)) fail('manifest_format');
    const content = files.get(file);
    if (!content || sha256hex(content) !== sum) fail('file_mismatch');
    listed.add(file);
    n++;
  }
  if (!listed.has('metadata.json')) fail('metadata_unlisted'); // is_dev must come from a file the manifest covers
  let meta;
  try {
    meta = JSON.parse(files.get('metadata.json').toString('utf8'));
  } catch {
    fail('metadata_format');
  }
  if (meta?.is_dev !== false) fail('dev_image');
  return { os_image_hash: hash, version: typeof meta.version === 'string' ? meta.version : null, is_dev: false, files_verified: n, boot_measurement_reconstruction: 'not_run' };
}

/**
 * createOsImageVerifier({ get }) → async (hash) → verdict. Throws OsImageError(reason): 'unavailable' when the image
 * cannot be downloaded (fail closed, as the reference; held 60 s), else the archive's reason (cached once the manifest
 * matched the hash; an archive not tied to the hash is held 60 s like a failed download).
 */
export function createOsImageVerifier({ get = pqGet, base = OS_IMAGE_URL, now = Date.now, deadlineMs = DEADLINE_MS } = {}) {
  const done = new Map();
  const pending = new Map();
  const down = new Map(); // hash → time of the failed download
  const refused = new Map(); // hash → the archive's refusal (content-addressed: final)
  return async function osImage(hash) {
    if (!/^[0-9a-f]{64}$/.test(String(hash))) fail('hash_format');
    if (done.has(hash)) return done.get(hash);
    if (refused.has(hash)) throw refused.get(hash);
    if (down.has(hash) && now() - down.get(hash) < UNAVAILABLE_MS) fail('unavailable');
    if (!pending.has(hash)) {
      const p = (async () => {
        let bytes;
        try {
          ({ bytes } = await get(`${base}/mr_${hash}.tar.gz`, { max: MAX_ARCHIVE, signal: AbortSignal.timeout(deadlineMs) }));
        } catch {
          down.set(hash, now());
          if (down.size > CACHE_MAX) down.delete(down.keys().next().value);
          fail('unavailable');
        }
        down.delete(hash);
        let v;
        try {
          v = Object.freeze(await verifyOsArchive(bytes, hash));
        } catch (e) {
          if (FINAL.has(e?.reason)) {
            // the manifest matched the hash, so the content is the image's: a refused image stays refused
            refused.set(hash, e);
            if (refused.size > CACHE_MAX) refused.delete(refused.keys().next().value);
          } else {
            down.set(hash, now()); // bytes not tied to the hash (error page, cut body): held like a failed download
            if (down.size > CACHE_MAX) down.delete(down.keys().next().value);
          }
          throw e;
        }
        if (done.size >= CACHE_MAX) done.delete(done.keys().next().value);
        done.set(hash, v);
        return v;
      })().finally(() => pending.delete(hash));
      pending.set(hash, p);
    }
    return pending.get(hash);
  };
}
