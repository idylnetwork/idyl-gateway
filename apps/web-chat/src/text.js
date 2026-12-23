// Words the web chat shows. Gateway-check and refusal texts follow Desktop's (apps/desktop/src/main/pilot/text.js) so
// both say the same thing for the same code. Public text: names no provider, host or person (R13, R16).

// R-K2: the browser checks the gateway's signed evidence for each answer but does not re-check the provider's
// hardware chain itself (Desktop does), so the web chat's label says who verified it.
export const LABEL_TEXT = Object.freeze({ verified: 'Verified by the gateway', unverified: 'Unverified', cut: 'Cut off' });
export const LABEL_TITLE = Object.freeze({
  verified: 'IDYL’s verified gateway checked the provider’s proof for this answer and signed the evidence; this page checked that signature. This browser does not re-check the provider’s hardware chain itself (IDYL Desktop does).',
});
/** The empty chat's line: no more than WEB_LABEL allows (R12). */
export const EMPTY_TEXT = 'Your message is encrypted in this browser and sealed to IDYL’s verified gateway, so only that enclave can open it. This page’s code is served by IDYL: see “What this page checks”.';

export const GRADE_LABEL = 'Privacy grade';
/** R-C2: the grade of the route that served an answer, from its signed evidence. An answer without one says nothing. */
export const GRADE_TEXT = Object.freeze({
  e2e: 'End-to-end: on the provider’s side, your request was decrypted inside the model’s own enclave.',
  relay: 'Relay: the provider’s gateway enclave, which was verified, decrypted your request and passed it on to the model. The model server behind it is not checked for each request.',
});
export const PROOF_TEXT = Object.freeze({
  valid: 'The provider’s end-of-answer proof matched the answer as received.',
  channel_only: 'This route’s proof is its pinned, verified channel.',
  invalid: 'The end-of-answer proof did not match the answer. Treat this answer as unverified.',
  missing: 'The end-of-answer proof could not be fetched. Treat this answer as unverified.',
  none_partial: 'The answer was cut off, so it has no end-of-answer proof.',
});

/** R-K1: the label of an answer from the proof the gateway passed on at its end. */
export function answerLabel({ proof = null, final = false } = {}) {
  if (!final || proof === 'none_partial') return 'cut';
  if (proof === 'valid' || proof === 'channel_only') return 'verified';
  return 'unverified';
}

/** G0 failed: why nothing was sent (system-logic 7). */
export const GATEWAY_CHECK_TEXT = Object.freeze({
  g0_unreachable: 'IDYL’s gateway cannot be reached. Check your connection.',
  g0_quote: 'The gateway’s hardware attestation is not valid.',
  g0_tcb: 'The gateway’s hardware security level is outside IDYL’s policy.',
  g0_event_log: 'The gateway’s boot record does not match its attestation.',
  g0_release: 'The gateway is running software that is not on IDYL’s signed release list.',
  g0_list_signature: 'IDYL’s release list is not signed with IDYL’s release key.',
  g0_list_expired: 'IDYL’s release list has expired.',
  g0_list_version: 'The gateway offered an older release list than this browser has already seen.',
  g0_report_data: 'The gateway’s keys are not bound to its attestation.',
  g0_code: 'The code the gateway is running does not match its signed release.',
  g0_store: 'This browser’s saved gateway checks cannot be read, so nothing is sent.',
  draining: 'IDYL’s gateway is restarting. Try again shortly.',
  unknown: 'The gateway could not be verified.',
});
export const gatewayCheckText = (code) => GATEWAY_CHECK_TEXT[code] || GATEWAY_CHECK_TEXT.unknown;

export const REFUSAL_TEXT = Object.freeze({
  auth_failed: 'You are signed out. Sign in again to continue.',
  suspended: 'This account is suspended.',
  no_funds: 'Your balance is too low for this request. The price of the longest possible answer is set aside first; only what is used is charged. A cheaper model may still work.',
  agent_cap: 'This conversation has reached its spending cap. Raise the cap to continue.',
  no_route: 'This model is not available right now. You were not charged.',
  price_changed: 'The price of this model went up before this message was accepted, so it was not sent on. You were not charged. The new price is shown now: send the message again to use it.',
  provider_check_failed: 'The provider’s secure enclave could not be verified, so nothing was forwarded. You were not charged.',
  provider_refused: 'The model’s provider refused this request.',
  rate_limited: 'Too many requests right now, so this message was not answered. You were not charged. Send it again in a moment.',
  first_token_timeout: 'The model did not start answering in time.',
  anchor_unavailable: 'IDYL cannot take new requests right now. Try again shortly.',
  draining: 'IDYL is restarting its gateway. Try again in a few minutes.',
  in_progress: 'This request is still being answered.',
  envelope_expired: 'The request took too long to reach IDYL. Send it again.',
  bad_request: 'The request was not accepted.',
  unknown_op: 'This page is out of date. Reload it to continue.',
  unknown_task: 'This conversation’s budget is no longer open. Send the message again.',
  task_closed: 'This conversation’s budget is no longer open. Send the message again.',
  cap_below_used: 'The cap is below what this conversation has already spent.',
  session_required: 'Sign in to do this.',
  topup_unavailable: 'Adding funds with crypto is not available right now. Try again in a few minutes.',
  topup_address_limit: 'No new address can be made today for this account or this internet connection. An address you already have still works. Try again tomorrow.',
  unknown_request: 'IDYL no longer has an answer for this request.',
  internal: 'IDYL’s gateway had a problem with this request.',
  bad_envelope: 'IDYL’s gateway could not open this request. Send it again.',
  total_timeout: 'The answer reached the 10-minute limit and was cut off.',
  provider_error: 'The model failed while answering, so the answer was cut off.',
  bad_evidence: 'The answer’s evidence did not check out. Treat this answer as unverified.',
  cut: 'The connection broke, so the answer was cut off.',
});
/** One line beside the message box when a conversation's model costs more than it did there before. */
export const dearerText = (name, is, was) => `${name} costs more now, per 1M tokens: input ${is[0]}, cached ${is[1]}, output ${is[2]} (was ${was[0]}, ${was[1]}, ${was[2]}).`;

