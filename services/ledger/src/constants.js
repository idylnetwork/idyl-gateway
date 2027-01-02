// Named constants. Values marked [to set] are pilot defaults (policy 2026-12-15: built as named constants with
// the proposed defaults; to be confirmed before launch). Section 13 of the system logic lists them.

/** R-G3.2 checkpoint batch interval, 100–200 ms [to set]. */
export const CHECKPOINT_INTERVAL_MS = 150;
/** Checkpoints whose times are kept for the health report (memory only). */
export const CHECKPOINT_TIMES_KEPT = 50;
/** Retry interval while the anchor is unreachable (R-G3.5). */
export const ANCHOR_RETRY_MS = 1000;
/** R-B4: the journal records out_tokens every 2 s. */
export const JOURNAL_INTERVAL_MS = 2000;
/** R-B4 (b): how long a provider's per-request usage record is waited for. */
export const PROVIDER_RECORD_WINDOW_MS = 24 * 3600 * 1000;
/** How often pending R-B4 (b) recoveries ask the provider again. */
export const RECOVERY_RECHECK_MS = 60 * 1000;
/** R-B1 input margin, in permille of our own input count [to set]. 1100 = ×1.1. */
export const INPUT_MARGIN_PERMILLE = 1100;
/** Pilot session lifetime (R-U1 sign-in; not in the logic) [to set]. */
export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
/**
 * History reads (usage): archive bytes one call may read before it stops at a day's end, accounts waiting at once (one
 * call each), and how long what an account read counts against its place in the queue. [to set]
 */
export const USAGE_SCAN_MAX_BYTES = 8 * 1024 * 1024;
export const USAGE_WAITING_MAX = 64;
export const USAGE_WINDOW_MS = 60_000;
/** Wallet sign-in nonce lifetime; same 5 minutes as the production gateway (services/gateway/lib/auth.js). */
export const WALLET_NONCE_TTL_MS = 5 * 60 * 1000;
export const MAX_PENDING_NONCES = 100_000;
/** Google sign-in nonce (login.google.challenge, protocol v0.9): lifetime, as the app's browser sign-in. */
export const GOOGLE_NONCE_TTL_MS = 10 * 60 * 1000;
export const MAX_PENDING_GOOGLE_NONCES = 100_000;
/** Email sign-in code: lifetime and attempts [to set]. */
export const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
export const EMAIL_CODE_ATTEMPTS = 5;
export const MAX_PENDING_EMAIL_CODES = 100_000;
/** One million: prices are per 1M tokens (system logic 2.1 Offering). */
export const PER_MILLION = 1_000_000n;
/** R-B2 "implausible": provider input above our own input count × margin × this factor [to set; to be decided]. */
export const IMPLAUSIBLE_INPUT_FACTOR = 4;
/** I4 automatic margin raises stop here; past it an alert asks for review [to set]. 4000 = ×4. */
export const MAX_INPUT_MARGIN_PERMILLE = 4000;
/** I6: how often a serving ledger checks it still holds the epoch at the anchor, also without traffic. */
export const HEAD_CHECK_MS = 5000;
/** R-U2 email sign-in: wrong codes per address per window, across new starts [to set]. */
export const EMAIL_FAILS_PER_WINDOW = 10; // per (address, client group): U2
export const EMAIL_FAILS_PER_ADDRESS_WINDOW = 50; // R-U2 ceiling across groups: ≤ 50 guesses × 8 codes / 1e8 per hour
export const EMAIL_STARTS_PER_WINDOW = 5; // per (address, client group): U2
export const EMAIL_LIVE_CODES_PER_ADDRESS = 8; // live codes of one address across groups (U2)
export const EMAIL_WINDOW_MS = 3600 * 1000;
/** R-B6: factor applied to a route's R-B4 (c) tail per reconciliation alert, permille; cap. */
export const TAIL_RAISE_PERMILLE = 1500;
/** R-V6a: so many losses with pictures within the window switch pictures off: of one account, on that route for it; of so many accounts, on that route for all. */
export const SIGHT_LOSS_WINDOW_MS = 24 * 3600 * 1000;
export const SIGHT_LOSSES_ACCOUNT = 2;
export const SIGHT_LOSSES_ROUTE = 3;
export const MAX_TAIL_FACTOR_PERMILLE = 10_000;
/** R-B8: a top-up credited before finality can be taken back this long, never later. */
export const TAKE_BACK_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
/** R-B8: in how many steps one top-up can be taken back (each is kept for ever). */
export const TAKES_PER_EVENT_MAX = 20;
/** Accepted versions of the Terms kept per account (each is kept for ever). */
export const TERMS_KEPT_MAX = 50;
/** R-O4: how many of an account's consents to open models are kept; the oldest ended one goes first. */
export const OPEN_CONSENTS_KEPT_MAX = 50;
/** Bound on one provider call during recovery (R-B4 (b)); past it the record counts as not there yet. */
export const PROVIDER_CALL_TIMEOUT_MS = 10_000;
/** close() waits at most this long for the anchor before giving up (R-B4 recovers the rest). */
export const CLOSE_WAIT_MS = 5000;
/** Recorded reserve-time refusals are kept this long. Must stay ≥ 2 × the R-G8 replay window (5 min [to set]) +
 * margin: an envelope is valid |now − issued_at| ≤ window. Raise it if the window is set above 7.5 min. */
