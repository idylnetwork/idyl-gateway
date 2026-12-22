// G0: the client's full gateway check (system logic 5.1 G0; R-G1, R-G4 client checks, R-G6 client use, I7, I8).
// Pure: no I/O. verifyGatewayEvidence(...) → verified-gateway record (section 2.3), else throws ProtocolError with a
// g0_* code. Every step fails closed; the order below is the order of the checks.
//   1. release list: signature (g0_list_signature), expiry (g0_list_expired), version ≥ highest seen
//      (g0_list_version)                                                                  R-G1, R-G7
//   2. attestation shape and nonce echo (g0_quote, g0_report_data)                        G0
//   3. quote report (from the injected quote verifier) → evalTcb(list.tcb_policy) (g0_tcb)  R-G6
//   4. event log: replay(RTMR3) = quote rtmr3, release identity from the log, sha256(app_compose) = compose_hash
//      (g0_event_log)                                                                     G0, I7
//   5. (mrtd, rtmr0-2, compose_hash, app_id, kms_id) = one gateway entry of the list (g0_release); during an overlap
//      any listed gateway entry is accepted                                               R-G1, I7
//   6. code hash (g0_code): the attested compose names the code it runs (label idyl.code_sha256); then the attestation
//      (requested with ?code=1) must carry that code_sha256 and report_data must be v2 = reportDataV2For(..., code_sha256).
//      A compose without any code label is refused (g0_code), so report_data v1 is never accepted; only test
//      fixtures (allowUnlabelledCompose: true) accept one, with no code_sha256 and v1
//      reportDataFor(hpke_pub, tls_spki, sig_pub, boot_id, nonce). A compose with the TEST staging label (unless
//      allowStagingCompose: true, TEST builds), a malformed label or the placeholder label is refused.
//      report_data mismatch → g0_report_data                                              G0
//   7. TLS of the connection that carried the attestation: group ∈ HYBRID_TLS_GROUPS (g0_tls_group) and
//      sha256(DER SPKI) = attestation.tls_spki (g0_tls_spki)                              R-G4, I8
//      tlsUnobservable: true (web chat only): skipped, because a browser can read neither the group nor the SPKI
//      (R-G4: in web chat confidentiality rests on the HPKE envelope alone). Steps 1-6 are unchanged.
import crypto from 'node:crypto';
import {
  ProtocolError, verifyList, matchRelease, releaseHash, evalTcb, parseAttestation, reportDataFor, reportDataV2For, replayRtmr,
  codeLabelOf, isStagingComposeFile, PLACEHOLDER_CODE_SHA256,
  identityFromEventLog, HYBRID_TLS_GROUPS,
} from './protocol.js';

const LIST_REASON = { args: 'g0_list_signature', malformed: 'g0_list_signature', signature: 'g0_list_signature', expired: 'g0_list_expired', version: 'g0_list_version' };
const HEX48 = /^[0-9a-f]{96}$/;
const HEX64 = /^[0-9a-f]{128}$/;
const HEX32B = /^[0-9a-f]{64}$/;
const HEX16B = /^[0-9a-f]{32}$/;
const fail = (code, msg) => { throw new ProtocolError(code, `G0: ${msg}`); };
const sha256hex = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');

/** TLS check of one connection (R-G4, I8). Exported for the client: every connection is checked again. */
export function checkTls(tls, spki) {
  if (!tls || typeof tls.group !== 'string' || !HYBRID_TLS_GROUPS.includes(tls.group)) fail('g0_tls_group', 'TLS group is not hybrid post-quantum');
  if (typeof spki !== 'string' || tls.spki_sha256 !== spki) fail('g0_tls_spki', 'TLS SPKI does not match the attested tls_spki');
}

function checkQuoteReport(q) {
  if (!q || typeof q !== 'object') fail('g0_quote', 'no quote report');
  for (const k of ['mrtd', 'rtmr0', 'rtmr1', 'rtmr2', 'rtmr3']) if (typeof q[k] !== 'string' || !HEX48.test(q[k])) fail('g0_quote', `quote report: ${k}`);
  if (typeof q.report_data !== 'string' || !HEX64.test(q.report_data)) fail('g0_quote', 'quote report: report_data');
  if (!q.tcb || typeof q.tcb !== 'object') fail('g0_quote', 'quote report: tcb');
}

