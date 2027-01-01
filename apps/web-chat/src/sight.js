// Pictures a person sends to a model that sees (`sight`; pictures.js is about the ones a model makes), without the DOM: which of a
// conversation's pictures go along with a message, how they stand in it, and what they cost.
//   A user's message holds `shown: [{ id, type, w, h, name }]`; the bytes lie beside the conversation (picture-store.js). A picture goes
//   along with every following message (R-V10). In place of one that does not go stands GONE_LINE: its bytes are not here any more,
//   the oldest were taken out before a limit is passed, or the model does not see (R-V11). A file's name never leaves this browser.
import { SIGHT, readPicture, sightTokens } from '../../../packages/idyl-protocol/src/sight.js';
import { filesBytes } from '../../../packages/idyl-files/src/bytes.js';

/** A message with only a picture has this text (R-V9): stored and sent, not shown. An older page can go on with it. */
export const SEE_TEXT = 'See the picture.';
/** R-V10. For the model; the person reads T.PICTURE_NOT_SENT. */
export const GONE_LINE = '[A picture was here. It is no longer sent.]';
/** The limits of one request, where the catalog has none to say (no model sees now). */
export const LIMITS = Object.freeze({ max_side: SIGHT.MAX_SIDE, max_pictures: SIGHT.MAX_PICTURES, max_bytes: SIGHT.MAX_BYTES });

/** One request, sealed, may be this long at most (idyl-protocol LIMITS.MAX_REQUEST_BYTES). */
export const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
/** Of it, kept free: for the sign-in, the tools and the steps of an answer; and here for what a model made before as well. */
const BESIDE = 64 * 1024;
const BESIDE_ALL = 256 * 1024;
const bytesIn = (v) => new TextEncoder().encode(JSON.stringify(v)).length;
/** Whether these messages, as they are sent, go into one request. */
export const fits = (messages) => bytesIn(messages) <= MAX_REQUEST_BYTES - BESIDE;
/** Bytes left for pictures beside so many of text. */
export const roomBeside = (text) => MAX_REQUEST_BYTES - BESIDE_ALL - text;
const texts = new WeakMap(); // a message → [its text, how long that is in a request]: asked for at every change of the page
function textBytes(m) {
  if (!m.content) return 0;
  if (texts.get(m)?.[0] !== m.content) texts.set(m, [m.content, bytesIn(m.content) + 64]);
  return texts.get(m)[1];
}

/** Whether this model takes pictures now, as the catalog says; one that is not private too (R-O6, 2026-12-28). */
export const seesNow = (o) => Boolean(o?.sees);
export const shownIn = (messages) => messages.flatMap((m) => m.shown ?? []);
export const onlyPicture = (m) => Boolean(m.shown?.length) && m.content === SEE_TEXT;

/** What is kept of a picture, to be sent: { type, width, height, size, src }; null: gone, or no gateway would take it. */
export function kept(type, bytes) {
  const is = bytes?.length ? readPicture(bytes) : null;
  if (!is || Math.max(is.width, is.height) > SIGHT.MAX_SIDE || Math.max(is.width, is.height) > SIGHT.MAX_RATIO * Math.min(is.width, is.height)) return null;
  return { ...is, size: bytes.length, src: `data:${is.type};base64,${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')}` };
}

/**
 * The ids of the pictures that go along with the last message. Followed message by message, so that the answer depends on the conversation
 * alone: before a limit would be passed the oldest go at once, until half of it is left, and stay out. So what the provider still
 * remembers of the conversation stays right for the next messages, and does not change with each. Never one of the message itself.
 * The limits: those of the catalog, and the room that the text leaves in one request.
 * have: Map id → kept(); one that is not in it has no bytes any more.
 */
export function going(messages, have, { max_side, max_pictures, max_bytes } = LIMITS) {
  let on = [];
  let room = roomBeside(0);
  const files = { used: 0, seen: new Set() };
  if (!shownIn(messages).length) return new Set();
  for (const m of messages) {
    room -= textBytes(m) + filesBytes(m.files, files);
    const mine = m.refused ? [] : (m.shown ?? []).map((p) => p.id).filter((id) => have.get(id) && Math.max(have.get(id).width, have.get(id).height) <= max_side);
    on.push(...mine);
    const sum = (of) => on.reduce((n, id) => n + of(have.get(id).size), 0);
    const over = (part) => on.length > max_pictures / part || sum((size) => size) > max_bytes / part || sum((size) => 4 * Math.ceil(size / 3) + 100) > room / part;
    if (over(1)) while (on.length > mine.length && over(2)) on = on.slice(1);
  }
  return new Set(on);
}

/** In place of a picture that the model does not get, where it can still be named to be changed (R-PQ12). */
const unseen = (name) => `[${name}, sent by the user. You cannot see it.]`;
/** A message's content for the model: its pictures, each in its place, then the text. Without a picture that goes: plain text. names: picture id → its name, for a model that can have pictures changed. */
export function contentOf(m, have, on, names = null) {
  if (!m.shown?.length) return m.content;
  const parts = [];
  const say = (text) => { if (parts.at(-1)?.type === 'text') parts.at(-1).text += `\n${text}`; else parts.push({ type: 'text', text }); };
  for (const p of m.shown) {
    const name = names?.get(p.id);
    if (!on.has(p.id)) { say(name ? unseen(name) : GONE_LINE); continue; }
    if (name) say(`[${name}]`);
    parts.push({ type: 'image_url', image_url: { url: have.get(p.id).src } });
  }
  say(m.content);
  return parts.length === 1 ? parts[0].text : parts;
}

/** The most input tokens these pictures ({ width, height }) count on this model (R-V5, R-V18). */
export const pictureTokens = (off, pictures) => (seesNow(off) ? pictures.reduce((n, p) => n + sightTokens(off.sees, p.width, p.height), 0) : 0);
/** The most that so many tokens of pictures can cost each time a model reads them, in micro-USD: with the 10% that the gateway may charge
 *  above this count (its ledger's INPUT_MARGIN_PERMILLE), and before anything of it is remembered at the lower price. */
export const mostFor = (off, tokens) => Math.ceil((Math.ceil((tokens * 1100) / 1000) * (off.price_in || 0)) / 1e6);
