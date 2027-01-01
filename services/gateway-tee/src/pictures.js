// Pictures (idyl-protocol v0.21, op `image`): what the measured config allows, the operator's switch, whether pictures can be
// made now, and the limits. gateway.js runPicture carries one request through.
//
// Apart from the text models on purpose: pictures have their own provider-tee instance with their own route, state, alerts and
// health (main.js), so nothing that happens to them can take a text route out, page anybody or stop a boot. Whatever is wrong
// with them turns only them off.
import { P } from './protocol.js';
import { createTurns } from './turns.js';
import { PICTURES_PER_MINUTE, PICTURES_CONCURRENT, PICTURES_AT_ONCE, PICTURES_WAITING } from './constants.js';
import { loadRoutes } from '../../provider-tee/src/api.js';

export const TIERS = Object.freeze(['standard', 'fast', 'unrestricted']);
const MOST = Object.freeze({ per_answer: 4, per_task: 16 });
const only = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k));
const tiersOk = (v, of) => Array.isArray(v) && v.length > 0 && new Set(v).size === v.length && v.every((x) => of.includes(x));

/** What is wrong with the measured config's `pictures` (check-release.mjs refuses the release), or null. Absent: no pictures. */
export function picturesConfigProblem(config) {
  const c = config?.pictures;
  if (c === undefined) return null;
  const bad = (why) => `pictures_bad: ${why}`;
  if (!only(c, ['offering', 'route', 'price_image', 'sizes', 'tiers', 'no_tool', 'edits'])) return bad('{ offering, route, price_image, sizes, tiers, no_tool?, edits? }, nothing else');
  if (typeof c.offering !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(c.offering)) return bad('offering');
  if ((Array.isArray(config.catalog) ? config.catalog : []).some((o) => o?.id === c.offering)) return bad('offering has the name of a text model');
  if (!Number.isSafeInteger(c.price_image) || c.price_image < 1) return bad('price_image: micro-USD for one picture');
  if (c.edits !== undefined && !(only(c.edits, ['price_image']) && Number.isSafeInteger(c.edits.price_image) && c.edits.price_image >= 1)) return bad('edits: { price_image }, micro-USD for one changed picture');
  try {
    if (!only(c.route, ['id', 'provider', 'upstream_model', 'kind', 'project']) || [...loadRoutes([c.route]).values()][0].kind !== 'image') return bad("route: one of kind 'image'");
    const entry = { offering: c.offering, price_image: c.price_image, sizes: c.sizes, tiers: c.tiers, per_answer: 1, per_task: 1, available: true };
    P.checkResult('catalog', { offerings: [], images: entry });
  } catch {
    return bad('route, sizes or tiers');
  }
  if (c.no_tool !== undefined && !(Array.isArray(c.no_tool) && c.no_tool.length > 0 && c.no_tool.length <= 64 && new Set(c.no_tool).size === c.no_tool.length && c.no_tool.every((x) => typeof x === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(x)))) return bad('no_tool: offering ids, each once'); // one that has left the catalog does no harm
  if ((Array.isArray(config.routes) ? config.routes : []).some((r) => r?.id === c.route.id)) return bad('route is also a text route');
  if (new Set(c.sizes).size !== c.sizes.length || !tiersOk(c.tiers, TIERS)) return bad('sizes or tiers twice, or none');
  return null;
}

/**
 * The measured block checked against the cost prices (R-C1; routeCosts: IDYL_PROVIDER_PRICES, one picture = 1M output units).
 * edits (R-PQ12): a picture of the person is changed for its own price, once its cost is known (IDYL_PROVIDER_PRICES `<route id>:edit`); else not at all.
 * → null (no block) | { off: why } | { offering (for the ledger), route, price_image, sizes, tiers, no_tool, edits?: { price_image, cost_id } , edits_off?: why }
 */
