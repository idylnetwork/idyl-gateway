// Starts web-worker.js for the web chat: a worker of its own for each file that is attached and each look into one.
import { createReading } from './host.js';
import { READER_ADDRESS } from './web-address.js';

export function startWorker() {
  const w = new Worker(READER_ADDRESS, { type: 'module' });
  let end = () => {};
  w.onerror = (e) => { e.preventDefault?.(); end('failed'); };
  w.onmessageerror = () => end('failed');
  return {
    post: (msg) => w.postMessage(msg),
    onMessage: (f) => { w.onmessage = (e) => f(e.data); },
    onEnd: (f) => { end = f; },
    end: () => { end = () => {}; w.terminate(); },
  };
}
/** @returns {{ read(name: string, file: Blob, o), look(calls, o), draw(file: Blob, pages: number[], o) }} draws: this browser can draw in a worker */
export function webReading({ start = startWorker, draws = typeof OffscreenCanvas === 'function', ...o } = {}) {
  const reading = createReading({ start, ...o });
  return { read: (name, blob, p) => reading.read({ name, source: { blob }, draws }, p), look: reading.look, draw: (blob, pages, p) => reading.draw({ source: { blob }, pages }, p) };
}
