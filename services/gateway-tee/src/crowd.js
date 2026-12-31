// The connections of the public port (2026-12-31). There is room for so many; one machine could take all of them and send nothing,
// and nobody else would get in. So when they are all taken, the newest gets in and one of the address with the most goes (groupOf: an
// IPv4 address or an IPv6 /48): its oldest without a request, else its oldest. A newcomer that is itself of that address is turned
// away when all its others are at work. A connection that carries an answer somebody pays for counts for nothing here and stays, as long as
// there are others: many addresses with one silent connection each do not cut it. While there is room, nobody notices anything, however many
// connections an address has.
import { groupOf } from './places.js';

/** full(): told each time one had to go. */
export function createCrowd({ most, full = () => {} }) {
  const all = new Set(); // in the order they came; only those that have shown their address
  const groups = new Map(); // address → { key, size: how many of them are its, paid: how many of these stay now }
  const asking = new Set(); // those with a request for an answer
  const others = Math.max(1, most >> 4); // with no more than these beside the paid answers, the answers count too: they alone cannot keep everybody out
  const leave = (c) => {
    asking.delete(c);
    if (!all.delete(c)) return;
    if (--c.group.size === 0) groups.delete(c.group.key);
  };
  /** Which one goes when c is one too many. Asked for each newcomer in a full room, so it goes through them once and builds nothing. */
  function choose(c) {
    let paid = [...asking].filter((x) => x.paid());
    if (all.size - paid.length <= others) paid = [];
    const spared = new Set(paid);
    let big = 0;
    for (const g of groups.values()) g.paid = 0;
    for (const x of paid) x.group.paid++;
    for (const g of groups.values()) if (g.size - g.paid > big) big = g.size - g.paid;
    let oldest = null;
    for (const x of all) {
      if (x === c || x.group.size - x.group.paid !== big || spared.has(x)) continue;
      if (x.runs === 0) return x;
      oldest ??= x;
    }
    return c.group.size - c.group.paid === big ? c : oldest;
  }

  return {
    /**
     * A connection has shown its address. → { runs(n): a request of it begins (1) or ends (-1); answers(is): is() says whether that request
     * is an answer that somebody pays for by now }
     */
    enter(socket, address) {
      const key = groupOf(address);
      const group = groups.get(key) ?? { key, size: 0, paid: 0 };
      groups.set(key, group);
      group.size++;
      const c = { socket, group, runs: 0, paid: null };
      all.add(c);
      socket.once('close', () => leave(c));
      if (all.size > most) {
        const out = choose(c);
        leave(out);
        out.socket.destroy();
        full();
      }
      return {
        runs(n) {
          c.runs += n;
          if (c.runs === 0) asking.delete(c);
        },
        answers(is) {
          c.paid = is;
          if (all.has(c)) asking.add(c);
        },
      };
    },
    get size() {
      return all.size;
    },
  };
}
