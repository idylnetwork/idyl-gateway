// Requirement labels in comments (R-B8, R-G5, ...) are explained in GLOSSARY.md at the repository root.
// Crypto top-ups: the measured config's `topup` block. Absent → the feature is off. Everything money depends on is
// here, in the measured config, not in an answer of the payment service: where the service is, the owner's public key
// that proves deposit addresses, the credit limits, and the exact tokens (contract, decimals) that count.
//
//   "topup": {
//     "url": "https://pay.example.com", "key_id": "<the service's API key id>", "environment": "mainnet",
//     "answer_key": "<the ed25519 public key the service signs its answers with, 64 hex>",
//     "manifest_keys": [{ "key": "<ed25519 public key, 64 hex>" }],   (a replaced key stays for ever, with "families": { "evm": n, ... }: it proves only indexes below n)
//     "limits": { "single_usd_micro": n | "none", "account_day_usd_micro": n | "none", "total_day_usd_micro": n | "none" (what is credited in 24 h; "none" is written
//       out, a missing one refuses boot, and it needs "final_only": true or "before_final"), "take_back_day_usd_micro": n (what is taken back in 24 h; at least what can have been
//       credited before it was final: network_usd_micro of "before_final" times the networks, without it single_usd_micro), "new_addresses_day": n,
//       "reserved_addresses_day": n (of them, kept for accounts that have paid or have a balance), "account_addresses_day": n, "peer_addresses_day": n (per network of a connection),
//       "wide_addresses_day": n (per IPv4 /24 or IPv6 /48; neither of the two counts for accounts that have paid or have a balance),
//                 "min_usd_micro": n, "dust_usd_micro": n, "account_small_credits_day": n, "small_credits_day": n },
//     "alarms": { "single_usd_micro": n, "hour_usd_micro": n, "day_usd_micro": n }   (from here on a person is told at once; nothing waits for that)
//     "stable_deviation_permille": 20,
//     "final_only": true   (optional: nothing is credited before the service says that the payment is final), or instead of it
//     "before_final": { "account_usd_micro": n, "network_usd_micro": n }   (credited and not final at any time: of one account on all networks together, and on one
//       network of all accounts; a payment that does not fit waits and is credited whole once it is final. Neither of the two: only the limits above bound it)
//     "networks": [{ "network": "base", "name": "Base", "family": "evm", "chain_id": 8453,
//       "assets": [{ "asset": "USDC", "contract": "0x…", "decimals": 6, "stable": true },
//                  { "asset": "ETH", "contract": null, "decimals": 18, "stable": false, "max_rate_usd": 20000 }] }]
//   }
//     "own_token": { "asset": "IDYL", "network": "solana", "max_rate_usd": n, "most": { "account_day_usd_micro": n, "total_day_usd_micro": n, "bonus_bps": n, "promo_bps": n,
//       "promo_account_usd_micro": n, "promo_total_usd_micro": n | "none" } }   (optional: the empty place for IDYL's own token. Which token it is, its sums in 24 h (one account,
//       all accounts) and its bonus are the operator's to say later, up to `most`: own-token.js)
// More tokens, SPL ones too, are more lines here. A Solana token of the newer token program says "program": "token-2022".
// { "asset": "<symbol>", "disabled": true } keeps a name for later: nothing else is said of it, nothing is accepted.
// The API key's secret is the CVM secret IDYL_TOPUP_KEY (env.js). max_rate_usd: a price above it is not believed.

import { P } from '../protocol.js';

export const FAMILIES = Object.freeze(['evm', 'tron', 'ton', 'solana', 'bitcoin', 'litecoin']);
/** What an address of each family looks like (the network's own checksum is the signer's work: the proof covers it). */
export const ADDRESS_RE = Object.freeze({
  evm: /^0x[0-9a-fA-F]{40}$/,
  tron: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
  ton: /^(?:[A-Za-z0-9_-]{48}|(?:0|-1):[0-9a-fA-F]{64})$/,
  solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
  bitcoin: /^(?:(?:bc1|tb1)[02-9ac-hj-np-z]{11,71}|[13mn2][1-9A-HJ-NP-Za-km-z]{25,34})$/,
  litecoin: /^(?:(?:ltc1|tltc1)[02-9ac-hj-np-z]{11,71}|[LM3mn2Q][1-9A-HJ-NP-Za-km-z]{25,34})$/,
});
/** A contract as it is compared: hex forms have no case, base58 ones do. */
export const contractKey = (c) => (c === null ? '' : /^(?:0x|0:|-1:)/.test(c) ? c.toLowerCase() : c);