/**
 * verifyGatewayEvidence({ list, highestSeen, attestation, nonce, quoteReport, tls, releaseKeys, threshold, now, allowStagingCompose,
 *   allowUnlabelledCompose })
 *   list: signed release list doc; highestSeen: highest list version seen (store); attestation: GET /v1/attestation
 *   body; nonce: hex32 the client sent; quoteReport: the injected quote verifier's output for attestation.quote
 *   { mrtd, rtmr0..3, report_data, tcb }; tls: { group, spki_sha256 } of the attestation's connection; releaseKeys:
 *   accepted IDYL release public key(s) (hybrid JSON form, one or an array); threshold: distinct signers needed
 *   (default 1, pilot); now: ms.
 * → { release_hash, hpke_pub, tls_spki, sig_pub, boot_id, key_id, verified_at, list_version, list_expires_at }
 */
export function verifyGatewayEvidence({ list, highestSeen, attestation, nonce, quoteReport, tls, releaseKeys, threshold = 1, now, allowStagingCompose = false, allowUnlabelledCompose = false, tlsUnobservable = false }) {
  if (!Number.isSafeInteger(now)) throw new Error('verifyGatewayEvidence: now is required');
  // 1. Release list (R-G1, R-G7).
  const vl = verifyList(list, releaseKeys, { type: 'idyl.release-list', highestSeen, threshold, now });
  if (!vl.ok) fail(LIST_REASON[vl.reason] || 'g0_list_signature', `release list refused (${vl.reason})`);
  const body = vl.body;

  // 2. Attestation shape and nonce echo.
  if (typeof nonce !== 'string' || !HEX32B.test(nonce)) throw new Error('verifyGatewayEvidence: nonce must be hex32');
  try { parseAttestation(attestation); } catch { fail('g0_quote', 'attestation malformed'); }
  if (attestation.nonce !== nonce) fail('g0_report_data', 'attestation does not echo the client nonce');
  if (!HEX16B.test(attestation.boot_id)) fail('g0_quote', 'attestation boot_id');

  // 3. Quote report and TCB policy (R-G6).
  checkQuoteReport(quoteReport);
  const tcb = evalTcb(body.tcb_policy, quoteReport.tcb, now, 'gateway'); // 'gateway': its signed grace extension, if any
  if (!tcb.ok) fail('g0_tcb', `TCB outside policy (${tcb.reason})`);

  // 4. Event log (G0, I7).
  if (replayRtmr(attestation.event_log, 3) !== quoteReport.rtmr3) fail('g0_event_log', 'event log does not replay to RTMR3');
  let ev;
  try { ev = identityFromEventLog(attestation.event_log); } catch { fail('g0_event_log', 'release identity not in the event log'); }
  if (sha256hex(attestation.app_compose) !== ev.compose_hash) fail('g0_event_log', 'app_compose does not match compose_hash');

  // 5. Release identity = one listed gateway entry, all four parts (R-G1, I7).
  const id = { mrtd: quoteReport.mrtd, rtmr0: quoteReport.rtmr0, rtmr1: quoteReport.rtmr1, rtmr2: quoteReport.rtmr2, ...ev };
  const entry = matchRelease(body, id, 'gateway');
  if (!entry) fail('g0_release', 'gateway identity is not in the signed release list');

  // 6. Code hash, then report_data binds the keys, boot id, nonce (and the code hash when the compose names one).
  const code = composeCode(attestation.app_compose, allowStagingCompose === true);
  // No downgrade to v1: a real build refuses a compose that names no code (a signed list cannot bring one back).
  if (code === null && allowUnlabelledCompose !== true) fail('g0_code', 'attested compose names no code hash (idyl.code_sha256)');
  const { hpke_pub, tls_spki, sig_pub, boot_id, key_id } = attestation;
  let rd;
  if (code) {
    if (attestation.code_sha256 !== code) fail('g0_code', 'the gateway does not run the code its attested compose names');
    rd = reportDataV2For({ hpke_pub, tls_spki, sig_pub, boot_id, nonce, code_sha256: code }).toString('hex');
  } else {
    if (attestation.code_sha256 !== undefined) fail('g0_code', 'code_sha256 without a code label in the attested compose');
    rd = reportDataFor({ hpke_pub, tls_spki, sig_pub, boot_id, nonce }).toString('hex');
  }
  if (quoteReport.report_data !== rd) fail('g0_report_data', 'report_data does not bind the attested keys');

  // 7. TLS of this connection (R-G4, I8); a browser cannot see it (R-G4), so the web chat alone skips this step.
  if (tlsUnobservable !== true) checkTls(tls, tls_spki);

  // R-G6 (TCB policy 2026-12-16): a gateway accepted inside the TCB grace carries its end; the app warns (client health)
  // and the record is not used past it (recordFresh), so G0 runs again and refuses the gateway once the grace is over.
  return { release_hash: releaseHash(entry), hpke_pub, tls_spki, sig_pub, boot_id, key_id, verified_at: now, list_version: body.version, list_expires_at: body.expires_at,
    ...(tcb.grace ? { tcb_grace_until: tcb.grace_until } : {}) };
}

