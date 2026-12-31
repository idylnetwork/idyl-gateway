// What costs the machine time and is given to anyone, without an account (2026-12-31): one after the other, and in turn by address
// (groupOf: an IPv4 address or an IPv6 /48). However many one address asks for, another's next one comes after the one that runs now. Nobody
// is refused; who has gone is passed over. Between two that follow each other the machine is free for as long as the last one took, so
// that however many addresses ask, the answers that run keep half of it.
import { groupOf } from './places.js';

/** HOLD_MS: the longest that one keeps the next waiting: beyond it, it waits for something itself. REST_MS: the longest pause after one. */
export const TURN = Object.freeze({ HOLD_MS: 200, REST_MS: 50 });

export function createTurnByAddress({ holdMs = TURN.HOLD_MS, restMs = TURN.REST_MS } = {}) {
  const lines = new Map(); // address → those of it that wait, the first first; the address whose turn is next stands first
  let busy = false;
  function next() {
    if (busy || !lines.size) return;
    busy = true;
    const [group, line] = lines.entries().next().value;
    const go = line.values().next().value;
    line.delete(go);
    lines.delete(group);
    if (line.size) lines.set(group, line); // behind the others
    const from = performance.now();
    let over = false;
    const pass = () => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      setTimeout(() => { busy = false; next(); }, Math.min(performance.now() - from, restMs));
    };
    const timer = setTimeout(pass, holdMs);
    go(pass);
  }
  return {
    /** Runs f when it is this address's turn → what it gives; null: the caller had gone before. gone(fn): calls fn when that happens. */
    async run(address, gone, f) {
      const group = groupOf(address);
      const pass = await new Promise((go) => {
        const line = lines.get(group) ?? new Set();
        lines.set(group, line);
        line.add(go);
        gone(() => {
          if (!line.delete(go)) return;
          if (!line.size && lines.get(group) === line) lines.delete(group);
          go(null);
        });
        next();
      });
      if (!pass) return null;
      try {
        return await f();
      } finally {
        pass();
      }
    },
    get waiting() { return [...lines.values()].reduce((n, l) => n + l.size, 0); },
  };
}
