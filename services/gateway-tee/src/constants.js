// Named constants for the gateway enclave.
//
// Shared values ("[to set]" ones included) come from packages/idyl-protocol `LIMITS` (v0 frozen);
// policy 2026-12-15: built as named constants with the proposed defaults, to be confirmed before
// launch. The values below are the gateway's own implementation bounds, not in the logic.
// Nothing here is read from the environment (R-G5: the gateway takes no behaviour from env).

import { P } from './protocol.js';

export const { REPLAY_WINDOW_MS, FIRST_TOKEN_TIMEOUT_MS, TOTAL_TIMEOUT_MS, JOURNAL_INTERVAL_MS, FRAME_BATCH_MS } = P.LIMITS;

/**
 * R-B3: after an abort the gateway reads the upstream stream to its close. Bound on that read, so a provider
 * that never closes cannot hold the reservation forever.
 */
export const ABORT_READ_MAX_MS = 30_000;

/**
 * Bound on each provider-module call before forwarding (routes, countInput, verify incl. a fresh G4 check). The
 * 10 min total of R-B3 also runs from admission, so these calls count toward it.
 */
export const PROVIDER_CALL_MAX_MS = 60_000;

/**
 * Section 4 Draining: in-flight requests finish within the 10 min limit (pilot pause up to 10 min, policy).
 * The drain waits for each request's own bound: 10 min from admission (R-B3's total runs from there), the
 * bounded read after an abort, plus a margin for settling. After it, the ledger's own drain waits until no
 * reservation is held. The compose's stop_grace_period must exceed this by the ledger's final checkpoint.
 */
export const DRAIN_MAX_MS = TOTAL_TIMEOUT_MS + ABORT_READ_MAX_MS + 60_000;

/**
 * Policy (2026-12-15): a release may pause service for up to 10 min (Draining). When the drain starts, requests
 * still running at DRAIN_PAUSE_MS − ABORT_READ_MAX_MS − 60 s are cut as on the 10 min total, so the drain ends
 * within this bound even for a request admitted just before it began.
 */
export const DRAIN_PAUSE_MS = 10 * 60_000;

/**
 * Largest provider evidence (base64 chars) sent in the evidence frame: idyl-protocol's MAX_FRAME_BYTES less the signed
 * bundle (hybrid signature ≈ 4.5 KiB, body < 2 KiB) and a margin. Above it only the hash is signed (R-K2, alerted).
 */
export const PROVIDER_EVIDENCE_MAX_B64 = P.LIMITS.MAX_FRAME_BYTES - 24 * 1024;

/** R-P7 for state-changing non-chat ops (task.*), per account. [to set] */
export const ACCOUNT_OPS_PER_MINUTE = 60;
/** Hard cap on task.* request_ids kept for the replay window (G7/R-G8 memory), and each account's share. */
export const OPS_SEEN_MAX = 200_000;
export const OPS_SEEN_PER_ACCOUNT = ACCOUNT_OPS_PER_MINUTE * 12; // the replay window twice over, plus margin

/** R-P7: IDYL's own per-account limits, below the providers' per-key limits. [to set] */
export const ACCOUNT_REQUESTS_PER_MINUTE = 60;
export const ACCOUNT_CONCURRENT_REQUESTS = 4;

/** Largest sealed request body accepted on POST /v1/sealed: idyl-protocol's plaintext limit plus envelope overhead. */
export const MAX_ENVELOPE_BYTES = P.LIMITS.MAX_REQUEST_BYTES + 1 + 16 + P.XWING.CT + 16;

/** Recorded refusal codes and evidence frames kept for R-G8 replays and the result op (count bound). */
export const REPLAY_CACHE_MAX = 100_000;
export const REPLAY_CACHE_MAX_BYTES = 256 * 1024 * 1024;
/** v0.2 evidence.get parts per account per minute (16 parts per answer at most; a client re-checks each answer once). */
export const EVIDENCE_GETS_PER_MINUTE = 120;
/** R-P7: top-up ops (protocol v0.12) of one account per minute; some of them call the payment service. */
export const TOPUP_OPS_PER_MINUTE = 30;
/** v0.11 account reads (usage, credits, sessions, limits) per account per minute. [to set] */
export const ACCOUNT_READS_PER_MINUTE = 60;
/** Shared provider evidence (one copy per enclave check) for replays: its own byte budget. */
export const EVIDENCE_STORE_MAX_BYTES = 128 * 1024 * 1024;

/**
 * login.* (anonymous ops, R-U1/R-U2): the gateway's own limits, before the ledger's per-address email budget. Keyed by
 * the client address group (address.js, memory only, section 2.2 "rate-limit counters"), by the login address (email or
 * wallet), and overall. [to set]
 */
export const LOGIN_PER_PEER_PER_MINUTE = 10;
export const LOGIN_PER_WIDE_GROUP_PER_MINUTE = 60; // IPv6 /48
export const LOGIN_PER_ADDRESS_PER_MINUTE = 5;
export const LOGIN_PER_MINUTE = 600;
/** login.* request_ids recorded in the replay window (G7/R-G8): only ops that passed every limit, overall included, are
 * recorded, so at most its burst plus LOGIN_PER_MINUTE × twice the window (600 + 6000 entries); the cap is above. */
export const LOGIN_SEEN_MAX = LOGIN_PER_MINUTE * 12;
/** Time limit on the mailer's delivery of a login code (login.email.start). */
export const MAILER_CALL_MAX_MS = 15_000;
/**
 * Email sign-in send caps (launch-runbook: one address took 300 codes a minute in a test). Counted when a code is
 * handed to the mail service, in memory (a restart starts them again). "Network": the wide client group, an IPv4 /24
 * or an IPv6 /48. Over a cap: rate_limited, and no code is made. [to set]: proposed 2026-12-21, review fixes.
 */
export const MAIL_PER_ADDRESS_PER_NETWORK_PER_HOUR = 5; // one network's own sends to one address
export const MAIL_PER_ADDRESS_PER_HOUR = 10; // all networks to one address: also the most mail an address gets
export const MAIL_PER_NETWORK_PER_HOUR = 20;
export const MAIL_PER_NETWORK_PER_DAY = 100;
/** All addresses together in any 24 hours: a backstop against cost only; addresses that already have an account still
 *  get their code past it. */
export const MAIL_PER_DAY = 2000;

/** Admin endpoint (POST /v1/admin): failed authentications per minute per client address group (a right token is
 * never refused by it). */
export const ADMIN_AUTH_FAILURES_PER_MINUTE = 10;
/** Largest admin request body (JSON). */
// 64 KiB: a signed release list (hybrid signatures ~4.5 KB each, up to 16) or a day's bills (publishReleaseList, reconcile)
export const ADMIN_MAX_BODY = 65536;

/** The gateway's own R-P7 refusals kept for R-G8/R-B7 replay (gateway.js keepOwnRefusal): overall and per account. One
 * entry is a code and a settlement (~0.5 KB on the heap): ≤ ~25 MB in all. */
export const OWN_REFUSALS_MAX = 50_000;
export const OWN_REFUSALS_PER_ACCOUNT = ACCOUNT_REQUESTS_PER_MINUTE * 12;
