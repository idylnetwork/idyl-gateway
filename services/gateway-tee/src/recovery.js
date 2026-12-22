// The ledger's continuous snapshots, restore and rollback (policy 2026-12-15 (12), (14), (15)) and R-G3.8's
// recoveryInfo, as admin ops: nobody has a shell in the CVM, so every step of the recovery procedure that runs "on
// the new VM" runs here, started by the operator through POST /v1/admin.
//
// Snapshots: a FileSink on the encrypted disk, a sibling of the ledger's state dir (never inside it, the ledger refuses
// that), sealed with the KMS-derived key dstack GetKey(SNAPSHOT_KEY_PATH): only this app identity opens them.
//
// Maintenance mode (main.js): when the ledger refuses to serve at boot (`no_service`: an empty or lost state dir, a
// disk the anchor does not know, a rollback not yet approved), the gateway does not exit: it serves the admin endpoint
// only, with these ops, and every other request gets 503 no_service. After restoreFromSink / an approved rollback the
// operator restarts the gateway, which then boots normally (recovery procedure A.2 / B.8).
//
// Ops (G5: results are versions, hashes, counts; prepareRollback returns account ids, which the operator needs to
// correct them by hand, and nothing else):
//   recoveryInfo        { epoch, n, hash, writer_pub } of the state dir (recovery procedure "Anchor lost" step 2)
//   snapshotList        [{ n, hash }] in the sink
//   snapshotExport      { n?, hash?, part? } → one base64 part of a sealed snapshot (AES-256-GCM under the KMS key: safe
//                       to keep off the VM); without n: the anchored head (never a version the anchor did not record)
//   snapshotImportPart  maintenance: { n, hash, part, parts, data } a sealed snapshot in base64 parts → into the sink
//   moveStateAside      maintenance, restore reasons (others only with { confirm: <the reason> }, a human's call): the
//                       state dir renamed aside (restore needs an empty dir; nothing is deleted)
//   moveStateBack       maintenance: the newest aside dir back (undo a mistaken moveStateAside; the dir must be empty)
//   restoreFromSink     maintenance: recovery procedure A.1, the sink's snapshot of exactly the anchor's head
//   prepareRollback     maintenance: procedure B.2 { n, hash, accept_unproven_ancestry? } → { request, changed }
import { existsSync, readFileSync, readdirSync, renameSync, rmdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';

export const SNAPSHOT_SINK_DIR = 'ledger-snapshots'; // under DATA_DIR, a sibling of 'ledger'
export const IMPORT_PART_MAX = 48 * 1024; // base64 characters per part (admin body ≤ 64 KiB)
export const IMPORT_PARTS_MAX = 4096; // ≈ 144 MiB sealed
export const IMPORT_IDLE_MS = 10 * 60_000; // a partial import with no part for this long is dropped
/** The ledger's boot refusals a restore fixes after the state dir is moved aside (maintenance.js has them all). */
/** The ledger's boot refusals that may clear by themselves (maintenance.js retries them); no override applies to them. */
export const TRANSIENT_REASONS = Object.freeze(['anchor_unreachable', 'takeover_failed', 'snapshot_sink_unreachable']);
export const EXPORT_IDLE_MS = 10 * 60_000; // the cached export (one snapshot, read once at part 0) is dropped after this
export const RESTORE_REASONS = Object.freeze(['no_writer_key', 'disk_older_than_anchor', 'state_file_corrupt', 'restore_not_anchor_head']);
export const RECOVERY_CODES = Object.freeze([
  'not_in_maintenance', 'no_snapshot', 'import_mismatch', 'busy', 'not_applicable', 'nothing_aside', 'export_restarted', 'anchor_behind', 'snapshot_sink_unreachable',
  // The ledger (backup.js, snapshots.js)
  'ancestry_unproven', 'anchor_lost', 'anchor_unreachable', 'bad_snapshot', 'bad_state', 'dir_not_empty', 'no_snapshot_at_head',
  'no_state', 'nothing_to_restore', 'nothing_to_snapshot', 'not_older', 'snapshot_is_head', 'snapshot_not_anchor_head',
  'snapshot_not_in_history', 'snapshot_older_than_anchor',
]);

const fail = (code) => Object.assign(new Error(code), { code });

/** The VM's boot id (the ledger: R-B4 (c) "the VM lived"), the kernel's value; null when not readable. */
export function readVmBootId(path = '/proc/sys/kernel/random/boot_id') {
  try {
    const v = readFileSync(path, 'utf8').trim();
    return /^[0-9a-f-]{16,64}$/i.test(v) ? v.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * @param {object} o
 * @param {string} o.dir          the ledger's state dir
 * @param {object} o.sink         the ledger's FileSink (or any sink)
 * @param {Buffer} o.key          the snapshot key (32 bytes)
 * @param {object} o.anchor       the ledger's anchor client
 * @param {object} o.C            the ledger's exports (services/ledger/src/index.js)
 * @param {string|null} o.reason the ledger's no_service reason when it is not open (maintenance mode), else null
 * @param {function} [o.head]    () → { n, hash } of the anchored head (serving: the ledger's); default anchor.head()
 */
export function recoveryOps({ dir, sink, key, anchor, C, reason = null, head = () => anchor.head(), now = Date.now }) {
  let importing = null; // { n, hash, parts, got: Map, at }
  let busy = false;
  // exports in progress, by `${n}:${hash}` → { b64, sha256, at }: read once at part 0, so later parts survive the sink's
  // pruning; at most EXPORTS_KEPT, each dropped after its last part or EXPORT_IDLE_MS without a part
  const exporting = new Map();
  const EXPORTS_KEPT = 2;
  const expire = () => {
    for (const [k, e] of exporting) if (now() - e.at > EXPORT_IDLE_MS) exporting.delete(k);
  };
  // the ops that change the disk: maintenance only, one at a time; any other one drops a partial import
  const mutating = (fn, { keepImport = false, fallback = 'bad_snapshot' } = {}) => async (...a) => {
    if (reason === null) throw fail('not_in_maintenance'); // never under a running ledger
    if (busy) throw fail('busy');
    busy = true;
    try {
      if (!keepImport) importing = null;
      return await coded(() => fn(...a), fallback);
    } finally {
      busy = false;
    }
  };
  return {
    recoveryInfo: () => coded(() => C.recoveryInfo(dir), 'bad_state'), // an unparsable state file: bad_state
    snapshotList: () => coded(async () => ({ snapshots: (await sink.list()).map(({ n, hash }) => ({ n, hash })) }), 'bad_snapshot'),
    snapshotExport: ({ n, hash, part = 0 }) =>
      coded(async () => {
        if (n === undefined) ({ n, hash } = await Promise.resolve().then(head).catch(() => Promise.reject(fail('anchor_unreachable'))));
        expire();
        const id = `${n}:${hash}`;
        let e = exporting.get(id);
        if (part === 0) {
          const sealed = await sink.get(n, hash);
          if (!sealed) throw fail('no_snapshot');
          const b64 = Buffer.from(JSON.stringify(sealed)).toString('base64');
          e = { b64, sha256: createHash('sha256').update(b64).digest('hex'), at: now() };
          exporting.delete(id);
          exporting.set(id, e);
          while (exporting.size > EXPORTS_KEPT) exporting.delete(exporting.keys().next().value);
        } else if (!e) throw fail('export_restarted'); // its copy expired or was displaced: run the export again
        e.at = now();
        const parts = Math.max(1, Math.ceil(e.b64.length / IMPORT_PART_MAX));
        if (part >= parts) throw fail('no_snapshot');
        if (part === parts - 1) exporting.delete(id); // served whole: nothing kept in memory
        return { n, hash, part, parts, sha256: e.sha256, data: e.b64.slice(part * IMPORT_PART_MAX, (part + 1) * IMPORT_PART_MAX) };
      }, 'bad_snapshot'),
    snapshotImportPart: mutating(async ({ n, hash, part, parts, data }) => {
      if (importing && now() - importing.at > IMPORT_IDLE_MS) importing = null;
      if (part === 0) importing = { n, hash, parts, got: new Map(), at: now() };
      if (!importing || importing.n !== n || importing.hash !== hash || importing.parts !== parts) throw fail('import_mismatch');
      importing.got.set(part, data);
      importing.at = now();
      if (importing.got.size < parts) return { received: importing.got.size, parts };
      const text = Buffer.concat([...Array(parts).keys()].map((i) => Buffer.from(importing.got.get(i), 'base64'))).toString('utf8');
      importing = null;
      let sealed;
      try {
        sealed = JSON.parse(text);
      } catch {
        throw fail('bad_snapshot');
      }
      const v = C.openSnapshot(sealed, key); // wrong key, tampering → bad_snapshot
      if (v.n !== n || v.hash !== hash) throw fail('import_mismatch');
      try {
        await sink.put(n, sealed);
      } catch {
        throw fail('snapshot_sink_unreachable'); // the disk, not the operator's file
      }
      return { imported: { n, hash } };
    }, { keepImport: true }),
    moveStateAside: mutating(async ({ confirm } = {}) => {
      if (!existsSync(dir) || readdirSync(dir).length === 0) return { moved: null };
      // other reasons: only when a human decided to restore this VM anyway and echoes the live reason (runbook 8);
      // never for a reason that may clear by itself
      if (!RESTORE_REASONS.includes(reason) && (confirm !== reason || TRANSIENT_REASONS.includes(reason))) throw fail('not_applicable');
      // an anchor without a version or writer lost its state (R-G3.8, recovery procedure "Anchor lost"): this state dir
      // and its writer key are the way back, so it stays where it is
      let h;
      try {
        h = await anchor.head();
      } catch {
        throw fail('anchor_unreachable');
      }
      if (!h?.n || !h.writer_pub) throw fail('anchor_lost');
      // The ledger writes a committed version only after the anchor recorded it: a state dir ahead of the anchor means
      // the anchor went back (an older store put back). The state dir is then the way back, as above (recovery
      // procedure).
      let info = null;
      try {
        info = C.recoveryInfo(dir);
      } catch {
        // no readable state: nothing ahead of the anchor to keep
      }
      if (info && Number.isSafeInteger(info.n) && info.n > h.n) throw fail('anchor_behind');
      const aside = `${dir}.aside-${now()}`;
      renameSync(dir, aside);
      return { moved: aside.split('/').pop() };
    }, { fallback: 'bad_state' }),
    moveStateBack: mutating(async () => {
      const name = basename(dir);
      const asides = readdirSync(dirname(dir)).filter((f) => f.startsWith(`${name}.aside-`)).sort((a, b) => Number(a.split('-').pop()) - Number(b.split('-').pop()));
      if (!asides.length) throw fail('nothing_aside');
      if (existsSync(dir)) {
        if (readdirSync(dir).length) throw fail('dir_not_empty');
        rmdirSync(dir); // empty: nothing lost
      }
      renameSync(join(dirname(dir), asides.at(-1)), dir);
      return { moved_back: asides.at(-1) };
    }, { fallback: 'bad_state' }),
    restoreFromSink: mutating(async () => {
      // the head's snapshot first, so a damaged sink file answers bad_snapshot and a damaged state dir bad_state
      let h;
      try {
        h = await anchor.head();
      } catch {
        throw fail('anchor_unreachable');
      }
      try {
        const sealed = h?.n ? await sink.get(h.n, h.hash) : null;
        if (sealed) C.openSnapshot(sealed, key);
      } catch (e) {
        throw RECOVERY_CODES.includes(e?.code) ? e : fail('bad_snapshot');
      }
      const r = await C.restoreFromSink({ dir, sink, key, anchor, now: now() });
      return { restored: { n: r.n, hash: r.hash }, next: 'restart the gateway within 1 h: it takes the epoch over and serves' };
    }, { fallback: 'bad_state' }),
    prepareRollback: mutating(async ({ n, hash, accept_unproven_ancestry = false }) => {
      let sealed;
      try {
        sealed = await sink.get(n, hash);
      } catch {
        throw fail('bad_snapshot'); // a damaged sink file, not the state dir
      }
      if (!sealed) throw fail('no_snapshot');
      const { request, changed } = await C.prepareRollback({ dir, sealed, key, anchor, sink, now: now(), acceptUnprovenAncestry: accept_unproven_ancestry === true });
      return { request, changed };
    }, { fallback: 'bad_state' }),
  };
}

/** Errors without one of our codes (the ledger's raw JSON.parse of a damaged file, FileSink reads) → `fallback`. */
async function coded(fn, fallback) {
  try {
    return await fn();
  } catch (e) {
    if (RECOVERY_CODES.includes(e?.code) || e?.code === 'bad_request') throw e;
    throw fail(fallback);
  }
}

/** Maintenance mode's stand-in for the ledger: every ledger admin op answers no_service. */
export function noServiceLedger() {
  const refuse = async () => {
    throw fail('no_service');
  };
  return new Proxy({}, { get: () => refuse });
}

/** Admin payload checks for the recovery ops (admin.js plan). null = malformed. */
export function planRecovery(op, p, only) {
  const HEX64 = /^[0-9a-f]{64}$/;
  const n = (v) => Number.isSafeInteger(v) && v >= 1;
  switch (op) {
    case 'recoveryInfo':
    case 'snapshotList':
    case 'restoreFromSink':
    case 'moveStateBack':
      return Object.keys(p).length ? null : (_l, x) => x[op]();
    case 'moveStateAside':
      if (!only('confirm') || (p.confirm !== undefined && (typeof p.confirm !== 'string' || !/^[a-z_]{1,40}$/.test(p.confirm)))) return null;
      return (_l, x) => x.moveStateAside({ confirm: p.confirm });
    case 'snapshotExport':
      if (!only('n', 'hash', 'part') || (p.n !== undefined && (!n(p.n) || typeof p.hash !== 'string' || !HEX64.test(p.hash))) || (p.n === undefined && p.hash !== undefined)) return null;
      if (p.part !== undefined && (p.n === undefined || !Number.isSafeInteger(p.part) || p.part < 0 || p.part >= IMPORT_PARTS_MAX)) return null;
      return (_l, x) => x.snapshotExport({ n: p.n, hash: p.hash, part: p.part });
    case 'snapshotImportPart':
      if (!only('n', 'hash', 'part', 'parts', 'data') || !n(p.n) || typeof p.hash !== 'string' || !HEX64.test(p.hash) || !Number.isSafeInteger(p.parts) || p.parts < 1 || p.parts > IMPORT_PARTS_MAX || !Number.isSafeInteger(p.part) || p.part < 0 || p.part >= p.parts || typeof p.data !== 'string' || p.data.length === 0 || p.data.length > IMPORT_PART_MAX || !/^[A-Za-z0-9+/]*={0,2}$/.test(p.data)) return null;
      return (_l, x) => x.snapshotImportPart(p);
    case 'prepareRollback':
      if (!only('n', 'hash', 'accept_unproven_ancestry') || !n(p.n) || typeof p.hash !== 'string' || !HEX64.test(p.hash) || (p.accept_unproven_ancestry !== undefined && typeof p.accept_unproven_ancestry !== 'boolean')) return null;
      return (_l, x) => x.prepareRollback(p);
    default:
      return undefined; // not a recovery op
  }
}

export const RECOVERY_OPS = Object.freeze(['recoveryInfo', 'snapshotList', 'snapshotExport', 'snapshotImportPart', 'moveStateAside', 'moveStateBack', 'restoreFromSink', 'prepareRollback']);
