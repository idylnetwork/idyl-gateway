// ST1/ST2, S20. One direct picture has its own price ceiling and no chat history,
// agent, attachment or task. Both shells use the existing op image and the
// gateway client's checked frames.
import {money} from './member.js';
import {NOT_SENT,REFUSED} from './orders.js';

/** No picture, and the app knows it. charge: what it cost all the same. */
export class PictureDeclined extends Error {
  constructor(message,charge=0){super(message);this.charge=charge;}
}
const changed = () => new Error('The account or image offer changed. Reopen Studio to check the new details.');
const lost = () => new Error('The picture was interrupted. Check account activity before ordering again.');

function usable({ owner, images }) {
  return typeof owner === 'string' && owner && images?.available === true &&
    typeof images.offering === 'string' && images.offering && Array.isArray(images.sizes) && images.sizes.length &&
    Number.isSafeInteger(images.price_image) && images.price_image > 0;
}

// Also checked by Desktop main against its own account and signed catalog.
export function checkStudioOrder(current, owner, payload) {
  // S20: a model outside, with the yes of Studio's window. The gateway holds its name, size and price against its own list.
  if (payload?.open_yes === true) {
    if (!current.owner || owner !== current.owner) throw changed();
    return;
  }
  if (!usable(current) || owner !== current.owner || payload?.offering !== current.images.offering ||
      payload.max_price !== current.images.price_image || !current.images.sizes.includes(payload.size)) throw changed();
  if (Object.keys(payload).some(k => !['offering', 'size', 'prompt', 'max_price'].includes(k)) ||
      typeof payload.prompt !== 'string' || !payload.prompt.trim() || payload.prompt.length > 4000) {
    throw new Error('Supply a description of up to 4,000 characters.');
  }
}

async function draw(current, send, owner, payload, signal) {
  signal?.throwIfAborted();
  try { checkStudioOrder(current(), owner, payload); }
  catch (error) { throw new PictureDeclined(error.message); }
  const reply = await send({ owner, payload, signal });
  signal?.throwIfAborted();
  if (current().owner !== owner) throw changed();
  if (reply.declined) throw new PictureDeclined(reply.declined, reply.charge);
  return {
    blob: new Blob([reply.bytes], { type: reply.type }),
    verified: reply.verified === true,
    receiptId: reply.receiptId, charge: reply.charge,
  };
}

/** S20: one picture of a model outside. Never another model and never the private one in its place. */
export const outsidePicture = (current, send) => ({ model, prompt, size, price, signal }) =>
  draw(current, send, current().owner, { offering: model, prompt, size, open_yes: true, max_price: price }, signal);

export function studioPicture(current, send) {
  const snapshot = current();
  if (!usable(snapshot)) return null;
  const { owner, images: { offering, price_image: price, sizes } } = snapshot;
  let pending = false;
  return {
    model: 'FLUX.2 klein', price, sizes: [...sizes],
    get pending() { return pending; },
    async generate({ prompt, size, signal }) {
      if (pending) throw new PictureDeclined('Wait for the current picture to finish.');
      pending = true;
      try { return await draw(current, send, owner, { offering, prompt, size, max_price: price }, signal); }
      finally { pending = false; }
    },
  };
}

const refusals = {
  auth_failed: 'Sign in to IDYL again.',
  no_route: 'Private pictures are unavailable right now.',
  price_changed: 'The picture price changed. Reopen Studio for a new quote.',
  insufficient_balance: 'There is not enough credit for a picture.',
  provider_refused: 'The provider declined this picture.',
  provider_check_failed: 'The provider check failed.',
};
// Of a model outside (S20).
const outside = {
  ...REFUSED, content_refused: 'The provider declined this picture.', provider_refused: 'The provider could not make this picture.', total_timeout: 'This picture took too long.',
  anchor_unavailable: 'IDYL cannot take orders right now.', provider_unavailable: REFUSED.no_route,
};
// Said before anything is taken: the last frame, with no settlement after it. What is not here may have been taken.
const NOT_TAKEN = new Set(['price_changed', 'anchor_unavailable', 'auth_failed', 'suspended', 'consent_required', 'bad_request', 'unknown_op']);

// idyl-verify checks the gateway, envelope, counters and evidence before
// yielding frames. A settlement can arrive even if later evidence fails.
export async function readStudioPicture({ frames, assembler, settle, recheck, signal, open = false }) {
  let final = false, refusal, receipt, evidence, replayed = false;
  try {
    for await (const frame of frames) {
      if (frame.t === 'data' && frame.d?.image) assembler.push(frame.d);
      if (frame.t === 'error') refusal = frame.code;
      if (frame.t === 'settlement') {
        receipt = frame;
        settle?.(frame);
      }
      if (frame.t === 'evidence') evidence = frame;
      if (frame.replayed) replayed = true;
      final = frame.final === true;
    }
  } catch (error) {
    if (error?.sentNothing === true) return { declined: NOT_SENT };
    throw lost();
  }
  signal?.throwIfAborted();
  if (final && !replayed && !receipt && NOT_TAKEN.has(refusal)) return { declined: (!open && refusals[refusal]) || outside[refusal], charge: 0 };
  if (!final || replayed || (frames.requestId && frames.requestId !== receipt?.request_id)) throw lost();
  if (open && refusal && receipt) {
    if (refusal === 'no_picture') { // R-PQ10b: in the words of the web chat
      const cost = receipt.charge > 0 ? `The answer in words cost ${money(receipt.charge)}. ` : '';
      return { declined: `No picture came back. ${cost}Say what the picture should show.`, charge: receipt.charge };
    }
    return { declined: Object.hasOwn(outside, refusal) ? outside[refusal] : 'The picture was not made.', charge: receipt.charge };
  }
  if (refusal && receipt?.charge === 0) {
    // Return data across Desktop IPC, where custom Error properties are lost.
    return { declined: Object.hasOwn(refusals, refusal) ? refusals[refusal] : 'IDYL could not make this picture.' };
  }
  if (refusal || !receipt?.request_id) throw lost();
  let image;
  try { image = assembler.end(); } catch { throw lost(); }
  const body = evidence?.bundle?.body;
  let verified = receipt.proof === 'valid' && body?.request_id === receipt.request_id &&
    body.proof === 'valid' && ['relay', 'e2e'].includes(body.proof_grade);
  if (verified && recheck) {
    try { verified = await recheck(evidence, receipt) === true; }
    catch { verified = false; }
  }
  signal?.throwIfAborted();
  return { bytes: image.bytes, type: image.type, verified, receiptId: receipt.request_id, charge: receipt.charge };
}
