// R-V4a: one budget of memory for every large request body, sealed or plain, text or pictures. A full request needs many times its
// size while it is opened, checked and sent on; enough of them at once would end the process, and with it every answer that is
// being written. So a body over FREE_BYTES takes its place by the length it announces, before a byte of it is read and before
// anybody signs in, and gives it back when its bytes are gone. No place: `busy`, free, to be tried again.
import { addressKey } from './address.js';

const MIB = 1024 * 1024;
export const BODY_BUDGET = Object.freeze({
  FREE_BYTES: MIB, // up to this a body takes no place and is read as it always was
  // Of announced length: 23 full requests. Measured on 2026-12-27 with 23 at once, with pictures and without, a stand-in for the
  // provider: 1.3 GB for the whole process at most, 250 MB of it heap. The container has 3 GiB.
  TOTAL_BYTES: 192 * MIB,
  SENDER_BYTES: 48 * MIB, // of one sender (addressKey: an IPv4 address or an IPv6 /64): a quarter
  NET_BYTES: 96 * MIB, // of one IPv6 /48, which one customer may hold with all its 65,536 /64: half
  PACE_BYTES: 64 * 1024, // so much has to come within IDLE_MS, again and again: a trickle holds no place
  // Measured on 2026-12-29 over a far, uneven connection: 3 MiB in 13 s, 5 MiB in 23 s, with stops in between. Ten seconds and two
  // minutes, as it was, refused honest requests. WHOLE_MS stays under the five minutes the server gives any request.
  IDLE_MS: 60_000,
  WHOLE_MS: 240_000, // for the whole body
});

/** The length a request announces; 0 when it has no body, null when it does not say (chunked). */
const announced = (req) => (req.headers['transfer-encoding'] !== undefined ? null : Number(req.headers['content-length'] ?? 0));

/** refused(why, where): told of every request that got `busy`, and the `where` it came with: 'full' (the whole budget), 'sender' (its sender's or its /48's part), 'slow' (it came too slowly). */
export function createBodyBudget({ free = BODY_BUDGET.FREE_BYTES, total = BODY_BUDGET.TOTAL_BYTES, sender: most = BODY_BUDGET.SENDER_BYTES, net: netMost = BODY_BUDGET.NET_BYTES, paceBytes = BODY_BUDGET.PACE_BYTES, idleMs = BODY_BUDGET.IDLE_MS, wholeMs = BODY_BUDGET.WHOLE_MS, refused = () => {}, set: setAt = setTimeout, clear = clearTimeout } = {}) {
  // These run from a timer, where nothing catches: a fault in what one request sets off must not end the program, and every answer with it.
  const guarded = (f) => (...a) => {
    try {
      f(...a);
    } catch { /* that request alone */ }
  };
  const set = (f, ms) => setAt(guarded(f), ms);
  const told = guarded(refused);
  let used = 0;
  const bySender = new Map();
  /** Whose parts a request counts in: Map(key → the most). A /48 is the first three of the four groups of a /64. */
  const partsOf = (peer) => {
    const key = addressKey(peer);
    return new Map([[key, most], ...(key.startsWith('6:') ? [[`net ${key.slice(0, key.lastIndexOf(':'))}`, netMost]] : [])]);
  };
  const add = (parts, n) => {
    used += n;
    for (const key of parts.keys()) {
      const now = (bySender.get(key) ?? 0) + n;
      if (now > 0) bySender.set(key, now);
      else bySender.delete(key);
    }
  };
  /** Calls `late` when less than a pace came since the clock was last wound. */
  function pace(late) {
    let came = 0;
    let timer = set(late, idleMs);
    return {
      came(n) {
        came += n;
        if (came < paceBytes) return;
        came = 0;
        clear(timer);
        timer = set(late, idleMs);
      },
      stop: () => clear(timer),
    };
  }

  /**
   * A request's place, before anything of it is read. → { refuse: 'busy' | 'large' } or { read, leave }.
   *   read()   the whole body (a Buffer), or a word: 'length' (no length announced, and over FREE_BYTES), 'large', 'late', 'gone'
   *   leave()  its bytes are gone: always called at the end, however it ended
   */
  function enter(req, peer, limit, where = 'other') {
    const length = announced(req);
    if (length > limit) return { refuse: 'large', leave() {} };
    let place = length > free ? length : 0;
    const parts = place > 0 ? partsOf(peer) : null;
    const full = place > 0 && used + place > total;
    if (full || (place > 0 && [...parts].some(([key, max]) => (bySender.get(key) ?? 0) + place > max))) {
      told(full ? 'full' : 'sender', where);
      return { refuse: 'busy', leave() {} };
    }
    if (place > 0) add(parts, place);

    let over = null; // the word it ended with before it was whole
    let finish = null; // of the read that runs
    let clock = null;
    const timed = place > 0;
    const late = () => {
      end('late');
      told('slow', where);
    };
    const whole = timed ? set(late, wholeMs) : null;
    const leave = () => {
      clear(whole);
      clock?.stop();
      if (place > 0) add(parts, -place);
      place = 0;
    };
    const end = (word) => {
      over ??= word;
      leave();
      finish?.(over);
    };
    const gone = () => end('gone');
    req.on('close', gone);
    req.on('error', gone);

    function read() {
      if (over) return Promise.resolve(over);
      return new Promise((resolve) => {
        let chunks = [];
        let size = 0;
        const room = length === null ? Math.min(free, limit) : limit;
        const data = (c) => {
          size += c.length;
          if (size > room) return end(length === null ? 'length' : 'large');
          chunks.push(c);
          clock?.came(c.length);
        };
        const all = () => {
          clear(whole);
          finish(Buffer.concat(chunks)); // its place is kept until leave()
        };
        finish = (got) => {
          clock?.stop();
          req.off('data', data).off('end', all).off('close', gone).off('error', gone);
          req.on('error', () => {});
          finish = null;
          chunks = null;
          resolve(got);
        };
        if (timed) clock = pace(late);
        req.on('data', data);
        req.on('end', all);
      });
    }
    return { read, leave };
  }

  /**
   * The answer to a request whose body is not read to its end: said first, the connection closed after. Many senders read nothing
   * before they have sent everything, and a connection closed under them would swallow the answer. What still comes is dropped as it
   * comes, at the same pace and within the same time.
   */
  function lastWord(req, res, status, body, headers = {}) {
    if (res.headersSent || res.destroyed) return;
    const b = Buffer.from(JSON.stringify(body));
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': b.length, 'cache-control': 'no-store', ...headers, connection: 'close' });
    if (req.complete || req.destroyed) return void res.end(b);
    res.write(b);
    const close = () => {
      clear(whole);
      clock.stop();
      req.off('data', more).off('end', close).off('close', close);
      res.end();
    };
    const more = (c) => clock.came(c.length);
    const whole = set(close, wholeMs);
    const clock = pace(close);
    req.on('error', () => {});
    req.on('end', close);
    req.on('close', close);
    req.on('data', more);
    req.resume();
  }

  return { enter, lastWord, used: () => used, senders: () => new Map(bySender) };
}
