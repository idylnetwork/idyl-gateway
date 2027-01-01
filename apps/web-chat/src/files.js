// Attached files in the web chat: read in a worker of this browser, kept in this browser, and given to the model whole, as a description,
// or part by part (packages/idyl-files, the same code as Desktop's). chat.js knows a file only by its record, which its message keeps:
//   { id, name, kind, size, bytes, hash, goes, large?, scan?, note? }   note: what is missing of it, for the chip; goes: what it takes in a request
import { numbers } from '../../../packages/idyl-files/src/carry.js';
import { cleanName } from '../../../packages/idyl-files/src/kinds.js';
import { isCode, notAttached } from '../../../packages/idyl-files/src/say.js';
import { conversation } from '../../../packages/idyl-files/src/conversation.js';
import { CONTEXT_UNKNOWN, recordOf, talking } from '../../../packages/idyl-files/src/talk.js';
import { webReading } from '../../../packages/idyl-files/src/web-host.js';
import { sightTokens } from '../../../packages/idyl-protocol/src/sight.js';
import { DRAFT, ITSELF } from './file-store.js';
import { seesNow } from './sight.js';

const not = (code, name, more) => Object.assign(new Error(notAttached(code, name, more)), { code: isCode(code) ? code : 'failed' });
const cancelled = () => Object.assign(new Error('cancelled'), { code: 'cancelled' });
/** How files go to this model: it gets the tools only where the route has them natively, as for pictures. sees: what a picture of a page counts on it (R-SP5). */
export const modelOf = (off) => ({ contextTokens: off?.context_window ?? CONTEXT_UNKNOWN, tools: (off?.tools_mode ?? (off?.tools ? 'native' : 'none')) === 'native', sees: seesNow(off) ? (width, height) => sightTokens(off.sees, width, height) : null });
export const filesIn = (messages) => messages.flatMap((m) => m.files ?? []);