export const refusalText = (code) => REFUSAL_TEXT[code] || GATEWAY_CHECK_TEXT[code] || 'The request was refused.';

export const SIGNING_OUT = 'Signing out…';
export const SIGNED_OUT = 'You are signed out.';
/** The page forgot the sign-in, but the gateway did not confirm that it ended. */
export const SIGN_OUT_UNSURE = 'This page has forgotten your sign-in, but IDYL’s gateway did not confirm that it ended, so it may still be valid there. To end it, sign in again and use “Sign out everywhere” in Settings.';

export const DESKTOP_URL = 'https://idylnetwork.com/download.html';
export const BETA_BADGE = 'Beta';
export const BETA_MAIL = 'info@idylnetwork.com';
export const betaMailUrl = (accountId) => `mailto:${BETA_MAIL}?subject=${encodeURIComponent('IDYL beta access')}&body=${encodeURIComponent(`Please add beta balance to my IDYL account.\n\nAccount ID: ${accountId}\n`)}`;
export const HISTORY_NOTE = 'Kept only in this browser, never on IDYL’s servers. Any page served on this address can read what is kept here. Signing out keeps them; Delete all removes them.';
export const KEPT_HERE = 'Chats are kept only in this browser. We don’t store them.';
export const NOT_KEPT = 'Not kept: gone when you close or reload this tab';
export const NO_ANSWER_TEXT = 'The model ended without writing an answer.';
export const DELETED_ELSEWHERE = 'This conversation was deleted from this browser. What you still see here is not kept.';
export const NOT_SAVED = 'This browser could not save the change.';
export const STILL_ANSWERING = 'An answer is still coming in. Stop it first.';
export const SW_WARNING = 'This browser had a background script (service worker) installed for this address. This page never installs one, so other code served here did. It has been removed. If this keeps happening, stop using the web chat and tell IDYL.';
export const RECOVERY_NOTICE = 'Your sign-in methods are the only way into this account. If you lose all of them, the account and its balance cannot be recovered, not even by IDYL support.';
export const WALLET_NOTE = 'IDYL never asks for your wallet’s secret key or recovery phrase. You sign one message in your own wallet; signing is free and moves no funds.';

/** R12 / R-K3: the label every visit shows. */
export const WEB_LABEL = 'This page’s code is served by IDYL. Your browser cannot check that code itself, so the web chat is trusted like IDYL. For the strongest guarantee, use IDYL Desktop.';

/** The "Verify this page" panel: what the page checked, what a browser cannot check, and how anyone can check more. */
export const VERIFY_TEXT = Object.freeze({
  title: 'What this page checks',
  checked: [
    'Before sending anything, this page checked the gateway’s hardware proof (an Intel TDX quote) against IDYL’s release list, signed with IDYL’s release key, which is part of this page.',
    'It checked that the gateway runs the exact code of that signed release, and that the encryption key it uses is bound to that proof.',
    'Every message is encrypted in this browser to that key with post-quantum hybrid encryption, and only the verified gateway enclave can open it. Your sign-in session travels inside the same encryption.',
    'Each answer comes with evidence signed by the verified gateway; this page checks it before marking the answer Verified.',
  ],
  cannot: [
    'A web page cannot check its own code. This page is served by IDYL’s gateway, so you trust IDYL for it. IDYL Desktop does not have this limit.',
    'A browser does not show which key the secure connection uses, so this page cannot pin it to the attested key as Desktop does. Your messages are still encrypted to the attested key inside that connection.',
    'On some routes the provider’s gateway enclave decrypts your message and passes it on to the model. IDYL’s gateway verifies that enclave, but the model server behind it is not checked for each request.',
    'Provider evidence is kept with each answer; this browser does not re-check the provider’s hardware chain itself (Desktop does).',
  ],
  howTitle: 'Check it from outside',
  how: [
    'The gateway’s source, including every file of this page, is public and builds reproducibly; the release named below covers all of it.',
    'The list of this page’s files and their hashes is at /v1/web-manifest; compare them with the public source of the same release.',
    'Every certificate ever issued for this address is in the public Certificate Transparency logs; each one should carry the TLS key named below.',
  ],
});

export const SIMULATED_BADGE = 'Local test gateway: simulated hardware check, test money only';
export const EXAMPLE_PROMPTS = Object.freeze([
  'Draft a short, polite note asking my landlord to fix the heating.',
  'Explain what a secure enclave is in two paragraphs.',
  'Give me three ideas for a quick weeknight dinner.',
]);
