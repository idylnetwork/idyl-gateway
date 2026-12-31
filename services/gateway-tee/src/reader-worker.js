// R-WL4 (2026-12-31). The thread that takes one page apart, inside the reading process: with a memory and a time of its own (reader-load.js), so that
// a page made to be slow holds up no other.
import { parentPort, workerData } from 'node:worker_threads';
import { kindOf, readPage } from '../../../packages/page-text/src/index.js';

const { bytes, type, ...rest } = workerData;

/** A text whose site does not say in which letters it is written, and which is not UTF-8: as with an attached file. */
async function letters() {
  if (kindOf(type, bytes) !== 'text' || /charset\s*=/i.test(String(type ?? ''))) return type;
  const { encodingOf } = await import('../../../packages/idyl-files/src/read-text.js');
  const name = encodingOf(bytes.subarray(0, 1024 * 1024));
  return name ? `${type || 'text/plain'}; charset=${name}` : type;
}

parentPort.postMessage(readPage({ bytes, type: await letters(), ...rest }));
