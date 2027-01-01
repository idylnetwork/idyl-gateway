// Protocol adapter: the gateway's only door to packages/idyl-protocol (v0, frozen).
// Wire formats, codes, frame grammar, evidence and report_data all come from there; this file
// adds only the gateway's side of them: per-boot keys kept out of reach, opening an envelope into either a request
// or a plain/sealed refusal, and the frame shapes the pipeline emits. Nothing here changes idyl-protocol's formats.

import { randomBytes, createHash } from 'node:crypto';
import * as P from '../../../packages/idyl-protocol/src/index.js';

export { P };

/** Error codes (idyl-protocol's errors.js); every value is a key of P.ERROR_CODES. */
export const ERR = Object.freeze({
  REVERIFY: 'reverify', // plain 421: unknown key id (R-G2, G7 pre-boot envelope)
  BAD_ENVELOPE: 'bad_envelope', // plain 400
  DRAINING: 'draining', // plain 503 (section 4 Draining)
  EXPIRED: 'envelope_expired', // G7
  OTHER_RELEASE: 'wrong_release', // G7
  IN_PROGRESS: 'in_progress', // R-G8
  AUTH: 'auth_failed', // G1
  SUSPENDED: 'suspended', // G1
  NO_FUNDS: 'no_funds', // G2
  AGENT_CAP: 'agent_cap', // G6, R-A2
  NO_ROUTE: 'no_route', // G3, R-C4
  PROVIDER_CHECK: 'provider_check_failed', // G4
  PROVIDER_REFUSED: 'provider_refused',
  NOT_SENT: 'request_not_sent', // v0.19: our own check before sending (provider-tee OWN_REFUSALS.request)
  TOO_LONG: 'too_long', // v0.19: more than the model's context window
  RATE_LIMITED: 'rate_limited', // R-P7 (IDYL's own limit and the provider's)
  FIRST_TOKEN_TIMEOUT: 'first_token_timeout', // R-B3
  TOTAL_TIMEOUT: 'total_timeout', // a picture, or an answer that is not streamed
  PROVIDER_SILENT: 'provider_silent', // v0.24, R-B3
  GATEWAY_UPDATE: 'gateway_update', // v0.24, section 4 Draining
  PROVIDER_ERROR: 'provider_error',
  ANCHOR: 'anchor_unavailable', // R-G3.5
  BAD_REQUEST: 'bad_request',
  UNKNOWN_OP: 'unknown_op',
  UNKNOWN_REQUEST: 'unknown_request', // result op (R-B7)
  // v0.5 (ERROR_CODES_SINCE): a client below v0.5 gets bad_request instead (refuseEarly, errorCodeFor)
  UNKNOWN_TASK: 'unknown_task', // R-A2: no such task for this account (a foreign task too: no existence oracle)
  TASK_CLOSED: 'task_closed', // R-A2: the task is closed (section 4: pre-admission, 2026-12-15)
  CAP_BELOW_USED: 'cap_below_used', // R-A2, I9: task.update below spent + held
  // v0.11 (ERROR_CODES_SINCE): the account console's ops
  SESSION_REQUIRED: 'session_required',
  // v0.12 (ERROR_CODES_SINCE): crypto top-ups
  TOPUP_UNAVAILABLE: 'topup_unavailable',
  TOPUP_ADDRESS_LIMIT: 'topup_address_limit',
  PRICE_CHANGED: 'price_changed', // v0.13: the price is above the request's max_price
  UNKNOWN_KEY: 'unknown_key', // v0.14, R-U3: no such API key for this account (a foreign key too)
  KEY_LIMIT: 'key_limit', // v0.14, R-U3: the ledger's API_KEYS_*_MAX
  TERMS_NOT_CURRENT: 'terms_not_current', // v0.15: not the version of the Terms in force, or none is
  TERMS_REQUIRED: 'terms_required', // v0.15: topup.address before the Terms in force are accepted for top-ups
  CONSENT_REQUIRED: 'consent_required', // v0.23, R-O4: a model of grade open before this account said yes to the warning; v0.37: a picture of the open way without its own yes
  CONSENT_NOT_CURRENT: 'consent_not_current', // v0.23: not the version of the warning in force, or none is
  KEY_LIMIT_REACHED: 'key_limit_reached', // v0.14: the key's own monthly spending limit
  AUDIO_UNREADABLE: 'audio_unreadable', // v0.22, dictation only: no provider can read the recording
  NOTHING_HEARD: 'nothing_heard', // v0.22: no word was understood in it
  NO_PICTURE: 'no_picture', // v0.37, there too: the model answered in words and drew nothing (free)
  CONTENT_REFUSED: 'content_refused', // v0.37, the open way to draw only: the service declined what was asked for (free)
  CAPTCHA_UNSOLVABLE: 'captcha_unsolvable', // v0.27, captcha only: the captcha service could not solve it (free)
  NO_SIGHT: 'no_sight', // v0.25, R-V7: this model takes no pictures, or not now
  PICTURE_REFUSED: 'picture_refused', // v0.25, R-V7: a picture that cannot be used
  BUSY: 'busy', // v0.25, R-V4a: plain 503, no room for a body over 1 MiB now
  INTERNAL: 'internal',
});
for (const c of Object.values(ERR)) if (!P.ERROR_CODES[c]) throw new Error(`protocol adapter: unknown code ${c}`);

