// v0.4 GET /v1/accepted-list?version=N: every AcceptedList this gateway has used, by version, so a client
// can re-check old evidence against the list that was in force at its checked_at. Signed documents, verified by
// provider-tee before they were used (publishAcceptedList / boot); public, content-free. Kept on the encrypted volume,
// one file per version, never rewritten. Bounded by count (oldest removed): lists are published about weekly (more
// often on changes), and evidence is kept much shorter than MAX_VERSIONS days (replay store).
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { writeDurable } from './acme.js';

export const MAX_VERSIONS = 1000;
const FILE_RE = /^(\d{1,15})\.json$/;

export function acceptedArchive(dir, { max = MAX_VERSIONS } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = (v) => join(dir, `${v}.json`);
  const versions = () => readdirSync(dir).map((f) => FILE_RE.exec(f)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);
  return {
    /** Keeps a list provider-tee accepted (its body.version). Same version again: kept as first stored (provider-tee
     *  never accepts a different document under a version it has seen). */
    put(doc) {
      const v = doc?.body?.version;
      if (!Number.isSafeInteger(v) || v < 1 || existsSync(path(v))) return;
      writeDurable(path(v), JSON.stringify(doc));
      const all = versions();
      for (const old of all.slice(0, Math.max(0, all.length - max))) unlinkSync(path(old));
    },
    /** The signed list of that version, or null. */
    get(v) {
      if (!Number.isSafeInteger(v) || v < 1) return null;
      try {
        return JSON.parse(readFileSync(path(v), 'utf8'));
      } catch {
        return null;
      }
    },
  };
}

/** `?version=N` → N (a positive integer), undefined when absent, null when malformed. */
export function versionParam(url) {
  const s = url.searchParams.get('version');
  if (s === null) return undefined;
  return /^[1-9]\d{0,14}$/.test(s) ? Number(s) : null;
}
