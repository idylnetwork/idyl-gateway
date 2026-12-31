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
export const pictureModel = (images) => ({ id: images?.offering ?? 'pictures', kind: 'picture', model: PICTURE_NAME, available: Boolean(images?.available), unavailable_reason: images?.unavailable_reason ?? 'temporary' });
/** "Square", "Wide", "Tall" */
export const shapeOf = (size) => { const [w, h] = size.split('x').map(Number); return w === h ? 'Square' : w > h ? 'Wide' : 'Tall'; };

/** One sentence for a model without the tool, so that it says so instead of pretending. Part of every such request: short. */
export const SYSTEM_TEXT = Object.freeze({
  elsewhere: 'If the user asks you to create a picture, only tell them, in English if they wrote in English and else in their language, that you are sorry, that you have no tool for pictures and that a Standard model from the model list can help. Otherwise do not mention this.',
  another: 'If the user asks you to create a picture, only tell them, in English if they wrote in English and else in their language, that you are sorry, that you have no tool for pictures and that another Standard model from the model list can help. Otherwise do not mention this.',
  not_now: 'If the user asks you to create a picture, only tell them, in English if they wrote in English and else in their language, that you are sorry, that pictures can’t be created right now and that they can try again later. Otherwise do not mention this.',
  turned_off: 'If the user asks you to create a picture, only tell them, in English if they wrote in English and else in their language, that you are sorry, that pictures are turned off in their settings and that they can turn them on there. Otherwise do not mention this.',
});

/** The tool as the model gets it. */
export const pictureTool = (images) => ({
  type: 'function',
  function: {
    name: TOOL_NAME,
    description: `Creates a picture and shows it to the user inside your answer. Only when the user asks for one: each costs them money; at most ${images.per_answer} per answer. For several, make all the calls at once: they are created at the same time. You cannot see the pictures you create: for a change, describe the whole new picture.`,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'In English, one to four sentences: subject, setting, style, light. Words to write in the picture in quotes.' },
        size: { type: 'string', enum: [...images.sizes] },
      },
      required: ['prompt'],
    },
  },
});

/** A call's arguments → { prompt, size }, or null: not usable. */
export function pictureArgs(text, images) {
  let a;
  try { a = JSON.parse(text); } catch { return null; }
  const prompt = typeof a?.prompt === 'string' ? a.prompt.trim().slice(0, PROMPT_MAX) : '';
  return prompt ? { prompt, size: images.sizes.includes(a.size) ? a.size : images.sizes[0] } : null;
}

/** What the model is told about its call. Short: it is part of the rest of the conversation. */
export const TOOL_RESULT = Object.freeze({
  done: 'Done. The user sees the picture here. Now finish with one short, friendly sentence in the language the user wrote in; no link.',
  limit: 'Not created: the limit of pictures for one answer is reached. Tell the user briefly; they can ask for more in the next message.',
  bad_call: 'Not created: the call needs a "prompt" text.',
  no_tool: 'There is no such tool.',
  no_funds: 'Not created: the user’s balance is too low for a picture. Tell the user briefly.',
  no_trial: 'Not created: the rest of the user’s free trial does not cover a picture. Tell the user briefly; a top-up makes it possible.',
  agent_cap: 'Not created: this conversation’s spending cap is reached. Tell the user briefly.',
  no_route: 'Not created: pictures are not available right now. Tell the user briefly.',
  failed: 'Not created, and nothing was charged. Do not try again by yourself. Tell the user briefly.',
  lost: 'The picture did not arrive. Do not try again by yourself. Tell the user briefly.',
});
/** trial: paid by the free trial, not by a balance. */
export const resultFor = (code, trial = null) => (trial && code === 'no_funds' ? TOOL_RESULT.no_trial : null) ?? TOOL_RESULT[{ provider_check_failed: 'no_route', draining: 'no_route', anchor_unavailable: 'no_route' }[code] ?? code] ?? TOOL_RESULT.failed;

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
  const parts = [...(m.searches ?? []).map((search) => ({ search, picture: null })), ...(m.reads ?? []).map((read) => ({ read, picture: null, search: null })), ...(m.made ?? []).map((made) => ({ made, picture: null, search: null })), ...(m.pictures ?? []).map((picture) => ({ picture, search: null }))];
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
 * stepOf(piece): a search, a page or a file of it as { id, name, args, said, last }; without it they are left out.
 */
export function earlierAnswer(m, { draws = true, stepOf = null } = {}) {
  const out = [];
  let tail = '';
  let last = null;
  for (const piece of pieces({ ...m, pictures: draws ? madeIn(m) : [], ...(stepOf ? {} : { searches: [], reads: [], made: [] }) })) {
    const { text, picture } = piece;
    const step = picture ? { id: picture.id, name: TOOL_NAME, args: { prompt: picture.prompt, size: picture.size }, said: TOOL_RESULT.done, last: 'Here is the picture.' } : stepOf?.(piece) ?? null;
    if (step) out.push(...stepMessages(text, [{ id: callId(step), name: step.name, arguments: JSON.stringify(step.args) }], [step.said]));
    else tail = text;
    last = step?.last ?? last;
  }
  out.push({ role: 'assistant', content: tail.trimStart() || last });
  return out;
}
/** For a model without the tool: said apart from its own answers. Written into them, a model imitates it instead of making a picture (tried). */
export const earlierPictures = (messages) => {
  const all = messages.flatMap(madeIn).slice(-8);
  return all.length ? `Pictures the user was shown earlier in this conversation: ${all.map((p, i) => `${i + 1}. ${p.prompt.slice(0, 300)}`).join(' ')}` : '';
};
export const madeIn = (m) => (m.pictures ?? []).filter((p) => p.state === 'done');

const NAME_OF = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
export const fileName = (p) => `idyl-picture-${new Date(p.madeAt).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${NAME_OF[p.type] ?? 'img'}`;
