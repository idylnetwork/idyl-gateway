// R-WL1, R-WL3, R-WL4 (2026-12-31). What happens inside the reading process: pages are loaded here, all side by side; each is taken apart by a thread
// of its own (reader-worker.js), a file is read by a process of its own (reader-file.js), so that its memory goes back when it ends and an end by
// force meets nobody else. reader.js says which addresses may be connected to, one request at a time. An answer comes when the thread or the
// process that made it has gone. Messages carry the read's number (reader-box.js):
//   ← { op: 'get', secure, name, port, list, host, path }   → { t: 'answer', status, headers, what, cut, size }   what: 'page', 'file' or null (nothing to read)
//                                                           → { t: 'more', file } before a body goes on beyond its bound   ← { op: 'on', most }   its new one
//   ← { op: 'read', url, most, mostLinks }                  → { t: 'page', page }: what the answer's body says; null: too much for its thread
//   ← { op: 'file', ms, type, disposition, url, … }         → { t: 'text', name, about, text, cut } or { t: 'text', name, code }
//   ← { op: 'end' }                                         → { t: 'ended' }: nothing of this read is left
import { fork } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { pipeline, Transform } from 'node:stream';
import { Worker } from 'node:worker_threads';
import { createBrotliDecompress, createGunzip, constants as Z } from 'node:zlib';
import { kindOf } from '../../../packages/page-text/src/index.js';
import { kindByBytes } from '../../../packages/idyl-files/src/kinds.js';
import { ENV, goFirst, memoryOf } from './reader-memory.js';

/** What curl sends when a person types its name and an address, and nothing else: it names nobody, and it is the same for everybody. */
export const HEADERS = Object.freeze({ 'User-Agent': 'curl/8.5.0', Accept: '*/*' });
const MOVED = new Set([301, 302, 303, 307, 308]);
const TOLD = ['location', 'content-type', 'content-disposition', 'cf-mitigated']; // all that reader.js needs of an answer's head
const NO_TEXT = /^(?:image\/(?!svg)|audio\/|video\/|font\/)/;
const UNPACK = {
  identity: null,
  gzip: () => createGunzip({ finishFlush: Z.Z_SYNC_FLUSH }),
  'x-gzip': () => createGunzip({ finishFlush: Z.Z_SYNC_FLUSH }),
  br: () => createBrotliDecompress({ finishFlush: Z.BROTLI_OPERATION_FLUSH }),
};
const failed = () => new Error('no answer');

function dialPublic({ secure, address, port, name }) {
  const to = { host: address, port };
  return secure ? tls.connect({ ...to, ...(net.isIP(name) ? {} : { servername: name }), ALPNProtocols: ['http/1.1'] }) : net.connect(to);
}

/** Bytes in one piece that grows: a million small pieces take no more room than a large one. */
function store(most) {
  let bytes = new Uint8Array(64 * 1024);
  let size = 0;
  return {
    get size() { return size; },
    get most() { return most; },
    set most(n) { most = n; },
    /** → how many bytes of the chunk it took: less than all when it is full. */
    add(chunk) {
      const take = Math.min(chunk.length, most - size);
      if (size + take > bytes.length) {
        const more = new Uint8Array(Math.min(most, Math.max(size + take, bytes.length * 2)));
        more.set(bytes.subarray(0, size));
        bytes = more;
      }
      bytes.set(chunk.subarray(0, take), size);
      size += take;
      return take;
    },
    view: () => bytes.subarray(0, size),
  };
}

/** One page, by a thread. → { result: the page or null, stop() }; both come when the thread has gone. */
function apart(data, L) {
  const w = new Worker(new URL('./reader-worker.js', import.meta.url), { workerData: data, transferList: [data.bytes.buffer], env: {}, execArgv: [], stdout: true, stderr: true, resourceLimits: { maxOldGenerationSizeMb: L.PAGE_MB, maxYoungGenerationSizeMb: 16 } });
  w.stdout.resume();
  w.stderr.resume();
  const gone = new Promise((r) => { w.once('exit', r); });
  const stop = () => { w.terminate(); return gone; };
  const said = new Promise((done) => {
    const timer = setTimeout(done, L.PARSE_MS, null);
    w.once('message', done).on('error', () => done(null));
    gone.then(() => { clearTimeout(timer); done(null); });
  });
  return { result: said.then((page) => stop().then(() => page)), stop };
}

const files = new Set();
/** One file, by a process; what it takes is watched from here, and by the gateway together with everything else. The same kind of answer. */
function filed(bytes, { ms, ...data }, L) {
  const c = fork(new URL('./reader-file.js', import.meta.url), [], { env: ENV, execArgv: [`--max-old-space-size=${L.FILE_MB}`, '--disable-proto=throw'], stdio: ['pipe', 'ignore', 'ignore', 'ipc'] });
  files.add(c);
  tell({ t: 'file', pid: c.pid });
  const gone = new Promise((r) => { c.once('exit', r).once('error', r); }).then(() => { files.delete(c); tell({ t: 'file', pid: null }); });
  const stop = () => { c.kill('SIGKILL'); return gone; };
  const said = new Promise((done) => {
    const from = performance.now();
    const watch = setInterval(() => {
      if (performance.now() - from > ms) done({ code: 'too_long' });
      else if (memoryOf(c.pid) > L.FILE_MB) done({ code: 'too_much_memory' });
    }, L.WATCH_MS / 2);
    c.once('message', done);
    gone.then(() => { clearInterval(watch); done({ code: 'too_much_memory' }); }); // it says of everything else why
  });
  c.stdin.on('error', () => {});
  c.send({ ...data, size: bytes.length }, () => {});
  c.stdin.end(bytes);
  return { result: said.then((file) => stop().then(() => ({ name: '', ...file }))), stop };
}

