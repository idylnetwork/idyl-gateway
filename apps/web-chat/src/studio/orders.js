// What an order of a video can be, and what is said about it (ST15 to ST20, S1 to S25). No DOM: the app's main process reads it too.
//
// sending: on the disk, and on its way. pending: ordered, or about to be. in_doubt: nobody knows yet whether the service took it. unknown: IDYL does not
// know it. Ended: failed; ready and billed, which are paid, once the file is here; gone: paid, and its file can no longer be fetched; closed by the person.

export const PAID = new Set(['ready', 'billed']);
/** Paid, and its file has not come. */
export const fileDue = (o) => PAID.has(o.state) && !o.file;
/** Not ended, or nobody knows its outcome, or paid and its file has not come (ST16). */
export const orderOpen = (o) => ['sending', 'pending', 'in_doubt', 'unknown'].includes(o.state) || fileDue(o);

/**
 * A project keeps its own note of each order, for the history and for the settings of a new one. As long as the order is open, the app's word counts
 * (studio-orders.js). `reserved`: written into the project, not handed over yet. `coming`: paid, its file on the way. `reviewed`: closed by the person.
 */
export const noteOf = ({ state, charge, error, until, retryable }) => ({ state: PAID.has(state) ? 'coming' : state === 'closed' ? 'reviewed' : state, charge, error, until, retryable });
export const openNote = (j) => ['reserved', 'sending', 'pending', 'in_doubt', 'unknown', 'coming'].includes(j.state);
export const runs = (j) => ['reserved', 'sending', 'pending', 'coming'].includes(j.state);
/** An order of the service's video, and not a picture: pictures are no orders (ST15). */
export const isOrder = (j) => j.kind === 'video' && j.model !== 'private';
export const NAMES = Object.freeze({ reserved: 'Sending', sending: 'Sending', pending: 'In progress', coming: 'Paid', in_doubt: 'Not certain', unknown: 'Not known', ready: 'Ready', failed: 'Failed', gone: 'File gone', reviewed: 'Closed' });

/** S21, ST16: and not that it was free. */
export const UNKNOWN = 'IDYL does not know this order. Check your charges before you order again.';
/** A paid video that is here, and whose format this computer cannot show: the file is the person's all the same. */
export const UNREADABLE = 'Studio cannot open this video. Save it to this computer.';
/** S23, ST18. */
export const OPEN_IN_PROJECT = 'A video of this project is still open. It can still be charged, and you can no longer fetch it.';
/** S25, ST20. */
export const OPEN_AT_WIPE = 'A video you ordered is still open. It can still be charged, and you can no longer fetch it.';
/** S22, S25: of the other accounts on this computer. Said always, and never because of what they have. */
export const OTHERS_AT_WIPE = 'Videos that another account has ordered can still be charged, and can no longer be fetched here.';
/** ST22: a book of orders is there and cannot be read now. */
export const MAYBE_OPEN_AT_WIPE = 'A video you ordered may still be open. It can still be charged, and you can no longer fetch it.';
/** S12: once, in the window of the first order with an Unrestricted model. */
export const WARNING = 'The law and our Terms apply to Unrestricted models too, and you are responsible for what you make. These models are not private: the provider can read and keep your prompt, your images and the result.';

const day = (ms) => new Date(ms).toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric' });

/** What is said of an order beside its state. The gateway's own sentence goes first: it knows why. */
export function said({ state, error, until }) {
  if (state === 'unknown') return UNKNOWN;
  if (state === 'in_doubt') return error ?? 'It is not known yet whether the service took this order. It is not sent again as a new one.';
  if (state === 'gone') return error ?? 'The video can no longer be fetched.';
  if (state === 'coming') return error ?? (until ? `The video comes by itself. It can be fetched until ${day(until)}.` : undefined);
  return error;
}

/** Why nothing was ordered: the gateway said so before it took the order. Nothing was charged, so a new order is no second one. */
export const REFUSED = Object.freeze({
  insufficient_balance: 'Top up your IDYL balance to generate.',
  no_funds: 'Top up your IDYL balance to generate.',
  consent_required: 'This order was not confirmed. Nothing was ordered.',
  rate_limited: 'Too many generations. Wait a moment and try again.',
  no_route: 'This model is temporarily unavailable.',
  price_changed: 'The price changed. Reopen Studio for the new price.',
  bad_request: 'Check the model settings and attached files.',
  suspended: 'This account cannot order now.',
  session_required: 'Sign in again to use Studio.',
  auth_failed: 'Sign in again to use Studio.',
  unknown_op: 'Generation is unavailable on this gateway.',
  unsupported_op: 'Generation is unavailable on this gateway.',
});
export const NOT_SENT = 'IDYL could not be reached. Nothing was ordered.';
