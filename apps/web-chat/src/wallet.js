// Sign-in with a Solana wallet in this browser (same account as Desktop). The gateway makes the message
// (login.wallet.challenge), the wallet signs it here, and the signature goes back to the gateway inside the sealed
// envelope (login.wallet.verify); the session the gateway returns comes inside the sealed answer. The page signs
// nothing but IDYL's own sign-in message for the address the wallet gave (the same check as idylnetwork.com's
// sign-in page, apps/web/assets/sign-in.js).

/**
 * The ledger's sign-in message, line by line (services/ledger accounts.js walletMessage), for `host`: the page asks
 * with `surface: 'web'` (protocol v0.10), so the message names this page's own address (location.host, e.g.
 * gw.idylnetwork.com) in its domain and URI lines, and the wallet shows the address the person is on.
 */
export function messageRe(host) {
  if (typeof host !== 'string' || !/^[a-z0-9.-]+(?::\d{1,5})?$/.test(host)) return null;
  const d = host.replace(/\./g, '\\.');
  return new RegExp(`^${d} wants you to sign in with your Solana account:\\n([1-9A-HJ-NP-Za-km-z]{32,44})\\n\\nIDYL sign-in\\. Signing is free and moves no funds\\.\\n\\nURI: https:\\/\\/${d}\\nVersion: 1\\nChain ID: mainnet\\nNonce: [0-9a-f]{32}\\nIssued At: (\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z)$`);
}
/** The site's message (idylnetwork.com, Desktop's sign-in page), kept for the test that both stay one format. */
export const MESSAGE_RE = /^idylnetwork\.com wants you to sign in with your Solana account:\n([1-9A-HJ-NP-Za-km-z]{32,44})\n\nIDYL sign-in\. Signing is free and moves no funds\.\n\nURI: https:\/\/idylnetwork\.com\nVersion: 1\nChain ID: mainnet\nNonce: [0-9a-f]{32}\nIssued At: (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/;

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = `1${out}`; }
  return out;
}

/** The wallets this browser has, by the objects they put on the page; one that only imitates another is listed once. */
export function wallets(w = globalThis) {
  const found = [['phantom', 'Phantom', w.phantom?.solana], ['solflare', 'Solflare', w.solflare], ['backpack', 'Backpack', w.backpack], ['solana', 'your wallet', w.solana]];
  const seen = new Set();
  return found.filter(([, , x]) => x && typeof x.connect === 'function' && typeof x.signMessage === 'function' && !seen.has(x) && seen.add(x)).map(([id, name, x]) => ({ id, name, wallet: x }));
}

/**
 * signIn(gateway, wallet) → session result { session, expires_at, account_id, created? }. Throws Error with a user
 * sentence (and .code when the gateway refused).
 */
export async function walletSignIn(gateway, wallet, host = globalThis.location?.host) {
  const re = messageRe(host);
  if (!re) throw new Error('This page’s address cannot be used for wallet sign-in.');
  const r = await wallet.connect();
  const key = r?.publicKey || wallet.publicKey;
  const address = key ? key.toString() : '';
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) throw new Error('Your wallet gave an address IDYL cannot use. Try another wallet.');
  const ch = await gateway.op('login.wallet.challenge', { chain: 'solana', address, surface: 'web' });
  const m = re.exec(ch?.challenge ?? '');
  if (!m || m[1] !== address) throw new Error('The sign-in message from IDYL’s gateway is not the one this page signs. Nothing was signed.');
  const s = await wallet.signMessage(new TextEncoder().encode(ch.challenge), 'utf8');
  const sig = new Uint8Array(s?.signature || s);
  if (sig.length !== 64) throw new Error('The wallet did not return a signature this page understands. Try another wallet.');
  return gateway.op('login.wallet.verify', { chain: 'solana', address, challenge: ch.challenge, signature: base58(sig) });
}
