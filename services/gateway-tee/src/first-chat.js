// R-FC1–3. What the free allowance covers. A client since protocol v0.31 (2026-12-30): every model that is not Fast and whose cost is known,
// in chat and in the steps of a task, with files and pictures; a picture, a captcha, a recording and a search of known cost. An older client: one
// plain text on one of these eight variants, as in the release it was made for.
import { countInputUpperBound } from '../../provider-tee/src/count.js';
import { trialMinimum } from '../../ledger/src/trial.js';
import { OPEN_ADDED_INPUT } from './constants.js';

export const COVERS_SINCE = 31;
// Only the money ends the allowance (R-FC3, 2026-12-31). Released apps want a number from 0 to 20 here, and read 0 as ended: the most, until it has ended.
export const FREE_REMAINING = 20;
const FAMILIES = ['kimi-k3.1-pro', 'deepseek-v4.1-flash-1214'];
export function firstChatOffering(o) {
  if (!FAMILIES.includes(o?.model) || !['standard', 'unrestricted'].includes(o.tier)) return false;
  const open = o.min_grade === 'open';
  const suffix = open && o.tier === 'standard' ? '' : '-' + o.tier;
  return o.id === o.model + suffix + (open ? '-open' : '');
}

/** Since v0.31. Fast by its tier, or by its model's name (the models that are not private). */
const covered = (o) => o?.tier !== 'fast' && !/-fast$/.test(o?.model ?? '');
export const trialOffering = (o, proto) => (proto >= COVERS_SINCE ? covered(o) : firstChatOffering(o));

/** The most a piece can cost at the supplier, all its orders together; null: not known, so not covered. */
export function pieceCost(prices, ids) {
  const costs = ids.map((id) => prices?.get(id)?.price_out);
  return costs.length > 0 && costs.every((c) => Number.isSafeInteger(c) && c > 0) ? costs.reduce((n, c) => n + c, 0) : null;
}
export const captchaCostId = (kind) => `captcha:${kind}`;

/** What the account view tells a client since v0.31: by rule, not by what still fits. */
export function trialCovers({ catalog, prices, pictures, captcha, dictation, search }) {
  const known = (ids) => pieceCost(prices, ids) !== null;
  return {
    offerings: [...catalog.values()].filter((o) => covered(o) && o.routes.some((id) => prices.has(id))).map((o) => o.id),
    tasks: true,
    pictures: !!pictures && known([pictures.route.id]),
    captchas: !!captcha && Object.keys(captcha.price).some((kind) => known([captchaCostId(kind)])),
    dictation: !!dictation && known(dictation.routes.map((r) => r.id)),
    searches: !!search && known(search.offering.routes), // R-WS2, since v0.35
  };
}

// One text exchange. Reject rather than drop unsupported input, tools or history.
export function firstChatText(payload) {
  if (payload.task_id !== undefined || !payload.messages?.length) return false;
  if (Object.keys(payload.params ?? {}).some((k) => k !== 'reasoning_effort')) return false;
  const effort = payload.params?.reasoning_effort;
  if (effort !== undefined && typeof effort !== 'string') return false;
  return payload.messages.at(-1).role === 'user' && payload.messages.every((m) =>
    ['system', 'user', 'assistant'].includes(m.role) && m.tool_calls === undefined && m.tool_call_id === undefined &&
    (typeof m.content === 'string' || (Array.isArray(m.content) && m.content.length > 0 &&
      m.content.every((p) => p?.type === 'text' && typeof p.text === 'string' && Object.keys(p).length === 2))));
}

// A single character in a new chat with no system prompt. A route that is down
// briefly can come back, so its cost still counts towards the cheapest option.
export function firstChatFloor(catalog, prices, margin, routes, account, proto = 29) {
  if (!prices) return 1;
  const input = countInputUpperBound({ messages: [{ role: 'user', content: 'x' }] });
  let floor = Infinity;
  for (const o of catalog.values()) {
    if (!trialOffering(o, proto)) continue;
    const bound = input + (o.min_grade === 'open' ? OPEN_ADDED_INPUT : 0);
    for (const id of o.routes) {
      const route = routes?.get(id);
      if (route && (account.blocked_providers?.includes(route.provider) ||
          (route.grade === 'relay' && account.prefs?.allow_relay === false))) continue;
      if (prices.has(id)) floor = Math.min(floor, trialMinimum(prices.get(id), bound, margin(o.id)));
    }
  }
  return floor;
}

/** The measured config's ceiling on new accounts with a free chat in 24 hours (R-FC2). Left out: none. */
export function firstChatsPerDay(config) {
  const n = config.first_chat_new_accounts_per_day;
  if (n === undefined) return Infinity;
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('first_chat_new_accounts_per_day has to be a whole number');
  return n;
}
