// R-WL1 to R-WL5 (2026-12-31). Reads one public web page, or a file behind a link, for a person: one plain GET as from a terminal, without cookies,
// sign-in or scripts. What leaves is the address alone, the same headers for everybody. This side decides where a request may go, one after the
// other, and who is next; all that touches what a site sends happens in another process (reader-box.js). Nothing of an address or a page is
// kept, logged or counted.
import net from 'node:net';
import { Resolver } from 'node:dns/promises';
import { problemOf, PROBLEMS } from '../../../packages/page-text/src/index.js';
import { cutTo } from '../../../packages/page-text/src/html.js';
import { linkedName } from '../../../packages/idyl-files/src/linked.js';
import { P } from './protocol.js';
import { ACCOUNT_CONCURRENT_REQUESTS, ACCOUNT_REQUESTS_PER_MINUTE } from './constants.js';
import { createTurns } from './turns.js';
import { isPublic, createOwnPlaces } from './public-address.js';
import { createBox, Lost } from './reader-box.js';

/**
 * Bounds of the machine, not of a person: whoever finds no place waits for one. Measured in a machine of one core and 2 GB (2026-12-31).
 * To wait for a site costs next to nothing, so many reads do that side by side (AT_ONCE, PER_ADDRESS); counted tightly is what holds memory: a body
 * beyond FIRST_BYTES (LONG), a file beyond BYTES (LARGE), what is being taken apart (PARSE, FILES).
 * FILE_LEAST_MS: so much of a read's time is left for its file, else it waits no longer. USE_MS: so long it counts how long an account's files took.
 * PIECE_BYTES: what each piece of a body counts beside its own length. MB: LOAD, PAGE: what JavaScript may take in the reading process and in the
 * thread of a page; FILE: all that the process of a file may take; BOX: all of them together, above which they are ended; WORN: with more than
 * that the process is not kept once nothing is read.
 */
export const READER = Object.freeze({
  TOTAL_MS: 20_000, CONNECT_MS: 5_000, ROOM_MS: 5_000, PARSE_MS: 8_000, FILE_MS: 12_000, FILE_LEAST_MS: 2_000, USE_MS: 600_000, END_MS: 2_000, IDLE_MS: 60_000, WATCH_MS: 50,
  HOPS: 10, HINTS: 20, ADDRESSES: 64, ADDRESS_LENGTH: 8_192, HEADER_BYTES: 64 * 1024,
  FIRST_BYTES: 256 * 1024, BYTES: 5 * 1024 * 1024, WIRE_BYTES: 10 * 1024 * 1024, PIECE_BYTES: 512, FILE_BYTES: 25 * 1024 * 1024, FILE_UNPACKED: 400 * 1024 * 1024, FRAME_BYTES: 240_000,
  AT_ONCE: 256, PER_ACCOUNT: 8, PER_ADDRESS: 32, LONG_AT_ONCE: 16, LONG_PER_ACCOUNT: 4, LARGE_AT_ONCE: 2, PARSE_AT_ONCE: 2, FILES_AT_ONCE: 1,
  LOAD_MB: 128, PAGE_MB: 160, FILE_MB: 280, BOX_MB: 600, WORN_MB: 120,
});
export const READ_OUTCOMES = Object.freeze(['read', ...PROBLEMS, 'no_answer', 'not_allowed', 'lost']);
const PORTS = Object.freeze({ 'http:': 80, 'https:': 443 });
const MOVED = new Set([301, 302, 303, 307, 308]);
/** Why a file gives no text; said to the model beside `not_text`. */
const NO_FILE = {
  too_large: 'It is too large to be read here.', sheet_too_large: 'It is too large to be read here.', too_much_inside: 'It unpacks to more than can be read here.', too_much_memory: 'It needs more memory than there is for it.', too_long: 'It takes too long to read.',
  old: 'It is in an old format that is not read here.', locked: 'It is protected by a password.', old_or_locked: 'It is in an old format or protected by a password.', zip: 'It is an archive.',
  scanned: 'Its pages are pictures, there is no text in it.', no_text: 'There is no text in it.', empty: 'It is empty.', broken: 'It is damaged or not what it says it is.', cut: 'It did not arrive whole.', kind: 'It is not a kind of file that is read here.',
};

class Problem extends Error {
  constructor(problem) {
    super(problem);
    this.problem = problem;
  }
}

