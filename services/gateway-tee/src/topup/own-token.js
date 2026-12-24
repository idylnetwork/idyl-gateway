// IDYL's own token as a coin for top-ups (R-B8). The measured config holds one empty place for it (`own_token`): symbol, network, the highest price
// that is believed and upper limits. Which token it is did not exist when the config was signed: the operator says it once (admin op tokenSet), and
// the ledger keeps it. Afterwards the token is that one for good; only its state, logo, sums and bonus change, within the measured limits.
//
// Who has the operator's token can therefore, at worst: name a wrong mint while none is set (nothing is credited for it unless the payment service,
// which has its own configuration, credits that mint too), show another small picture beside the fixed name IDYL, switch the coin on or off, and
// raise sums, bonus and the highest price believed to the measured limits. Not: a second token, another name, a link, or a token at a price above max_rate_usd.
import { createHash } from 'node:crypto';
import { b58decode } from '../../../ledger/src/accounts.js';
import { NO_CAP, contractKey } from './config.js';
import { logoProblem } from './png.js';

export const TOKEN_STATES = Object.freeze(['off', 'soon', 'live']);
export const TOKEN_PROGRAMS = Object.freeze(['spl-token', 'token-2022']);
const FIELDS = Object.freeze(['mint', 'program', 'decimals', 'logo', 'state', 'bonus_bps', 'promo', 'account_day_usd_micro', 'total_day_usd_micro', 'max_price_e8']);
const FIXED = Object.freeze(['mint', 'program', 'decimals']);
/** `max_price_e8`: a price of the token above it (1e-8 USD) is not believed. It has to be said before the coin goes live; ops.mjs makes it 200 times the price at the launch. */
/** What holds until the operator says otherwise: 5 % on top, no promo, 200 USD an account and 5,000 USD in all in 24 hours. */
const DEFAULTS = Object.freeze({ bonus_bps: 500, promo: null, account_day_usd_micro: 200_000_000, total_day_usd_micro: 5_000_000_000 });

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const only = (o, keys) => plain(o) && Object.keys(o).every((k) => keys.includes(k));
const int = (v, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v >= min && v <= max;
const refuse = (code) => Object.assign(new Error(code), { code });

/** The form of a tokenSet payload (admin.js): known fields of the right type. What they may say is judged by set(). */
export function tokenPayloadOk(p) {
  if (!only(p, FIELDS) || !Object.keys(p).length) return false;
  const has = (k) => Object.hasOwn(p, k);
  if (has('mint') && !(typeof p.mint === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(p.mint))) return false;
  if ((has('program') && !TOKEN_PROGRAMS.includes(p.program)) || (has('decimals') && !int(p.decimals, 0, 18)) || (has('state') && !TOKEN_STATES.includes(p.state))) return false;
  if (has('logo') && !(typeof p.logo === 'string' && /^[A-Za-z0-9+/]{4,32768}={0,2}$/.test(p.logo))) return false;
  if (['bonus_bps', 'account_day_usd_micro', 'total_day_usd_micro'].some((k) => has(k) && !int(p[k], 0))) return false;
  if (has('max_price_e8') && !int(p.max_price_e8, 1)) return false;
  const x = p.promo;
  return !has('promo') || x === null || (only(x, ['bps', 'per_account_usd_micro', 'until', 'total_usd_micro']) && int(x.bps, 1) && int(x.per_account_usd_micro, 1)
    && (x.until === null || int(x.until, 1)) && (x.total_usd_micro === NO_CAP || int(x.total_usd_micro, 1)));
}

export function createOwnToken({ config, ledger }) {
  const place = config.own_token ?? null;
  const most = place?.most;
  let now_ = null; // { asset, token }: as it holds here, or null
  const under = (x, cap) => (cap === NO_CAP ? x : Math.min(x, cap));

  /** What the ledger has, never above what this release's measured limits allow: they may be lower than those it was set under. */
  function read() {
    const t = place ? ledger.topupToken() : null;
    if (!t) return (now_ = null);
    const promo = t.promo && { bps: Math.min(t.promo.bps, most.promo_bps), per_account_usd_micro: Math.min(t.promo.per_account_usd_micro, most.promo_account_usd_micro), until: t.promo.until,
      total_usd_micro: most.promo_total_usd_micro === NO_CAP ? t.promo.total_usd_micro : under(t.promo.total_usd_micro ?? most.promo_total_usd_micro, most.promo_total_usd_micro) };
    now_ = {
      asset: { asset: place.asset, contract: t.mint, decimals: t.decimals, stable: false, max_rate_usd: place.max_rate_usd, max_rate_e8: Math.min(t.max_price_e8 ?? Infinity, place.max_rate_usd * 100_000_000), ...(t.program === 'token-2022' ? { program: t.program } : {}) },
      state: t.state, logo: t.logo,
      rule: { bps: Math.min(t.bonus_bps, most.bonus_bps), promo },
      limits: { account_day_usd_micro: Math.min(t.account_day_usd_micro, most.account_day_usd_micro), total_day_usd_micro: Math.min(t.total_day_usd_micro, most.total_day_usd_micro) },
    };
    return now_;
  }
  read();

  /** For the operator: everything but the picture itself. */
  function show() {
    const t = ledger.topupToken();
    if (!t) return { place: place !== null, token: null };
    const bytes = Buffer.from(t.logo, 'base64');
    const { logo, promo, ...rest } = t;
    return { place: place !== null, token: { ...rest, promo: promo && { ...promo, total_usd_micro: promo.total_usd_micro ?? NO_CAP }, logo: { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } } };
  }

  return {
    /** { asset, state, logo, rule, limits } or null. */
    get now() { return now_; },
    network: place?.network ?? null,
    show,
    /** The operator's word; what is left out stays as it is. → was there no token before? Throws token_*. */
    async set(p) {
      if (!place) throw refuse('token_no_place');
      const was = ledger.topupToken();
      if (!was && ![...FIXED, 'logo', 'state'].every((k) => Object.hasOwn(p, k))) throw refuse('token_incomplete');
      const next = { ...DEFAULTS, ...was, ...p };
      if (Object.hasOwn(p, 'promo') && p.promo) next.promo = { ...p.promo, total_usd_micro: p.promo.total_usd_micro === NO_CAP ? null : p.promo.total_usd_micro };
      if (was && FIXED.some((k) => was[k] !== next[k])) throw refuse('token_fixed');
      if (!was) {
        if (!b58decode(next.mint, 32)) throw refuse('token_mint');
        if (config.networks.some((n) => n.assets.some((a) => !a.disabled && a.contract !== null && contractKey(a.contract) === contractKey(next.mint)))) throw refuse('token_mint');
      }
      if (Object.hasOwn(p, 'logo')) {
        const bytes = Buffer.from(p.logo, 'base64');
        if (bytes.toString('base64') !== p.logo || logoProblem(bytes) !== null) throw refuse('token_logo');
      }
      const x = next.promo;
      if (next.bonus_bps > most.bonus_bps || (x && (x.bps > most.promo_bps || x.per_account_usd_micro > most.promo_account_usd_micro || (most.promo_total_usd_micro !== NO_CAP && !(x.total_usd_micro <= most.promo_total_usd_micro && x.total_usd_micro !== null))))) throw refuse('token_limits');
      if (next.max_price_e8 > place.max_rate_usd * 100_000_000) throw refuse('token_limits');
      if (next.state === 'live' && !next.max_price_e8) throw refuse('token_price');
      if (next.account_day_usd_micro < config.limits.min_usd_micro || next.account_day_usd_micro > most.account_day_usd_micro || next.total_day_usd_micro < next.account_day_usd_micro || next.total_day_usd_micro > most.total_day_usd_micro) throw refuse('token_limits');
      await ledger.setTopupToken(Object.fromEntries(FIELDS.filter((k) => next[k] !== undefined).map((k) => [k, next[k]])));
      read();
      return was === null;
    },
  };
}
