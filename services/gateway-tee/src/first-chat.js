// R-FC1–3. Only these eight text variants qualify. Keep IDs explicit: an offering added to
// the paid catalog must not accidentally become eligible for sponsorship.
import { countInputUpperBound } from '../../provider-tee/src/count.js';
import { trialMinimum } from '../../ledger/src/trial.js';
import { OPEN_ADDED_INPUT } from './constants.js';

const FAMILIES = ['kimi-k3.1-pro', 'deepseek-v4.1-flash-1214'];
export function firstChatOffering(o) {
  if (!FAMILIES.includes(o?.model) || !['standard', 'unrestricted'].includes(o.tier)) return false;
  const open = o.min_grade === 'open';
  const suffix = open && o.tier === 'standard' ? '' : '-' + o.tier;
  return o.id === o.model + suffix + (open ? '-open' : '');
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
export function firstChatFloor(catalog, prices, margin, routes, account) {
  if (!prices) return 1;
  const input = countInputUpperBound({ messages: [{ role: 'user', content: 'x' }] });
  let floor = Infinity;
  for (const o of catalog.values()) {
    if (!firstChatOffering(o)) continue;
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
