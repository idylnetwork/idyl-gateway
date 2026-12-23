// Entry of ../topup-deps.js (../build.mjs): what the Billing page takes from npm, in a module of its own, loaded only
// when crypto top-ups are on. A QR encoder, the wallet discovery of Wallet Standard, and the pieces of the Solana kit
// that build one transfer. Nothing here talks to a network.
export { default as encodeQR } from 'qr';
export { getWallets } from '@wallet-standard/app';
export { address, compileTransaction, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions, getTransactionEncoder, getTransactionDecoder, getCompiledTransactionMessageDecoder, createNoopSigner, getBase58Decoder } from '@solana/kit';
export { getTransferSolInstruction } from '@solana-program/system';
export { findAssociatedTokenPda, getCreateAssociatedTokenIdempotentInstruction, getTransferCheckedInstruction, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
