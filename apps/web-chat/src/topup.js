// The numbers and links of Billing's "Top up". No DOM, no network, no wallet: a payment is sent by the person, in their own
// wallet or exchange. Amounts are whole numbers of the coin's smallest unit (BigInt), never floating point.

// R-FC6/7. One new text chat at customer prices in microdollars per million tokens.
// Round each question and reply together, exactly as the ledger does.
function exampleCost(priceIn, priceOut) {
  if (![priceIn, priceOut].every((v) => Number.isSafeInteger(v) && v > 0)) return null;
  return Number((700n * BigInt(priceIn) + 1_000n * BigInt(priceOut) + 999_999n) / 1_000_000n);
}

export function everydayMessages(priceIn, priceOut) {
  const perReply = exampleCost(priceIn, priceOut);
  if (!perReply) return null;
  const count = 10_000_000 / perReply;
  return count >= 1 ? Math.round(Number(count.toPrecision(2))) : null;
}

/** The caller supplies two available choices from the same privacy group and tier. */
export function pairPrice(bestIn, bestOut, everydayIn, everydayOut) {
  const best = exampleCost(bestIn, bestOut);
  const everyday = exampleCost(everydayIn, everydayOut);
  if (!best || !everyday) return null;
  const ratio = Number((best / everyday).toPrecision(2));
  const label = ratio === 1 ? 'Similar prices' : `Best ≈ ${ratio}× Everyday’s price`;
  const words = ratio === 1 ? 'Both cost about the same' : `Best costs about ${ratio} times as much as Everyday`;
  return { label, detail: words + ' for the same example question and reply. Length and rates vary.' };
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
export function messagePrice(priceIn, priceOut) {
  const micro = exampleCost(priceIn, priceOut);
  if (!micro) return null;
  const price = micro < 10 ? '<$0.01' : '≈' + usd.format(micro / 1_000);
  return {
    label: price + ' / 1k messages',
    detail: price + ' for 1,000 new chats, each with 700 uncached input tokens and 1,000 output tokens including reasoning. Length and rates vary.',
  };
}

/** What a person typed as a token amount → atomic units, or null. No signs, no exponents, no thousands separators. */
export function toAtomic(text, decimals) {
  const m = /^(\d{1,30})(?:\.(\d*))?$/.exec(String(text).trim());
  if (!m || (m[2] ?? '').length > decimals) return null;
  const n = BigInt(m[1] + (m[2] ?? '').padEnd(decimals, '0'));
  return n > 0n ? n : null;
}
/** Atomic units → the exact number a person reads. */
export function fromAtomic(atomic, decimals) {
  const s = BigInt(atomic).toString().padStart(decimals + 1, '0');
  const frac = decimals ? s.slice(-decimals).replace(/0+$/, '') : '';
  return (decimals ? s.slice(0, -decimals) : s) + (frac ? `.${frac}` : '');
}

const EXPLORER = {
  1: 'https://etherscan.io/tx/', 56: 'https://bscscan.com/tx/', 8453: 'https://basescan.org/tx/', 42161: 'https://arbiscan.io/tx/',
  tron: 'https://tronscan.org/#/transaction/', ton: 'https://tonviewer.com/transaction/', solana: 'https://solscan.io/tx/', bitcoin: 'https://mempool.space/tx/', litecoin: 'https://litecoinspace.org/tx/',
};
/** The public page of a transaction, from this list only (never a link the payment service gave), or null. */
export function explorerUrl(network, txid) {
  const base = network ? EXPLORER[network.chain_id ?? network.network] : null;
  return base && /^[A-Za-z0-9]{32,128}$/.test(txid ?? '') ? base + txid : null;
}