const HTTP_OF = { reverify: 421, bad_envelope: 400, draining: 503, busy: 503 };
/** A plain (unsealed) error: only where the gateway cannot or must not open the envelope. */
export function plainError(code) {
  return { status: HTTP_OF[code] ?? 400, body: { code } };
}

// ---------------------------------------------------------------------------------------------------------
// Boot keys (R-G2): generated at every boot, memory only. Private halves are reachable only through this module.

const PRIVATE = new WeakMap();

export function createBootKeys() {
  const hpke = P.xwingKeygen(); // X-Wing: ML-KEM-768 + X25519 (I8)
  const evidence = P.hybridKeygen(); // ed25519 + ML-DSA-65 (R-K2)
  const keys = Object.freeze({
    hpkePub: Buffer.from(hpke.publicKey),
    hpkePubB64: Buffer.from(hpke.publicKey).toString('base64'),
    keyIdHex: P.keyIdOf(hpke.publicKey),
    sigPub: evidence.publicKey,
    bootId: randomBytes(16).toString('hex'),
  });
  PRIVATE.set(keys, Object.freeze({ hpkeSecret: hpke.secretKey, evidence }));
  return keys;
}

const priv = (keys) => {
  const p = PRIVATE.get(keys);
  if (!p) throw new P.ProtocolError(ERR.REVERIFY);
  return p;
};

/**
 * Open a sealed body with this boot's key. Returns one of
 *   { request, requestHash, writer, nonce }         a well-formed request; `writer` seals its answer frames, `nonce` is what the first
 *                                                   of them begins with (a part of it may go ahead: gateway.js frameWriter `waiting`)
 *   { refuse: code, writer }                         opened but malformed: answer sealed with one error frame
 *   { plain: code }                                  cannot be opened (reverify / bad_envelope)
 */
export function openEnvelope(keys, body) {
  let kid;
  try {
    kid = P.envelopeKeyId(body);
  } catch {
    return { plain: ERR.BAD_ENVELOPE };
  }
  if (kid !== keys.keyIdHex) return { plain: ERR.REVERIFY };
  try {
    const { request, answer, requestHash } = P.openRequest(body, { hpkeSecret: priv(keys).hpkeSecret });
    const nonce = randomBytes(P.RESPONSE_NONCE_BYTES);
    return { request, requestHash, writer: P.createFrameWriter(answer, { responseNonce: nonce }), nonce };
  } catch (e) {
    if (e?.answer) return { refuse: e.code === ERR.UNKNOWN_OP ? ERR.UNKNOWN_OP : ERR.BAD_REQUEST, writer: P.createFrameWriter(e.answer) };
    return { plain: ERR.BAD_ENVELOPE };
  }
}

// ---------------------------------------------------------------------------------------------------------
// Evidence (R-K2): body per idyl-protocol's evidence.js, signed with this boot's evidence key.

