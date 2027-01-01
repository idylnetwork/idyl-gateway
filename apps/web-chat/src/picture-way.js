// Which way a picture is drawn (R-PQ), without the DOM: "best" (a service that is not private, best quality) or "private". When the person is asked,
// what is remembered of the answer, which entry of the catalog's `images_open` draws, and the names of a conversation's pictures. No imports, so that
// Desktop can take this file as it is; the window is picture-choice.js, what is sent is chat.js.
//
// Three kinds of pictures (R-PQ2, R-PQ3), each more the person's than the one before:
//   'plain'  nothing in it points to a person
//   'words'  no picture goes along, but the words come from the person's papers or describe a real person (said by the model with its call; only a clear "no" is
//            one, R-PQ7), or the message carries a file or a picture, or the answer has opened one (R-PQ7a), or a model called without saying what they are about.
//            Words that the person types for the picture model: typedKind()
//   'own'    a picture of the person goes along, or one that was made from such a picture or such words (known by code)
// Remembered of a person, in this browser: { plain?, words?, own?: what is settled; said: { plain?, words?, own? }: their last answer for each kind; last: their last
// answer at all; mine: their last one about 'words' or 'own'; at: when they last chose in Settings }. Of a conversation (conv.drawn): { plain?, words?, own?, at }.
//
// An answer holds for its conversation (R-PQ5): "best quality" for the kinds before it too and never for one after it, "private" for the kinds after it too. What is
// chosen in Settings later counts more than it. What an answer settles for every conversation (R-PQ2, R-PQ5, R-PQ5b), never against what is settled already:
//
//   the answer                     comes after                                     settles
//   "best quality", 'plain'        nothing                                         'plain'
//   either, any kind               the same answer the last time for this kind     this kind
//   "best quality", 'words', 'own' "best quality" the last time for one of them    both
//   "private", any kind            "private" the last time at all                  every kind whose last answer was not "best quality"
const KINDS = ['plain', 'words', 'own'];
const upTo = (kind) => KINDS.slice(0, KINDS.indexOf(kind) + 1);
const from = (kind) => KINDS.slice(KINDS.indexOf(kind));
/** What was said in this conversation, where nothing was chosen in Settings since. */
const hereOf = (chat, person) => (chat && chat.at >= (person?.at ?? 0) ? chat : {});

/** kind: 'plain' | 'words' | 'own' → 'best' | 'private' | null: the person is to be asked. */
export function wayOf(kind, chat, person) {
  const here = hereOf(chat, person);
  if (here[kind]) return here[kind];
  const covered = from(kind).some((k) => here[k] === 'best') ? 'best' : upTo(kind).some((k) => here[k] === 'private') ? 'private' : null;
  const settled = person?.[kind] ?? (kind === 'plain' && person?.said?.plain === 'best' ? 'best' : null);
  if (covered && settled) return covered === settled ? settled : 'private';
  return covered ?? settled ?? (from(kind).some((k) => here[k] === 'private') ? 'private' : null); // they said it here of something that is more theirs
}

/** What the words count as that a person types for the picture model (not a chat model, which says what they are about): plain, or 'words' beside a file or a picture
 *  (file); after a "private" in this conversation for anything of theirs they count as that. */
export function typedKind(chat, person, file) {
  const here = hereOf(chat, person);
  return ['own', 'words'].find((k) => here[k] === 'private') ?? (file ? 'words' : 'plain');
}

