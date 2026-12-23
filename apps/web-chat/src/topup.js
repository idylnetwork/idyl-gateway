// "Pay from my wallet": finds the wallets this browser has by their own standards (EIP-6963 for Ethereum-type networks,
// Wallet Standard for Solana), builds one transfer to the address the gateway checked, and hands it to the wallet, which
// shows it again and signs. The page holds no key and talks to no network: a Solana blockhash comes from the gateway.
// No DOM here. Amounts are whole numbers of the token's smallest unit (BigInt), never floating point.

export const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SOLANA_CHAIN = 'solana:mainnet';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'; // Solana's newer token program; the older one comes with the kit

const fail = (text) => Object.assign(new Error(text), { said: true });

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

// ------------------------------------------------------------------------------------------------ Ethereum-type networks

/** The wallets that announce themselves (EIP-6963): [{ id, name, provider }], each once. */
export function evmWallets(w = globalThis, wait = 150) {
  return new Promise((resolve) => {
    const found = new Map();
    const on = (e) => {
      const { info, provider } = e.detail ?? {};
      if (typeof info?.uuid === 'string' && typeof info.name === 'string' && typeof provider?.request === 'function' && !found.has(info.uuid)) found.set(info.uuid, { id: info.uuid, name: info.name.slice(0, 40), provider });
    };
    w.addEventListener('eip6963:announceProvider', on);
    w.dispatchEvent(new w.Event('eip6963:requestProvider'));
    setTimeout(() => {
      w.removeEventListener('eip6963:announceProvider', on);
      resolve([...found.values()]);
    }, wait);
  });
}

/** ERC-20 transfer(address,uint256): its selector and two 32-byte words. */
export function erc20Transfer(to, atomic) {
  if (!EVM_ADDRESS.test(to) || atomic <= 0n || atomic >= 1n << 256n) throw new Error('transfer');
  return `0xa9059cbb${to.slice(2).toLowerCase().padStart(64, '0')}${atomic.toString(16).padStart(64, '0')}`;
}
/** The one transaction the page ever asks for: the coin to the address, or the token contract's transfer to it. */
export function evmTransaction({ from, to, chainId, contract, atomic }) {
  if (!EVM_ADDRESS.test(from) || !EVM_ADDRESS.test(to) || !(contract === null || EVM_ADDRESS.test(contract)) || !Number.isSafeInteger(chainId) || atomic <= 0n) throw new Error('transaction');
  const chain = `0x${chainId.toString(16)}`;
  return contract === null ? { from, to, chainId: chain, value: `0x${atomic.toString(16)}` } : { from, to: contract, chainId: chain, value: '0x0', data: erc20Transfer(to, atomic) };
}

/** → transaction hash. Throws an Error with a sentence for the person (said: true) or the wallet's own. */
export async function payEvm({ provider, network, asset, to, atomic }) {
  const want = `0x${network.chain_id.toString(16)}`;
  const [from] = (await provider.request({ method: 'eth_requestAccounts' })) ?? [];
  if (!EVM_ADDRESS.test(from ?? '')) throw fail('The wallet gave no account to pay from.');
  const chain = async () => String(await provider.request({ method: 'eth_chainId' })).toLowerCase();
  if ((await chain()) !== want) {
    try {
      await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: want }] });
    } catch (e) {
      if (e?.code === 4902 || e?.data?.originalError?.code === 4902) throw fail(`Your wallet does not have ${network.name} yet. Add it in the wallet’s own network list, then try again.`);
      throw e;
    }
    if ((await chain()) !== want) throw fail(`The wallet is not on ${network.name}. Nothing was sent.`);
  }
  const hash = await provider.request({ method: 'eth_sendTransaction', params: [evmTransaction({ from, to, chainId: network.chain_id, contract: asset.contract, atomic })] });
  return typeof hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(hash) ? hash : null;
}

// ------------------------------------------------------------------------------------------------ Solana

/** The Solana wallets registered by Wallet Standard that can send a transaction. `deps`: vendor/topup-deps.js. */
export function solanaWallets(deps) {
  return deps.getWallets().get()
    .filter((x) => x.features['standard:connect'] && x.features['solana:signAndSendTransaction'] && x.chains.includes(SOLANA_CHAIN))
    .map((x) => ({ id: x.name, name: String(x.name).slice(0, 40), wallet: x }));
}

