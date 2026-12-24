// What a payment service's event says, as far as it is the contract's: pure reading, no state, no money (topup.js, books.js).
import { createHash } from 'node:crypto';
import { contractKey } from './config.js';

export const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
export const ACCOUNT = /^[0-9a-f]{32}$/;
export const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/; // every one of them is also an id admin.js takes
export const DEPOSIT_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const NETWORK = /^[a-z][a-z0-9-]{0,31}$/;
export const DIGITS = /^(0|[1-9][0-9]{0,77})$/;
export const TXID = /^[A-Za-z0-9:_+/=-]{1,128}$/;
export const KEY = /^[\x21-\x7b\x7d\x7e]{1,128}$/; // no '|', the separator below
export const str = (v, re) => typeof v === 'string' && re.test(v);

/** The corrections of the contract that settle by themselves. */
export const GONE = 'not_on_chain_any_more';
export const AGAIN = 'on_chain_again';
export const DIFFERS = 'final_amount_differs';

/** One spelling of an address or contract for comparison. */
export function addressKey(family, a) {
  if (family === 'evm') return a.toLowerCase();
  if (family === 'ton' && a.length === 48) {
    const raw = Buffer.from(a, 'base64url');
    return `${raw[1] === 0 ? 0 : -1}:${raw.subarray(2, 34).toString('hex')}`;
  }
  return family === 'ton' ? a.toLowerCase() : a;
}
/** The on-chain transfer itself, whatever event id it comes under. */
export const identityOf = (d) => sha(`${d.network}|${/^0x/i.test(d.txid) ? d.txid.toLowerCase() : d.txid}|${d.event_key}`).slice(0, 32);
export const transferOf = (d) => (plain(d) && str(d.network, NETWORK) && str(d.txid, TXID) && str(d.event_key, KEY) ? identityOf(d) : null);
/** An event's id as the last one read is remembered, whatever the service sent there. */
export const markOf = (ev) => (typeof ev?.id === 'string' ? ev.id.slice(0, 200) : null);
/** Whatever an event carries, as a hash. Content that cannot even be written out again (absurd nesting) has one fixed hash. */
export const contentOf = (ev) => {
  try {
    return sha(JSON.stringify([ev.id ?? null, ev.type ?? null, ev.data ?? null])).slice(0, 16);
  } catch {
    return 'unreadable';
  }
};

/** The money-relevant content of a deposit.credited event, or null when it is not the contract's. */
export function creditOf(ev) {
  const d = ev.data?.deposit;
  if (!plain(d) || !str(d.id, DEPOSIT_ID) || !transferOf(d)) return null;
  if (!str(d.customer_external_id, ACCOUNT) || d.customer_external_id !== ev.data.customer_external_id) return null;
  if (d.status !== 'credited' || d.frozen !== false || d.reversed === true || !str(d.amount_atomic, DIGITS) || d.amount_atomic === '0') return null;
  if (!(d.token_contract === null || str(d.token_contract, /^[A-Za-z0-9:_-]{1,128}$/)) || !str(d.to_address, /^[A-Za-z0-9:_-]{1,128}$/)) return null;
  if (!plain(d.usd) || !str(d.usd.usd_micros, DIGITS) || !str(d.usd.rate_e8, DIGITS)) return null;
  const amount = Number(d.usd.usd_micros);
  if (!Number.isSafeInteger(amount)) return null;
  const c = {
    account: d.customer_external_id, amount, network: d.network, contract: d.token_contract, decimals: d.decimals, atomic: BigInt(d.amount_atomic),
    rate: d.usd.rate_e8, to: d.to_address, txid: d.txid, deposit: d.id, identity: identityOf(d),
  };
  // which payment it is; its value is not in it: a restored service prices the same payment anew (contract 7.1)
  c.digest = sha(JSON.stringify([c.account, c.network, c.contract === null ? null : contractKey(c.contract), c.to, c.identity])).slice(0, 16);
  return c;
}
/**
 * A correction of the network's: its deposit, its reason, signed amount, and `late`: the deposit was final before. Null: one a
 * person wrote, or unreadable.
 */
