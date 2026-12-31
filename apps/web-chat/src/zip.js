// A ZIP written in the browser (tested in Node): for a conversation with its pictures and files, and for Word and Excel files, which are ZIPs.

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n; });
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = TABLE[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
/** [{ name, bytes }] → a ZIP that packs nothing smaller: pictures are packed already. */
export function zip(files, at = new Date()) {
  const time = (at.getHours() << 11) | (at.getMinutes() << 5) | (at.getSeconds() >> 1);
  const date = ((at.getFullYear() - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate();
  const out = [];
  const list = [];
  let from = 0;
  /** Numbers of two and four bytes: [size, value, …]. */
  const numbers = (...all) => { const b = new DataView(new ArrayBuffer(all.reduce((n, x, i) => n + (i % 2 ? 0 : x), 0))); let k = 0; for (let i = 0; i < all.length; i += 2) { if (all[i] === 2) b.setUint16(k, all[i + 1], true); else b.setUint32(k, all[i + 1], true); k += all[i]; } return new Uint8Array(b.buffer); };
  for (const { name, bytes } of files) {
    const called = new TextEncoder().encode(name);
    const about = [2, 20, 2, 0x800 /* the name is UTF-8 */, 2, 0, 2, time, 2, date, 4, crc32(bytes), 4, bytes.length, 4, bytes.length, 2, called.length, 2, 0];
    const head = numbers(4, 0x04034b50, ...about);
    list.push(numbers(4, 0x02014b50, 2, 20, ...about, 2, 0, 2, 0, 2, 0, 4, 0, 4, from), called);
    out.push(head, called, bytes);
    from += head.length + called.length + bytes.length;
  }
  const size = list.reduce((n, b) => n + b.length, 0);
  const all = [...out, ...list, numbers(4, 0x06054b50, 2, 0, 2, 0, 2, files.length, 2, files.length, 4, size, 4, from, 2, 0)];
  const zipped = new Uint8Array(from + size + 22);
  let k = 0;
  for (const b of all) { zipped.set(b, k); k += b.length; }
  return zipped;
}
