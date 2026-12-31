// R-WL1 to R-WL5 (2026-12-31). Reads one public web page for a person: a plain GET without cookies, sign-in or scripts. What leaves is the
// address alone, the same headers for everybody. Nothing of an address or a page is kept, logged or counted.
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { pipeline } from 'node:stream';
import { Resolver } from 'node:dns/promises';
import { Worker } from 'node:worker_threads';
import { createBrotliDecompress, createGunzip, constants as Z } from 'node:zlib';
import { problemOf, PROBLEMS } from '../../../packages/page-text/src/index.js';
import { P } from './protocol.js';
import { ACCOUNT_CONCURRENT_REQUESTS, ACCOUNT_REQUESTS_PER_MINUTE } from './constants.js';
import { createTurns } from './turns.js';
import { isPublic, createOwnPlaces } from './public-address.js';

/** Bounds of the machine, not of a person: 32 of the longest pages at once came close to its whole memory (2026-12-31). The next ones wait their turn. */
export const READER = Object.freeze({ TOTAL_MS: 20_000, CONNECT_MS: 5_000, PARSE_MS: 4_000, HOPS: 10, BYTES: 5 * 1024 * 1024, WIRE_BYTES: 10 * 1024 * 1024, HINTS: 20, ADDRESSES: 64, HEADER_BYTES: 64 * 1024, AT_ONCE: 12, PER_ACCOUNT: 4, PER_ADDRESS: 4, PARSE_AT_ONCE: 2, ADDRESS_LENGTH: 8192, FRAME_BYTES: 240_000 });
export const READ_OUTCOMES = Object.freeze(['read', ...PROBLEMS, 'no_answer', 'not_allowed']);
const HEADERS = Object.freeze({ 'User-Agent': 'Mozilla/5.0 (compatible; IDYL-Reader/1.0; +https://idylnetwork.com)', Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.9,*/*;q=0.5', 'Accept-Language': 'en,*;q=0.5', 'Accept-Encoding': 'gzip, br', Connection: 'close' });
const PORTS = Object.freeze({ 'http:': 80, 'https:': 443 });
const MOVED = new Set([301, 302, 303, 307, 308]);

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

function dialPublic({ secure, address, port, name }) {
  const to = { host: address, port };
  return secure ? tls.connect({ ...to, ...(net.isIP(name) ? {} : { servername: name }), ALPNProtocols: ['http/1.1'] }) : net.connect(to);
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

/** At most `most` at a time for one key; the next waits its turn, or until the signal. */
function gate(most) {
  const at = new Map();
  return async (key, signal) => {
    signal.throwIfAborted();
    const g = at.get(key) ?? { busy: 0, queue: [] };
    at.set(key, g);
    if (g.busy < most) g.busy++;
    else {
      await new Promise((resolve, reject) => {
        const off = () => { g.queue.splice(g.queue.indexOf(go), 1); reject(signal.reason); };
        const go = () => { signal.removeEventListener('abort', off); resolve(); };
        g.queue.push(go);
        signal.addEventListener('abort', off, { once: true });
      });
    }
    return () => {
      const next = g.queue.shift();
      if (next) next();
      else if (--g.busy === 0) at.delete(key);
    };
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
export function createReader({ own = [], closed = [], resolve = resolveName, dial = dialPublic, ownPlaces = createOwnPlaces({ names: own, resolve }), limits = {}, now = Date.now }) {
  const L = { ...READER, ...limits };
  const turns = createTurns({ perAccount: L.PER_ACCOUNT, atOnce: L.AT_ONCE, waitingMost: ACCOUNT_CONCURRENT_REQUESTS, perMinute: ACCOUNT_REQUESTS_PER_MINUTE, now });
  const atAddress = gate(L.PER_ADDRESS);
  const parsing = gate(L.PARSE_AT_ONCE);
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

  /** Connects to one of the checked addresses and to nothing else: the name is not asked again. */
  async function connected(u, { name, list }, signal) {
    for (const address of list.slice(0, 3)) {
      signal.throwIfAborted();
      const secure = u.protocol === 'https:';
      const socket = dial({ secure, address, port: PORTS[u.protocol], name });
      const ok = await new Promise((done) => {
        const end = (v) => { clearTimeout(timer); signal.removeEventListener('abort', off); done(v); };
        const off = () => end(false);
        const timer = setTimeout(off, L.CONNECT_MS);
        signal.addEventListener('abort', off, { once: true });
        socket.once(secure ? 'secureConnect' : 'connect', () => end(true));
        socket.once('error', off);
        socket.once('close', off);
      });
      if (ok) return socket;
      socket.on('error', () => {});
      socket.destroy();
    }
    throw new Problem('no_answer');
  }

  /** The page itself, unpacked, up to its bounds. wire: { left }, the packed bytes that still may come for this read. → { bytes, cut } */
  async function body(res, wire) {
    const coding = (res.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
    const unpack = { identity: null, gzip: () => createGunzip({ finishFlush: Z.Z_SYNC_FLUSH }), 'x-gzip': () => createGunzip({ finishFlush: Z.Z_SYNC_FLUSH }), br: () => createBrotliDecompress({ finishFlush: Z.BROTLI_OPERATION_FLUSH }) };
    if (!Object.hasOwn(unpack, coding)) throw new Problem('not_text');
    let cut = false;
    const packed = async function* () {
      for await (const chunk of res) {
        wire.left -= chunk.length;
        if (wire.left < 0) { cut = true; return; } // what came until then is read
        yield chunk;
      }
    };
    const chunks = [];
    let size = 0;
    for await (const chunk of unpack[coding] ? pipeline(packed, unpack[coding](), () => {}) : packed()) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > L.BYTES) { cut = true; break; }
    }
    return { bytes: Buffer.concat(chunks).subarray(0, L.BYTES), cut };
  }

  /** One request. → { status, headers, bytes, cut } */
  async function asked(u, signal, wire) {
    const to = await until(addressesOf(u), signal);
    const leave = await atAddress(to.list[0], signal);
    let socket;
    try {
      socket = await connected(u, to, signal);
      const res = await until(new Promise((done, fail) => {
        const req = http.request({ method: 'GET', createConnection: () => socket, path: u.pathname + u.search, headers: { Host: u.host, ...HEADERS }, setHost: false, maxHeaderSize: L.HEADER_BYTES, signal });
        req.once('response', done);
        req.on('error', fail);
        req.once('close', () => fail(new Problem('no_answer'))); // closed without an answer and without an error: another protocol (101)
        let hints = 0;
        req.on('information', () => { if (++hints > L.HINTS) { fail(new Problem('no_answer')); req.destroy(); } });
        req.end();
      }), signal);
      const { statusCode: status, headers } = res;
      if (MOVED.has(status) && headers.location) return { status, headers, bytes: Buffer.alloc(0), cut: false };
      return { status, headers, ...await until(body(res, wire), signal) };
    } finally {
      socket?.on('error', () => {});
      socket?.destroy();
      leave();
    }
  }

  async function takenApart(data, signal) {
    const leave = await parsing('all', signal);
    let worker;
    try {
      return await until(new Promise((done, fail) => {
        worker = new Worker(new URL('./reader-worker.js', import.meta.url), { workerData: data, transferList: [data.bytes.buffer], env: {}, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 32 } });
        const timer = setTimeout(() => fail(new Problem('empty')), L.PARSE_MS);
        worker.once('message', done).once('error', () => fail(new Problem('empty'))).once('exit', () => { clearTimeout(timer); fail(new Problem('empty')); });
      }), signal);
    } finally {
      worker?.terminate().catch(() => {});
      leave();
    }
  }

  async function page(address, signal) {
    let u = checked(address);
    const first = u.href;
    const wire = { left: L.WIRE_BYTES };
    for (let hop = 0; hop <= L.HOPS; hop++) {
      const answer = await asked(u, signal, wire);
      if (MOVED.has(answer.status) && answer.headers.location) {
        u = checked(answer.headers.location, u);
        continue;
      }
      const readable = answer.status < 300 || answer.status === 503;
      const got = readable ? await takenApart({ bytes: new Uint8Array(answer.bytes), type: answer.headers['content-type'] ?? null, url: u.href, most: P.PAGES.TEXT_MAX, mostLinks: P.PAGES.LINKS_MAX }, signal) : undefined;
      if (got?.moved && answer.status < 300) {
        u = checked(got.moved);
        continue;
      }
      const problem = problemOf({ status: answer.status, header: (n) => answer.headers[n], asked: first, url: u.href, page: got });
      const d = { url: u.href.length <= P.PAGES.URL_MAX ? u.href : u.origin + '/', title: '', description: '', text: '', links: [], cut: false, total: 0 };
      if (!problem || problem === 'scripts') Object.assign(d, { title: got.title, description: got.description, text: got.text, links: got.links, cut: got.cut || answer.cut, total: got.total });
      return fitted(problem ? { ...d, problem } : d);
    }
    throw new Problem('no_answer'); // round and round
  }

  return {
    /**
     * One page for one account. Every failure is an answer that says why; the only things thrown are { busy: true } (no place) and
     * { left: true } (the person has gone).
     * @param {{ url: string, account: string, signal: AbortSignal }} o  signal: the person has left; the site's connection is closed at once
     */
    async read({ url, account, signal }) {
      const turn = turns.turn(account);
      if (!turn) throw Object.assign(new Error('busy'), { busy: true });
      const late = AbortSignal.timeout(L.TOTAL_MS);
      const both = AbortSignal.any([signal, late]);
      try {
        while (!turn.ready) {
          if (signal.aborted) throw Object.assign(new Error('left'), { left: true });
          if (late.aborted) throw Object.assign(new Error('busy'), { busy: true });
          await new Promise((r) => setTimeout(r, 20));
        }
        return await until(page(url, both), both); // the time and the person end it by themselves, whatever a site does
      } catch (e) {
        if (e?.busy || e?.left) throw e;
        if (signal.aborted) throw Object.assign(new Error('left'), { left: true });
        return { url, title: '', description: '', text: '', links: [], cut: false, total: 0, problem: e instanceof Problem ? e.problem : 'no_answer' };
      } finally {
        turn.leave();
      }
    },
  };
}

/** The host names of our own services, from the measured config. */
export function ownNames(config, mainName) {
  const hostOf = (url) => { try { return new URL(url).hostname; } catch { return null; } };
  return [...new Set([mainName, ...(config.tls?.also ?? []), config.plain_api?.name, hostOf(config.anchor_url), hostOf(config.topup?.url)].filter((n) => typeof n === 'string' && n))];
}
