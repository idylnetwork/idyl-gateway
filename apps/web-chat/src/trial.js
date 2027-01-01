// R-FC2. Only the gateway decides what still fits. This guard keeps a trial out of every paid Web path. `trial`: the account's own view of it;
// its `covers` (protocol v0.31) says which models and what besides text. Without it the gateway is an older one: plain text on eight models.
import { isFast, isOpen } from './model-info.js';
import { simpleName } from './picker.js';

/** what: 'pictures' (made here), 'dictation', 'searches' (v0.35); true too for an account that has no trial. */
export const trialHas = (trial, what) => !trial || trial.covers?.[what] === true;
/** Files, pictures shown to a model, and what came of earlier tools. */
export const trialMore = (trial) => !trial || trial.covers !== undefined;

export function trialModel(o, trial = null) {
  if (trial?.covers) return o?.kind === 'picture' ? trial.covers.pictures : trial.covers.offerings.includes(o?.id);
  if (!simpleName(o)) return false;
  const suffix = isOpen(o) ? (o.tier === 'standard' ? 'open' : 'unrestricted-open') : o.tier;
  return o.id === o.model + '-' + suffix;
}
/** Grey in the list while the balance is empty (2026-12-30): Fast, and what else the trial does not cover. account: null, not read yet. */
export const needsBalance = (o, account) => account?.balance_usd_micro === 0 && (isFast(o) || Boolean(account.trial?.covers && !trialModel(o, account.trial)));
export const trialRefused = (reply) => !reply?.content && !reply?.pictures?.length && !reply?.searches?.length && !reply?.reads?.length && !reply?.made?.length && !reply?.read?.length && ['no_funds', 'busy', 'rate_limited', 'price_changed', 'consent_required'].includes(reply?.error);
export const plainHistory = (messages) => messages.every((m) => !m.files?.length && !m.shown?.length && !m.pictures?.length && !m.searches?.length && !m.reads?.length && !m.made?.length && !m.read?.length && typeof m.content === 'string');

/** Nothing is left, not even for a text; no trial at all is none that has ended. */
export const trialOver = (trial) => Boolean(trial) && trial.state !== 'busy' && (trial.state === 'ended' || !trial.remaining);
export const trialStatus = (trial) => trial.state === 'busy' ? 'Trial in use' : trialOver(trial) ? 'Trial ended' : 'Free trial';

export function trialCard(trial, { refused, eligible, picture = false }) {
  if (!trial) return null;
  if (trial.state === 'busy') return ['Trial in use', 'Wait for the other request to finish, then send your message.'];
  if (trialOver(trial)) return ['Your free trial has ended', 'Top up to continue this chat. Your draft stays here until you send it.'];
  if (!eligible) return ['This model needs a balance', `Choose ${trial.covers ? 'a model that is not Fast' : 'a model in Simple'} to use the trial, or top up to keep this one.`];
  if (refused && picture) return ['The rest of your trial does not cover a picture', 'You can still chat, or top up to make pictures.'];
  if (refused) return ['The rest of your trial does not cover this message', 'Try a shorter message, a new chat or a cheaper model such as Everyday, or top up to continue.'];
  return null;
}
