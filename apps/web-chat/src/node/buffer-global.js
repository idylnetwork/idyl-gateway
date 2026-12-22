// Node's global Buffer for IDYL's protocol code in the browser. Imported first by the page's entry module, so it runs
// before any protocol module (several build constants with Buffer when they load). Same class as the DCAP library's.
import { Buffer } from '../../vendor/browser-deps.js';

if (globalThis.Buffer && globalThis.Buffer !== Buffer) throw new Error('another Buffer is already defined');
globalThis.Buffer = Buffer;
export { Buffer };
