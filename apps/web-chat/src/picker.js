// Only the presentation changes. The conversation and the offered id (including its privacy and tier) stay exactly as chosen.
import { createHash } from 'node:crypto';
import { isOpen } from './model-info.js';

const EVERYDAY = 'deepseek-v4.1-flash-1214';
const BEST = 'kimi-k3.1-pro';
export const SIMPLE_TASK = Object.freeze({ Best: 'Complex tasks', Everyday: 'Quick questions' });
/** In the open menu, on each choice: what it is for and which one costs more. The exact prices are in Pro. */
export const SIMPLE_HINT = Object.freeze({ Best: 'Hard tasks, costs more', Everyday: 'Quick tasks, cheaper' });
export const simpleTierHint = (key) => key.endsWith('unrestricted') ? 'Fewer refusals' : 'Usual safeguards';
export function simpleName(o) {
  if (o?.tier !== 'standard' && o?.tier !== 'unrestricted') return null;
  if (o.model === EVERYDAY) return 'Everyday';
  if (o.model === BEST) return 'Best';
  return null;
}

/** Everyday · Unrestricted, private (R-FC1, 2026-12-30). Only a fresh pick. Never used to replace an existing selection or a conversation's saved model. */
export function initialModel(offerings) {
  const closed = offerings.filter((o) => !isOpen(o));
  const standard = closed.filter((o) => o.tier === 'standard');
  return (closed.find((o) => o.model === EVERYDAY && o.tier === 'unrestricted') ?? standard.find((o) => o.model === EVERYDAY)
    ?? standard.find((o) => o.model === BEST) ?? standard.find((o) => o.available))?.id;
}

// R-FC1. This display preference survives sign-out. Keep the account ID out of the storage key.
const prefix = 'idyl.web.model-view.';
const named = (version, account) => prefix + version + '.' + createHash('sha256').update(prefix + account).digest('hex');
const key = (account) => named('v3', account);
const validView = (v) => v === 'simple' || v === 'pro';

export function saveView(account, view) {
  try { globalThis.localStorage.setItem(key(account), view); } catch { /* this page only */ }
}

/** The account's own view in this browser; Simple for everybody who has not chosen one since 2026-12-30 (R-FC1). What was kept before that, under two older names, counts no more. */
export function loadView(account) {
  try {
    const store = globalThis.localStorage;
    for (const old of [prefix + account, named('v2', account)]) store.removeItem(old);
    const saved = store.getItem(key(account));
    if (validView(saved)) return saved;
  } catch { /* no storage */ }
  return 'simple';
}

// The model the person picked last, for a new conversation (R-FC1). Kept like the view: per account, in this browser, never with the account's ID.
const pickPrefix = 'idyl.web.last-model.';
const pickKey = (account) => pickPrefix + createHash('sha256').update(pickPrefix + account).digest('hex');

export function savePick(account, { offering, open }) {
  try { globalThis.localStorage.setItem(pickKey(account), JSON.stringify({ offering, open })); } catch { /* this page only */ }
}

/** → { offering, open } or null: nothing was picked since 2026-12-30. */
export function loadPick(account) {
  try {
    const { offering, open } = JSON.parse(globalThis.localStorage.getItem(pickKey(account)));
    if (typeof offering === 'string' && offering && offering.length <= 120 && typeof open === 'boolean') return { offering, open };
  } catch { /* nothing kept */ }
  return null;
}