/**
 * The code hash the attested app_compose names (its docker_compose_file's one idyl.code_sha256 label), or null for a
 * compose without any code label (a release from before the code hash). Refused (g0_code): the TEST staging label, a
 * label present but malformed or repeated, the placeholder label. app_compose is already bound to compose_hash.
 * allowStagingCompose (TEST builds only; createClient option, default false): the staging label
 * idyl.staging.code_sha256 is accepted in place of the code label and read the same way (one line in
 * docker_compose_file, well formed, not the placeholder, no release label beside it); the caller then requires
 * code_sha256 = its value and report_data v2.
 */
function composeCode(appCompose, allowStagingCompose = false) {
  let y = null;
  try { y = JSON.parse(appCompose)?.docker_compose_file; } catch { y = null; }
  if (typeof y !== 'string') y = null;
  const count = (re) => (s) => (typeof s === 'string' ? s.match(re)?.length ?? 0 : 0);
  const mentions = count(/idyl\.code_sha256/g);
  const staging = count(/idyl\.staging\.code_sha256/g);
  if (isStagingComposeFile(appCompose) || isStagingComposeFile(y)) {
    if (allowStagingCompose !== true) fail('g0_code', 'attested compose is a TEST staging compose');
    if (staging(appCompose) !== 1 || staging(y) !== 1 || mentions(appCompose) !== 0 || mentions(y) !== 0) fail('g0_code', 'attested staging compose must name its code in exactly one staging label line');
    const all = [...y.matchAll(/^ {6}idyl\.staging\.code_sha256: "([0-9a-f]{64})"$/gm)];
    if (all.length !== 1) fail('g0_code', 'attested compose has a malformed staging label');
    if (all[0][1] === PLACEHOLDER_CODE_SHA256) fail('g0_code', 'attested compose has the placeholder staging label');
    return all[0][1];
  }
  if (mentions(appCompose) === 0 && mentions(y) === 0) return null;
  // The label counts only inside docker_compose_file, once; any other mention of it is refused.
  if (mentions(appCompose) !== 1) fail('g0_code', 'attested compose names a code label outside its one label line');
  const code = y === null ? null : codeLabelOf(y);
  if (!code) fail('g0_code', 'attested compose has a malformed code label');
  if (code === PLACEHOLDER_CODE_SHA256) fail('g0_code', 'attested compose has the placeholder code label');
  return code;
}

/** A record is usable while younger than maxAge and its list has not expired (G0, R-G1). */
export function recordFresh(record, now, maxAgeMs) {
  return !!record && Number.isSafeInteger(record.verified_at) && now - record.verified_at <= maxAgeMs && now >= record.verified_at
    && Number.isSafeInteger(record.list_expires_at) && now < record.list_expires_at
    && (record.tcb_grace_until === undefined || (Number.isSafeInteger(record.tcb_grace_until) && now <= record.tcb_grace_until));
}
