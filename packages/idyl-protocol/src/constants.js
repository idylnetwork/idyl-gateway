// Named constants of protocol v0. Values marked TO_SET are "[to set]" in the system logic: these are the
// proposed pilot defaults (policy 2026-12-15: built as named constants, to be confirmed before launch).
// Values marked LOGIC are fixed by the logic text and must not change without a logic change.

export const PROTOCOL_VERSION = 1;
/**
 * Protocol minor version this code speaks (v0.N → N). Clients send it as `proto` in every request (v0.4); a
 * request without `proto` comes from a client of v0.3 or earlier (PROTO_ASSUMED_WHEN_ABSENT). A gateway answers each
 * client only with fields and ops of that client's version (resultFor): the compatibility rule.
 */
export const PROTOCOL_MINOR = 28;
export const PROTO_ASSUMED_WHEN_ABSENT = 3;

const MIN = 60_000;
const HOUR = 60 * MIN;

export const LIMITS = Object.freeze({
  /** TO_SET (R-G8, G7): an envelope older than this, or this far in the future, is refused. Proposed 5 min. */
  REPLAY_WINDOW_MS: 5 * MIN,
  /** R-G1: a release list expires at most this long after it is issued. Pilot: 7 days (policy 2026-12-15 "Signed
   * list lifetime for the pilot"; set again with the two-signer key before real money, the logic proposes 24 h). */
  RELEASE_LIST_EXPIRY_MS: 7 * 24 * HOUR,
  /** R-P3: AcceptedList expiry, like the release list. Pilot: 7 days (same decision). */
  ACCEPTED_LIST_EXPIRY_MS: 7 * 24 * HOUR,
  /** Protocol: clock skew tolerated for issued_at of lists (a list issued further in the future is refused). */
  CLOCK_SKEW_MS: 5 * MIN,
  /** TO_SET (G0, R-G1): the client's verified-gateway record is valid at most this long. Proposed 24 h. */
  RECORD_MAX_AGE_MS: 24 * HOUR,
  /** TO_SET (R-G1): previous and new release both listed during a rollout. Proposed 24 h (kept at 24 h when lists
   * became 7 days in the pilot: the old gateway is removed by an extra re-sign). */
  OVERLAP_WINDOW_MS: 24 * HOUR,
  /** TO_SET (R-G3.2): checkpoint batch interval, within the logic's 100-200 ms. Proposed 150 ms. */
  CHECKPOINT_BATCH_MS: 150,
  /** TO_SET (R-G10): answer frames are batched by time. Proposed 50 ms. */
  FRAME_BATCH_MS: 50,
  /** TO_SET (R-B1): input-count margin, per mille (1150 = x1.15). */
  INPUT_MARGIN_PERMILLE: 1150,
  /** TO_SET (R-B1): an offering's default max_tokens when the offering does not set one. Proposed 4096. */
  DEFAULT_MAX_TOKENS: 4096,
  /** TO_SET (R-K1): `missing` proofs per mille of a route's last MISSING_PROOF_WINDOW answers that send it to review. */
  MISSING_PROOF_REVIEW_PERMILLE: 20,
  MISSING_PROOF_WINDOW: 500,
  /** LOGIC (R-B3, section 4): no first token in 60 s → upstream aborted. */
  FIRST_TOKEN_TIMEOUT_MS: 60_000,
  /** LOGIC (R-B3, 2026-12-27): an answer that began has no limit of time while the model writes;
   * it ends when nothing has come from the provider for this long. */
  SILENCE_TIMEOUT_MS: 5 * MIN,
  /** LOGIC (R-B3, the same): the most tokens of one answer, thinking included; less where the model's window or the money ends. */
  ANSWER_MAX_TOKENS: 256_000,
  /** A chat that names no max_tokens never gets less than this: then it is refused (too_long, no_funds, agent_cap). */
  ANSWER_MIN_TOKENS: 2_048,
  /** One picture in all (pictures.js). Until v0.23 every answer; an answer in words has no such limit any more. */
  TOTAL_TIMEOUT_MS: 10 * MIN,
  /** LOGIC (G4, R-P2): provider check reused at most 1 h per (route, enclave key). */
  PROVIDER_CHECK_MAX_AGE_MS: HOUR,
  /** LOGIC (R-B4): journal out_tokens every 2 s. */
  JOURNAL_INTERVAL_MS: 2_000,
  /** LOGIC (R-G8): request_id is random, 128 bit. */
  REQUEST_ID_BYTES: 16,
  /** Protocol: a sealed request's plaintext may not be larger than this (after padding). */
  MAX_REQUEST_BYTES: 8 * 1024 * 1024,
  /** Protocol: one answer frame's plaintext may not be larger than this (after padding). */
  MAX_FRAME_BYTES: 256 * 1024,
  /** Protocol v0.2 (R-K2): provider evidence is served by op 'evidence.get' in parts of at most this many raw bytes
   * (base64 ≈ 171 KiB, so one part fits one result frame). */
  EVIDENCE_PART_BYTES: 128 * 1024,
  /** Protocol v0.11 (account console): most rows of one usage.list / credits.list / sessions.list answer
   * (each fits one result frame). Proposed. */
  ACCOUNT_LIST_MAX: 100,
  /** Protocol v0.14: longest API key label. Proposed. */
  API_KEY_LABEL_MAX: 64,
  /** Protocol v0.2 (R-K2): at most this many parts (2 MiB of provider evidence). */
  EVIDENCE_PARTS_MAX: 16,
});