/** R-WL3: the sites of the measured config that are not read, each with all that lies under it. A name that could never match is a mistake, not an open site. */
function closedSites(list) {
  for (const n of list) if (typeof n !== 'string' || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(n)) throw new Error('read_pages_closed: plain host names in small letters');
  return (host) => list.some((n) => host === n || host.endsWith(`.${n}`));
}

/** Asked by the resolver's own sockets, never by the threads the ledger needs for its disk. → addresses, IPv4 first; [] : there is no such name. */
export async function resolveName(name) {
  const r = new Resolver({ timeout: 2_500, tries: 2 });
  const none = (e) => { if (['ENOTFOUND', 'ENODATA'].includes(e?.code)) return []; throw e; };
  const [four, six] = await Promise.allSettled([r.resolve4(name).catch(none), r.resolve6(name).catch(none)]);
  if (four.status === 'rejected' && !six.value?.length) throw four.reason;
  return [...(four.value ?? []), ...(six.value ?? [])];
}

/** p, or the signal's reason as soon as it comes, also when p never ends. */
function until(p, signal) {
  return new Promise((done, fail) => {
    const off = () => fail(signal.reason);
    signal.addEventListener('abort', off, { once: true });
    if (signal.aborted) off();
    p.then(done, fail).finally(() => signal.removeEventListener('abort', off)); // its own end is taken in all cases: nothing is left unhandled
  });
}

/** At most `most` at a time for one key; the next waits its turn, or until the signal. weight: the lightest is next, among equals the one that came first. */
function gate(most) {
  const at = new Map();
  return async (key, signal, weight = 0) => {
    signal.throwIfAborted();
    const g = at.get(key) ?? { busy: 0, queue: [] };
    at.set(key, g);
    if (g.busy < most) g.busy++;
    else {
      await new Promise((resolve, reject) => {
        const off = () => { g.queue.splice(g.queue.indexOf(go), 1); reject(signal.reason); };
        const go = Object.assign(() => { signal.removeEventListener('abort', off); resolve(); }, { weight });
        const before = g.queue.findIndex((x) => x.weight > weight);
        g.queue.splice(before < 0 ? g.queue.length : before, 0, go);
        signal.addEventListener('abort', off, { once: true });
      });
    }
    return () => {
      const go = g.queue.shift();
      if (go) return go(); // it takes this place over
      if (--g.busy === 0) at.delete(key);
    };
  };
}
/**
 * A place among `most` for everybody, of which an account takes `own` at a time: what one person asks for does not fill the line for the others.
 * byUse: next is who held such a place for the shortest time lately, so that whoever sends heavy ones again and again is behind the others.
 */
function shared(most, own = 1, byUse = false) {
  const each = gate(own);
  const all = gate(most);
  const used = new Map(); // account → { ms, until: when it is forgotten }, the first to be forgotten first
  const count = (account, ms) => {
    const at = performance.now();
    for (const [a, u] of used) { if (u.until > at) break; used.delete(a); }
    ms += used.get(account)?.ms ?? 0;
    used.delete(account);
    used.set(account, { ms, until: at + READER.USE_MS });
  };
  return async (account, signal, weight) => {
    const mine = await each(account, signal, weight);
    try {
      const place = await all('all', signal, byUse ? used.get(account)?.ms : weight);
      const from = performance.now();
      return () => { if (byUse) count(account, performance.now() - from); place(); mine(); };
    } catch (e) {
      mine();
      throw e;
    }
  };
}

/** The most of a page that fits one frame: links first give way, then the text. */
function fitted(d) {
  const size = (v) => Buffer.byteLength(JSON.stringify(v));
  let links = d.links;
  while (links.length && size(links) > READER.FRAME_BYTES / 4) links = links.slice(0, Math.floor(links.length * 0.8));
  const room = READER.FRAME_BYTES - size({ ...d, links, text: '' });
  let text = d.text;
  while (size(text) > room) text = text.slice(0, Math.floor(text.length * Math.min(0.95, room / size(text)))).replace(/[\ud800-\udbff]$/, '');
  return { ...d, links, text, cut: d.cut || text.length < d.text.length };
}

/**
 * @param {string[]} own  the host names of our own services: never read
 * @param {string[]} closed  sites that are not read, also not through a redirect
 * The other options are for tests: no real name, address or port is used there.
 */
