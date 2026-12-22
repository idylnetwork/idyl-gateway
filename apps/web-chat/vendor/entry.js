// Entry of browser-deps.js (build.mjs): everything the web chat takes from npm, in one browser module.
export { Buffer } from 'buffer';
export { sha256, sha384, sha512 } from '@noble/hashes/sha2.js';
export { hmac } from '@noble/hashes/hmac.js';
export { ed25519, x25519 } from '@noble/curves/ed25519.js';
export { gcm } from '@noble/ciphers/aes.js';
import * as dcapQvl from '@phala/dcap-qvl';
export { dcapQvl };
