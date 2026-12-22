// Conversations stay in this browser (IndexedDB, this origin only), never on IDYL's servers (product 1.1: no chat
// history on our servers). Kept per account: a conversation shows only to the account that had it. "Delete all"
// removes every conversation of every account in this browser at once.
const DB = 'idyl-web-chat';
const STORE = 'conversations';

function req(r) {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}

/** IndexedDB history; memoryHistory() when IndexedDB is not there (a private window that refuses it, tests). */
export async function openHistory(idb = globalThis.indexedDB) {
  if (!idb) return memoryHistory();
  let db;
  try {
    const open = idb.open(DB, 1);
    open.onupgradeneeded = () => {
      const s = open.result.createObjectStore(STORE, { keyPath: 'id' });
      s.createIndex('account', 'accountId');
    };
    db = await req(open);
  } catch {
    return memoryHistory();
  }
  const tx = (mode) => db.transaction(STORE, mode).objectStore(STORE);
  return {
    persistent: true,
    async list(accountId) {
      const all = await req(tx('readonly').index('account').getAll(accountId));
      return all.sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async get(id) { return (await req(tx('readonly').get(id))) ?? null; },
    async put(conv) { await req(tx('readwrite').put(JSON.parse(JSON.stringify(conv)))); },
    async remove(id) { await req(tx('readwrite').delete(id)); },
    async clear() { await req(tx('readwrite').clear()); },
  };
}

export function memoryHistory() {
  const m = new Map();
  const copy = (v) => JSON.parse(JSON.stringify(v));
  return {
    persistent: false,
    async list(accountId) { return [...m.values()].filter((c) => c.accountId === accountId).sort((a, b) => b.updatedAt - a.updatedAt).map(copy); },
    async get(id) { return m.has(id) ? copy(m.get(id)) : null; },
    async put(conv) { m.set(conv.id, copy(conv)); },
    async remove(id) { m.delete(id); },
    async clear() { m.clear(); },
  };
}

/** A title from the first message: its first line, at most 60 characters. */
export function titleOf(text) {
  const line = String(text || '').trim().split('\n')[0].replace(/\s+/g, ' ');
  return line.length > 60 ? `${line.slice(0, 57)}…` : line || 'New conversation';
}