/** A bonus of IDYL's own token is never more than this, whatever is signed: 25 %. */
const OWN_BPS_MAX = 2_500;
/** A measured limit that does not limit is written out as this word. */
export const NO_CAP = 'none';
const CAPS = ['single_usd_micro', 'account_day_usd_micro', 'total_day_usd_micro'];
/** The limits as numbers to count with. */
export const limitsOf = (config) => ({ ...config.limits, ...Object.fromEntries(CAPS.map((k) => [k, config.limits[k] === NO_CAP ? Infinity : config.limits[k]])) });

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const only = (o, ...keys) => plain(o) && Object.keys(o).every((k) => keys.includes(k));
const int = (v, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v >= min && v <= max;
const ID = /^[a-z][a-z0-9-]{0,31}$/;

/** The points of small order, by their y (little-endian, the sign bit cleared), the two encodings above p included: under such
 * a "key" anybody can make signatures that verify. No other y has one: the other small-order points plus p need more than 255 bits. */
const SMALL_ORDER = new Set([
  '00'.repeat(32), `01${'00'.repeat(31)}`,
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05', 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  `ec${'ff'.repeat(30)}7f`, `ed${'ff'.repeat(30)}7f`, `ee${'ff'.repeat(30)}7f`,
]);
/** hex: an ed25519 public key, 64 lower-case hex. */
export function isSmallOrder(hex) {
  const b = Buffer.from(hex, 'hex');
  b[31] &= 0x7f;
  return SMALL_ORDER.has(b.toString('hex'));
}

/** What is wrong with the measured config's `topup` (boot and check-release.mjs), or null (also when it is absent). */
export function topupConfigProblem(config) {
  const t = config?.topup;
  if (t === undefined) return null;
  const bad = (what) => `topup_bad: ${what}`;
  const open = plain(t) ? [['url', t.url], ['key_id', t.key_id], ['answer_key', t.answer_key], ...(Array.isArray(t.manifest_keys) ? t.manifest_keys : []).map((k, i) => [`manifest_keys[${i}].key`, k?.key])].filter(([, v]) => typeof v === 'string' && v.startsWith('<')).map(([k]) => k) : [];
  if (open.length) return bad(`still open: ${open.join(', ')} (deploy/launch/topups-on.mjs puts them in)`);
  if (!only(t, 'url', 'key_id', 'answer_key', 'environment', 'manifest_keys', 'limits', 'alarms', 'stable_deviation_permille', 'final_only', 'before_final', 'networks', 'own_token')) return bad('unknown field, or not an object');
  let u = null;
  try {
    u = new URL(t.url);
  } catch {}
  if (typeof t.url !== 'string' || !u || u.protocol !== 'https:' || u.origin !== t.url) return bad('url must be https://<host>[:port], nothing after it');
  if (typeof t.key_id !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(t.key_id)) return bad('key_id');
  if (t.environment !== 'mainnet' && t.environment !== 'testnet') return bad('environment must be mainnet or testnet');
  const keys = t.manifest_keys;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 16 || !keys.every((k) => only(k, 'key', 'families') && typeof k.key === 'string' && /^[0-9a-f]{64}$/.test(k.key))) return bad('manifest_keys: ed25519 public keys, 64 lower-case hex');
  if (typeof t.answer_key !== 'string' || !/^[0-9a-f]{64}$/.test(t.answer_key)) return bad('answer_key: the ed25519 public key the payment service signs its answers with, 64 lower-case hex');
  const weak = [['answer_key', t.answer_key], ...keys.map((k, i) => [`manifest_keys[${i}]`, k.key])].find(([, k]) => isSmallOrder(k));
  if (weak) return bad(`${weak[0]}: a point of small order, no key: anybody could sign for it`);
  if (keys.some((k) => k.key === t.answer_key)) return bad('answer_key: is a manifest key; the service has a key of its own for its answers');
  if (new Set(keys.map((k) => k.key)).size < keys.length) return bad('manifest_keys: a key twice');
  if (keys.filter((k) => !Object.hasOwn(k, 'families')).length !== 1) return bad('manifest_keys: exactly one key without families, the active one');
  if (!keys.every((k) => !Object.hasOwn(k, 'families') || (plain(k.families) && Object.entries(k.families).every(([f, n]) => FAMILIES.includes(f) && int(n, 0))))) return bad('manifest_keys: families of a replaced key: how many of its addresses may be proven, by family');
  const l = t.limits;
  if (!only(l, 'single_usd_micro', 'account_day_usd_micro', 'total_day_usd_micro', 'take_back_day_usd_micro', 'new_addresses_day', 'reserved_addresses_day', 'account_addresses_day', 'peer_addresses_day', 'wide_addresses_day', 'min_usd_micro', 'dust_usd_micro', 'account_small_credits_day', 'small_credits_day')) return bad('limits');
  const caps = CAPS.map((k) => (l[k] === NO_CAP ? Infinity : int(l[k], 1) ? l[k] : NaN));
  if (!(caps[0] <= caps[1] && caps[1] <= caps[2])) return bad('limits: single, account_day and total_day are each whole micro-USD or "none", with 0 < single <= account_day <= total_day');
  if (t.final_only !== undefined && typeof t.final_only !== 'boolean') return bad('final_only must be true or false');
  const early = t.before_final;
  if (early !== undefined) {
    if (t.final_only === true) return bad('before_final and final_only: true contradict each other');
    if (!only(early, 'account_usd_micro', 'network_usd_micro') || !int(early.account_usd_micro, 1) || !int(early.network_usd_micro, early.account_usd_micro)) return bad('before_final: whole micro-USD, 0 < account_usd_micro <= network_usd_micro');
  }
  if (caps.includes(Infinity) && t.final_only !== true && early === undefined) return bad('limits: "none" needs final_only: true or before_final, so that nothing is credited without a bound before it is final');
  // everything credited before it was final can be taken back within a day; with final_only there is nothing to take back
  const most = early ? early.network_usd_micro * (Array.isArray(t.networks) ? t.networks.length : 1) : caps[0] === Infinity ? 1 : caps[0];
  if (!int(l.take_back_day_usd_micro, most)) return bad(`limits.take_back_day_usd_micro: whole micro-USD, at least ${early ? 'before_final.network_usd_micro times the number of networks' : 'single_usd_micro'}`);
  const al = t.alarms;
  if (!only(al, 'single_usd_micro', 'hour_usd_micro', 'day_usd_micro') || !int(al.single_usd_micro, 1) || !int(al.hour_usd_micro, 1) || !int(al.day_usd_micro, al.hour_usd_micro)) return bad('alarms: whole micro-USD, single, and 0 < hour <= day');
  if (!int(l.new_addresses_day, 1, 1_000_000)) return bad('limits.new_addresses_day');
  if (!int(l.reserved_addresses_day, 0, l.new_addresses_day - 1) || !int(l.account_addresses_day, 1) || !int(l.peer_addresses_day, 1) || !int(l.wide_addresses_day, l.peer_addresses_day)) return bad('limits: 0 <= reserved_addresses_day < new_addresses_day, account_addresses_day at least 1, and 1 <= peer_addresses_day <= wide_addresses_day');
  if (!int(l.dust_usd_micro, 1) || !int(l.min_usd_micro, l.dust_usd_micro) || l.min_usd_micro > caps[0]) return bad('limits: whole micro-USD with 0 < dust <= min <= single');
  if (!int(l.account_small_credits_day, 1) || !int(l.small_credits_day, l.account_small_credits_day, 100_000)) return bad('limits: 0 < account_small_credits_day <= small_credits_day <= 100000');
  if (!int(t.stable_deviation_permille, 1, 100)) return bad('stable_deviation_permille must be 1-100');
  if (!Array.isArray(t.networks) || t.networks.length < 1 || t.networks.length > P.TOPUP.NETWORKS_MAX) return bad('networks');
  const seen = new Set();
  for (const n of t.networks) {
    if (!only(n, 'network', 'name', 'family', 'chain_id', 'assets') || typeof n.network !== 'string' || !ID.test(n.network) || seen.has(n.network)) return bad('a network id');
    seen.add(n.network);
    if (typeof n.name !== 'string' || !/^[A-Za-z0-9 ().-]{1,64}$/.test(n.name) || !FAMILIES.includes(n.family)) return bad(`${n.network}: name or family`);
    if (n.family === 'evm' ? !int(n.chain_id, 1) : n.chain_id !== null) return bad(`${n.network}: chain_id is a number for evm, null for the others`);
    if (!Array.isArray(n.assets) || n.assets.length < 1 || n.assets.length > P.TOPUP.ASSETS_MAX) return bad(`${n.network}: assets`);
    const own = new Set();
    if (!n.assets.some((a) => !a?.disabled)) return bad(`${n.network}: no token is accepted`);
    for (const a of n.assets) {
      if (!only(a, 'asset', 'contract', 'decimals', 'stable', 'max_rate_usd', 'program', 'disabled') || typeof a.asset !== 'string' || !/^[A-Z0-9]{1,16}$/.test(a.asset)) return bad(`${n.network}: an asset symbol`);
      if (a.disabled !== undefined) {
        if (a.disabled !== true || Object.keys(a).length !== 2 || own.has(`s:${a.asset}`)) return bad(`${n.network} ${a.asset}: a disabled token has its symbol and nothing else`);
        own.add(`s:${a.asset}`);
        continue;
      }
      if (a.program !== undefined && (a.program !== 'token-2022' || n.family !== 'solana' || a.contract === null)) return bad(`${n.network} ${a.asset}: program`);
      const contractOk = a.contract === null || (typeof a.contract === 'string' && ADDRESS_RE[n.family].test(a.contract));
      if (!contractOk || own.has(contractKey(a.contract)) || own.has(`s:${a.asset}`)) return bad(`${n.network} ${a.asset}: contract`);
      own.add(contractKey(a.contract)).add(`s:${a.asset}`);
      if (!int(a.decimals, 0, 30) || typeof a.stable !== 'boolean') return bad(`${n.network} ${a.asset}: decimals or stable`);
      if (a.stable ? a.max_rate_usd !== undefined || a.contract === null : !int(a.max_rate_usd, 1, 100_000_000)) return bad(`${n.network} ${a.asset}: a coin that is not a stablecoin needs max_rate_usd, a stablecoin has none`);
    }
  }
  if (t.own_token !== undefined) {
    const o = t.own_token;
    const m = o?.most;
    const n = t.networks.find((x) => x.network === o?.network);
    if (!only(o, 'asset', 'network', 'max_rate_usd', 'most') || o.asset !== 'IDYL' || n?.family !== 'solana') return bad('own_token: asset IDYL on a solana network of this config');
    if (n.assets.length >= P.TOPUP.ASSETS_MAX || t.networks.some((x) => x.assets.some((a) => a.asset === o.asset))) return bad('own_token: no room for it, or a token of this name is there');
    if (!int(o.max_rate_usd, 1, 100_000_000)) return bad('own_token: max_rate_usd');
    if (!only(m, 'account_day_usd_micro', 'total_day_usd_micro', 'bonus_bps', 'promo_bps', 'promo_account_usd_micro', 'promo_total_usd_micro') || !int(m.account_day_usd_micro, l.min_usd_micro) || m.account_day_usd_micro > caps[1] || !int(m.total_day_usd_micro, m.account_day_usd_micro) || m.total_day_usd_micro > caps[2]) return bad('own_token.most: account_day_usd_micro and total_day_usd_micro, within those of limits');
    if (!int(m.bonus_bps, 0, OWN_BPS_MAX) || !int(m.promo_bps, 0, OWN_BPS_MAX) || !int(m.promo_account_usd_micro, 1) || !(m.promo_total_usd_micro === NO_CAP || int(m.promo_total_usd_micro, 1))) return bad(`own_token.most: bonus_bps and promo_bps up to ${OWN_BPS_MAX}, promo_account_usd_micro, promo_total_usd_micro or "none"`);
  }
  return null;
}