/** The person answered. → { chat, person } as they are kept from now on. */
export function answered(kind, way, chat, person, at) {
  const was = person ?? {};
  const before = was.said ?? {};
  const mine = kind !== 'plain';
  const said = { ...before, [kind]: way };
  if (mine && way === 'best') said.plain ??= 'best'; // the yes to more is one to less
  const over = was[kind] !== undefined && was[kind] !== way; // asked although it was settled, and answered otherwise
  const settled = Object.fromEntries(KINDS.filter((k) => was[k] && !over).map((k) => [k, was[k]]));
  const settle = (kinds) => { for (const k of kinds) settled[k] ??= way; };
  if (before[kind] === way) settle([kind]);
  if (way === 'best' && mine && was.mine === 'best') settle(['words', 'own']);
  if (way === 'private' && was.last === 'private') settle(KINDS.filter((k) => said[k] !== 'best'));
  return { chat: { ...hereOf(chat, was), [kind]: way, at }, person: { ...settled, said, last: way, ...(mine ? { mine: way } : was.mine ? { mine: was.mine } : {}), ...(was.at ? { at: was.at } : {}) } };
}

/** Whether "best quality", said now of this file or photo, would hold for all of them in every conversation. */
export const bestForMine = (kind, chat, person) => { if (kind === 'plain') return false; const then = answered(kind, 'best', chat, person, 0).person; return then.words === 'best' && then.own === 'best'; };

/** The four choices in Settings. 'ask': with the next picture, then as R-PQ3 says. 'mixed': best quality, and private for one's own. */
export const SETTINGS = Object.freeze(['ask', 'best', 'mixed', 'private']);
export function settingOf(person) {
  const { plain = person?.said?.plain === 'best' ? 'best' : null, words, own } = person ?? {};
  if (own === 'best') return 'best'; // whatever is settled for the others: their own photo goes out unasked
  if (plain === own && words === own) return own ?? 'ask';
  return plain === 'best' && own === 'private' ? 'mixed' : 'ask'; // what came of the answers and is none of the four stands as "Ask"
}
/** Chosen in Settings: everything before it is over. */
export function setTo(setting, at) {
  if (setting === 'ask') return { at };
  const plain = setting === 'private' ? 'private' : 'best';
  const own = setting === 'best' ? 'best' : 'private';
  return { plain, words: own, own, said: { plain }, at };
}
/** What two tabs know of one conversation (conv.drawn): the later answer counts. */
export const laterOf = (a, b) => ((a?.at ?? -1) > (b?.at ?? -1) ? a : b);

/**
 * The entry of `images_open` that draws (R-PQ10a, R-PQ2b): the first that is there, changes so many pictures, is in the free allowance when that pays,
 * and needs no more than is free. → { off } or { why }: 'funds': only the money is missing; 'down': there is none.
 */
export function bestOf(open, { free = Infinity, trial = false, changes = 0 } = {}) {
  const able = (open ?? []).filter((x) => x.available && (!trial || x.trial === true) && (!changes || x.edits?.max >= changes));
  const off = able.find((x) => trial || x.needs <= free);
  return off ? { off } : { why: able.length ? 'funds' : 'down' };
}

/** The same shape among the sizes of the way that draws. */
export function sizeIn(sizes, size) {
  if (sizes.includes(size)) return size;
  const ratio = (s) => { const [w, h] = s.split('x').map(Number); return Math.log(w / h); };
  return [...sizes].sort((a, b) => Math.abs(ratio(a) - ratio(size)) - Math.abs(ratio(b) - ratio(size)))[0];
}

/**
 * The pictures of a conversation in their order, each with the name that the model calls it by: those the person sent and those that were drawn, one count for both.
 * own: it is the person's, or was made from theirs or from words about somebody; one of which that is not known counts as such.
 */
export function namedPictures(messages) {
  const all = messages.flatMap((m) => (m.role === 'user' ? (m.shown ?? []).map((p) => ({ id: p.id, w: p.w, h: p.h, own: true, sent: true })) : (m.pictures ?? []).filter((p) => p.state === 'done').map((p) => ({ id: p.id, w: p.width, h: p.height, own: p.own !== false, sent: false }))));
  return all.map((p, i) => ({ ...p, name: `picture ${i + 1}` }));
}
export const namesOf = (messages) => new Map(namedPictures(messages).map((p) => [p.id, p.name]));