export function picturesOf(config, routeCosts) {
  if (config?.pictures === undefined) return null;
  if (picturesConfigProblem(config)) return { off: 'bad_config' };
  const { offering: id, route, price_image, sizes, tiers, no_tool = [] } = config.pictures;
  const cost = routeCosts?.get(route.id);
  if (!cost) return { off: 'no_cost_price' };
  if (price_image < cost.price_out) return { off: 'below_cost' };
  const offering = Object.freeze({ id, kind: 'image', price_in: 0, price_out: price_image, default_max_tokens: P.PICTURE.UNITS, routes: Object.freeze([route.id]) });
  return Object.freeze({ offering, route, price_image, sizes: Object.freeze([...sizes]), tiers: Object.freeze([...tiers]), no_tool: Object.freeze([...no_tool]), ...editsOf(config.pictures, routeCosts) });
}

/** One picture, and it is not sealed to the model as the words for a new one are: the provider's checked gateway opens it (relay grade, as dictation). */
const EDITS = 1;
function editsOf({ edits, route }, routeCosts) {
  if (!edits) return {};
  const cost_id = `${route.id}:edit`;
  const cost = routeCosts?.get(cost_id);
  if (!cost) return { edits_off: 'no_cost_price' };
  if (edits.price_image < cost.price_out) return { edits_off: 'below_cost' };
  return { edits: Object.freeze({ price_image: edits.price_image, cost_id }) };
}
const relayOff = (account) => account.prefs?.allow_relay === false;

/** The admin op's payload: {} shows; else what changes. */
export function picturesPayloadOk(p) {
  const n = (k) => p[k] === undefined || (Number.isSafeInteger(p[k]) && p[k] >= 1 && p[k] <= MOST[k]);
  return only(p, ['on', 'tiers', 'per_answer', 'per_task']) && (p.on === undefined || typeof p.on === 'boolean') && (p.tiers === undefined || tiersOk(p.tiers, TIERS)) && n('per_answer') && n('per_task');
}

/** At most one check ahead in this time (as route-choice.js DUE_CHECK_MS); provider-tee keeps its own waits after a failed one. */
const CHECK_MS = 20_000;

const fail = (code) => { throw Object.assign(new Error(code), { code }); };

/**
 * @param {object} o
 * @param {object} o.spec       picturesOf(...) result with an offering
 * @param {object} o.providers  a provider-tee API of its own that knows only the picture route
 * @param {object} o.ledger     keeps the operator's setting (anchored)
 * @param {object} o.checked    route id → whether its check passed before this machine took over (R-U7); without it each route waits for its first check
 */
