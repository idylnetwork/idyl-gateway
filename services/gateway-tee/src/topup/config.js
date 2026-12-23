// Requirement labels in comments (R-B8, R-G5, ...) are explained in GLOSSARY.md at the repository root.
// Crypto top-ups: the measured config's `topup` block. Absent → the feature is off. Everything money depends on is
// here, in the measured config, not in an answer of the payment service: where the service is, the owner's public key
// that proves deposit addresses, the credit limits, and the exact tokens (contract, decimals) that count.
//
//   "topup": {
//     "url": "https://pay.example.com", "key_id": "<the service's API key id>", "environment": "mainnet",
//     "manifest_keys": [{ "key": "<ed25519 public key, 64 hex>" }],   (a replaced key stays for ever, with "families": { "evm": n, ... }: it proves only indexes below n)
//     "limits": { "single_usd_micro": n | "none", "account_day_usd_micro": n | "none", "total_day_usd_micro": n | "none" (what is credited in 24 h; "none" is written
//       out, a missing one refuses boot, and it needs "final_only": true), "take_back_day_usd_micro": n (what is taken back in 24 h; at least single_usd_micro, unless that is "none"), "new_addresses_day": n,
//       "reserved_addresses_day": n (of them, kept for accounts that have paid or have a balance), "account_addresses_day": n, "peer_addresses_day": n (per network of a connection),
//       "wide_addresses_day": n (per IPv4 /24 or IPv6 /48; neither of the two counts for accounts that have paid or have a balance),
//                 "min_usd_micro": n, "dust_usd_micro": n, "account_small_credits_day": n, "small_credits_day": n },
//     "alarms": { "single_usd_micro": n, "hour_usd_micro": n, "day_usd_micro": n }   (from here on a person is told at once; nothing waits for that)
//     "stable_deviation_permille": 20,
//     "final_only": true   (optional: nothing is credited before the service says that the payment is final)
//     "networks": [{ "network": "base", "name": "Base", "family": "evm", "chain_id": 8453,
//       "assets": [{ "asset": "USDC", "contract": "0x…", "decimals": 6, "stable": true },
//                  { "asset": "ETH", "contract": null, "decimals": 18, "stable": false, "max_rate_usd": 20000 }] }]
//   }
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

/** A measured limit that does not limit is written out as this word. */
export const NO_CAP = 'none';
const CAPS = ['single_usd_micro', 'account_day_usd_micro', 'total_day_usd_micro'];
/** The limits as numbers to count with. */
export const limitsOf = (config) => ({ ...config.limits, ...Object.fromEntries(CAPS.map((k) => [k, config.limits[k] === NO_CAP ? Infinity : config.limits[k]])) });

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const only = (o, ...keys) => plain(o) && Object.keys(o).every((k) => keys.includes(k));
const int = (v, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v >= min && v <= max;
const ID = /^[a-z][a-z0-9-]{0,31}$/;

/** What is wrong with the measured config's `topup` (boot and check-release.mjs), or null (also when it is absent). */
export function topupConfigProblem(config) {
  const t = config?.topup;
  if (t === undefined) return null;
  const bad = (what) => `topup_bad: ${what}`;
  if (!only(t, 'url', 'key_id', 'environment', 'manifest_keys', 'limits', 'alarms', 'stable_deviation_permille', 'final_only', 'networks')) return bad('unknown field, or not an object');
  let u = null;
  try {
    u = new URL(t.url);
  } catch {}
  if (typeof t.url !== 'string' || !u || u.protocol !== 'https:' || u.origin !== t.url) return bad('url must be https://<host>[:port], nothing after it');
  if (typeof t.key_id !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(t.key_id)) return bad('key_id');
  if (t.environment !== 'mainnet' && t.environment !== 'testnet') return bad('environment must be mainnet or testnet');
  const keys = t.manifest_keys;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 16 || !keys.every((k) => only(k, 'key', 'families') && typeof k.key === 'string' && /^[0-9a-f]{64}$/.test(k.key))) return bad('manifest_keys: ed25519 public keys, 64 lower-case hex');
  if (new Set(keys.map((k) => k.key)).size < keys.length) return bad('manifest_keys: a key twice');
  if (keys.filter((k) => !Object.hasOwn(k, 'families')).length !== 1) return bad('manifest_keys: exactly one key without families, the active one');
  if (!keys.every((k) => !Object.hasOwn(k, 'families') || (plain(k.families) && Object.entries(k.families).every(([f, n]) => FAMILIES.includes(f) && int(n, 0))))) return bad('manifest_keys: families of a replaced key: how many of its addresses may be proven, by family');
  const l = t.limits;
  if (!only(l, 'single_usd_micro', 'account_day_usd_micro', 'total_day_usd_micro', 'take_back_day_usd_micro', 'new_addresses_day', 'reserved_addresses_day', 'account_addresses_day', 'peer_addresses_day', 'wide_addresses_day', 'min_usd_micro', 'dust_usd_micro', 'account_small_credits_day', 'small_credits_day')) return bad('limits');
  const caps = CAPS.map((k) => (l[k] === NO_CAP ? Infinity : int(l[k], 1) ? l[k] : NaN));
  if (!(caps[0] <= caps[1] && caps[1] <= caps[2])) return bad('limits: single, account_day and total_day are each whole micro-USD or "none", with 0 < single <= account_day <= total_day');
  if (caps.includes(Infinity) && t.final_only !== true) return bad('limits: "none" needs final_only: true, so that nothing is credited without a bound before it is final');
  // a credit larger than this could never be taken back. With "none" nothing is credited before it is final (above), so nothing is taken back
  if (!int(l.take_back_day_usd_micro, caps[0] === Infinity ? 1 : caps[0])) return bad('limits.take_back_day_usd_micro: whole micro-USD, at least single_usd_micro');
  const al = t.alarms;
  if (!only(al, 'single_usd_micro', 'hour_usd_micro', 'day_usd_micro') || !int(al.single_usd_micro, 1) || !int(al.hour_usd_micro, 1) || !int(al.day_usd_micro, al.hour_usd_micro)) return bad('alarms: whole micro-USD, single, and 0 < hour <= day');
  if (!int(l.new_addresses_day, 1, 1_000_000)) return bad('limits.new_addresses_day');
  if (!int(l.reserved_addresses_day, 0, l.new_addresses_day - 1) || !int(l.account_addresses_day, 1) || !int(l.peer_addresses_day, 1) || !int(l.wide_addresses_day, l.peer_addresses_day)) return bad('limits: 0 <= reserved_addresses_day < new_addresses_day, account_addresses_day at least 1, and 1 <= peer_addresses_day <= wide_addresses_day');
  if (!int(l.dust_usd_micro, 1) || !int(l.min_usd_micro, l.dust_usd_micro) || l.min_usd_micro > caps[0]) return bad('limits: whole micro-USD with 0 < dust <= min <= single');
  if (!int(l.account_small_credits_day, 1) || !int(l.small_credits_day, l.account_small_credits_day, 100_000)) return bad('limits: 0 < account_small_credits_day <= small_credits_day <= 100000');
  if (!int(t.stable_deviation_permille, 1, 100)) return bad('stable_deviation_permille must be 1-100');
  if (t.final_only !== undefined && typeof t.final_only !== 'boolean') return bad('final_only must be true or false');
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
  return null;
}
