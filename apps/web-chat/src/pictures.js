// Pictures in an answer, without the DOM (tested in Node): when a model gets the tool, what it is told, and how a picture is kept
// with a conversation. The model writes the prompt and calls create_image; chat.js asks the gateway for the picture and tells the
// model in one line what came of it. Nothing here reads what a person wrote. The places of pictures, searches and pages in the text too.
// Desktop's window has a copy of this file alone (its scripts/prebuild.mjs): no imports. What the web chat adds is in steps.js.

export const TOOL_NAME = 'create_image';
export const PROMPT_MAX = 4000; // idyl-protocol PICTURE.PROMPT_MAX

/**
 * What a model may do about pictures now, from the catalog's `images` (absent while they are switched off):
 *   null         nothing is said: switched off for everybody
 *   'turned_off' this person turned them off in this browser
 *   'tool'       it gets the tool
 *   'elsewhere'  this model does not get it, a Standard one does
 *   'another'    the same, for a Standard or fast model left out by the catalog (no_tool)
 *   'not_now'    pictures are switched on and not available at the moment
 */
export function pictureMode(images, offering, wanted = true) {
  if (!images || !offering) return null;
  if (!wanted) return 'turned_off';
  if (!images.available) return 'not_now';
  if (images.no_tool?.includes(offering.id)) return 'another';
  return images.tiers.includes(offering.tier) && (offering.tools_mode ?? (offering.tools ? 'native' : 'none')) === 'native' ? 'tool' : 'elsewhere';
}

/**
 * The picture model as an entry of the model list, to be picked like a chat model: what a person types is the prompt, the answer is
 * one picture, and no chat model takes part. Always listed; grey while the catalog has no pictures or says they are not available.
 */
export const PICTURE_NAME = 'FLUX.2 klein';
export const pictureModel = (images, name = PICTURE_NAME) => ({ id: images?.offering ?? 'pictures', kind: 'picture', model: name, available: Boolean(images?.available), unavailable_reason: images?.unavailable_reason ?? 'temporary' });
/** "Square", "Wide", "Tall" */
export const shapeOf = (size) => { const [w, h] = size.split('x').map(Number); return w === h ? 'Square' : w > h ? 'Wide' : 'Tall'; };

/** One sentence for a model without the tool, so that it says so instead of pretending. Part of every such request: short. */
export const SYSTEM_TEXT = Object.freeze({
  elsewhere: 'If the user asks you to create a picture, only tell them, in English if they wrote in English and else in their language, that you are sorry, that you have no tool for pictures and that a Standard model from the model list can help. Otherwise do not mention this.',
  another: 'If the user asks you to create a picture, only tell them, in English if they wrote in English and else in their language, that you are sorry, that you have no tool for pictures and that another Standard model from the model list can help. Otherwise do not mention this.',
  not_now: 'If the user asks you to create a picture, only tell them, in English if they wrote in English and else in their language, that you are sorry, that pictures can’t be created right now and that they can try again later. Otherwise do not mention this.',
  turned_off: 'If the user asks you to create a picture, only tell them, in English if they wrote in English and else in their language, that you are sorry, that pictures are turned off in their settings and that they can turn them on there. Otherwise do not mention this.',
});

const NEW_ONLY = 'You cannot see the pictures you create: for a change, describe the whole new picture.';
const CHANGES = 'You cannot see the pictures you create. To change a picture of this conversation, or to use it for a new one, name it in "pictures" and say in the prompt what changes and what stays.';
/**
 * The tool as the model gets it. per_answer: how many one plain answer may have, only when the user asks. Left out for a task of Desktop: it makes what
 * the task needs, and nothing but the money limits them (R-X9, 2026-12-31). folder: that task has one, and each picture is a file there too (R-X9a).
 * changes: pictures of the conversation can be changed (R-PQ12); asks: there are two ways to draw, and the model says whether the words are about somebody (R-PQ7).
 */