const tell = (m) => process.connected && process.send(m, () => {});

/** The whole of the process. dial: for tests, which have no real address. */
export function run({ dial } = {}) {
  goFirst();
  const { limits } = JSON.parse(process.argv[2]);
  const reads = new Map();
  process.on('exit', () => { for (const c of files) c.kill('SIGKILL'); });
  process.on('disconnect', () => process.exit()); // the gateway has gone
  process.on('message', ({ id, ...m }) => {
    if (!reads.has(id)) reads.set(id, serve({ say: (a) => tell({ ...a, id }), dial, limits }));
    const read = reads.get(id);
    if (m.op !== 'end') return void read.hear(m);
    reads.delete(id);
    read.end().then(() => tell({ t: 'ended', id }));
  });
}

/** One read. say: to the gateway. */
function serve({ say, dial = dialPublic, limits: L }) {
  let wire = L.WIRE_BYTES; // the packed bytes that still may come for this read
  let body = null; // { bytes, type } of the last answer
  let on = null;
  let socket = null;
  let work = null; // the thread or the process that is at it
  let over = false;

  /** Connects to one of the checked addresses and to nothing else: the name is not asked again. */
  async function connected({ secure, name, port: to, list }) {
    for (const address of list.slice(0, 3)) {
      if (over) break;
      socket = dial({ secure, address, port: to, name });
      const ok = await new Promise((done) => {
        const end = (v) => { clearTimeout(timer); done(v); };
        const timer = setTimeout(end, L.CONNECT_MS, false);
        socket.once(secure ? 'secureConnect' : 'connect', () => end(true)).once('error', () => end(false)).once('close', () => end(false));
      });
      socket.on('error', () => {});
      if (ok) return;
      socket.destroy();
    }
    throw failed();
  }

  const answered = ({ host, path }) => new Promise((done, fail) => {
    const req = http.request({ method: 'GET', createConnection: () => socket, path, headers: { Host: host, ...HEADERS }, setHost: false, maxHeaderSize: L.HEADER_BYTES });
    req.removeHeader('Connection'); // Node would add one, curl does not
    req.once('response', done);
    req.on('error', fail);
    req.once('close', () => fail(failed())); // closed without an answer and without an error: another protocol (101)
    let hints = 0;
    req.on('information', () => { if (++hints > L.HINTS) { fail(failed()); req.destroy(); } });
    req.end();
  });

  /** The answer's body, unpacked, up to its bounds. */
  async function taken(res, type) {
    const coding = (res.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
    if (!Object.hasOwn(UNPACK, coding) || NO_TEXT.test(String(type ?? '').trim().toLowerCase())) return { what: null, cut: false };
    let cut = false;
    // Each piece counts as it comes: a body in millions of tiny ones would keep this thread busy, and with it every other read.
    const packed = new Transform({ transform(chunk, _, next) {
      wire -= chunk.length + L.PIECE_BYTES;
      next(wire < 0 ? failed() : null, chunk); // what came until then is read
    } });
    const all = store(L.FIRST_BYTES);
    const isFile = () => kindByBytes(all.view().subarray(0, 1024)) !== null && kindOf(type, all.view()) === 'other';
    try {
      for await (const chunk of pipeline(...[res, packed, UNPACK[coding]?.()].filter(Boolean), () => {})) {
        let rest = chunk.subarray(all.add(chunk));
        while (rest.length && !over && (all.most < L.BYTES || (all.most === L.BYTES && isFile()))) { // it goes on once there is room for it; the end of a file is needed too
          const before = all.most;
          say({ t: 'more', file: isFile() });
          all.most = await new Promise((r) => { on = r; });
          if (all.most <= before) break;
          if (all.most > L.BYTES) wire += L.FILE_BYTES;
          rest = rest.subarray(all.add(rest));
        }
        if (over) break;
        if (rest.length) { cut = true; break; }
      }
    } catch (e) {
      if (!all.size && wire >= 0) throw e;
      cut = true; // broken off, or packed wrongly: what came until then is read
    }
    body = { bytes: all.view(), type };
    return { what: kindOf(type, body.bytes) === 'other' ? 'file' : 'page', cut, size: all.size };
  }

  async function get(o) {
    body = null;
    await connected(o);
    try {
      const res = await answered(o);
      const headers = Object.fromEntries(TOLD.flatMap((n) => (typeof res.headers[n] === 'string' ? [[n, res.headers[n]]] : [])));
      const moved = MOVED.has(res.statusCode) && headers.location;
      return { t: 'answer', status: res.statusCode, headers, ...(moved ? { what: null, cut: false } : await taken(res, headers['content-type'] ?? null)) };
    } finally {
      socket.destroy();
    }
  }

  /** The body of the last answer goes to a thread or a process, and is here no longer. */
  const at = (start) => { const { bytes, type } = body; body = null; work = start(bytes, type); return work.result; };

  return {
    async hear({ op, ...m }) {
      try {
        if (over) return;
        if (op === 'on') on?.(m.most);
        else if (op === 'get') say(await get(m));
        else if (op === 'read') say({ t: 'page', page: await at((bytes, type) => apart({ bytes, type, ...m }, L)) });
        else if (op === 'file') say({ t: 'text', ...await at((bytes) => filed(bytes, m, L)) });
      } catch { say({ t: 'failed' }); }
    },
    async end() {
      over = true;
      on?.(0);
      socket?.destroy();
      body = null;
      await work?.stop();
    },
  };
}
