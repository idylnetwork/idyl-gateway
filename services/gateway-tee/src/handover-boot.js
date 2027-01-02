// The start of a machine that takes over (main.js, R-U7, R-U8, 2026-12-30): what a new machine checks before the switch, and
// the few steps between the last version and the first person served.
import { PROTOCOL_MINOR } from '../../../packages/idyl-protocol/src/constants.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { restore, takeSignIns } from '../../ledger/src/index.js';
import { openWithRetry } from './maintenance.js';
import { writePiece } from './handover-files.js';

const AGAIN_MS = 500; // between two questions to the anchor in the switch
const CHECK_MS = 60_000;

/** An empty disk: this machine was started to take over (or to be restored), so it serves nobody yet. */
export const isNew = (ledgerDir) => !['writer.json', 'committed.json', 'pending.json', 'restore.json'].some((f) => existsSync(join(ledgerDir, f)));

/**
 * The reasons for which a machine that cannot serve does not even listen on the gateway's port: another machine may be serving
 * there (a new one waits for its hand-over, an old one has handed over).
 */
export const OWN_PORT_ONLY = new Set(['no_writer_key', 'not_writer', 'restore_not_anchor_head']);

const routesOf = (sets) => sets.filter(Boolean).flatMap((p) => (p.describe?.()?.routes ?? []).map((r) => ({ ...r, of: p })));
/** The routes that are up here, of all the provider layers (text, pictures, dictation). */
export const routesUp = (sets) => () => routesOf(sets).filter((r) => r.status === 'up').map((r) => r.id);

/** R-U7: this machine checks every route itself, all at once; one that fails is tried a second time. → { route id: up } */
export async function checkRoutes(sets, { ms = CHECK_MS, preview = null } = {}) {
  const once = async (r) => {
    let timer;
    const late = new Promise((done) => { timer = setTimeout(() => done([]), ms); });
    try {
      const check = async () => {
        if (preview?.on && r.of.phalaPreflight) {
          const passed = await r.of.phalaPreflight(r.id, preview);
          if (passed !== null) return passed;
        }
        return (await r.of.verify({ id: r.id }, { clientProto: PROTOCOL_MINOR })).length > 0;
      };
      return await Promise.race([check(), late.then(() => false)]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };
  return Object.fromEntries(await Promise.all(routesOf(sets).map(async (r) => [r.id, (await once(r)) || (await once(r))])));
}

/** A replay store that was read before the switch: what came after it is laid on top, nothing is read again. */
export function readAhead(store) {
  const read = store.load();
  return Object.assign(Object.create(store), {
    load: () => read,
    more(pairs) {
      read.push(...pairs);
    },
  });
}

/**
 * R-U8 (4), (5): the last version onto this machine's disk, then the epoch at the anchor, on exactly this version. `open` is the
 * ledger's boot. → { ledger, listening() } or { reason }: then this machine never serves, and the one before it goes on.
 * Without an answer from the anchor it asks on: the epoch may be this machine's already, and the one before it asks the
 * same anchor (R-U9). It ends when the anchor says that somebody went on from another version.
 */
export async function takeOver({ given, done, root, dir, key, anchor, open, log, counters }) {
  let reason;
  let restored = false;
  const opening = async () => {
    if (!restored) {
      await restore({ dir, sealed: given.version, key, anchor, handed: true }).catch((e) => {
        throw e?.code === 'anchor_unreachable' ? Object.assign(new Error(e.code), { code: 'no_service' }) : e; // asked again
      });
      restored = true;
    }
    return open();
  };
  try {
    for (const f of given.files ?? []) writePiece(root, f.name, f.at, Buffer.from(f.b64, 'base64'));
    const opened = await openWithRetry(opening, { log, counters, windowMs: Infinity, sleep: (ms) => new Promise((r) => { setTimeout(r, Math.min(ms, AGAIN_MS)); }) });
    if (opened.ledger) {
      takeSignIns(opened.ledger, given.sign_ins);
      return { ledger: opened.ledger, listening: done.resolve };
    }
    reason = opened.reason;
  } catch (e) {
    reason = typeof e?.code === 'string' ? e.code : 'internal';
  }
  return { reason, refused: done.resolve };
}
