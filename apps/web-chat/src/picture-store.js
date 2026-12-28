// The pictures of the conversations: in this browser only, beside them (history.js) and in a database of their own, so that the
// conversations' one stays as it is for every version of this page. A picture goes when its conversation goes: the conversation is
// always written first and deleted first, so a picture without one is a leftover. The ones a person sends lie here too, in the same form:
// an older version of this page deletes them with their conversation.
const DB = 'idyl-web-chat-pictures';
const STORE = 'pictures';

function req(r) {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}

/** Kept pictures { id, convId, accountId, at, type, bytes }; memoryPictures() when IndexedDB is not there. */
export async function openPictures(idb) {
  let db;
  try {
    idb ??= globalThis.indexedDB; // naming it can throw where all site data is blocked
    if (!idb) return memoryPictures();
    const open = idb.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE, { keyPath: 'id' }).createIndex('conv', 'convId');
    db = await req(open);
  } catch {
    return memoryPictures();
  }
  const run = (mode, fn) => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    let out;
    t.oncomplete = () => resolve(out);
    t.onabort = t.onerror = () => reject(t.error);
    fn(t.objectStore(STORE), (v) => { out = v; });
  });
  /** Deletes the keys an index or the store gives. */
  const drop = (convId) => run('readwrite', (s) => { const r = s.index('conv').getAllKeys(convId); r.onsuccess = () => r.result.forEach((k) => s.delete(k)); });
  return {
    persistent: true,
    async get(id) { return (await req(db.transaction(STORE).objectStore(STORE).get(id))) ?? null; },
    async of(convId) { return req(db.transaction(STORE).objectStore(STORE).index('conv').getAll(convId)); },
    put: (p) => run('readwrite', (s) => { s.put(p); }),
    remove: (ids) => run('readwrite', (s) => { for (const id of ids) s.delete(id); }),
    removeOf: drop,
    clear: () => run('readwrite', (s) => { s.clear(); }),
    /**
     * Pictures left without a conversation (a delete that did not finish). has(convId) → whether it is kept. No wait is needed for one
     * being made in another tab: its conversation is kept before the picture is asked for (chat.js beforePicture).
     */
    async sweep(has) {
      const convs = await run('readonly', (s, give) => {
        const all = new Set();
        const r = s.index('conv').openKeyCursor(null, 'nextunique');
        r.onsuccess = () => {
          const c = r.result;
          if (!c) return give(all);
          all.add(c.key);
          c.continue();
        };
      });
      for (const id of convs) if (!(await has(id))) await drop(id);
    },
  };
}

export function memoryPictures() {
  const m = new Map();
  const of = (convId) => [...m.values()].filter((p) => p.convId === convId);
  return {
    persistent: false,
    async get(id) { return m.get(id) ?? null; },
    async of(convId) { return of(convId); },
    async put(p) { m.set(p.id, p); },
    async remove(ids) { for (const id of ids) m.delete(id); },
    async removeOf(convId) { for (const p of of(convId)) m.delete(p.id); },
    async clear() { m.clear(); },
    async sweep() { /* gone with the tab */ },
  };
}
