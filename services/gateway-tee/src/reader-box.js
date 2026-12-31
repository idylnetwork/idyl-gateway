// R-WL4 (2026-12-31). The gateway's side of the reading process. Everything that touches what a site sends happens there: loading, page to text,
// files. It gets addresses that were checked here and gives back text; it has no key, no session and nothing of the gateway's environment.
// Whatever a page or a file does to it, the gateway goes on: its memory is watched from outside, the kernel ends it before the gateway
// (reader-memory.js), and when it has gone the next read starts another one. It ends by itself when nothing is read.
import { fork } from 'node:child_process';
import { ENV, memoryOf, readsFile } from './reader-memory.js';

/** The process ended while a read was in it. */
export class Lost extends Error {}

/** limits: READER of reader.js. stand: { file, data, onStart }, for tests, which have no real address. */
export function createBox({ limits: L, stand = {} }) {
  let box = null; // the process that runs now
  let last = 0;
  const count = { most_mb: 0, started: 0, ended: 0 }; // since the start; ended: by force, for what they took or because they no longer listened

  function begin() {
    count.started++;
    const process_ = fork(stand.file ?? new URL('./reader-process.js', import.meta.url), [JSON.stringify({ limits: L, ...stand.data })], { env: ENV, execArgv: [`--max-old-space-size=${L.LOAD_MB}`, '--disable-proto=throw'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const b = { process: process_, reads: new Map(), filePid: null, ending: false, watch: null, idle: null };
    b.gone = new Promise((done) => {
      const gone = () => {
        b.ending = true;
        clearInterval(b.watch);
        clearTimeout(b.idle);
        endFile(b); // in the middle of a file it does not see that nobody waits for it any more
        if (box === b) box = null;
        for (const r of b.reads.values()) r.lost();
        b.reads.clear();
        done();
      };
      process_.once('exit', gone).once('error', gone);
    });
    process_.on('message', (m) => {
      if (m?.t === 'file') b.filePid = Number.isSafeInteger(m.pid) ? m.pid : null;
      else b.reads.get(m?.id)?.said(m);
    });
    stand.onStart?.(process_);
    return b;
  }

  const endFile = (b) => {
    if (b.filePid && readsFile(b.filePid)) try { process.kill(b.filePid, 'SIGKILL'); } catch { /* it has gone */ }
    b.filePid = null;
  };
  /** At once: there is nothing in it that is to be kept. */
  function end(b, forced = true) {
    if (forced) count.ended++;
    b.ending = true;
    endFile(b);
    b.process.kill('SIGKILL');
  }
  const held = (b) => memoryOf(b.process.pid) + (b.filePid ? memoryOf(b.filePid) : 0);
  /** More than all of it may take: the file goes first, for it is nobody else's; if that was not it, everything. */
  function look(b) {
    const mb = held(b);
    count.most_mb = Math.max(count.most_mb, Math.round(mb));
    if (mb <= L.BOX_MB) return;
    if (b.filePid) endFile(b);
    else end(b);
  }
  function busy(b) {
    clearTimeout(b.idle);
    b.watch ??= setInterval(look, L.WATCH_MS, b);
    b.process.ref();
    b.process.channel?.ref();
  }
  function rest(b) {
    clearInterval(b.watch);
    b.watch = null;
    if (memoryOf(b.process.pid) > L.WORN_MB) return end(b, false); // what heavy pages left behind goes back to the machine now
    b.idle = setTimeout(end, L.IDLE_MS, b, false);
    b.idle.unref();
    b.process.unref(); // it holds up nobody who wants to stop
    b.process.channel?.unref();
  }

  return {
    /**
     * A place for one read. ask(message) → its answer; rejects with Lost when the process has ended. end() resolves when nothing of this
     * read is left there, neither a connection nor a thread nor a file's process.
     */
    async open() {
      while (box?.ending) await box.gone;
      const b = (box ??= begin());
      const id = ++last;
      let now = null;
      let over = false;
      let ended;
      const all = new Promise((done) => { ended = done; });
      const send = (m) => b.process.send({ id, ...m }, () => {}); // that it could not be sent is seen by its end
      b.reads.set(id, {
        said: (m) => (m.t === 'ended' ? ended() : now?.done(m)),
        lost() { over = true; now?.fail(new Lost()); ended(); },
      });
      busy(b);
      return {
        ask: (m) => new Promise((done, fail) => {
          now = { done, fail };
          if (over || b.ending) fail(new Lost());
          else send(m);
        }),
        async end() {
          if (over) return;
          send({ op: 'end' });
          const late = setTimeout(end, L.END_MS, b); // it does not even listen any more
          await all;
          clearTimeout(late);
          if (b.reads.delete(id) && !b.reads.size && !b.ending) rest(b);
        },
      };
    },
    memory: () => ({ mb: box ? Math.round(held(box)) : 0, ...count }),
  };
}