/** @param {{ store: object, accountId: () => string|null, reading?: object, now?: () => number }} o store: of openFiles() or memoryFiles(); use() takes another */
export function createFiles({ store, accountId, reading = webReading(), now = Date.now }) {
  const drafts = new Map(); // id → { record, abort }: attached in this tab, not sent yet
  const mine = async (id) => { const f = await store.get(id); return f?.record && (f.accountId ?? null) === accountId() ? f : null; };
  const newDraft = (record = null) => ({ record, abort: new AbortController() });
  /** The files of a conversation as one model gets them (conversation.js). messages: [{ content, files: records }] */
  const plan = (messages, model) => conversation(messages, model, {
    open: async (r) => { const f = await mine(r.id); return { id: r.id, hash: r.hash, about: f?.about ?? { name: r.name, bytes: 0, gone: true }, text: f?.text ?? null }; },
    piece: (id, i) => store.piece(id, i),
    look: reading.look,
    draw: async (id, pages, o) => { const file = await store.piece(id, ITSELF); return file ? reading.draw(file, pages, o) : []; },
  });
  const talk = talking(plan);

  return {
    plan,
    /** Reads a file and keeps it; → its record. Rejects with a sentence for the person, or { code: 'cancelled' }. */
    async add(file, { id = globalThis.crypto.randomUUID(), onShare = () => {} } = {}) {
      const owner = accountId();
      const to = store;
      const draft = newDraft();
      drafts.set(id, draft);
      const still = () => { if (accountId() !== owner || drafts.get(id) !== draft) throw cancelled(); };
      const name = cleanName(file.name);
      const row = { id, convId: DRAFT, accountId: owner, at: now(), record: null, about: null };
      try {
        await to.put(row);
        const { about, text } = await reading.read(name, file, {
          signal: draft.abort.signal, onShare, onBlock: (i, data) => to.putPiece(id, i, data),
          onRestart: async () => { await to.remove([id]); await to.put(row); },
        });
        still();
        if (about.drawn) await to.putPiece(id, ITSELF, file.slice(0, file.size, 'application/pdf')); // without its name
        const record = recordOf({ id }, about, text);
        await to.put({ ...row, record, about, ...(text === undefined ? {} : { text }) });
        still(); // taken out while it was written
        draft.record = record;
        return record;
      } catch (e) {
        if (drafts.get(id) === draft) drafts.delete(id);
        await to.remove([id]).catch(() => {});
        throw e?.code === 'cancelled' ? e : not(e?.code, name, e?.more);
      }
    },
    /** The person took it out, or it is still being read. */
    async drop(id) {
      const d = drafts.get(id);
      if (!d) return;
      drafts.delete(id);
      d.abort.abort();
      if (d.record) await store.remove([id]);
    },
    /** The names of those whose text is not here any more: another tab deleted everything, or the browser made room. */
    async missing(records) {
      const there = await Promise.all(records.map((r) => mine(r.id).catch(() => null)));
      return records.filter((_, i) => !there[i]);
    },
    /** They belong to a conversation now. */
    async sent(records, convId) { this.taken(records); await store.give(records.map((r) => r.id), convId); },
    /** They left the box with a message that is being sent: a sign-out does not take them any more. */
    taken(records) { for (const r of records) drafts.delete(r.id); },
    /** A message was taken back: they are attached and not sent again. */
    async back(records) { for (const r of records) drafts.set(r.id, newDraft(r)); await store.give(records.map((r) => r.id), DRAFT); },
    async signedOut() { const ids = [...drafts.keys()]; for (const d of drafts.values()) d.abort.abort(); drafts.clear(); await store.remove(ids); },
    removeOf: (convId) => store.removeOf(convId),
    /** Every file of every conversation. What is attached here and not sent stays with the message in the box. */
    clear: () => store.clear([...drafts.keys()]),
    /** Kept in another place from now on: the files of these conversations and the attached ones move there. One that is being read is given up. */
    async use(next, convIds) {
      for (const [id, d] of [...drafts]) if (!d.record) { drafts.delete(id); d.abort.abort(); }
      const before = store;
      store = next;
      for (const id of [...await before.idsOf(convIds), ...drafts.keys()]) await before.moveTo(next, id).catch(() => { /* no room: the conversation without it */ });
    },

    // ---- for the model (talk.js)

    /** The turns of an answer, and its looks into the files. build(say, { read }): chat.js turns() */
    answer: (build, messages, off, o) => talk.answer(build, messages, modelOf(off), { priceIn: (off.price_in || 0) / 1e6, priceOut: (off.price_out || 0) / 1e6 }, o),
    /**
     * What is shown of the files before a message goes, never at the box (R-F10, R-F8). details: for the tip of the limit, null: nothing;
     * partly: file id → what this model gets of it, "the first 40 of 600 pages"; unseen: file id → the pages that are pictures, which it does
     * not see, null: all (R-SP7). messages: the new one last; typed: bytes set aside for what is typed in it.
     */
    async words(build, messages, off, { typed = 0 } = {}) {
      const model = () => modelOf(off);
      const { plan: made } = await talk.texts((say) => build(say, { read: null }), model);
      const [line, has] = await Promise.all([talk.line(build, messages, model, (off.price_in || 0) / 1e6, { typed }), made.cut()]);
      const short = made.files.filter((c) => c.as === 'start');
      const all = messages.flatMap((m) => m.files ?? []);
      const same = (id) => { const hash = all.find((f) => f.id === id)?.hash; return hash ? all.filter((f) => f.hash === hash).map((f) => f.id) : [id]; }; // the same text attached twice goes once
      const unseen = new Map(made.files.filter((c) => c.shows === false).flatMap((c) => same(c.file.id).map((id) => [id, all.find((f) => f.id === id)?.scan ? null : numbers(c.file.about.drawn)])));
      return { details: [line?.cut, line?.cost].filter(Boolean).join(' ') || null, unseen, partly: new Map(short.flatMap((c, i) => same(c.file.id).map((id) => [id, has[i].has]))) };
    },
  };
}
