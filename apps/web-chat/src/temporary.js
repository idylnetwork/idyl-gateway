// Temporary conversations: they last until this tab is closed or loaded anew, or the person signs out. Their messages, pictures and files lie in
// this tab's memory and are never written to the browser's store. Each store of the page (history.js, picture-store.js, file-store.js) gets a
// second one in memory beside it; what belongs to a temporary conversation goes there, everything else to the first, and the page sees one store.
import { byPlace, memoryHistory } from './history.js';
import { memoryPictures } from './picture-store.js';
import { DRAFT, memoryFiles } from './file-store.js';

export function createTemporary() {
  const ids = new Set(); // never emptied: what comes late for one of them must not go to the browser's store
  const over = new Set(); // those of an account that has signed out: an answer that still comes in is not kept
  const fileIds = new Set(); // the files that lie here
  const here = { history: memoryHistory(), pictures: memoryPictures(), files: memoryFiles() };
  return {
    /** From now on this conversation is one of them. */
    add: (convId) => { ids.add(convId); },
    has: (convId) => ids.has(convId),
    /** Signed out: nothing of them stays. */
    async forget() { for (const id of ids) over.add(id); await Promise.all(Object.values(here).map((s) => s.clear())); },

    history(kept) {
      const of = (id) => (ids.has(id) ? here.history : kept);
      return {
        persistent: kept.persistent,
        list: async (accountId) => [...await kept.list(accountId), ...await here.history.list(accountId)].sort(byPlace),
        get: (id) => of(id).get(id),
        put: async (conv) => { if (!over.has(conv.id)) await of(conv.id).put(conv); },
        update: (id, fn) => of(id).update(id, fn),
        remove: (id) => of(id).remove(id),
        async clear() { await kept.clear(); await here.history.clear(); },
      };
    },

    pictures(kept) {
      const of = (convId) => (ids.has(convId) ? here.pictures : kept);
      return {
        persistent: kept.persistent,
        get: async (id) => (await here.pictures.get(id)) ?? kept.get(id),
        of: (convId) => of(convId).of(convId),
        put: async (p) => { if (!over.has(p.convId)) await of(p.convId).put(p); },
        async remove(all) { await here.pictures.remove(all); await kept.remove(all); },
        removeOf: (convId) => of(convId).removeOf(convId),
        async clear() { await kept.clear(); await here.pictures.clear(); },
        sweep: (has) => kept.sweep(has),
      };
    },

    /** draft(): whether a file that is attached now is for a temporary conversation. It stays where it began until it is sent. */
    files(kept, draft) {
      const { files } = here;
      const of = (id) => (fileIds.has(id) ? files : kept);
      return {
        persistent: kept.persistent,
        get: (id) => of(id).get(id),
        piece: (id, i) => of(id).piece(id, i),
        async put(f) {
          const here = ids.has(f.convId) || (f.convId === DRAFT && draft());
          if (here && !fileIds.has(f.id) && !await kept.get(f.id)) fileIds.add(f.id);
          return of(f.id).put(f);
        },
        putPiece: (id, i, data) => of(id).putPiece(id, i, data),
        async give(all, convId) {
          for (const id of all) {
            const from = of(id);
            const to = convId === DRAFT ? from : ids.has(convId) ? files : kept;
            if (from !== to) await from.moveTo(to, id);
            if (to === files) fileIds.add(id); else fileIds.delete(id);
            await to.give([id], convId);
          }
        },
        async remove(all) { await files.remove(all); await kept.remove(all); },
        removeOf: (convId) => (ids.has(convId) ? files : kept).removeOf(convId),
        async clear(keep) { await kept.clear(keep); await files.clear(keep); },
        idsOf: async (convIds) => [...await kept.idsOf(convIds), ...await files.idsOf(convIds)],
        /** To another place for what is kept (the switch in Settings): those here stay. */
        moveTo: async (other, id) => { if (of(id) === kept) await kept.moveTo(other, id); },
        sweep: (has, now) => kept.sweep(has, now),
      };
    },
  };
}
