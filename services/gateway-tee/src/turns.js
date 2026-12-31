// Who is next: the places of everybody's pictures and of everybody's captchas (2026-12-31). What finds no place waits for one instead of being
// refused. A free place goes to the account with the fewest under way, and there to the one that came first.
import { RateLimiter } from './ratelimit.js';

/**
 * perAccount, atOnce: under way for one account and for everybody. waitingMost: one account's that wait beside those. perMinute: one account's,
 * as many as it may have under way and waiting at once.
 */
export function createTurns({ perAccount, atOnce, waitingMost, perMinute, now = Date.now }) {
  const minute = RateLimiter.perMinute(perMinute, perAccount + waitingMost, { now });
  const running = new Map(); // account id → how many are under way
  const waiting = []; // { accountId, most, ready }, in the order they came
  let all = 0;
  const mine = (w) => running.get(w.accountId) ?? 0;
  function next() {
    while (all < atOnce) {
      const may = waiting.filter((w) => mine(w) < w.most);
      if (may.length === 0) return;
      const w = may.reduce((a, b) => (mine(b) < mine(a) ? b : a));
      waiting.splice(waiting.indexOf(w), 1);
      running.set(w.accountId, mine(w) + 1);
      all++;
      w.ready = true;
    }
  }
  return {
    get running() { return all; },
    /**
     * A turn: `ready` once it has a place; leave() gives the place back, or the waiting up. `alone`: one of this account's after the other (the free
     * chat, R-FC3). null: this account has too many waiting, or asked for too many in this minute.
     */
    turn(accountId, { alone = false } = {}) {
      if (waiting.filter((w) => w.accountId === accountId).length >= waitingMost || !minute.take(accountId).ok) return null;
      const w = { accountId, most: alone ? 1 : perAccount, ready: false };
      let left = false;
      waiting.push(w);
      next();
      return {
        get ready() { return w.ready; },
        leave() {
          if (left) return;
          left = true;
          if (!w.ready) return void waiting.splice(waiting.indexOf(w), 1);
          all--;
          const n = mine(w) - 1;
          if (n > 0) running.set(accountId, n);
          else running.delete(accountId);
          next();
        },
      };
    },
  };
}