export function fixOf(ev) {
  const x = ev.data?.correction;
  if (!plain(ev.data?.deposit) || !plain(x) || typeof x.after_final !== 'boolean' || ![GONE, AGAIN, DIFFERS].includes(x.reason) || !str(x.usd_micros, /^(0|-?[1-9][0-9]{0,15})$/) || !str(x.amount_atomic, /^(0|-?[1-9][0-9]{0,77})$/)) return null;
  const of = creditOf({ data: { ...ev.data, deposit: { ...ev.data.deposit, frozen: false, reversed: false, status: 'credited' } } });
  const amount = Number(x.usd_micros);
  if (!of || !Number.isSafeInteger(amount) || (x.reason === GONE && amount > 0) || (x.reason === AGAIN && amount < 0)) return null;
  const atomic = BigInt(x.amount_atomic);
  if ((atomic > 0n && amount < 0) || (atomic < 0n && amount > 0)) return null;
  return { of, reason: x.reason, late: x.after_final, amount, atomic };
}
/** What `atomic` units are worth in micro-USD at `rate`, rounded towards zero. */
export const worth = (atomic, decimals, rate) => Number((atomic * BigInt(rate)) / 10n ** BigInt(decimals + 2));
/** What a notice about a deposit is about, as far as it can be read. */
export function aboutOf(ev) {
  const d = plain(ev.data?.deposit) ? ev.data.deposit : {};
  const usd = ev.type === 'deposit.corrected' ? ev.data?.correction?.usd_micros : d.usd?.usd_micros;
  const amount = str(usd, /^-?[1-9][0-9]{0,15}$/) ? Number(usd) : null;
  const account = ev.data?.customer_external_id;
  return {
    account: str(account, ACCOUNT) ? account : null, amount: Number.isSafeInteger(amount) ? amount : null, network: str(d.network, NETWORK) ? d.network : null,
    txid: str(d.txid, TXID) ? d.txid : null, deposit: str(d.id, DEPOSIT_ID) ? d.id : null,
  };
}

/** The highest price of a coin that is believed, 1e-8 USD: of IDYL's own token the operator's, never above the signed one. */
export const mostRate = (asset) => BigInt(asset.max_rate_e8 ?? asset.max_rate_usd * 100_000_000);

/** The tokens of the measured config, and what does not agree in a value by them. */
export function valueRules(config) {
  // an asset marked `disabled` is a name kept for later: no contract, nothing accepted, nothing shown
  const assetsOf = new Map(config.networks.map((n) => [n.network, new Map(n.assets.filter((a) => !a.disabled).map((a) => [contractKey(a.contract), a]))]));
  const assetOf = (c) => {
    const a = assetsOf.get(c.network)?.get(contractKey(c.contract));
    return a && a.decimals === c.decimals ? a : null;
  };
  let own = null; // the contract of IDYL's own token, once the operator has named it (own-token.js)
  return {
    assetsOf,
    assetOf,
    /** IDYL's own token as one more of `network`'s: `asset` in the config's form, or null. */
    setOwn(network, asset) {
      if (!asset) return;
      own = [network, contractKey(asset.contract)];
      assetsOf.get(network).set(own[1], asset);
    },
    isOwn: (c) => own !== null && c.network === own[0] && c.contract !== null && contractKey(c.contract) === own[1],
    /** Null: `amount` micro-USD is what `atomic` units are worth at a believable price. `terms`: how many rounded values it is the sum of. */
    problem({ amount, atomic, rate, ...c }, terms = 1) {
      const asset = assetOf(c);
      if (!asset) return 'price_out_of_range'; // the config no longer has this token: no price of it is believed
      const scale = 10n ** BigInt(asset.decimals + 2); // atomic × (USD × 1e8) / 10^decimals / 100 = micro-USD
      const diff = BigInt(amount) * scale - atomic * BigInt(rate);
      const slack = BigInt(terms) * scale;
      if (diff > slack || diff < -slack) return 'usd_mismatch';
      const r = BigInt(rate);
      // a stablecoin below 1 USD is fine: the service values it off its peg at the market, and that creates no money
      const most = asset.stable ? 100_000_000n + BigInt(config.stable_deviation_permille) * 100_000n : mostRate(asset);
      return r < 1n || r > most ? 'price_out_of_range' : null;
    },
  };
}
