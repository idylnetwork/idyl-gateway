// Deterministic POSIX ustar of build-image.mjs (moved here so tests can import it; build-image.mjs runs on import).
// Every file is 0644 root:root, mtime 0; dirs 0755; an owned dir { uid, gid, mode } keeps its numeric owner.
export const FILE_MODE = 0o644;

export function header(name, { size = 0, type = '0', mode, uid = 0, gid = 0 }) {
  const h = Buffer.alloc(512);
  let path = name;
  let prefix = '';
  if (Buffer.byteLength(path) > 100) {
    const i = path.lastIndexOf('/', path.length - 2);
    prefix = path.slice(0, i);
    path = path.slice(i + 1);
    if (i <= 0 || !path || Buffer.byteLength(path) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`path too long: ${name}`);
  }
  const oct = (v, l) => v.toString(8).padStart(l - 1, '0') + '\0';
  h.write(path, 0);
  h.write(oct(mode, 8), 100);
  h.write(oct(uid, 8), 108);
  h.write(oct(gid, 8), 116);
  h.write(oct(size, 12), 124);
  h.write(oct(0, 12), 136);
  h.fill(' ', 148, 156);
  h.write(type, 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  if (uid === 0) h.write('root', 265); // other owners: numeric ids only (Docker reads the ids)
  if (gid === 0) h.write('root', 297);
  h.write(prefix, 345);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(oct(sum, 7) + ' ', 148);
  return h;
}
export function tarOf(entries) {
  // entries: Map<path (no leading /), Buffer | null (dir) | { uid, gid, mode } (owned dir)>
  const parts = [];
  for (const p of [...entries.keys()].sort()) {
    const data = entries.get(p);
    if (data === null) parts.push(header(`${p}/`, { type: '5', mode: 0o755 }));
    else if (!Buffer.isBuffer(data)) parts.push(header(`${p}/`, { type: '5', mode: data.mode, uid: data.uid, gid: data.gid }));
    else {
      parts.push(header(p, { size: data.length, mode: FILE_MODE }), data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad));
    }
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}
