// Only the presentation changes. The conversation and the offered id (including its privacy and tier) stay exactly as chosen.
import { createHash } from 'node:crypto';
import { isOpen } from './model-info.js';

const EVERYDAY = 'deepseek-v4.1-flash-1214';
const BEST = 'kimi-k3.1-pro';
export const SIMPLE_TASK = Object.freeze({ Best: 'Complex tasks', Everyday: 'Quick questions' });
/** In the open menu, on each choice: what it is for and which one costs more. The exact prices are in Pro. */
export const SIMPLE_HINT = Object.freeze({ Best: 'Hard tasks, costs more', Everyday: 'Quick tasks, cheaper' });
/** The same as SECTIONS says, in one line: a phone's own menu has no room for the sentence. */
export const PRIVACY_LINE = Object.freeze({ private: 'Nobody can read your messages', open: 'Lower price, but the provider could read your messages' });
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
const key = (account) => prefix + 'v2.' + createHash('sha256').update(prefix + account).digest('hex');
const validView = (v) => v === 'simple' || v === 'pro';

export function saveView(account, view) {
  try { globalThis.localStorage.setItem(key(account), view); } catch { /* this page only */ }
}

export function loadView(account, created) {
  try {
    const store = globalThis.localStorage;
    const saved = store.getItem(key(account));
    const legacy = store.getItem(prefix + account);
    if (legacy !== null) store.removeItem(prefix + account);
    if (validView(saved)) return saved;
    if (validView(legacy)) {
      saveView(account, legacy);
      return legacy;
    }
  } catch { /* no storage */ }
  if (created) saveView(account, 'simple');
  return created ? 'simple' : 'pro';
}
