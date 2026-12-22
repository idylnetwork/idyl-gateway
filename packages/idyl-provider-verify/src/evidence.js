// Provider evidence (R-K2): what the gateway signs a hash of in each evidence bundle and passes to the client, who
// re-checks it fully (Desktop, SDK/broker; src/recheck.js). Built by D at check time, one per (route, enclave key).
// Bytes = gzip(canonical JSON of { type: EVIDENCE_TYPE, v: 1, provider, route, enclave_key, machine, checked_at,
// nonce, accepted_list_version, tcb_policy_version, measurements, data }) where `data` is the provider's raw
// attestation material (documents, quotes, event logs, NVIDIA tokens) exactly as received, so the client can verify
// it without trusting the gateway. The gateway hands the bytes on unchanged (provider_evidence = base64 of them).
import zlib from 'node:zlib';
import { canonicalBytes } from '../../idyl-protocol/src/canonical.js';
import { EVIDENCE_TYPE, EVIDENCE_MAX_BYTES } from './constants.js';
import { CheckFailed } from './errors.js';

export function encodeEvidence(fields) {
  const body = { type: EVIDENCE_TYPE, v: 1, ...fields };
  const bytes = zlib.gzipSync(canonicalBytes(body), { level: 9 });
  if (bytes.length > EVIDENCE_MAX_BYTES) throw new CheckFailed('internal', 'evidence_too_large');
  return bytes;
}

/** Decode provider evidence (Buffer, Uint8Array or base64 string). Throws on anything malformed. */
export function decodeEvidence(input) {
  const raw = typeof input === 'string' ? Buffer.from(input, 'base64') : Buffer.from(input);
  if (raw.length === 0 || raw.length > EVIDENCE_MAX_BYTES) throw new Error('evidence: size');
  const json = zlib.gunzipSync(raw, { maxOutputLength: 64 * EVIDENCE_MAX_BYTES });
  const body = JSON.parse(json.toString('utf8'));
  if (body?.type !== EVIDENCE_TYPE || body.v !== 1) throw new Error('evidence: type');
  return body;
}
