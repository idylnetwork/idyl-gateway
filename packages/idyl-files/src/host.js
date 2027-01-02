// The app's side of reading: starts a process or worker for each job, takes what it gives, and ends it from outside when it is silent,
// takes too long over a look, or is not wanted any more (R-F4). A file that breaks its reader gives one code; the app goes on.
import { LOOK_MOST_MS, LOOK_SILENT_MS, READ_SILENT_MS, READERS } from './limits.js';
import { isCode } from './say.js';
import { stop } from './blocks.js';

/**
 * @param {{ start: () => { post: (msg: object, transfer?: any[]) => void, onMessage: (f: (msg: object) => void) => void,
 *   onEnd: (f: (code: string) => void) => void, end: () => void }, readers?: number, readSilentMs?: number, lookMs?: number, lookMostMs?: number }} o
 *   onEnd: it ended by itself; code: 'too_much_memory' or 'failed'
 */
export function createReading({ start, readers = READERS, readSilentMs = READ_SILENT_MS, lookMs = LOOK_SILENT_MS, lookMostMs = LOOK_MOST_MS }) {
  /** So many at a time, the others wait: each may take a gigabyte. */
  function lane(most) {
    let running = 0;
    const waiting = [];
    return async (signal, f) => {
      if (running < most) running++;
      else {
        await new Promise((resolve, reject) => {
          const go = () => { signal?.removeEventListener('abort', cancel); resolve(); };
          const cancel = () => { waiting.splice(waiting.indexOf(go), 1); reject(stop('cancelled')); };
          if (signal?.aborted) { reject(stop('cancelled')); return; }
          signal?.addEventListener('abort', cancel, { once: true });
          waiting.push(go);
        });
      }
      try { return await f(); } finally { if (waiting.length) waiting.shift()(); else running--; }
    };
  }
  const [reads, looks, pages, links] = [lane(readers), lane(readers), lane(2 * readers), lane(readers)]; // a long file that is read holds up no answer, one of a site none of the person's

  /** One job in a process of its own. on(msg) answers what it asks; `silentMs` starts anew with each word of it, `mostMs` does not. */
  function job(first, on, { silentMs = null, mostMs = null, signal = null } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(stop('cancelled')); return; }
      let ended = false;
      let silent = null;
      let port;
      try { port = start(); } catch (e) { reject(stop('failed', String(e?.message ?? e))); return; }
      const finish = (f, v) => {
        if (ended) return;
        ended = true;
        clearTimeout(silent);
        clearTimeout(most);
        signal?.removeEventListener('abort', cancel);
        port.end();
        f(v);
      };
      const cancel = () => finish(reject, stop('cancelled'));
      const listen = () => { clearTimeout(silent); if (silentMs) silent = setTimeout(() => finish(reject, stop('too_long')), silentMs); };
      const most = mostMs ? setTimeout(() => finish(reject, stop('too_long')), mostMs) : null;
      signal?.addEventListener('abort', cancel);
      port.onEnd((code) => finish(reject, stop(isCode(code) ? code : 'failed')));
      port.onMessage((msg) => {
        if (ended) return;
        listen();
        if (msg?.t === 'done') { finish(resolve, msg); return; }
        if (msg?.t === 'error') { finish(reject, stop(isCode(msg.code) ? msg.code : 'failed', typeof msg.more === 'string' ? msg.more : undefined)); return; }
        if (msg?.t === 'alive') { on(msg); return; }
        // Our own time to keep what it gives does not count as its silence; the time a drive takes to give the file does.
        if (msg?.t !== 'bytes') clearTimeout(silent);
        on(msg).then((said) => { if (ended) return; listen(); port.post({ ...said, id: msg.id }); }, (e) => finish(reject, isCode(e?.code) ? e : stop('failed', String(e?.message ?? e))));
      });
      listen();
      port.post(first);
    });
  }

  return {
    /**
     * Reads a file. A large one's text comes in pieces through onBlock, packed; onRestart: those given so far do not count;
     * link: it is from a site; charset: what its sender says of its letters; onBytes(at, length): bytes of the file, where the reader may not open it itself;
     * draws: it can draw a page of it later.
     * @returns {Promise<{ about: object, text?: string }>} rejects with { code } of say.js, or 'cancelled'
     */
    read: ({ name, source, most, charset, draws }, { onBlock, onRestart, onBytes = null, onShare = () => {}, link = false, signal = null }) => (link ? links : reads)(signal, async () => {
      let i = 0;
      const { about, text } = await job({ op: 'read', name, source, most, charset, draws }, async (msg) => {
        if (msg.t === 'alive') { if (typeof msg.share === 'number') onShare(Math.min(1, Math.max(0, msg.share))); return {}; }
        if (msg.t === 'bytes' && onBytes) return { data: await onBytes(msg.at, msg.length) };
        if (msg.t === 'restart') { i = 0; await onRestart(); return {}; }
        if (msg.t !== 'block' || !(msg.data instanceof Uint8Array)) throw stop('failed', 'unknown word');
        await onBlock(i++, msg.data);
        return {};
      }, { silentMs: readSilentMs, signal });
      if (!about || typeof about !== 'object' || (text === undefined && about.blocks?.length !== i)) throw stop('failed', 'pieces are missing');
      return { about, ...(typeof text === 'string' ? { text } : {}) };
    }),
    /** A web page that is loaded (Desktop; reader-thread.js there brings what reads it). o: { type, url, most, … } @returns what readPage of packages/page-text gives */
    page: (o, { size, onBytes, signal = null }) => pages(signal, async () => {
      const { page } = await job({ ...o, op: 'page', source: { size } }, async (msg) => (msg.t === 'bytes' ? { data: await onBytes(msg.at, msg.length) } : {}), { silentMs: readSilentMs, signal });
      if (typeof page?.text !== 'string' || !Array.isArray(page.links)) throw stop('failed', 'no page');
      return page;
    }),
    /**
     * Draws pages of a PDF (R-SP3). → those that could be drawn: [{ n, width, height, data: JPEG } | { n, blank: true }]. Rejects only with 'cancelled'.
     */
    async draw({ source, pages }, { signal = null } = {}) {
      const out = [];
      try {
        await looks(signal, () => job({ op: 'draw', source, pages }, async (msg) => {
          if (msg.t === 'alive') return {};
          if (msg.t !== 'page' || !pages.includes(msg.n) || !(msg.blank || msg.data instanceof Uint8Array)) throw stop('failed', 'unknown word');
          out.push(msg.blank ? { n: msg.n, blank: true } : { n: msg.n, width: msg.width, height: msg.height, data: msg.data });
          return {};
        }, { silentMs: readSilentMs, signal }));
      } catch (e) { if (e.code === 'cancelled') throw e; }
      return out;
    },
    /**
     * Looks into kept files. calls: [{ look, args, most?, files: [{ id, about, text? }] }], most: characters; block(id, i) → a packed piece, or null.
     * @returns {Promise<object[][]>} for each call, for each of its files, what look.js gives or { error } with words for the model
     */
    async look(calls, { block, signal = null }) {
      const say = (text) => calls.map((c) => c.files.map(() => ({ error: text })));
      try {
        const asked = calls.map((c) => ({ look: c.look, args: c.args, most: c.most, files: c.files.map(({ id, about, text }) => ({ about: { ...about, id }, ...(text === undefined ? {} : { text }) })) }));
        const { results } = await looks(signal, () => job({ op: 'look', calls: asked }, async (msg) => {
          if (msg.t === 'alive') return {};
          if (msg.t !== 'need') throw stop('failed', 'unknown word');
          return { data: await block(msg.file, msg.i) };
        }, { silentMs: lookMs, mostMs: lookMostMs, signal }));
        return results;
      } catch (e) {
        if (e.code === 'cancelled') throw e;
        return say(e.code === 'too_long' ? 'This took too long and was stopped. Ask for less, or with simpler words.' : 'This could not be read.');
      }
    },
  };
}
