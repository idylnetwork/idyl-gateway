// Attestation response of GET /v1/attestation[?nonce=<hex32>][&code=1] and the bindings G0 checks.
//   { v: 1, quote: hex (TDX quote v4), event_log: [Event], app_compose: string (dstack app-compose.json, exact text),
//     hpke_pub: b64 (X-Wing, 1216 bytes), tls_spki: hex (sha256 of the TLS key's DER SPKI), sig_pub: hybrid public key
//     (evidence key, R-K2), boot_id: hex16, key_id: hex16 (= keyIdOf(hpke_pub)), nonce: hex32 | null }
// Event (dstack event log): { imr: 0..3, event_type: int, digest: hex48, event: string, event_payload: hex }
// report_data (64 bytes) = sha512(REPORT_DATA ‖ 0x00 ‖ canonical({ hpke_pub, tls_spki, sig_pub, boot_id, nonce })).
// v0.5, with &code=1: the body also carries code_sha256 (hex32, the gateway's code hash) and report_data is v2 =
//   sha512(REPORT_DATA_V2 ‖ 0x00 ‖ canonical({ boot_id, code_sha256, hpke_pub, nonce, sig_pub, tls_spki })) (reportDataV2For).
// Release identity from the event log (dstack runtime events on RTMR3, event_type 0x08000001):
//   compose_hash = payload of 'compose-hash' (idyl-verify checks it equals sha256(app_compose)); app_id = payload of
//   'app-id';
//   kms_id = '<name>:<id>' from the 'key-provider' payload (compact JSON {"name","id"}; for name 'kms', id = hex of
//   the KMS root CA public key: dstack's own stable KMS identity). Checked by spike S3 on real dstack quotes.
//   Only dstack's V1 event log is accepted: the gateway's app-compose must not set
//   event_log_version 2 (V2 events have other fields and are refused by the Event schema).
// collateral: Intel-signed collateral for the quote (PCS/PCCS JSON as the quote verifier takes it) so Desktop can
//   verify offline; the gateway can only serve it stale, never forge it. null = the client fetches it.
// All hex is lowercase; a quote verifier must lowercase what it reports, or matchRelease fails (closed).
import { canonicalBytes } from './canonical.js';
import { DOMAIN } from './constants.js';
import { concat, fromB64, hex, sha256, sha384, sha512 } from './bytes.js';
import { T, check } from './schema.js';
import { XWING } from './xwing.js';
import { parsePublicKey } from './hybrid-sig.js';
import { ProtocolError } from './errors.js';

export const DSTACK_RUNTIME_EVENT = 0x08000001;
export const Event = T.obj({ imr: T.int(0, 3), event_type: T.int(0, 0xffffffff), digest: T.hex(48), event: T.str(256), event_payload: T.hex() });
const HybridPk = T.obj({ alg: T.str(64), ed25519: T.b64(), ml_dsa_65: T.b64() });
export const AttestationResponse = T.obj({
  v: T.lit(1),
  quote: T.hex(),
  event_log: T.arr(Event, 4096),
  app_compose: T.str(1 << 20),
  hpke_pub: T.b64(),
  tls_spki: T.hex(32),
  sig_pub: HybridPk,
  boot_id: T.hex(16),
  key_id: T.hex(16),
  nonce: T.nullable(T.hex(32)),
  collateral: T.nullable(T.obj({}, { open: true })),
  code_sha256: T.opt(T.hex(32)), // ?code=1: the gateway's code hash, bound in report_data v2
});

/** Throws ProtocolError when malformed; checks key sizes and that key_id matches hpke_pub. */
export function parseAttestation(a) {
  check(AttestationResponse, a, 'attestation');
  fromB64(a.hpke_pub, XWING.PK, 'hpke_pub');
  parsePublicKey(a.sig_pub);
  if (a.key_id !== keyIdOf(fromB64(a.hpke_pub))) throw new ProtocolError('bad_request', 'attestation: key_id does not match hpke_pub');
  return a;
}

/** key_id of an HPKE public key: first 16 bytes of its sha256, hex. */
export const keyIdOf = (hpkePub) => hex(sha256(hpkePub).subarray(0, 16));

/** The 64-byte report_data the gateway's quote must carry. */
export function reportDataFor({ hpke_pub, tls_spki, sig_pub, boot_id, nonce = null }) {
  return sha512(DOMAIN.REPORT_DATA, Buffer.from([0]), canonicalBytes({ hpke_pub, tls_spki, sig_pub, boot_id, nonce }));
}

/**
 * v2 (attestation ?code=1): the v1 fields plus code_sha256, the hash of the code the gateway runs (the gateway's code-hash.js:
 * every regular file under /app), under its own domain.
 */
