// R-FC2. Only the gateway decides what still fits. This guard keeps a trial out of every paid Web path.
import { isOpen } from './model-info.js';
import { simpleName } from './picker.js';

export function trialModel(o) {
  if (!simpleName(o)) return false;
  const suffix = isOpen(o) ? (o.tier === 'standard' ? 'open' : 'unrestricted-open') : o.tier;
  return o.id === o.model + '-' + suffix;
}
export const trialRefused = (reply) => !reply?.content && ['no_funds', 'busy', 'rate_limited', 'price_changed', 'consent_required'].includes(reply?.error);
export const plainHistory = (messages) => messages.every((m) => !m.files?.length && !m.shown?.length && !m.pictures?.length && !m.read?.length && typeof m.content === 'string');

export const trialStatus = (trial) => trial.state === 'busy' ? 'Trial in use' :
  trial.state === 'ended' || !trial.remaining ? 'Trial ended' : 'Free trial';

export function trialCard(trial, { refused, eligible }) {
  if (!trial) return null;
  if (trial.state === 'busy') return ['Trial in use', 'Wait for the other request to finish, then send your message.'];
  if (trial.state === 'ended' || !trial.remaining) return ['Your free trial has ended', 'Top up to continue this chat. Your draft stays here until you send it.'];
  if (!eligible) return ['This model needs a paid balance', 'Choose a model in Simple to use the trial, or top up to keep this model.'];
  if (refused) return ['This request exceeds the trial limit', 'Try a shorter message, start a new chat, choose Everyday or top up to continue.'];
  return null;
}
