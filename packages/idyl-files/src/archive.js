// The packed kinds (Word, Excel, PowerPoint, OpenDocument, EPUB) are ZIP archives of XML. One entry at a time is unpacked and read in
// pieces, and what comes out is counted while it comes, whatever the archive says about itself (R-F4).
import { Reader, SaxesParser, ZipReader } from '../vendor/parts.js';
import { stop } from './blocks.js';
import { UNPACKED_MAX } from './limits.js';

class SourceReader extends Reader {
  constructor(source) { super(source); this.source = source; this.size = source.size; }
  async init() { this.size = this.source.size; }
  readUint8Array(at, length) { return this.source.read(at, Math.min(length, this.size - at)); }
}
const OURS = new Set(['gone', 'too_much_inside', 'too_much_memory', 'locked', 'broken', 'no_access']);
/** An error of a library, as a code of ours. */
export const asCode = (e) => (OURS.has(e?.code) ? e : stop(e instanceof RangeError ? 'too_much_memory' : 'broken', String(e?.message ?? e).slice(0, 200)));

/** The part of a name behind its prefix: `w:p` → `p`. */
const local = (name) => name.slice(name.indexOf(':') + 1);

export async function openArchive(source, { alive = () => {}, most = UNPACKED_MAX } = {}) {
  const zip = new ZipReader(new SourceReader(source), { useWebWorkers: false, checkSignature: false });
  const entries = new Map();
  let out = 0;
  try {
    let n = 0;
    for await (const e of zip.getEntriesGenerator()) {
      if (++n > 200_000) throw stop('too_much_inside');
      if (!e.directory) entries.set(e.filename.replace(/^\/+/, ''), e);
    }
  } catch (e) { throw asCode(e); }
  if ([...entries.values()].some((e) => e.encrypted)) throw stop('locked');

  async function each(name, take) {
    const e = entries.get(name);
    if (!e) throw stop('broken', `no ${name}`);
    const decoder = new TextDecoder('utf-8');
    let first = true;
    await e.getData(new WritableStream({
      async write(b) {
        out += b.length;
        if (out > most) throw stop('too_much_inside');
        alive();
        if (first && ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff))) throw stop('broken', 'UTF-16');
        first = false;
        await take(decoder.decode(b, { stream: true }));
      },
    })).catch((err) => { throw asCode(err); });
  }
  return {
    has: (name) => entries.has(name),
    names: () => [...entries.keys()],
    /**
     * Reads an XML entry: open(name, attributes), text(string), close(name); names without their prefix, attributes with it.
     * after(): awaited after each piece, for what has to be written.
     */
    async xml(name, { open = () => {}, text = () => {}, close = () => {}, after = null, entities = null }) {
      const parser = new SaxesParser();
      if (entities) Object.assign(parser.ENTITIES, entities);
      parser.on('error', (e) => { throw stop('broken', e.message); });
      parser.on('opentag', (n) => { open(local(n.name), n.attributes); });
      parser.on('closetag', (n) => { close(local(n.name)); });
      parser.on('text', text);
      parser.on('cdata', text);
      try {
        await each(name, async (s) => {
          for (let i = 0; i < s.length; i += 65_536) { // a bomb gives megabytes at once
            parser.write(s.slice(i, i + 65_536));
            if (after) await after();
          }
        });
        parser.close();
        if (after) await after();
      } catch (e) { throw asCode(e); }
    },
    close: () => zip.close().catch(() => {}),
  };
}

/** An attribute by its name without the prefix. */
export function attr(attributes, name) {
  if (attributes[name] !== undefined) return attributes[name];
  for (const k of Object.keys(attributes)) if (k.endsWith(`:${name}`)) return attributes[k];
  return undefined;
}

/** 'word/document.xml', '../media/x' → the entry's name */
function resolve(base, target) {
  if (target.startsWith('/')) return target.slice(1);
  const out = base.split('/').slice(0, -1);
  for (const p of target.split('/')) if (p === '..') out.pop(); else if (p !== '.') out.push(p);
  return out.join('/');
}
/** The links of an Office entry: Map id → { type (its last word), target }. */
export async function relations(zip, name) {
  const at = name.lastIndexOf('/') + 1;
  const file = `${name.slice(0, at)}_rels/${name.slice(at)}.rels`;
  const out = new Map();
  if (zip.has(file)) await zip.xml(file, { open: (n, a) => { if (n === 'Relationship' && attr(a, 'TargetMode') !== 'External') out.set(a.Id, { type: String(a.Type).split('/').at(-1), target: resolve(name, String(a.Target)) }); } });
  return out;
}
/** The main entry of an Office file, wherever it lies. */
export async function mainEntry(zip, usual) {
  const main = [...(await relations(zip, '')).values()].find((r) => r.type === 'officeDocument');
  const name = main && zip.has(main.target) ? main.target : usual;
  if (!zip.has(name)) throw stop('broken', `no ${usual}`);
  return name;
}

/** The headings, or other contents, of a file: at most 300, each at most 120 characters. */
export function contentsList() {
  const list = [];
  return { list, add: (title, at, level = 1) => { const t = title.replace(/\s+/g, ' ').trim().slice(0, 120); if (t && list.length < 300) list.push([t, at, Math.min(6, Math.max(1, level))]); } };
}