export function createPictures({ spec, providers, ledger, checked = {}, now = Date.now }) {
  const turns = createTurns({ perAccount: PICTURES_CONCURRENT, atOnce: PICTURES_AT_ONCE, waitingMost: PICTURES_WAITING, perMinute: PICTURES_PER_MINUTE, now });
  let passed = checked[spec.route.id] === true; // the last check of the route left a machine a request may go to
  let outSince = null;
  let checking = null;
  let checkedAt = -Infinity;
  let last = { available: false, reason: 'temporary', cause: 'not_checked' };

  /** What is in force: the operator's setting, never more than the measured config allows. Never set: off. */
  function setting() {
    const s = ledger.pictures?.() ?? {};
    const tiers = spec.tiers.filter((x) => (s.tiers ?? spec.tiers).includes(x));
    return { on: s.on === true && tiers.length > 0, tiers, per_answer: Math.min(s.per_answer ?? 4, MOST.per_answer), per_task: Math.min(s.per_task ?? 4, MOST.per_task) };
  }

  async function look() {
    const r = (await providers.routes()).find((x) => x.id === spec.route.id);
    const available = r?.status === 'up' && passed && !r.shown_out;
    const reason = r?.shown_out ?? (['review', 'quarantined'].includes(r?.status) ? 'verification' : 'temporary');
    last = { route: r, available, ...(available ? {} : { reason, cause: providers.describe?.()?.routes?.[0]?.down_cause ?? 'not_checked' }) };
    if (available || !setting().on) outSince = null;
    else outSince ??= now();
    return last;
  }

  /** G4: the machines a picture may be asked of now; [] when none passes. */
  async function verify(opts) {
    let found = [];
    try {
      found = await providers.verify(spec.route, opts);
    } finally {
      passed = Array.isArray(found) && found.length > 0;
    }
    return found;
  }

  return {
    spec,
    providers,
    setting,
    verify,
    /** One of this gateway's pictures: the offering and one of its sizes. */
    takes: (p) => p.offering === spec.offering.id && spec.sizes.includes(p.size),
    /** The route when a picture may be asked for now by this account, else null. edit: one of theirs is changed, and that is relay. */
    async route(account, { edit = false } = {}) {
      const { route, available } = await look();
      if (edit && relayOff(account)) return null;
      return available && setting().on && !(account.blocked_providers ?? []).includes(route.provider) ? route : null;
    },
    turn: turns.turn,
    /** catalog.images, or undefined while switched off. */
    async catalog(account = {}) {
      const s = setting();
      if (!s.on) return undefined;
      const { available, reason } = await look();
      const { on: _on, ...limits } = s;
      const blocked = (account.blocked_providers ?? []).includes(spec.route.provider);
      return { offering: spec.offering.id, price_image: spec.price_image, sizes: [...spec.sizes], ...limits, ...(spec.no_tool.length ? { no_tool: [...spec.no_tool] } : {}), ...(spec.edits && !relayOff(account) ? { edits: { max: EDITS, max_bytes: P.SIGHT.MAX_BYTES, max_side: P.SIGHT.MAX_SIDE, price_image: spec.edits.price_image } } : {}), available: available && !blocked, ...(available ? {} : { unavailable_reason: reason }) };
    },
    /** main.js timer: while switched on, the route is checked ahead of the first request and again when a check runs out. */
    async tick() {
      if (!setting().on) return void (outSince = null);
      const { route } = await look();
      if (route?.status === 'up' && (!passed || route.check_due) && (checking || now() - checkedAt >= CHECK_MS)) {
        if (!checking) checkedAt = now();
        checking ??= verify().catch(() => {}).finally(() => (checking = null));
        await checking;
        await look();
      }
    },
    /** The operator's admin op. */
    async admin(p) {
      if (Object.keys(p).length > 0) {
        if (p.tiers && !p.tiers.every((x) => spec.tiers.includes(x))) fail('pictures_tiers');
        const { on, tiers, per_answer, per_task } = { ...setting(), on: ledger.pictures?.()?.on === true, ...p };
        await ledger.setPictures({ on, tiers, per_answer, per_task });
        checkedAt = -Infinity;
        this.tick().catch(() => {}); // the first check takes seconds; the answer does not wait for it
      }
      return { ...setting(), offering: spec.offering.id, price_image: spec.price_image, sizes: [...spec.sizes], ...this.health() };
    },
    /** For the operator only: words of provider-tee's enums, content-free. */
    health() {
      const { available, reason, cause } = last;
      const f = providers.describe?.()?.routes?.[0]?.last_failure;
      return { on: setting().on, available: setting().on && available, ...(available ? {} : { reason, cause }), out_since: outSince, ...(f ? { last_failure: f } : {}) };
    },
  };
}

/**
 * main.js: pictures at boot. Never throws and never stops one: a bad block, no cost price, a price below cost or a damaged state
 * file leaves pictures off (alert pictures_off) and everything else as it is.
 *   createProviders, options: provider-tee's, with this gateway's keys, lists and a state file of its own
 *   alert(name, fields): counts and logs
 * → null (none in the config) | { off: why } | { spec, providers }
 */
export async function bootPictures({ config, routeCosts, createProviders, options, alert }) {
  const spec = picturesOf(config, routeCosts);
  if (!spec) return null;
  if (!spec.off) try {
    const providers = await createProviders({ ...options(), routes: [spec.route], onAlert: (what, fields) => COUNT_ONLY.has(what) || (what === 'measurement_admitted_by_rule' ? alert(what, fields) : alert('picture_route')) });
    return { spec, providers };
  } catch {
    // said below
  }
  alert('pictures_off');
  return { off: spec.off ?? 'provider_state' };
}
const COUNT_ONLY = new Set(['route_probe_ok', 'provider_balance_back']);
