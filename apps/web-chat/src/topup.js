// The numbers and links of Billing's "Top up". No DOM, no network, no wallet: a payment is sent by the person, in their own
// wallet or exchange. Amounts are whole numbers of the coin's smallest unit (BigInt), never floating point.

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