/**
 * The transfer as unsigned transaction bytes. A coin: one System transfer. A token: the address's own token account is
 * made if it is missing (the sender pays its deposit), then transferChecked, which names the token and its decimals.
 */
export async function solanaTransaction(deps, { from, to, contract, program = 'spl-token', decimals, atomic, blockhash, lastValidBlockHeight }) {
  if (![from, to, ...(contract === null ? [] : [contract])].every((x) => SOLANA_ADDRESS.test(x)) || from === to || atomic <= 0n || atomic >= 1n << 64n) throw new Error('transaction');
  const payer = deps.createNoopSigner(deps.address(from));
  const owner = deps.address(to);
  let steps;
  if (contract === null) steps = [deps.getTransferSolInstruction({ source: payer, destination: owner, amount: atomic })];
  else {
    const mint = deps.address(contract);
    const tokenProgram = program === 'token-2022' ? deps.address(TOKEN_2022) : deps.TOKEN_PROGRAM_ADDRESS;
    const [source] = await deps.findAssociatedTokenPda({ owner: payer.address, mint, tokenProgram });
    const [ata] = await deps.findAssociatedTokenPda({ owner, mint, tokenProgram });
    steps = [
      deps.getCreateAssociatedTokenIdempotentInstruction({ payer, ata, owner, mint, tokenProgram }),
      deps.getTransferCheckedInstruction({ source, mint, destination: ata, authority: payer, amount: atomic, decimals }, { programAddress: tokenProgram }),
    ];
  }
  let m = deps.createTransactionMessage({ version: 0 });
  m = deps.setTransactionMessageFeePayer(payer.address, m);
  m = deps.setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight: BigInt(lastValidBlockHeight) }, m);
  m = deps.appendTransactionMessageInstructions(steps, m);
  return new Uint8Array(deps.getTransactionEncoder().encode(deps.compileTransaction(m)));
}

/** → signature (base58). `params`: () → { blockhash, last_valid_block_height }, asked for as late as possible. */
export async function paySolana({ deps, wallet, asset, to, atomic, params }) {
  const { accounts } = await wallet.features['standard:connect'].connect();
  const account = accounts.find((a) => a.chains.includes(SOLANA_CHAIN) && a.features.includes('solana:signAndSendTransaction')) ?? accounts[0];
  if (!account) throw fail('The wallet gave no account to pay from.');
  if (account.address === to) throw fail('This wallet is the address itself.');
  const p = await params();
  const transaction = await solanaTransaction(deps, { from: account.address, to, contract: asset.contract, program: asset.program, decimals: asset.decimals, atomic, blockhash: p.blockhash, lastValidBlockHeight: p.last_valid_block_height });
  const [out] = await wallet.features['solana:signAndSendTransaction'].signAndSendTransaction({ account, chain: SOLANA_CHAIN, transaction });
  return out?.signature?.length === 64 ? deps.getBase58Decoder().decode(out.signature) : null;
}

/** A wallet's failure as a sentence. Its own text is not shown: any site script or wallet could have written it. */
export function walletProblem(e) {
  if (e?.said) return e.message;
  if (e?.code === 4001 || /reject|denied|cancel/i.test(String(e?.message))) return 'You closed the request in your wallet. Nothing was sent.';
  return 'The wallet did not send the payment. Check in the wallet whether anything left it before you try again.';
}

// ------------------------------------------------------------------------------------------------ links

const EXPLORER = {
  1: 'https://etherscan.io/tx/', 56: 'https://bscscan.com/tx/', 8453: 'https://basescan.org/tx/', 42161: 'https://arbiscan.io/tx/',
  tron: 'https://tronscan.org/#/transaction/', ton: 'https://tonviewer.com/transaction/', solana: 'https://solscan.io/tx/', bitcoin: 'https://mempool.space/tx/', litecoin: 'https://litecoinspace.org/tx/',
};
/** The public page of a transaction, from this list only (never a link the payment service gave), or null. */
export function explorerUrl(network, txid) {
  const base = network ? EXPLORER[network.chain_id ?? network.network] : null;
  return base && /^[A-Za-z0-9]{32,128}$/.test(txid ?? '') ? base + txid : null;
}
