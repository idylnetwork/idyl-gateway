// Client state on the device (system logic section 2.3; R-G1 highest list version; R-K2 client half: evidence log).
// Store interface (async; values are JSON):
//   get(key) → value | null        throws an Error with code 'store_corrupt' when a stored value cannot be parsed
//   set(key, value)                set(key, null) deletes
//   transaction(fn) → fn's result  runs fn({ get, set }) holding the store's lock, so read-check-write sequences of
//                                  several clients on one store never interleave (R-G1: the highest list version
//                                  only goes up). memoryStore: an in-process mutex. fileStore: a lock file created
//                                  with O_EXCL in the store directory (shared by every process using it), plus an
//                                  in-process mutex; a lock older than LOCK.STALE_MS is taken over; waiting longer
//                                  than LOCK.WAIT_MS throws code 'store_busy'.
//   raiseTo(key, n) → the stored max (never lowers it), atomically.
// Keys used by the client (KEYS below): the highest release-list version seen, the verified-gateway record, every
// record by boot_id, and one evidence entry per answer { request_id, bundle, provider_evidence, gateway, settlement,
// stored_at }. No request or answer plaintext is ever stored here.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const KEYS = Object.freeze({
  HIGHEST_LIST_VERSION: 'release-list.highest-version',
  RECORD: 'gateway.record',
  /** Every verified gateway record by its boot_id: a recorded result is checked with the boot that signed it. */
  gateway: (bootId) => `gateway.boot.${bootId}`,
  evidence: (requestId) => `evidence.${requestId}`,
  /** v0.4: when this client first sent a request_id (bounds checked_at, also for a recorded copy fetched later). */
  sent: (requestId) => `sent.${requestId}`,
  /** v0.4: highest AcceptedList version seen as current (never lowered) and every verified AcceptedList by version. */
  HIGHEST_ACCEPTED_VERSION: 'accepted-list.highest-version',
  RECHECK_WARNINGS: 'recheck.warnings', // v0.4: { reason: [request_id…] } (each evidence once) for the operator report
  acceptedList: (version) => `accepted-list.v${version}`,
});
/**
 * Keys that hold the user's activity (which requests were sent, their evidence, re-check warnings naming them):
 * "delete all local data" removes these. The rest (gateway.*, release-list.*, accepted-list.*) is verification state
 * that names no request and keeps R-G1's no-rollback guarantee. On disk (fileStore) a key is `<key>.json`, and a
 * write cut by a crash can leave `.<key>.<random>.tmp`: remove those too (strip the leading '.' and the suffix).
 */
export const isActivityKey = (key) => typeof key === 'string' && (key.startsWith('evidence.') || key.startsWith('sent.') || key === KEYS.RECHECK_WARNINGS);

export const LOCK = Object.freeze({ STALE_MS: 30_000, WAIT_MS: 10_000 });

const clone = (v) => (v == null ? null : JSON.parse(JSON.stringify(v)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** An in-process mutex: run(fn) runs fn after every earlier run finished. */
function mutex() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn);
    tail = run.then(() => {}, () => {});
    return run;
  };
}

function withRaise(store) {
  store.raiseTo = (key, n) => store.transaction(async (tx) => {
    const cur = (await tx.get(key)) ?? 0;
    const max = Math.max(cur, n);
    if (max !== cur) await tx.set(key, max);
    return max;
  });
  return store;
}

/** In-memory store (tests, or a caller that persists elsewhere). Values are copied in and out. */
export function memoryStore() {
  const m = new Map();
  const ops = {
    async get(key) { return m.has(key) ? clone(m.get(key)) : null; },
    async set(key, value) { if (value == null) m.delete(key); else m.set(key, clone(value)); },
  };
  const lock = mutex();
  return withRaise({ ...ops, transaction: (fn) => lock(() => fn(ops)) });
}

const SAFE_KEY = /^[A-Za-z0-9._-]{1,200}$/;
function fileOf(dir, key) {
  if (!SAFE_KEY.test(key) || key.startsWith('.')) throw new Error('store: bad key');
  return path.join(dir, `${key}.json`);
}

/** File store: one JSON file per key in `dir`; atomic writes (temp file in the same dir, fsync, rename). */
export function fileStore(dir) {
  const ops = {
    async get(key) {
      let text;
      try { text = await fs.readFile(fileOf(dir, key), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
      try { return JSON.parse(text); } catch { throw Object.assign(new Error('store: corrupt value'), { code: 'store_corrupt', key }); }
    },
    async set(key, value) {
      const file = fileOf(dir, key);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      if (value == null) { await fs.rm(file, { force: true }); return; }
      const tmp = path.join(dir, `.${key}.${crypto.randomBytes(6).toString('hex')}.tmp`);
      const fh = await fs.open(tmp, 'wx', 0o600);
      try { await fh.writeFile(JSON.stringify(value)); await fh.sync(); } finally { await fh.close(); }
      try { await fs.rename(tmp, file); } catch (e) { await fs.rm(tmp, { force: true }); throw e; }
    },
  };
  const local = mutex();
  const lockFile = path.join(dir, '.lock');

  async function acquire() {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const token = crypto.randomBytes(8).toString('hex');
    const start = Date.now();
    for (;;) {
      try {
        const fh = await fs.open(lockFile, 'wx', 0o600); // O_CREAT | O_EXCL
        try { await fh.writeFile(token); } finally { await fh.close(); }
        return token;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      let st = null;
      try { st = await fs.stat(lockFile); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (st && Date.now() - st.mtimeMs > LOCK.STALE_MS) {
        // Take over a stale lock. Every remover holds .lock.takeover (O_EXCL) and re-checks, under it, that .lock is
        // still the very file it saw stale (same inode and mtime): a waiter that saw an old lock can never remove a
        // fresh lock another waiter created after its own takeover (two holders would break R-G1's monotonic write).
        await takeover(st);
        continue;
      }
      if (Date.now() - start > LOCK.WAIT_MS) throw Object.assign(new Error('store: lock busy'), { code: 'store_busy' });
      await sleep(5 + Math.floor(Math.random() * 10));
    }
  }
  const takeoverFile = `${lockFile}.takeover`;
  async function takeover(seen) {
    let fh;
    try {
      fh = await fs.open(takeoverFile, 'wx', 0o600);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // A takeover file left by a crash during a takeover (a few ms of work) is itself stale after STALE_MS.
      let tst = null;
      try { tst = await fs.stat(takeoverFile); } catch (e2) { if (e2.code !== 'ENOENT') throw e2; }
      if (tst && Date.now() - tst.mtimeMs > LOCK.STALE_MS) await fs.rm(takeoverFile, { force: true });
      await sleep(5 + Math.floor(Math.random() * 10));
      return;
    }
    try {
      await fh.close();
      let now = null;
      try { now = await fs.stat(lockFile); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (now && now.ino === seen.ino && now.mtimeMs === seen.mtimeMs && Date.now() - now.mtimeMs > LOCK.STALE_MS) await fs.rm(lockFile, { force: true });
    } finally {
      await fs.rm(takeoverFile, { force: true });
    }
  }

  async function release(token) {
    let cur = null;
    try { cur = await fs.readFile(lockFile, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (cur === token) await fs.rm(lockFile, { force: true }); // never remove a lock someone else took over
  }

  return withRaise({
    ...ops,
    transaction: (fn) => local(async () => {
      const token = await acquire();
      try { return await fn(ops); } finally { await release(token); }
    }),
  });
}
