// The connections of a machine's own port (own-port.js; R-U7, 2026-12-30). Two have business there, the operator and the other machine of
// a hand-over, and both must always get in, whoever else is there. So a place is held by who has shown a token or the app's key
// (known); everyone else is a stranger, who may have a place while there is one:
//   - a stranger goes after STRANGER_MS, whatever it does; a silent one sooner (the server's own times)
//   - the strangers of one address (an IPv6 /48) hold EACH places at most
//   - when all places are taken, the newest gets in and the oldest stranger goes, of the address that has the most
import { addressKey } from './address.js';

export const PLACES = Object.freeze({ TOTAL: 256, EACH: 16, STRANGER_MS: 60_000 });

/** Whom a connection or a request counts for: an IPv4 address, or an IPv6 /48. */
export const groupOf = (peer) => {
  const k = addressKey(peer);
  return k.startsWith('6:') ? k.slice(0, k.lastIndexOf(':')) : k;
};

export function createPlaces({ total = PLACES.TOTAL, each = PLACES.EACH, strangerMs = PLACES.STRANGER_MS } = {}) {
  const all = new Set(); // in the order they came
  const out = (p) => {
    clearTimeout(p.timer);
    all.delete(p);
    p.socket.destroy();
  };
  /** Takes the place of the oldest stranger in `some` for p; without one p itself goes. */
  const instead = (some, p) => out(some.find((x) => !x.known && x !== p) ?? p);

  return {
    /** A new connection. → { from(address), known(): it has shown that it has business here } */
    enter(socket) {
      const p = { socket, group: null, known: false, timer: setTimeout(() => out(p), strangerMs) };
      all.add(p);
      socket.once('close', () => out(p));
      if (all.size > total) {
        const groups = Map.groupBy([...all].filter((x) => !x.known && x !== p), (x) => x.group);
        instead([...groups.values()].reduce((a, b) => (b.length > a.length ? b : a), []), p);
      }
      return {
        from(address) {
          p.group = groupOf(address);
          const same = [...all].filter((x) => !x.known && x.group === p.group);
          if (same.length > each) instead(same, p);
        },
        known() {
          p.known = true;
          clearTimeout(p.timer);
        },
      };
    },
    get taken() {
      return all.size;
    },
  };
}
