// Conversations stay in this browser (IndexedDB, this origin only), never on IDYL's servers (product 1.1: no chat
// history on our servers). Kept per account: a conversation shows only to the account that had it. "Delete all"
// removes every conversation of every account in this browser at once.
const DB = 'idyl-web-chat';
const STORE = 'conversations';

function req(r) {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}

/** Pinned conversations first (the last pinned on top), then the newest. */
export const byPlace = (a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) || b.updatedAt - a.updatedAt;

/** IndexedDB history; memoryHistory() when IndexedDB is not there (a private window that refuses it, tests). */
export async function openHistory(idb) {
  let db;
  try {
    idb ??= globalThis.indexedDB; // naming it can throw where all site data is blocked
    if (!idb) return memoryHistory();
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
      return all.sort(byPlace);
    },
    async get(id) { return (await req(tx('readonly').get(id))) ?? null; },
    async put(conv) { await req(tx('readwrite').put(JSON.parse(JSON.stringify(conv)))); },
    /** Changes a kept conversation in one transaction: fn(kept) → what to keep. null: it is gone (deleted, maybe in another tab). fn → null deletes it. */
    async update(id, fn) {
      const s = tx('readwrite');
      const old = await req(s.get(id));
      if (!old) return null;
      const now = fn(old);
      if (!now) { await req(s.delete(id)); return null; }
      const next = JSON.parse(JSON.stringify(now));
      await req(s.put(next));
      return next;
    },
    async remove(id) { await req(tx('readwrite').delete(id)); },
    async clear() { await req(tx('readwrite').clear()); },
  };
}

export function memoryHistory() {
  const m = new Map();
  const copy = (v) => JSON.parse(JSON.stringify(v));
  return {
    persistent: false,
    async list(accountId) { return [...m.values()].filter((c) => c.accountId === accountId).sort(byPlace).map(copy); },
    async get(id) { return m.has(id) ? copy(m.get(id)) : null; },
    async put(conv) { m.set(conv.id, copy(conv)); },
    async update(id, fn) { if (!m.has(id)) return null; const now = fn(copy(m.get(id))); if (!now) { m.delete(id); return null; } m.set(id, copy(now)); return copy(now); },
    async remove(id) { m.delete(id); },
    async clear() { m.clear(); },
  };
}

/**
 * One conversation, two tabs: the messages to keep. kept: as they are in the browser now; mine: as this tab has them. wrote: the ids of
 * the messages this tab wrote (it knows them best), dropped: of those it took back. What another tab wrote stays as kept, and
 * what another tab took back does not return.
 */
export function mergeMessages(kept, mine, { wrote, dropped }) {
  const here = new Map(mine.map((m) => [m.id, m]));
  // A chain, so that putting one in is as quick in a very long conversation.
  const start = { next: null };
  const places = new Map(); // id → its place in the chain
  const put = (after, m) => {
    after.next = { m, next: after.next };
    if (!places.has(m.id)) places.set(m.id, after.next);
    return after.next;
  };
  let last = start;
  for (const m of kept) if (!dropped.has(m.id)) last = put(last, (wrote.has(m.id) && here.get(m.id)) || m);
  let at = start; // the next one of mine goes after this: the one before it, and what another tab wrote earlier
  for (const m of mine) {
    if (dropped.has(m.id)) continue;
    const place = places.get(m.id);
    if (place) { at = place; continue; }
    if (!wrote.has(m.id)) continue;
    while (at.next && !here.has(at.next.m.id) && !(at.next.m.at > m.at)) at = at.next;
    at = put(at, m);
  }
  const out = [];
  for (let x = start.next; x; x = x.next) out.push(x.m);
  return out;
}

/** A title from the first message: its first line, at most 60 characters. */
export function titleOf(text) {
  const line = String(text || '').trim().split('\n')[0].replace(/\s+/g, ' ');
  return line.length > 60 ? `${line.slice(0, 57)}…` : line || 'New conversation';
}
