// Where a file's bytes come from: { size, read(at, length) → Uint8Array }. Nothing else of the file is ever asked for.

/** A File or Blob of a browser. */
export const blobSource = (blob) => ({
  size: blob.size,
  async read(at, length) {
    try {
      return new Uint8Array(await blob.slice(at, at + length).arrayBuffer());
    } catch {
      throw Object.assign(new Error('the file cannot be read any more'), { code: 'gone' });
    }
  },
});
export const bytesSource = (bytes) => ({ size: bytes.length, read: async (at, length) => bytes.subarray(at, at + length) });

/** The whole file in pieces, in order. */
export async function* pieces(source, length = 1024 * 1024) {
  for (let at = 0; at < source.size; at += length) {
    const b = await source.read(at, Math.min(length, source.size - at));
    if (!b.length) throw Object.assign(new Error('the file ended early'), { code: 'gone' });
    yield { bytes: b, at };
    if (b.length < length && at + b.length < source.size) at -= length - b.length; // a short read: go on right behind it
  }
}