/** TO_SET (R-G10): request plaintext size buckets. Powers of two from 4 KiB to 512 KiB, then 512 KiB steps. */
export function requestBucket(n) {
  if (n <= 4096) return 4096;
  if (n <= 512 * 1024) { let p = 4096; while (p < n) p *= 2; return p; }
  return Math.ceil(n / (512 * 1024)) * 512 * 1024;
}
/** TO_SET (R-G10): answer frame plaintext size buckets. */
export const FRAME_BUCKETS = Object.freeze([256, 1024, 4096, 16384, 65536, 262144]);
export function frameBucket(n) {
  for (const b of FRAME_BUCKETS) if (n <= b) return b;
  return null;
}

/** LOGIC (I8, G0): TLS groups accepted on every IDYL connection: hybrid ML-KEM-768 + X25519 only (IANA 0x11ec). */
export const HYBRID_TLS_GROUPS = Object.freeze(['X25519MLKEM768']);

/** HTTP surface of the gateway. */
export const HTTP = Object.freeze({
  ATTESTATION: '/v1/attestation',
  RELEASE_LIST: '/v1/release-list',
  ACCEPTED_LIST: '/v1/accepted-list',
  SEALED: '/v1/sealed',
  SEALED_CONTENT_TYPE: 'application/vnd.idyl.sealed',
  FRAMES_CONTENT_TYPE: 'application/vnd.idyl.frames',
});

/** Domain-separation strings. Never reuse one for another purpose. */
export const DOMAIN = Object.freeze({
  RELEASE_LIST: 'idyl/release-list/v1',
  ACCEPTED_LIST: 'idyl/accepted-list/v1',
  EVIDENCE: 'idyl/evidence/v1',
  REPORT_DATA: 'idyl/gateway-report/v1',
  REPORT_DATA_V2: 'idyl/gateway-report/v2', // v1 fields plus code_sha256 (attestation ?code=1)
  RELEASE_HASH: 'idyl/release-hash/v1',
  ENVELOPE_INFO: 'idyl/envelope/v1',
  ANSWER_SECRET: 'idyl/answer/v1',
  ANSWER_KEY: 'idyl/answer/key/v1',
  ANSWER_NONCE: 'idyl/answer/nonce/v1',
  FRAME_AAD: 'idyl/frame/v1',
  ANSWER_HASH: 'idyl/answer-hash/v1',
});
