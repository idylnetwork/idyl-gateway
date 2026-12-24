// Entry of ../topup-deps.js (../build.mjs): what the Billing page takes from npm, in a module of its own, loaded only
// when an address is shown. The QR encoder, nothing else: no wallet code belongs here.
export { default as encodeQR } from 'qr';