export function reportDataV2For({ hpke_pub, tls_spki, sig_pub, boot_id, nonce = null, code_sha256 }) {
  if (typeof code_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(code_sha256)) throw new ProtocolError('bad_request', 'report_data v2: code_sha256');
  return sha512(DOMAIN.REPORT_DATA_V2, Buffer.from([0]), canonicalBytes({ boot_id, code_sha256, hpke_pub, nonce, sig_pub, tls_spki }));
}

/**
 * The code hash a measured docker compose names: exactly one line `      idyl.code_sha256: "<64 lowercase hex>"` (the gateway's
 * renderCompose). Two such lines, a malformed one or none → null.
 */
export function codeLabelOf(dockerComposeFile) {
  if (typeof dockerComposeFile !== 'string') return null;
  if ([...dockerComposeFile.matchAll(/idyl\.code_sha256/g)].length !== 1) return null;
  const all = [...dockerComposeFile.matchAll(/^ {6}idyl\.code_sha256: "([0-9a-f]{64})"$/gm)];
  return all.length === 1 ? all[0][1] : null;
}

/** Whether a docker compose carries the TEST staging label (the TEST staging helper; never a release compose). */
export const isStagingComposeFile = (dockerComposeFile) => typeof dockerComposeFile === 'string' && /idyl\.staging\.code_sha256/.test(dockerComposeFile);
export const PLACEHOLDER_CODE_SHA256 = '0'.repeat(64);

/** dstack runtime event digest: sha384(u32le(event_type) ‖ ":" ‖ event ‖ ":" ‖ payload). */
export function runtimeEventDigest(eventType, event, payload) {
  const t = Buffer.alloc(4);
  t.writeUInt32LE(eventType);
  return sha384(t, ':', event, ':', Buffer.from(payload));
}

/** RTMR replay: start from 48 zero bytes, extend with each digest of that IMR in log order. Hex. */
export function replayRtmr(events, imr = 3) {
  let r = Buffer.alloc(48);
  for (const e of events) if (e.imr === imr) r = sha384(r, Buffer.from(e.digest, 'hex'));
  return hex(r);
}

/** Make a runtime event (fake gateways, vectors). */
export function runtimeEvent(event, payload) {
  return { imr: 3, event_type: DSTACK_RUNTIME_EVENT, digest: hex(runtimeEventDigest(DSTACK_RUNTIME_EVENT, event, payload)), event, event_payload: hex(payload) };
}

/**
 * Release identity carried by RTMR3's runtime events. Every runtime event's digest must equal its recomputed digest
 * (else the names and payloads would not be bound by the replay). Throws ProtocolError('g0_event_log') when an
 * event is forged, missing or repeated.
 */
export function identityFromEventLog(events) {
  if (!Array.isArray(events)) throw new ProtocolError('g0_event_log', 'event log is not a list');
  const seen = new Map();
  for (const e of events) {
    if (e.imr !== 3) continue;
    if (e.event_type !== DSTACK_RUNTIME_EVENT) throw new ProtocolError('g0_event_log', `RTMR3 event of unknown type ${e.event_type}`);
    if (e.event.includes(':')) throw new ProtocolError('g0_event_log', 'event name contains ":" (ambiguous digest)');
    if (hex(runtimeEventDigest(e.event_type, e.event, Buffer.from(e.event_payload, 'hex'))) !== e.digest) throw new ProtocolError('g0_event_log', `event ${e.event}: digest does not match`);
    if (['compose-hash', 'app-id', 'key-provider'].includes(e.event)) {
      if (seen.has(e.event)) throw new ProtocolError('g0_event_log', `event ${e.event} repeated`);
      seen.set(e.event, Buffer.from(e.event_payload, 'hex'));
    }
  }
  for (const k of ['compose-hash', 'app-id', 'key-provider']) if (!seen.has(k)) throw new ProtocolError('g0_event_log', `event ${k} missing`);
  if (seen.get('compose-hash').length !== 32) throw new ProtocolError('g0_event_log', 'compose-hash payload is not 32 bytes');
  if (seen.get('app-id').length !== 20) throw new ProtocolError('g0_event_log', 'app-id payload is not 20 bytes');
  let kp;
  try { kp = JSON.parse(seen.get('key-provider').toString('utf8')); } catch { throw new ProtocolError('g0_event_log', 'key-provider payload is not JSON'); }
  if (!kp || typeof kp !== 'object' || Object.keys(kp).sort().join() !== 'id,name' || typeof kp.name !== 'string' || !/^[a-z0-9-]{1,32}$/.test(kp.name) || typeof kp.id !== 'string' || !/^(?:[0-9a-f]{2}){0,1024}$/.test(kp.id)) throw new ProtocolError('g0_event_log', 'key-provider payload: name and hex id required');
  return { compose_hash: hex(seen.get('compose-hash')), app_id: hex(seen.get('app-id')), kms_id: `${kp.name}:${kp.id}` };
}

export { concat };
