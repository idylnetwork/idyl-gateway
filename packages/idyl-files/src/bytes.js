// What attached files take in a request, reckoned from their records alone: for the room beside pictures (R-F13). Also in Desktop's window.
import { DESCRIPTION_ONE, WHOLE_ALL } from './limits.js';

/** Bytes of a text as it stands in a request. */
export const textBytes = (v) => new TextEncoder().encode(JSON.stringify(v)).length;
/** Of a text itself. */
export const bytesOf = (s) => new TextEncoder().encode(s).length;
/** Of turns: their texts as they are, and what stands around them. A picture has a line of its own (R-V14). */
export function turnsBytes(turns) {
  let n = 0;
  const around = JSON.stringify(turns, (k, v) => {
    if (k === 'image_url' || k === 'shown') return undefined;
    if (typeof v !== 'string') return v;
    n += bytesOf(v);
    return '';
  });
  return n + around.length;
}
/** What the line above the box sets aside for what is being typed: in steps, so that it is reckoned anew only now and then. */
export const typedRoom = (text) => Math.ceil((textBytes(text ?? '') + 2000) / 10_000) * 10_000;
/**
 * As carry.js places them: each once, whole up to WHOLE_ALL together, the others described.
 * @param {{ name: string, size?: number, bytes?: number, goes?: number, hash?: string, large?: boolean }[]} files their records
 * @param {{ used: number, seen: Set<string> }} [so_far] of the messages before
 */
export function filesBytes(files, so_far = { used: 0, seen: new Set() }) {
  let n = 0;
  for (const f of files ?? []) {
    n += 4; // the empty line before it
    if (f.hash && so_far.seen.has(f.hash)) { n += textBytes(f.name) + 60; continue; } // "The same file as further up."
    if (f.hash) so_far.seen.add(f.hash);
    const goes = f.goes ?? (f.size || 0) + textBytes(f.name) + 60; // a record from before `goes`
    const bytes = f.bytes ?? f.size ?? 0;
    if (f.large) n += goes;
    else if (so_far.used + bytes > WHOLE_ALL) n += Math.min(goes, DESCRIPTION_ONE);
    else { n += goes; so_far.used += bytes; }
  }
  return n;
}
