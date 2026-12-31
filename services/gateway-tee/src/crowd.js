// The connections of the public port (2026-12-31). There is room for so many; one machine could take all of them and send nothing,
// and nobody else would get in. So when they are all taken, the newest gets in and one of the address with the most goes (groupOf: an
// IPv4 address or an IPv6 /48): its oldest without a request, else its oldest. A newcomer that is itself of that address is turned
// away when all its others are at work. While there is room, nobody notices anything, however many connections an address has.
import { groupOf } from './places.js';

/** full(): told each time one had to go. */
export function createCrowd({ most, full = () => {} }) {
  const all = new Set(); // in the order they came; only those that have shown their address
  const sizes = new Map();
  const leave = (c) => {
    if (!all.delete(c)) return;
    const n = sizes.get(c.group) - 1;
    if (n > 0) sizes.set(c.group, n);
    else sizes.delete(c.group);
  };
  /** Which one goes when c is one too many. */
  function choose(c) {
    let big = 0;
    for (const n of sizes.values()) if (n > big) big = n;
    let oldest = null;
    for (const x of all) {
      if (x === c || sizes.get(x.group) !== big) continue;
      if (x.runs === 0) return x;
      oldest ??= x;
    }
    return sizes.get(c.group) === big ? c : oldest;
  }

  return {
    /** A connection has shown its address. → { runs(n): a request of it begins (1) or ends (-1) } */
    enter(socket, address) {
      const c = { socket, group: groupOf(address), runs: 0 };
      all.add(c);
      sizes.set(c.group, (sizes.get(c.group) ?? 0) + 1);
      socket.once('close', () => leave(c));
      if (all.size > most) {
        const out = choose(c);
        leave(out);
        out.socket.destroy();
        full();
      }
      return { runs: (n) => (c.runs += n) };
    },
    get size() {
      return all.size;
    },
  };
}