export const pictureTool = (images, { changes = false, asks = false } = {}) => ({
  type: 'function',
  function: {
    name: TOOL_NAME,
    description: `Creates a picture and shows it to the user inside your answer. ${images.per_answer ? `Only when the user asks for one: each costs them money; at most ${images.per_answer} per answer.` : 'Make every picture that the task needs, without asking first; each costs the user money.'} For several, make all the calls at once: they are created at the same time.${images.folder ? ' Each is also saved as a file in the folder, and the result says its name: use that file where the task needs a picture, for example on a page.' : ''} ${changes ? CHANGES : NEW_ONLY}`,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'In English, one to four sentences: subject, setting, style, light. Words to write in the picture in quotes.' },
        size: { type: 'string', enum: [...images.sizes], ...(changes ? { description: 'Leave out to keep the shape of a picture that is changed.' } : {}) },
        ...(changes ? { pictures: { type: 'array', items: { type: 'string' }, description: 'Only to change or use pictures of this conversation: their names as they stand in the messages, such as "picture 2".' } } : {}),
        ...(asks ? { personal: { type: 'string', enum: ['yes', 'no'], description: '"yes" if anything in this picture was read in a file or a picture here, or is something the user told about themselves or somebody they know, even when no person and no name is in it: a room or an object that a document describes is "yes". Also "yes" if it shows a real person. "no" only if you made all of it up or the user asked for something general, such as a cat or an invented person. If unsure, "yes".' } } : {}),
      },
      required: asks ? ['prompt', 'personal'] : ['prompt'],
    },
  },
});

const plain = (v) => String(v).trim().toLowerCase();
/**
 * A call's arguments → { prompt, size }, or null: not usable. named: the pictures of the conversation (picture-way.js namedPictures), where they can be changed: then also
 * from: those it names, unknown: a name there is none of. personal: false only after a clear "no" (R-PQ7).
 */
