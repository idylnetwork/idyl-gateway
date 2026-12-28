// How a piece of a large file's text is kept: packed, by what every browser and Node bring themselves.
const through = async (data, stream) => new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(stream)).arrayBuffer());
export const pack = (text) => through(new TextEncoder().encode(text), new CompressionStream('deflate-raw'));
export const unpack = async (data) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(await through(data, new DecompressionStream('deflate-raw')));
