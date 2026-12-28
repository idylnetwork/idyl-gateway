// Pictures as input (`sight`; the `pictures` of the ledger are the ones a model makes): what a request with pictures costs, and
// when pictures are off. The size of a picture is read by us and counted by the provider, so a count far above ours is not
// impossible, as it would be with text. It is a loss of ours, and losses switch pictures off instead of making text dearer.
// Plain functions over the state; ledger.js calls them inside its mutations. In the state, only once it is needed:
//   sight: { routes: { <route_id>: { on, at, why } }, accounts: { '<account_id> <route_id>': { on, at, why } } }
// why: 'operator' | 'losses' (then on is false). No entry: closed. The route '*' stands only with an account that is off everywhere.
// A loss the operator has looked at (setSight on or as_all) is marked `seen`.
import { cachedOf, costOf, exactCost, inputBound, isCount } from './money.js';
import { INPUT_MARGIN_PERMILLE, SIGHT_LOSSES_ACCOUNT, SIGHT_LOSSES_ROUTE, SIGHT_LOSS_WINDOW_MS } from './constants.js';

export const ALL_ROUTES = '*';
export const isSightCount = (u) => !!u && typeof u === 'object' && isCount(u.input_tokens) && isCount(u.output_tokens);

/**
 * R-V6: the provider's count is charged, but of the input at most what was held for it, and of the answer at most what was asked
 * for; so never more than the hold. `loss`: the same prices for all it counted, less the charge; past the safe range
 * MAX_SAFE_INTEGER with the exact number in loss_exact. `prices` are the reservation's.
 */
export function sightCharge(prices, { input_tokens, max_tokens }, count) {
  const input = Math.min(count.input_tokens, inputBound(input_tokens, prices.margin_permille ?? INPUT_MARGIN_PERMILLE));
  const cached = Math.min(cachedOf(count), input);
  const used = { input_tokens: input, output_tokens: Math.min(count.output_tokens, max_tokens), cached_input_tokens: cached };
  const charge = costOf(prices, used.input_tokens, used.output_tokens, cached);
  const loss = exactCost(prices, count.input_tokens, count.output_tokens, cachedOf(count)) - BigInt(charge);
  const far = loss > BigInt(Number.MAX_SAFE_INTEGER);
  return { usage: used, charge, loss: far ? Number.MAX_SAFE_INTEGER : Number(loss), loss_exact: far ? loss.toString() : null };
}

const place = (account_id, route_id) => `${account_id} ${route_id}`;
const at = (map, key) => (map && Object.hasOwn(map, key) ? map[key] : null);

const CLOSED = Object.freeze({ on: false, at: null, why: 'closed' });
/**
 * R-V15: null while this account (none: everybody) may send pictures on this route, else { at, why }. Closed until the operator opens
 * it. An account's own entry goes before the one for all.
 */
export function sightOffIn(s, { route_id, account_id = null }) {
  const { routes, accounts } = s.sight ?? {};
  const own = account_id === null ? null : at(accounts, place(account_id, route_id)) ?? at(accounts, place(account_id, ALL_ROUTES));
  const rules = own ?? at(routes, route_id) ?? CLOSED;
  return rules.on === true ? null : { at: rules.at, why: rules.why };
}

const switchOf = (s) => (s.sight ??= { routes: {}, accounts: {} });
/** What closes a route (null: every one) for everybody leaves nobody on by name there. An account's own `off` stays. */
function takeNamed(s, route_id) {
  const { accounts } = switchOf(s);
  for (const key of Object.keys(accounts)) if (accounts[key].on && (route_id === null || key.split(' ')[1] === route_id)) delete accounts[key];
}

/** R-V6a, right after a loss was added to s.losses: what it switches off, as [{ of: 'account' | 'route', route_id }]. */
export function switchOffAfterLoss(s, { route_id, account_id }, now) {
  if (!route_id) return []; // a restored request whose route nobody knows
  const recent = s.losses.filter((x) => x.sight && !x.seen && x.route_id === route_id && x.at > now - SIGHT_LOSS_WINDOW_MS);
  const out = [];
  const off = (of, map, key) => {
    const entries = switchOf(s)[map];
    if (at(entries, key)?.why !== 'losses') out.push({ of, route_id });
    entries[key] = { on: false, at: now, why: 'losses' };
  };
  if (recent.filter((x) => x.account_id === account_id).length >= SIGHT_LOSSES_ACCOUNT) off('account', 'accounts', place(account_id, route_id));
  if (new Set(recent.map((x) => x.account_id)).size >= SIGHT_LOSSES_ROUTE) {
    off('route', 'routes', route_id);
    takeNamed(s, route_id); // also when it was closed before: an account may have been put on by name in between
  }
  return out;
}

/**
 * R-V15, the operator's word for one route, one account, an account on one route, or (neither) every route. The last word counts.
 * `off` without an account closes for everybody, on by name or not; an account that is off by name stays off until it is named. On again
 * also counts as having looked at the losses it speaks of; off leaves what losses closed as it is, so that no `off` opens anything.
 * `routes`: every route that sees now, which is what `on` without a route opens: one that comes with a later release is closed again
 * until somebody opens it.
 */
export function setSightIn(s, { route_id = null, account_id = null, on, routes: sees = [] }, now) {
  const { routes, accounts } = switchOf(s);
  const entry = { on, at: now, why: 'operator' };
  const [map, keyOf] = account_id === null ? [routes, (route) => route] : [accounts, (route) => place(account_id, route)];
  const speaksOf = (account, route) => (account_id === null || account === account_id) && (route_id === null || route === route_id);
  const mine = Object.keys(map).filter((key) => (account_id === null ? speaksOf(null, key) : speaksOf(...key.split(' '))));
  if (on) {
    for (const key of mine) delete map[key];
    for (const route of route_id === null ? sees : [route_id]) map[keyOf(route)] = { ...entry };
    for (const x of s.losses) if (x.sight && speaksOf(x.account_id, x.route_id)) x.seen = true;
    return;
  }
  for (const key of mine) if (map[key].on) map[key] = { ...entry };
  if (route_id !== null && !at(map, keyOf(route_id))) map[keyOf(route_id)] = { ...entry };
  if (route_id === null && account_id !== null) map[keyOf(ALL_ROUTES)] = { ...entry };
  if (account_id === null) takeNamed(s, route_id);
}

/** R-V15: the account has nothing of its own any more, `on` or `off`, and is as everybody. Its losses count as looked at, as with `on`. */
export function sightAsAllIn(s, account_id) {
  const { accounts } = switchOf(s);
  for (const key of Object.keys(accounts)) if (key.split(' ')[0] === account_id) delete accounts[key];
  for (const x of s.losses) if (x.sight && x.account_id === account_id) x.seen = true;
}
