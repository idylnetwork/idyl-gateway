// The reader in a browser: a worker for each file that is attached and each look into one. The gateway serves this file with a policy of
// its own that allows no connection at all (services/gateway-tee/src/web.js); what the browser offers beyond it is taken away here.
import { noNetwork, run } from './inside.js';
import { READER_MEMORY_MB } from './limits.js';
import { blobSource } from './source.js';

noNetwork();
// pdf.js looks whether it is in a worker of its own and would answer our messages: without this it does not think so.
const post = globalThis.postMessage.bind(globalThis);
Object.defineProperty(globalThis, 'postMessage', { value: undefined, configurable: false, writable: false });
let hear = null;
globalThis.onmessage = ({ data }) => {
  if (hear) { hear(data); return; }
  run(data, {
    post: (m) => post(m),
    hear: (f) => { hear = f; },
    open: ({ blob }) => blobSource(blob),
    tooMuch: () => (globalThis.performance?.memory?.usedJSHeapSize ?? 0) > READER_MEMORY_MB * 1024 * 1024, // where the browser says it
  });
};