export const REFUSAL_KEEP_MS = 15 * 60 * 1000;
export const REFUSAL_PRUNE_MS = 60 * 1000;
/** Finished RequestRecords stay in the anchored state at least this long, then move to the archive (archive.js).
 * Same bound as REFUSAL_KEEP_MS (≥ 2 × the R-G8 replay window + margin): a resend the gateway still accepts always
 * finds its record in the state, so replays and I14 are answered exactly as before. Never below REFUSAL_KEEP_MS. */
export const RECORD_KEEP_MS = REFUSAL_KEEP_MS;
/** How often old records are archived, and at most how many per state mutation (bounded event-loop time). */
export const ARCHIVE_INTERVAL_MS = 60 * 1000;
export const ARCHIVE_BATCH = 1000;
/** Counting the archive for the exact totals (first start, or after a release without them): waits before it is tried again when
 * a file cannot be read, how long one day's file may take, and how long the counting runs before others have their turn. */
export const TOTALS_RETRY_MS = Object.freeze([1_000, 10_000, 60_000, 600_000, 600_000]);
export const TOTALS_DAY_MS = 120_000;
export const TOTALS_STEP_MS = 10;
/** Archived records kept in memory after a lookup (most recently used). */
export const ARCHIVE_CACHE_MAX = 1000;

// R-B4 (b) Tinfoil (policy 2026-12-15 (9)): a usage record matches a request by key + model + time. Its `time`
// must lie within this distance of our forwarded_at (whether Tinfoil's time is the request's start is to be
// measured live; a request whose record is outside it is not matched and falls to (c)/(d) after the window).
export const TINFOIL_MATCH_SKEW_MS = 5_000;
// Providers whose R-B4 (b) record is found by key + model + time, not by provider_request_id (policy (9)).
export const TIME_MATCHED_PROVIDERS = new Set(['tinfoil']);
// Such a record is looked for only once the export is final for the request. Only orphans are looked for, and an orphan's
// answer was over when its gateway went, however long it had run (R-B3 sets no limit of time), so what is waited for is the
// ingestion lag (5 min, to measure live), counted generously from the forward. Until then the reservation stays pending
// (charged in full); a row that is not there yet is asked for again.
export const TIME_MATCH_FINAL_MS = 15 * 60 * 1000;

/** Policy (12): bound on one snapshot-sink call (put, has, putNote); a timeout is a failed put (R-G3.5). Same 5 s
 * as the anchor client's timeout. */
export const SINK_CALL_TIMEOUT_MS = 5000;

/**
 * Policy (14): how long a request held by a restored snapshot is taken to have run at most, at its route's highest speed. Not a
 * limit of an answer (R-B3 has none since 2026-12-27): nobody knows when the old VM died, and this bounds what is charged for it.
 */
export const REQUEST_MAX_MS = 10 * 60 * 1000;

/** R-B4 (c), 2026-12-27: what a provider is taken to write after the journal's last word while nobody has measured it. Generous. */
export const UNMEASURED_ROUTE = Object.freeze({ max_tps: 1000, abort_delay_ms: 1000 });
/** R-FC4: a measured speed is the highest of a few answers, so for the most a route can have written unseen it counts twice, and the route stops no sooner than an unmeasured one. */
export const UNSEEN_MARGIN_PERMILLE = 2000;

/** R-B4 (d) for a model that left the catalog meanwhile: the longest default_max_tokens any model has. */
export const USUAL_MAX_TOKENS = 32_768;

/** R-P5: a provider's abuse report: domain of the signed bytes; accepted within this age (and this far ahead of our
 * clock); the same report is refused again within that window (kept in the anchored state). */
export const ABUSE_REPORT_DOMAIN = 'idyl-abuse-report/v1\0';
export const ABUSE_REPORT_MAX_AGE_MS = 10 * 60 * 1000;
export const ABUSE_REPORT_FUTURE_SKEW_MS = 2 * 60 * 1000;
/** R-P5: replay entries kept per provider within the window (one per provider_request_id); beyond: refused. */
export const ABUSE_REPORTS_PER_PROVIDER = 10_000;

/**
 * R-U3 API keys per account [to set]: active ones, and all that are kept (a revoked key stays, so a charge can still name
 * it, until it is the one unused longest and a new key needs its place). Not in the logic: they only bound the anchored state, which every checkpoint writes whole.
 */
export const API_KEYS_ACTIVE_MAX = 20;
export const API_KEYS_TOTAL_MAX = 200;

/**
 * R-U10, R-U12: how long after its last version the old machine may report the answers it still wrote then. The time stands in
 * that version. The old machine cuts what still runs HANDOVER_CUT_MS after it, so that the last report has minutes to arrive.
 */
export const HANDOVER_ANSWERS_MS = 60 * 60 * 1000;
export const HANDOVER_CUT_MS = 50 * 60 * 1000;
/** A report is counts and names; evidence goes beside it. */
export const HANDOVER_REPORT_MAX = 16_384;

/** ST15l: so many orders in doubt within this time stop new ones until somebody has looked. */
export const ORDER_DOUBTS = 3;
export const ORDER_DOUBTS_MS = 24 * 60 * 60 * 1000;
/** ST15e: a charged order the gateway could not ask about for the last time (it asks for 3 days) leaves the state after this, so that the state stays small. */
export const ORDER_KEPT_MS = 10 * 24 * 60 * 60 * 1000;