/** proto: the client's version (idyl-protocol's requestProto); the body is built for it, so an older client never gets a later field. */
export function signEvidence(keys, body, proto) {
  return P.signEvidence({ type: 'idyl.evidence', v: 1, boot_id: keys.bootId, ...body }, priv(keys).evidence, { proto });
}

/** The settlement fields of idyl-protocol's frame shape, from the ledger's settlement (extra fields dropped). */
export function settlementFields(s) {
  const out = {
    request_id: s.request_id,
    charge: s.charge,
    quota_after: s.quota_after ?? 0,
    balance_after: Math.max(0, s.balance_after), // the ledger's may be below zero (a top-up taken back); the frame has no sign
    proof: s.proof ?? null,
    usage: { tokens_in: s.usage?.tokens_in ?? 0, tokens_out: s.usage?.tokens_out ?? 0, source: s.usage?.source ?? null, ...(s.usage?.tokens_cached > 0 ? { tokens_cached: s.usage.tokens_cached } : {}), ...(s.usage?.images > 0 ? { images: s.usage.images } : {}), ...(s.usage?.dictations > 0 ? { dictations: s.usage.dictations } : {}), ...(s.usage?.captchas > 0 ? { captchas: s.usage.captchas } : {}), ...(s.usage?.searches > 0 ? { searches: s.usage.searches } : {}) },
  };
  if (s.task) out.task = { task_id: s.task.task_id, budget_cap: s.task.budget_cap, spent: s.task.spent, held: s.task.held };
  return out;
}

/** G0 input: the attestation body (idyl-protocol's attestation.js shape). */
export function attestationBody({ keys, tlsSpkiSha256, quote, eventLog, appCompose, nonce, collateral = null, codeSha256 = null }) {
  const body = {
    v: 1,
    quote,
    event_log: eventLog,
    app_compose: appCompose,
    hpke_pub: keys.hpkePubB64,
    tls_spki: tlsSpkiSha256,
    sig_pub: keys.sigPub,
    boot_id: keys.bootId,
    key_id: keys.keyIdHex,
    nonce: nonce ?? null,
    collateral: collateral ?? null, // Intel-signed (collateral.js); null = the client fetches its own (S3)
  };
  // ?code=1 only (report_data v2, below): idyl-protocol's v1 AttestationResponse is a closed schema, so a client that did not ask
  // never sees the field
  if (codeSha256 !== null) body.code_sha256 = codeSha256;
  return body;
}

/**
 * report_data bound in the quote (G0): idyl-protocol's reportDataFor over this boot's keys, the TLS SPKI and the nonce
 * (v1); with codeSha256 (attestation ?code=1), the v2 preimage proposed for idyl-protocol, which adds the running
 * code's hash (code-hash.js) under its own domain:
 *   sha512("idyl/gateway-report/v2" ‖ 0x00 ‖ canonical({ boot_id, code_sha256, hpke_pub, nonce, sig_pub, tls_spki }))
 * Computed here until idyl-protocol ships it (then this calls its function, same bytes: test code-hash.test.js vector).
 */
export const REPORT_DATA_V2_DOMAIN = 'idyl/gateway-report/v2';
export function reportDataOf({ keys, tlsSpkiSha256, nonce, codeSha256 = null }) {
  const fields = { hpke_pub: keys.hpkePubB64, tls_spki: tlsSpkiSha256, sig_pub: keys.sigPub, boot_id: keys.bootId, nonce: nonce ?? null };
  if (codeSha256 === null) return P.reportDataFor(fields);
  return reportDataV2(fields, codeSha256);
}
export function reportDataV2({ hpke_pub, tls_spki, sig_pub, boot_id, nonce = null }, code_sha256) {
  if (!/^[0-9a-f]{64}$/.test(code_sha256)) throw new TypeError('report_data v2: code_sha256 is 64 lowercase hex');
  return createHash('sha512').update(REPORT_DATA_V2_DOMAIN).update(Buffer.from([0])).update(P.canonicalBytes({ boot_id, code_sha256, hpke_pub, nonce, sig_pub, tls_spki })).digest();
}
