// The texts of attached files: in this browser only, beside the conversations and in a database of their own (as picture-store.js). A
// small one lies whole in its record, a large one in pieces beside it, packed; of a PDF with pages that are pictures the file itself too
// (ITSELF). A file belongs to its conversation and goes with it; one that is attached and not sent yet belongs to none (DRAFT), and goes when
// it is taken out or, if the page was closed, a day later. Its record is written before its pieces, so that no piece is ever without one.

const DB = 'idyl-web-chat-files';
export const DRAFT = 'draft';
/** The place of the PDF itself among the pieces of its text (R-SP2): behind all others, so that every page of ours deletes it with them. */
export const ITSELF = Number.MAX_SAFE_INTEGER;
const DRAFT_MS = 24 * 3600 * 1000; // another tab may still be about to send it

function req(r) {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}
const full = (e) => (e?.name === 'QuotaExceededError' ? Object.assign(new Error('no room'), { code: 'no_room' }) : e);

/** Files { id, convId, accountId, at, record, about, text? } and their pieces; memoryFiles() where IndexedDB is not there. */
export async function openFiles(idb) {
  let db;
  try {
    idb ??= globalThis.indexedDB; // naming it can throw where all site data is blocked
    if (!idb) return memoryFiles();
    const open = idb.open(DB, 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore('files', { keyPath: 'id' }).createIndex('conv', 'convId');
      open.result.createObjectStore('pieces', { keyPath: ['id', 'i'] });
    };
    db = await req(open);
  } catch {
    return memoryFiles();
  }
  const run = (mode, fn) => new Promise((resolve, reject) => {
    const t = db.transaction(['files', 'pieces'], mode);
    let out;
    t.oncomplete = () => resolve(out);
    t.onabort = () => reject(full(t.error) ?? new Error('not written')); // after every failed write; only now the reason is there
    fn(t.objectStore('files'), t.objectStore('pieces'), (v) => { out = v; });
  });
  const piecesOf = (id) => IDBKeyRange.bound([id, 0], [id, Infinity]);
  const drop = (files, pieces, id) => { files.delete(id); pieces.delete(piecesOf(id)); };
  return {
    persistent: true,
    async get(id) { return (await req(db.transaction('files').objectStore('files').get(id))) ?? null; },
    async piece(id, i) { return (await req(db.transaction('pieces').objectStore('pieces').get([id, i])))?.data ?? null; },
    put: (f) => run('readwrite', (s) => { s.put(f); }),
    putPiece: (id, i, data) => run('readwrite', (_s, p) => { p.put({ id, i, data }); }),
    /** They belong to a conversation now, or to none again. */
    give: (ids, convId) => run('readwrite', (s) => { for (const id of ids) { const r = s.get(id); r.onsuccess = () => { if (r.result) s.put({ ...r.result, convId }); }; } }),
    remove: (ids) => run('readwrite', (s, p) => { for (const id of ids) drop(s, p, id); }),
    removeOf: (convId) => run('readwrite', (s, p) => { const r = s.index('conv').getAllKeys(convId); r.onsuccess = () => r.result.forEach((id) => drop(s, p, id)); }),
    /** keep: the ids of those that stay. */
    clear: (keep = []) => run('readwrite', (s, p) => { const r = s.getAllKeys(); r.onsuccess = () => { for (const id of r.result) if (!keep.includes(id)) drop(s, p, id); }; }),
    async idsOf(convIds) { const out = []; for (const id of convIds) out.push(...await req(db.transaction('files').objectStore('files').index('conv').getAllKeys(id))); return out; },
    /** Puts a file into another store of this kind. One that does not fit there is in neither: its message says so. */
    async moveTo(other, id) {
      try { await move(this, other, id); } finally { await this.remove([id]); }
    },
    /** What was left without a conversation: a delete that did not finish, a page that was closed. has(convId) → whether it is kept. */
    async sweep(has, now = Date.now()) {
      const all = await run('readonly', (s, _p, give) => { const r = s.getAll(); r.onsuccess = () => give(r.result.map(({ id, convId, at }) => ({ id, convId, at }))); });
      const out = [];
      for (const f of all) if (f.convId === DRAFT ? now - f.at > DRAFT_MS : !(await has(f.convId))) out.push(f.id);
      if (out.length) await run('readwrite', (s, p) => { for (const id of out) drop(s, p, id); });
      return out.length;
    },
  };
}

async function move(from, to, id) {
  const f = await from.get(id);
  if (!f) return;
  await to.put(f);
  try {
    for (let i = 0; i < (f.about?.blocks?.length ?? 0); i++) await to.putPiece(id, i, await from.piece(id, i));
    if (f.about?.drawn) await to.putPiece(id, ITSELF, await from.piece(id, ITSELF));
  } catch (e) { await to.remove([id]).catch(() => {}); throw e; }
}

export function memoryFiles() {
  const files = new Map();
  const pieces = new Map();
  const drop = (id) => { files.delete(id); pieces.delete(id); };
  return {
    persistent: false,
    async get(id) { return files.get(id) ?? null; },
    async piece(id, i) { return pieces.get(id)?.[i] ?? null; },
    async put(f) { files.set(f.id, f); },
    async putPiece(id, i, data) { if (!pieces.has(id)) pieces.set(id, []); pieces.get(id)[i] = data; },
    async give(ids, convId) { for (const id of ids) if (files.has(id)) files.set(id, { ...files.get(id), convId }); },
    async remove(ids) { ids.forEach(drop); },
    async removeOf(convId) { for (const f of [...files.values()]) if (f.convId === convId) drop(f.id); },
    async clear(keep = []) { for (const id of [...files.keys()]) if (!keep.includes(id)) drop(id); },
    async idsOf(convIds) { return [...files.values()].filter((f) => convIds.includes(f.convId)).map((f) => f.id); },
    async moveTo(other, id) { try { await move(this, other, id); } finally { drop(id); } },
    async sweep() { return 0; /* gone with the tab */ },
  };
}
