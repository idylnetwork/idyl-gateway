// What runs in the process (Desktop) or worker (web chat) that reads a person's file: one job, then it ends. It gets a way to read the
// file and gives back text; it has no network, no window and none of the app's own data. The other side: host.js.
//   → { op: 'read', name, source, most?, draws? } ← { t: 'block', data, chars } → {} … { t: 'done', about, text? }
//   → { op: 'page', source, … }              ← { t: 'done', page }: a web page (Desktop)
//   → { op: 'look', calls: [{ look, args, most?, files: [{ about, text? }] }] }
//                                             ← { t: 'need', file, i } → { data } … { t: 'done', results }
//   → { op: 'draw', source, pages: [number] }  ← { t: 'page', n, width, height, data } or { t: 'page', n, blank } → {} … { t: 'done' }: a PDF's (web chat)
//   ← { t: 'bytes', at, length } → { data }: of the file, where the reader may not open it itself (Desktop)
//   ← { t: 'restart' } → {}; { t: 'alive', share? } at most twice a second; { t: 'error', code, more }
// What is asked carries a number `id`; the answer to it carries the same.
import { openText, stop } from './blocks.js';
import { pack, unpack } from './pack.js';
import { read, search } from './look.js';
import { readFile } from './read.js';
import { pieces } from './source.js';
import { table } from './table.js';

const LOOKS = { read, search, table };

/** Nothing here needs the network, so nothing here has it: also not what a library would do with a file that asks for it. */
export function noNetwork(g = globalThis) {
  for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket', 'WebSocketStream', 'WebTransport', 'EventSource', 'importScripts', 'RTCPeerConnection', 'BroadcastChannel', 'indexedDB', 'caches']) {
    // On the object itself, and where a browser keeps it: on what the object is made from.
    for (let o = g; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
      if (o === g || Object.hasOwn(o, name)) try { Object.defineProperty(o, name, { value: undefined, configurable: false, writable: false }); } catch { /* fixed */ }
    }
  }
}

/**
 * @param {object} job
 * @param {{ post: (msg: object) => void, hear: (f: (msg: object) => void) => void, open?: (source: any) => object, tooMuch?: () => boolean, readPage?: (o: object) => object }} o
 *   hear: gives on what the other side says; open: { size, read } of what the job names; tooMuch: more memory in use than a reader may have
 */
export async function run(job, { post, hear, open = null, tooMuch = () => false, readPage = null }) {
  const asked = new Map();
  hear((msg) => { const f = asked.get(msg?.id); asked.delete(msg?.id); f?.(msg); });
  let n = 0;
  const ask = (msg) => new Promise((resolve) => { asked.set(++n, resolve); post({ ...msg, id: n }); });
  const remote = ({ size }) => ({ size, read: async (at, length) => { const { data } = await ask({ t: 'bytes', at, length }); return data; } });
  let last = 0;
  let share = 0;
  const alive = (s) => {
    if (typeof s === 'number') share = s;
    const now = Date.now();
    if (now - last < 500) return;
    last = now;
    if (tooMuch()) throw stop('too_much_memory');
    post({ t: 'alive', share });
  };
  try {
    if (job.op === 'look') {
      const results = [];
      for (const { look, args, files, most } of job.calls) {
        const one = [];
        for (const f of files) one.push(await lookInto(look, args, f, { ask, alive, most }));
        results.push(one);
      }
      post({ t: 'done', results });
      return;
    }
    const source = (open ?? remote)(job.source);
    if (job.op === 'page') {
      const bytes = new Uint8Array(source.size);
      for (let at = 0; at < bytes.length;) {
        const b = await source.read(at, Math.min(bytes.length - at, 8 * 1024 * 1024));
        if (!b.length) throw stop('gone');
        bytes.set(b, at);
        at += b.length;
      }
      post({ t: 'done', page: readPage({ ...job, bytes, alive }) });
      return;
    }
    if (job.op === 'draw') {
      const { drawPages } = await import('./draw-pdf.js');
      await drawPages(source, job.pages, { alive, give: (page) => ask({ t: 'page', ...page }) });
      post({ t: 'done' });
      return;
    }
    const seal = hasher();
    const { text, ...about } = await readFile(source, {
      name: job.name, most: job.most, charset: job.charset, draws: job.draws, alive, progress: alive,
      emit: async (s) => { alive(); await seal.add(s); await ask({ t: 'block', data: await pack(s), chars: s.length }); },
      restart: async () => { seal.clear(); await ask({ t: 'restart' }); },
    });
    if (text !== undefined) await seal.add(text);
    if (about.drawn) for await (const { bytes } of pieces(source)) { alive(); await seal.bytes(bytes); } // its text says little of it: two scans of as many pages are two files
    post({ t: 'done', about: { ...about, hash: seal.hex() }, ...(text === undefined ? {} : { text }) });
  } catch (e) {
    post({ t: 'error', code: typeof e?.code === 'string' ? e.code : e instanceof RangeError ? 'too_much_memory' : 'failed', more: typeof e?.more === 'string' ? e.more.slice(0, 300) : undefined });
  }
}

async function lookInto(look, args, { about, text }, { ask, alive, most }) {
  let kept = null; // the piece read last: looks often stay in one
  const file = text !== undefined ? openText(about, text) : { about, block: async (i) => {
    if (kept?.i !== i) {
      const { data } = await ask({ t: 'need', file: about.id, i });
      if (!data) throw stop('gone_here');
      kept = { i, text: await unpack(data) };
    }
    return kept.text;
  } };
  try {
    return await LOOKS[look](file, args, alive, most);
  } catch (e) {
    if (e?.code === 'bad_call') return { error: e.more };
    if (e?.code === 'gone_here') return { error: 'This file is no longer on this computer.' };
    throw e;
  }
}

/** One number for a text, or for bytes, however large: of the numbers of its pieces. */
function hasher() {
  let h = new Uint8Array(32);
  const digest = async (b) => new Uint8Array(await crypto.subtle.digest('SHA-256', b));
  const bytes = async (b) => { const both = new Uint8Array(64); both.set(h); both.set(await digest(b), 32); h = await digest(both); };
  return {
    bytes,
    add: (text) => bytes(new TextEncoder().encode(text)),
    clear() { h = new Uint8Array(32); },
    hex: () => [...h].map((b) => b.toString(16).padStart(2, '0')).join(''),
  };
}
