// R-WL3 (2026-12-31). The process that reads one file behind a link: PDF, Word, Excel, PowerPoint and what else people attach. The same reader as for
// attached files, without the network; its memory and its time are bounded from outside (reader-load.js, reader-box.js). It reads one and ends.
import { once } from 'node:events';
import { missing, summary, wholeText } from '../../../packages/idyl-files/src/carry.js';
import { noNetwork } from '../../../packages/idyl-files/src/inside.js';
import { isTable, kindByName } from '../../../packages/idyl-files/src/kinds.js';
import { linkedName } from '../../../packages/idyl-files/src/linked.js';
import { readBytes } from '../../../packages/idyl-files/src/read.js';
import { seen } from '../../../packages/page-text/src/index.js';
import { goFirst } from './reader-memory.js';

goFirst();
noNetwork();
process.on('disconnect', () => process.exit());
const [{ size: whole, type, disposition, url, most, unpacked }] = await once(process, 'message');
const bytes = new Uint8Array(whole);
let at = 0;
for await (const chunk of process.stdin) { bytes.set(chunk, at); at += chunk.length; }
const say = (m) => process.send(m, () => process.exit());
const name = linkedName({ type, disposition, url });
const kind = kindByName(name);
const pieces = []; // of a long text
let size = 0;
let enough = false; // the readers give an error of their own on, whatever it was
/** A long text is read as far as a model can get it; a table to its end, for the names of its sheets come last. */
async function emit(s) {
  if (size < most) pieces.push(s);
  size += s.length;
  enough = size >= most && !isTable(kind);
  if (enough) throw new Error('enough');
}
const begun = () => ({ what: ['slides', 'odp'].includes(kind) ? 'slide' : pieces[0].includes('\f') ? 'page' : 'line' });
try {
  const { text, ...about } = await readBytes(bytes, { name, most: unpacked, emit, restart: async () => { pieces.length = 0; size = 0; } }).catch((e) => { if (!enough) throw e; return begun(); });
  say({ name, about: about.kind ? [`${summary(about)}.`, ...missing(about)].join(' ') : '', text: seen(wholeText(about, text ?? pieces.join(''))), cut: !about.kind || (text === undefined && size > pieces.reduce((n, s) => n + s.length, 0)) });
} catch (e) {
  say({ name, code: typeof e?.code === 'string' ? e.code : 'failed' });
}