export function pictureArgs(text, images, named = null) {
  let a;
  try { a = JSON.parse(text); } catch { return null; }
  const prompt = typeof a?.prompt === 'string' ? a.prompt.trim().slice(0, PROMPT_MAX) : '';
  if (!prompt) return null;
  const size = images.sizes.includes(a.size) ? a.size : null;
  if (!named) return { prompt, size: size ?? images.sizes[0] };
  const asked = [...new Set((Array.isArray(a.pictures) ? a.pictures : a.pictures ? [a.pictures] : []).map((v) => plain(v).replace(/^[["']+|[\]"']+$/g, '').replace(/^(?:picture)?[\s_#]*(?=\d+$)/, 'picture ')))];
  const from = asked.map((name) => named.find((p) => p.name === name));
  const unknown = asked.find((_, i) => !from[i]);
  const like = from[0] && [...images.sizes].sort((x, y) => far(x, from[0]) - far(y, from[0]))[0];
  return { prompt, size: size ?? like ?? images.sizes[0], from: from.filter(Boolean), ...(unknown === undefined ? {} : { unknown }), personal: !['no', 'false'].includes(plain(a.personal)) };
}
const far = (size, { w, h }) => { const [x, y] = size.split('x').map(Number); return Math.abs(Math.log((x * h) / (y * w))); };

const WORDS = (paid) => `Not created: words came back instead of a picture, mostly because the prompt was not the description of one. ${paid ? 'This try was not free. ' : ''}You may call the tool once more, and only with a prompt that says what the picture shows. If you do not know that, ask the user.`;
/** What the model is told about its call. Short: it is part of the rest of the conversation. */
export const TOOL_RESULT = Object.freeze({
  done: 'Done. The user sees the picture here. Now finish with one short, friendly sentence in the language the user wrote in; no link.',
  limit: 'Not created: the limit of pictures for one answer is reached. Tell the user briefly; they can ask for more in the next message.',
  bad_call: 'Not created: the call needs a "prompt" text.',
  no_tool: 'There is no such tool.',
  no_funds: 'Not created: the user’s balance is too low for a picture. Tell the user briefly.',
  no_trial: 'Not created: the rest of the user’s free trial does not cover a picture. Tell the user briefly; a top-up makes it possible.',
  trial_over: 'Not created: the user’s free trial has ended. Tell the user briefly: they can top up to go on.',
  agent_cap: 'Not created: this conversation’s spending cap is reached. Tell the user briefly.',
  no_route: 'Not created: pictures are not available right now. Tell the user briefly.',
  failed: 'Not created, and the picture was not charged. Do not try again by yourself. Tell the user briefly.',
  lost: 'The picture did not arrive. Do not try again by yourself. Tell the user briefly.',
  no_picture: WORDS(true), // it is paid (R-PQ10b)
  no_picture_trial: WORDS(false),
  no_picture_again: 'Not created: again no picture came back, so there are no more pictures in this answer. Tell the user briefly to say what the picture should show.',
  not_chosen: 'Not created, and the picture was not charged: the user closed the question how it should be drawn. Do not try again by yourself. Tell the user briefly that they can ask again.',
  gone: 'Not created: the picture it should be made from is not kept in this browser any more. Tell the user briefly; they can attach it again.',
  one_only: 'Not created: only one picture at a time can be changed privately, as the user chose. Tell the user briefly, or do it with one picture if that is enough.',
  no_change: 'Not created: pictures cannot be changed right now. Tell the user briefly.',
  too_large: 'Not created: the pictures are too large together. Tell the user briefly; fewer pictures may work.',
});
/** The same for a picture in a task: it goes on. */
export const TASK_DONE = 'Done. The user sees the picture here. Go on with the task; no link to the picture.';
/** The picture is there; name: what it is called when it is to be changed. */
export const doneText = (name) => (name ? `${TOOL_RESULT.done} Its name for later changes: "${name}".` : TOOL_RESULT.done);
export const noSuchPicture = (name, named) => `Not created: this conversation has no "${name.slice(0, 40)}". ${named.length ? `Its pictures: ${named.map((p) => p.name).join(', ')}.` : 'It has no pictures yet: leave "pictures" out.'}`;
/** trial: paid by the free trial, not by a balance; over: nothing of it is left. */
export const resultFor = (code, trial = null, over = false) => (!trial ? null : code === 'no_funds' ? (over ? TOOL_RESULT.trial_over : TOOL_RESULT.no_trial) : code === 'no_picture' ? TOOL_RESULT.no_picture_trial : null) ?? TOOL_RESULT[{ provider_check_failed: 'no_route', draining: 'no_route', anchor_unavailable: 'no_route' }[code] ?? code] ?? TOOL_RESULT.failed;

/** Adds streamed pieces of tool calls (OpenAI deltas) to `calls`. */
export function addToolCalls(calls, deltas) {
  for (const d of Array.isArray(deltas) ? deltas : []) {
    const i = Number.isSafeInteger(d?.index) ? d.index : d?.id || !calls.length ? calls.length : calls.length - 1;
    if (i < 0 || i > 31) continue;
    const c = (calls[i] ??= { id: '', name: '', arguments: '' });
    if (typeof d.id === 'string' && d.id) c.id = d.id;
    if (typeof d.function?.name === 'string') c.name += d.function.name;
    if (typeof d.function?.arguments === 'string') c.arguments += d.function.arguments;
  }
}

const ID = /^[A-Za-z0-9_.:-]{1,64}$/;
/** The calls of one step as the next request repeats them: each with an id of its own. */
export const cleanCalls = (calls, newId) => {
  const seen = new Set();
  return calls.filter(Boolean).map((c) => {
    const id = ID.test(c.id) && !seen.has(c.id) ? c.id : `call_${newId().replace(/[^A-Za-z0-9]/g, '')}`.slice(0, 64);
    seen.add(id);
    return { id, name: c.name, arguments: c.arguments };
  });
};
const callOf = (c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } });
/** One step of an answer as messages: what the model wrote, its calls, and what came of each. */
export const stepMessages = (content, calls, results) => [
  { role: 'assistant', content, tool_calls: calls.map(callOf) },
  ...calls.map((c, i) => ({ role: 'tool', tool_call_id: c.id, content: results[i] })),
];

/** The answer's text in pieces, each with the picture, the search, the page or the file after it (the last one has none). */
export function pieces(m) {
  const out = [];
  let from = 0;
  const parts = [...(m.searches ?? []).map((search) => ({ search, picture: null })), ...(m.reads ?? []).map((read) => ({ read, picture: null, search: null })), ...(m.made ?? []).map((made) => ({ made, picture: null, search: null })), ...(m.pictures ?? []).filter((p) => !p.anew || p.charge > 0).map((picture) => ({ picture, search: null }))];
  const of = (p) => p.picture ?? p.search ?? p.read ?? p.made;
  if (m.searches?.length || m.reads?.length || m.made?.length) parts.sort((a, b) => of(a).at - of(b).at || of(a).startedAt - of(b).startedAt); // pictures alone stand in their order already
  for (const p of parts) {
    const { at } = of(p);
    out.push({ text: m.content.slice(from, at), ...p });
    from = at;
  }
  out.push({ text: m.content.slice(from), picture: null, search: null });
  return out;
}
export const tailOf = (m) => m.content.slice(Math.max(m.pictures?.at(-1)?.at ?? 0, m.searches?.at(-1)?.at ?? 0, m.reads?.at(-1)?.at ?? 0, m.made?.at(-1)?.at ?? 0));
const callId = ({ id }) => `call_${id.replace(/[^A-Za-z0-9]/g, '')}`.slice(0, 64);
/**
 * An earlier answer for a model that has the tool: with the calls it made, so that it goes on using the tool. draws: it has the one for pictures.
 * stepOf(piece): a search, a page or a file of it as { id, name, args, said, last }; without it they are left out. names: picture id → its name, where pictures can be
 * changed; asks: as for pictureTool().
 */
export function earlierAnswer(m, { draws = true, stepOf = null, names = null, asks = false } = {}) {
  const out = [];
  let tail = '';
  let last = null;
  for (const piece of pieces({ ...m, pictures: draws ? madeIn(m) : [], ...(stepOf ? {} : { searches: [], reads: [], made: [] }) })) {
    const { text, picture } = piece;
    const step = picture ? { id: picture.id, name: TOOL_NAME, args: { prompt: picture.prompt, size: picture.size, ...(names && picture.from?.length ? { pictures: picture.from.map((id) => names.get(id)).filter(Boolean) } : {}), ...(asks ? { personal: picture.personal ? 'yes' : 'no' } : {}) }, said: doneText(names?.get(picture.id)), last: 'Here is the picture.' } : stepOf?.(piece) ?? null;
    if (step) out.push(...stepMessages(text, [{ id: callId(step), name: step.name, arguments: JSON.stringify(step.args) }], [step.said]));
    else tail = text;
    last = step?.last ?? last;
  }
  out.push({ role: 'assistant', content: tail.trimStart() || last });
  return out;
}
/** For a model without the tool: said apart from its own answers. Written into them, a model imitates it instead of making a picture (tried). file: only a task of Desktop has it (R-X9a, 2026-12-31). */
export const earlierPictures = (messages) => {
  const all = messages.flatMap(madeIn).slice(-8);
  return all.length ? `Pictures the user was shown earlier in this conversation: ${all.map((p, i) => `${i + 1}. ${p.prompt.slice(0, 300)}${p.file ? ` (file: ${p.file})` : ''}`).join(' ')}` : '';
};
export const madeIn = (m) => (m.pictures ?? []).filter((p) => p.state === 'done');

const NAME_OF = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
export const fileName = (p) => `idyl-picture-${new Date(p.madeAt).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${NAME_OF[p.type] ?? 'img'}`;
