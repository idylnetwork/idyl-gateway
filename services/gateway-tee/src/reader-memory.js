// R-WL4 (2026-12-31). What the processes that read pages and files take of the machine's memory, as the kernel counts it. Both sides use it: the
// gateway watches the reading process, and that one the process of a file.
import { readFileSync, writeFileSync } from 'node:fs';

/** What a process beside the gateway starts with: nothing of the gateway's own environment, only words for the C library, that it gives memory back as soon as it is free. */
export const ENV = Object.freeze({ MALLOC_ARENA_MAX: '2', MALLOC_MMAP_THRESHOLD_: '131072', MALLOC_TRIM_THRESHOLD_: '131072' });

/** MB that this process alone holds; 0: it has gone, or this is no Linux. */
export function memoryOf(pid) {
  try {
    const [, resident, shared] = readFileSync(`/proc/${pid}/statm`, 'latin1').split(' ').map(Number);
    return ((resident - shared) * 4096) / 1024 / 1024;
  } catch {
    return 0;
  }
}

/** Is it a process that reads a file? A number is given to another one after its end. */
export function readsFile(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'latin1').split('\0').some((x) => x.endsWith('/reader-file.js'));
  } catch {
    return false;
  }
}

/** When the machine has no memory left the kernel ends this process, and never the gateway. Its children take it over. */
export function goFirst() {
  try { writeFileSync('/proc/self/oom_score_adj', '1000'); } catch { /* no Linux */ }
}
