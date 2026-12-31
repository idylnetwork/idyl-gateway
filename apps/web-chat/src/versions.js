// The versions of a conversation, without the DOM (tested in Node). An answer asked for again, or a message changed and sent again, goes on
// from an earlier place. `messages` stays the one line of messages that is shown and sent; every other way the conversation went stands in
// `aside`: [{ after, messages }], after: the id of the message that both ways follow, null: the beginning. Nothing of them is ever sent,
// and nothing is deleted: a click shows the other way again.
import { mergeMessages } from './history.js';

const idBefore = (messages, i) => messages[i - 1]?.id ?? null;
const placeAfter = (messages, id) => (id === null ? 0 : messages.findIndex((m) => m.id === id) + 1 || -1);

/** Everything from place i on stands aside; the conversation ends before it. */
export function setAside(conv, i) {
  const rest = conv.messages.slice(i);
  if (rest.length) conv.aside = [...conv.aside ?? [], { after: idBefore(conv.messages, i), messages: rest }];
  conv.messages = conv.messages.slice(0, i);
}

/** Shows the way that begins with this message; what was shown from there on stands aside. → false: there is none */
export function showWay(conv, id) {
  const way = conv.aside?.find((w) => w.messages[0].id === id);
  const i = way ? placeAfter(conv.messages, way.after) : -1;
  if (i < 0) return false;
  conv.aside = conv.aside.filter((w) => w !== way);
  setAside(conv, i);
  conv.messages = [...conv.messages, ...way.messages];
  if (!conv.aside.length) delete conv.aside;
  return true;
}

/** The versions at this message, in the order they were made: { ids: their first messages, at: the one that is shown }; null: only this one. */
export function versionsAt(conv, m) {
  if (!conv?.aside?.length) return null;
  const i = conv.messages.indexOf(m);
  const after = i < 0 ? undefined : idBefore(conv.messages, i);
  const others = conv.aside.filter((w) => w.after === after).map((w) => w.messages[0]);
  if (!others.length) return null;
  const ids = [m, ...others].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1)).map((x) => x.id);
  return { ids, at: ids.indexOf(m.id) };
}

/** Every message there is, shown or not. */
export const everyMessage = (conv) => [...conv.messages, ...(conv.aside ?? []).flatMap((w) => w.messages)];

/** An answer without anything in it that cost nothing, as far as is known: an error alone. */
export const nothingIn = (m) => Boolean(m.error) && !m.content?.trim() && !m.thinking && !m.pictures?.length && !m.searches?.length && !m.reads?.length && !m.made?.length && !m.read?.length && !(m.charge > 0) && !m.chargedWhole;

/** Taken out for good, whether it is shown or not; what followed it follows the one before. */
function without(ways, ids) {
  const line = (messages, after) => {
    const out = [];
    for (const m of messages) {
      if (!ids.has(m.id)) { out.push(m); after = m.id; continue; }
      for (const w of ways.aside) if (w.after === m.id) w.after = after;
    }
    return out;
  };
  ways.messages = line(ways.messages, null);
  for (const w of ways.aside) w.messages = line(w.messages, w.after);
  ways.aside = ways.aside.filter((w) => w.messages.length);
}

/** Messages taken back, or replaced by a try that came to something: they are gone from the conversation. */
export function takeOut(conv, ids) {
  conv.aside ??= [];
  without(conv, ids);
  if (!conv.aside.length) delete conv.aside;
}

/** Brings the way with this message onto the shown line, and those it hangs on. → false: it is nowhere */
function reach(ways, id) {
  if (ways.messages.some((m) => m.id === id)) return true;
  const way = ways.aside.find((w) => w.messages.some((m) => m.id === id));
  if (!way || (way.after !== null && !reach(ways, way.after))) return false;
  showWay(ways, way.messages[0].id);
  ways.aside ??= [];
  return true;
}

/** Shows the line on which this message stands. → false: it is nowhere */
export function showMessage(conv, id) {
  conv.aside ??= [];
  const there = reach(conv, id);
  if (!conv.aside.length) delete conv.aside;
  return there;
}

/**
 * One conversation, two tabs: → { messages, aside } to keep. The line that this tab shows stays the shown one; the messages on it come together
 * as mergeMessages says. Whatever another tab wrote or shows elsewhere stays, aside.
 * kept: as it is in the browser now; mine: as this tab has it; wrote, dropped: mergeMessages().
 */
export function mergeWays(kept, mine, { wrote, dropped }) {
  const out = { messages: kept.messages, aside: (kept.aside ?? []).map((w) => ({ ...w })) };
  without(out, dropped);
  let last = null; // the last of this tab's line that is there
  for (const m of mine.messages) {
    if (dropped.has(m.id)) continue;
    if (reach(out, m.id)) { last = m.id; continue; }
    if (!wrote.has(m.id)) continue; // taken back in another tab
    // New from here on. Where this tab went another way, what is there after that place stands aside.
    if (mine.aside?.some((w) => w.after === last)) setAside(out, placeAfter(out.messages, last));
    break;
  }
  out.aside ??= [];
  out.messages = mergeMessages(out.messages, mine.messages, { wrote, dropped });
  // Ways this tab set aside that were never kept (a write failed before).
  const there = new Set(everyMessage(out).map((m) => m.id));
  for (const w of mine.aside ?? []) {
    const fresh = w.messages.filter((m) => !there.has(m.id) && wrote.has(m.id) && !dropped.has(m.id));
    if (!fresh.length) continue;
    const after = w.messages.indexOf(fresh[0]) ? w.messages[w.messages.indexOf(fresh[0]) - 1].id : w.after;
    const goesOn = out.aside.find((x) => x.messages.at(-1).id === after);
    if (goesOn) goesOn.messages = [...goesOn.messages, ...fresh];
    else out.aside.push({ after, messages: fresh });
    for (const m of fresh) there.add(m.id);
  }
  // This tab knows best what it wrote, there too.
  const own = new Map(everyMessage(mine).filter((m) => wrote.has(m.id)).map((m) => [m.id, m]));
  for (const w of out.aside) w.messages = w.messages.map((m) => own.get(m.id) ?? m);
  return { messages: out.messages, aside: out.aside.length ? out.aside : undefined };
}