export function createReader({ own = [], closed = [], resolve = resolveName, stand, ownPlaces = createOwnPlaces({ names: own, resolve }), limits = {}, now = Date.now }) {
  const L = { ...READER, ...limits };
  const turns = createTurns({ perAccount: L.PER_ACCOUNT, atOnce: L.AT_ONCE, waitingMost: ACCOUNT_CONCURRENT_REQUESTS, perMinute: ACCOUNT_REQUESTS_PER_MINUTE, now });
  const atAddress = gate(L.PER_ADDRESS);
  const parsing = shared(L.PARSE_AT_ONCE);
  const reading = shared(L.FILES_AT_ONCE, 1, true);
  const long = shared(L.LONG_AT_ONCE, L.LONG_PER_ACCOUNT);
  const large = shared(L.LARGE_AT_ONCE);
  const boxes = createBox({ limits: L, stand });
  const isClosed = closedSites(closed);

  /** The address as it may be asked for, or not_allowed. */
  function checked(text, base) {
    let u;
    try { u = new URL(text, base); } catch { throw new Problem('not_allowed'); }
    if (!Object.hasOwn(PORTS, u.protocol) || u.port || u.username || u.password || u.href.length > L.ADDRESS_LENGTH) throw new Problem('not_allowed');
    u.hash = '';
    if (u.hostname.endsWith('.')) u.hostname = u.hostname.slice(0, -1);
    if (isClosed(u.hostname)) throw new Problem('refused');
    return u;
  }

  /** The addresses this name has now, every one of them public and not ours. */
  async function addressesOf(u) {
    const name = u.hostname.replace(/^\[|\]$/g, '');
    if (ownPlaces.isName(name)) throw new Problem('not_allowed');
    let list = [name];
    if (!net.isIP(name)) {
      if (!name.includes('.')) throw new Problem('not_allowed');
      list = await resolve(name);
      if (!list.length) throw new Problem('no_answer');
    }
    if (list.length > L.ADDRESSES) throw new Problem('not_allowed');
    const isOwn = await ownPlaces.addresses();
    if (list.some((a) => !isPublic(a) || isOwn(a))) throw new Problem('not_allowed');
    return { name, list };
  }

  /** Resolves or rejects when nothing of this read is left in the reading process. endsAt: when its time is over, by performance.now(). line: { ours }: what it waits for now is this machine, not the site. */
  async function page(address, account, endsAt, line, signal) {
    let u = checked(address);
    const first = u.href;
    let to = await until(addressesOf(u), signal);
    const holds = new Set(); // places to give back at the end
    const place = async (p) => {
      line.ours = true;
      const leave = await p;
      holds.add(leave);
      return () => { holds.delete(leave); leave(); };
    };
    const there = await boxes.open();
    const ask = async (m) => {
      const said = await until(there.ask(m).catch((e) => { throw new Problem(e instanceof Lost ? 'lost' : 'no_answer'); }), signal);
      if (said.t === 'failed') throw new Problem('no_answer');
      return said;
    };
    try {
      for (let hop = 0; hop <= L.HOPS; hop++) {
        line.ours = false;
        if (hop) to = await until(addressesOf(u), signal);
        const leave = await place(atAddress(to.list[0], signal));
        line.ours = false;
        let answer = await ask({ op: 'get', secure: u.protocol === 'https:', name: to.name, port: PORTS[u.protocol], list: to.list, host: u.host, path: u.pathname + u.search });
        let free = () => {}; // the place of its body, until that is read
        if (answer.t === 'more') {
          let most = L.BYTES;
          try {
            free = await place(long(account, answer.file ? signal : AbortSignal.any([signal, AbortSignal.timeout(L.ROOM_MS)])));
          } catch {
            signal.throwIfAborted();
            most = L.FIRST_BYTES; // no room for more of it now: its beginning is read
          }
          line.ours = false;
          answer = await ask({ op: 'on', most });
        }
        if (answer.t === 'more') {
          await place(large(account, signal));
          line.ours = false;
          answer = await ask({ op: 'on', most: L.FILE_BYTES });
        }
        line.ours = true;
        leave();
        const { status, headers } = answer;
        if (MOVED.has(status) && headers.location) {
          u = checked(headers.location, u);
          continue;
        }
        const d = { url: u.href.length <= P.PAGES.URL_MAX ? u.href : u.origin + '/', title: '', description: '', text: '', links: [], cut: false, total: 0 };
        let got = { kind: 'other', title: '', total: 0 };
        if (answer.what === 'page') {
          const done = await place(parsing(account, signal, answer.size)); // short pages first: long ones hold them up for a moment only
          got = (await ask({ op: 'read', url: u.href, most: P.PAGES.TEXT_MAX, mostLinks: P.PAGES.LINKS_MAX })).page
            ?? { kind: 'html', title: '', description: '', text: '', links: [], total: 0 }; // too much for its thread: what the site said with its status still holds
          done();
          free();
          if (got.moved && status < 300) {
            u = checked(got.moved);
            continue;
          }
          Object.assign(d, { title: got.title, description: got.description, text: got.text, links: got.links, cut: got.cut || answer.cut, total: got.total });
        } else if (status < 300) {
          const file = await fileOf(answer, u.href, ask, (s) => place(reading(account, s)), endsAt - 200, signal);
          Object.assign(d, { title: file.name.slice(0, P.PAGES.TITLE_MAX), description: file.code ? NO_FILE[file.code] ?? '' : file.about.slice(0, P.PAGES.DESCRIPTION_MAX) });
          if (!file.code) {
            const text = cutTo(file.text, P.PAGES.TEXT_MAX);
            Object.assign(d, { text, cut: file.cut || text.length < file.text.length, total: file.text.length });
            return fitted(d);
          }
        }
        const problem = problemOf({ status, header: (n) => headers[n], asked: first, url: u.href, page: got }); // what came goes along all the same
        return fitted(problem ? { ...d, problem } : d);
      }
      throw new Problem('no_answer'); // round and round
    } finally {
      await there.end(); // only then its places are free
      for (const give of holds) give();
    }
  }

  /** What an answer that is no page gives. */
  async function fileOf({ what, cut, size, headers }, url, ask, place, endsAt, signal) {
    const from = { type: headers['content-type'] ?? null, disposition: headers['content-disposition'] ?? null, url };
    if (what === null) return { name: linkedName(from), code: 'kind' };
    if (cut) return { name: linkedName(from), code: size < L.FILE_BYTES ? 'cut' : 'too_large' };
    const left = () => Math.max(1, Math.min(L.FILE_MS, endsAt - performance.now()));
    let done;
    try {
      done = await place(AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.ceil(endsAt - L.FILE_LEAST_MS - performance.now())))]));
    } catch {
      signal.throwIfAborted();
      throw Object.assign(new Error('busy'), { busy: true }); // files of others were before it
    }
    const file = await ask({ op: 'file', ms: left(), ...from, most: P.PAGES.TEXT_MAX, unpacked: L.FILE_UNPACKED });
    done();
    return { ...file, name: file.name || linkedName(from) };
  }

  return {
    /** For health.js: { mb, most_mb, started, ended } of the processes that read. */
    memory: () => boxes.memory(),
    /**
     * One page for one account. Every failure is an answer that says why; the only things thrown are { busy: true } (no place) and
     * { left: true } (the person has gone).
     * @param {{ url: string, account: string, signal: AbortSignal }} o  signal: the person has left; the site's connection is closed at once
     */
    async read({ url, account, signal }) {
      const turn = turns.turn(account);
      if (!turn) throw Object.assign(new Error('busy'), { busy: true });
      const late = AbortSignal.timeout(L.TOTAL_MS);
      const endsAt = performance.now() + L.TOTAL_MS;
      const both = AbortSignal.any([signal, late]);
      const line = { ours: false };
      let run = null;
      try {
        while (!turn.ready) {
          if (signal.aborted) throw Object.assign(new Error('left'), { left: true });
          if (late.aborted) throw Object.assign(new Error('busy'), { busy: true });
          await new Promise((r) => setTimeout(r, 20));
        }
        run = page(url, account, endsAt, line, both);
        return await until(run, both); // the time and the person end it by themselves, whatever a site does
      } catch (e) {
        if (e?.busy || e?.left) throw e;
        if (signal.aborted) throw Object.assign(new Error('left'), { left: true });
        if (late.aborted && line.ours) throw Object.assign(new Error('busy'), { busy: true });
        return { url, title: '', description: '', text: '', links: [], cut: false, total: 0, problem: e instanceof Problem ? e.problem : 'no_answer' };
      } finally {
        const leave = () => turn.leave();
        if (run) run.then(leave, leave); // the answer need not wait until all of it is cleared away; the next read has to
        else leave();
      }
    },
  };
}

/** The host names of our own services, from the measured config. */
export function ownNames(config, mainName) {
  const hostOf = (url) => { try { return new URL(url).hostname; } catch { return null; } };
  return [...new Set([mainName, ...(config.tls?.also ?? []), config.plain_api?.name, hostOf(config.anchor_url), hostOf(config.topup?.url)].filter((n) => typeof n === 'string' && n))];
}
