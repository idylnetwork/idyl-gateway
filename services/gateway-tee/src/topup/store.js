// What top-ups remember beside the ledger, on the same encrypted volume, never in it. Nothing here says what is due or what
// was given: losing it moves no money (topup.js reads the service's whole stream after each start).
//
//   state.json       { v: 3, dismissed, silent }: what an operator closed, the one closed first in front   written whole (tmp + fsync + rename)
//                    silent: accounts whose sum the service does not tell
//   addresses.jsonl  one line per address given, a later one of the same account and family is the one shown: { a: account, f: family, d: address, t: ms, s: ms }   append + fsync
//                     t: when it came here; s: when the service gave it out, by its word (only in the list for its restore)
//
// A file that cannot be read as written throws: the caller switches top-ups off and pages; the gateway still serves.

import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, ftruncateSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeDurable } from '../acme.js';

const EMPTY = () => ({ v: 3, dismissed: {} });
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function topupStore(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const statePath = join(dir, 'state.json');
  const pinsPath = join(dir, 'addresses.jsonl');

  let good = null; // the addresses file's size after the last confirmed line

  function loadState() {
    if (!existsSync(statePath)) return EMPTY();
    const s = JSON.parse(readFileSync(statePath, 'utf8'));
    if (!plain(s) || s.v !== 3 || !plain(s.dismissed) || (s.silent !== undefined && !(Array.isArray(s.silent) && s.silent.every((a) => /^[0-9a-f]{32}$/.test(a)))) || !Object.values(s.dismissed).every((d) => plain(d) && (typeof d.digest === 'string' || Number.isSafeInteger(d.amount)))) throw new Error('topup state');
    return s;
  }

  function loadPins() {
    if (!existsSync(pinsPath)) return [];
    const raw = readFileSync(pinsPath);
    // a line without its newline was never confirmed (append, then fsync, then the answer): cut it off
    const end = raw.lastIndexOf(10) + 1;
    if (end < raw.length) {
      const fd = openSync(pinsPath, 'r+');
      try {
        ftruncateSync(fd, end);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    return raw.subarray(0, end).toString('utf8').split('\n').filter(Boolean).map((l) => {
      const p = JSON.parse(l);
      if (!/^[0-9a-f]{32}$/.test(p.a) || typeof p.f !== 'string' || typeof p.d !== 'string' || !Number.isSafeInteger(p.t) || !Number.isSafeInteger(p.s)) throw new Error('topup addresses');
      return { account: p.a, family: p.f, address: p.d, at: p.t, since: p.s };
    });
  }

  return {
    load: () => ({ first: !existsSync(statePath), state: loadState(), pins: loadPins() }),
    save: (state) => writeDurable(statePath, JSON.stringify(state)),
    addPin({ account, family, address, at, since }) {
      const fresh = !existsSync(pinsPath);
      const fd = openSync(pinsPath, 'a', 0o600);
      const line = Buffer.from(`${JSON.stringify({ a: account, f: family, d: address, t: at, s: since })}\n`);
      let before = fstatSync(fd).size;
      try {
        if (good !== null && before > good) { // an earlier half line that could not be taken back then
          ftruncateSync(fd, good);
          before = good;
        }
        for (let n = 0; n < line.length;) {
          const wrote = writeSync(fd, line, n); // a full disk may take a part and say so only by the count
          if (wrote <= 0) throw new Error('topup addresses: short write');
          n += wrote;
        }
        fsyncSync(fd);
        good = before + line.length;
      } catch (e) {
        good = before;
        ftruncateSync(fd, before); // never a half line in front of the next one
        throw e;
      } finally {
        closeSync(fd);
      }
      if (fresh) {
        const d = openSync(dirname(pinsPath), 'r');
        try {
          fsyncSync(d);
        } finally {
          closeSync(d);
        }
      }
    },
  };
}
