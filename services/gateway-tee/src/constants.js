// Named constants for the gateway enclave.
//
// Shared values ("[to set]" ones included) come from packages/idyl-protocol `LIMITS` (v0 frozen);
// policy 2026-12-15: built as named constants with the proposed defaults, to be confirmed before
// launch. The values below are the gateway's own implementation bounds, not in the logic.
// Nothing here is read from the environment (R-G5: the gateway takes no behaviour from env).

import { P } from './protocol.js';

export const { REPLAY_WINDOW_MS, FIRST_TOKEN_TIMEOUT_MS, SILENCE_TIMEOUT_MS, TOTAL_TIMEOUT_MS, JOURNAL_INTERVAL_MS, FRAME_BATCH_MS } = P.LIMITS;

/**
 * An answer that has begun and waits for its model sends an empty data frame this often. The apps up to 0.6.3 give up after 90 s
 * without a byte (idyl-verify transport.js), and so may a proxy on the way; R-B3 gives the model 5 minutes. A captcha that waits for its
 * service shows it as often, without a frame (R-CP3).
 */
export const ALIVE_INTERVAL_MS = 30_000;

/**
 * R-B3: after an abort the gateway reads the upstream stream to its close. Bound on that read, so a provider
 * that never closes cannot hold the reservation forever.
 */
export const ABORT_READ_MAX_MS = 30_000;

/**
 * Bound on each provider-module call before forwarding (routes, countInput, verify incl. a fresh G4 check).
 */
export const PROVIDER_CALL_MAX_MS = 60_000;
/** A request waits at most this long for a route between two attested sessions (provider-tee verify waitMs), then it is refused, free. */
export const RENEWAL_WAIT_MS = 30_000;

/**
 * Section 4 Draining, policy (2026-12-15): a release may pause service for up to 10 min. An answer has no limit of time of its own
 * (R-B3), so what still runs at DRAIN_PAUSE_MS − ABORT_READ_MAX_MS − 60 s after the drain began is cut then (gateway_update), read
 * to its close and settled within the pause.
 */
export const DRAIN_PAUSE_MS = 10 * 60_000;
/**
 * The drain gives up on a request at this point, which the cut above should never let happen. After it, the ledger's own drain waits
 * until no reservation is held. The compose's stop_grace_period must exceed this by the ledger's final checkpoint.
 */
export const DRAIN_MAX_MS = DRAIN_PAUSE_MS + ABORT_READ_MAX_MS + 60_000;
/**
 * Before an update the operator closes the door for new questions (admin op `door`), because the connection to a person lives 3 minutes
 * at most after the machine is told to stop, whatever a drain would still allow (tried 2026-12-28). What runs has this long: installed
 * agents wait 5 minutes in all for a server that refuses, and the update itself takes about two. The first word of an answer comes
 * inside it, also at a second provider.
 */
export const DOOR_CUT_MS = 150_000;
/** A closed door opens by itself then: a release tool that dies never leaves the server closed. After the cut above and the read to its close. */
export const DOOR_OPENS_MS = 240_000;
/** R-U8: so long a new request waits while the gateway changes machines (it takes about a second), then "draining". */
export const SWITCH_WAIT_MS = 20_000;
// R-FC4: how long the next free message waits for the end of the answer that was stopped, before it is told that one still runs.
export const FREE_LEFT_WAIT_MS = 60_000;

/**
 * Input tokens held for an open offering on top of our own bound (R-B1): that provider puts text of its own before a question,
 * and bills it. The largest seen (2026-12-26): 304 counted for a question of 27 words.
 */
export const OPEN_ADDED_INPUT = 1024;

/**
 * Largest provider evidence (base64 chars) sent in the evidence frame: idyl-protocol's MAX_FRAME_BYTES less the signed
 * bundle (hybrid signature ≈ 4.5 KiB, body < 2 KiB) and a margin. Above it only the hash is signed (R-K2, alerted).
 */
export const PROVIDER_EVIDENCE_MAX_B64 = P.LIMITS.MAX_FRAME_BYTES - 24 * 1024;

/** R-P7 for state-changing non-chat ops (task.*), per account. [to set] */
export const ACCOUNT_OPS_PER_MINUTE = 60;
/** Studio (ST15l), per account: orders and questions about four of them every second or so; and parts of files, about 140 MB. */
export const STUDIO_ASKS_PER_MINUTE = 240;
export const STUDIO_PARTS_PER_MINUTE = 1200;
/** Hard cap on task.* request_ids kept for the replay window (G7/R-G8 memory), and each account's share. */
export const OPS_SEEN_MAX = 200_000;
export const OPS_SEEN_PER_ACCOUNT = 2 * ACCOUNT_OPS_PER_MINUTE * 12; // sign-ins and API keys (a limiter each), the replay window twice over, plus margin

/** R-P7, R-N16 (2026-12-29): IDYL's own per-account limits: 100 sub-agents, the main agent and three more at once. */
export const ACCOUNT_REQUESTS_PER_MINUTE = 1200;
export const ACCOUNT_CONCURRENT_REQUESTS = 104;
/**
 * R-B3, R-N17: for so many requests at once an answer leaves money when the balance is small. More places make no answer shorter: with
 * 104 counted here, a balance that held an answer of the usual length beside three others would hold only a short one.
 */
export const ANSWERS_SHARING_A_BALANCE = 4;
/**
 * The most all API keys of an account together may take of the two limits above, so that a program (or a leaked key) never
 * leaves the owner without a chat: a quarter of the minute and one place always stay for sign-ins. Their account
 * operations and kept refusals are counted apart too.
 */
export const API_KEYS_REQUESTS_PER_MINUTE = 900;
export const API_KEYS_CONCURRENT_REQUESTS = ACCOUNT_CONCURRENT_REQUESTS - 1;
/**
 * The OpenAI libraries give up after 600 s without a byte and repeat the request twice, each a new charged one. An answer that is not
 * streamed sends none before it is whole, so it ends before that: this limit and then up to ABORT_READ_MAX_MS to read what the
 * provider billed. A streamed one has no such limit (R-B3).
 */
export const PLAIN_TOTAL_TIMEOUT_MS = 540_000;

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
export const LOGIN_PER_PEER_PER_MINUTE = 30; // 15 sign-ins at one moment from one address: an office, a phone company, an event
/** login.methods: every load of the web chat reads it, and a whole office can be one address. A read that keeps nothing. */
export const LOGIN_METHODS_PER_PEER_PER_MINUTE = 120;
export const LOGIN_PER_WIDE_GROUP_PER_MINUTE = 180; // IPv6 /48
/**
 * First steps of one IPv4 address or IPv6 /48 in a day: this many at once, and as many again as come back in a day. Every new
 * account stays in the ledger's state, which is written whole at each checkpoint, so making
 * accounts must not be free for one connection. [to set]
 */
export const LOGIN_PER_NETWORK_AT_ONCE = 500;
export const LOGIN_PER_NETWORK_PER_DAY = 1000;
/**
 * New accounts (login.js createNewAccountLimit) [to set], by network: an IPv4 /24 or an IPv6 /40. In any hour at most `all`. While
 * fewer than `calm` were made, a network may have `network` in the hour, so 300 people of one event or 400 of one phone company get in.
 * From there to `shared` a network gets its fair share of it, never less than `few`; the rest is for networks that have made fewer than `few`.
 */
export const NEW_ACCOUNTS_HOUR = Object.freeze({ all: 3000, shared: 2000, calm: 1000, network: 500, few: 16 });
/** Above so many in 24 hours (many days' worth of newcomers), a network with `network` of them waits: a flood that goes on all day. */
export const NEW_ACCOUNTS_DAY = Object.freeze({ calm: 5000, network: 50 });
export const LOGIN_PER_ADDRESS_PER_MINUTE = 5;
/** Three times what it was, like the two above: locking everybody out still takes about 90 addresses (login.js, U3). */
export const LOGIN_PER_MINUTE = 1800;
/** login.* request_ids recorded in the replay window (G7/R-G8): only ops that passed every limit, overall included, are
 * recorded, so at most its burst plus LOGIN_PER_MINUTE × twice the window (1,800 + 18,000 entries); the cap is above. */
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
export const MAIL_PER_NETWORK_PER_HOUR = 60;
export const MAIL_PER_NETWORK_PER_DAY = 300;
/** All addresses together in any 24 hours: a backstop against cost only; addresses that already have an account still
 *  get their code past it. */
export const MAIL_PER_DAY = 5000; // 1,000 new customers a day, some of whom ask twice, with room

/** Admin endpoint (POST /v1/admin): failed authentications per minute per client address group (a right token is
 * never refused by it). */
export const ADMIN_AUTH_FAILURES_PER_MINUTE = 10;
/** Largest admin request body (JSON). */
// 64 KiB: a signed release list (hybrid signatures ~4.5 KB each, up to 16) or a day's bills (publishReleaseList, reconcile)
export const ADMIN_MAX_BODY = 65536;

/** The gateway's own R-P7 refusals kept for R-G8/R-B7 replay (gateway.js keepOwnRefusal): overall and per account. One
 * entry is a code and a settlement (~0.5 KB on the heap): ≤ ~50 MB in all. An account: every place refused once in ten seconds
 * (rate-limits.js BACKOFF_MIN_MS, the least an app is told to wait) through the replay window twice over. */
export const OWN_REFUSALS_MAX = 100_000;
export const OWN_REFUSALS_PER_ACCOUNT = ACCOUNT_CONCURRENT_REQUESTS * 60;
/**
 * Pictures (pictures.js, turns.js), apart from the chat limits: one account's at once, everybody's at once, one account's in a minute. Since 2026-12-31 one
 * answer or task can order a handful together, and a picture that finds no place waits for one instead of being refused. A free place goes to the
 * account with the fewest under way, so no account has more than a quarter of them. Memory: 16 of the largest answers a provider may give (18 MB).
 */
export const PICTURES_CONCURRENT = 4;
export const PICTURES_AT_ONCE = 16;
export const PICTURES_PER_MINUTE = 60;
/** One account's that wait beside those. */
export const PICTURES_WAITING = 32;
/** R-P7: so long a picture waits in all, for its place and for a provider that takes no more now; then it is refused, free. */
export const PICTURE_WAIT_MS = 120_000;
/** The least time before a picture is asked for again that the provider did not take: also when it does not say how long. */
export const PICTURE_AGAIN_MS = 5_000;
/**
 * The open way to draw (pictures-open.js): its own places, so that a slow service there keeps nobody from the private way; the rest as for pictures. Memory:
 * what a request brings is counted by body-budget.js until it ends, what comes back is one picture as base64 (8 MB at most) and its bytes.
 */
export const PICTURES_OPEN_AT_ONCE = 16;
/** After failures of so many people in a row a way is shown as not available for so long. */
export const PICTURES_OPEN_FAILURES = 3;
export const PICTURES_OPEN_PAUSE_MS = 60_000;
/** While no picture comes after such a pause, the next is twice as long, up to this; meanwhile one picture at a time is tried, and so many people's lost ones are enough. */
export const PICTURES_OPEN_PAUSE_MAX_MS = 60 * 60_000;
export const PICTURES_OPEN_LOST_TRIES = 2;
/** Lost: billed to us, or it may be, and no picture came. After so many in a row an account waits, as with dictation: the first wait, twice as long each time, up to the most; forgotten after a picture or this time. */
export const PICTURES_LOST_IN_ROW = 3;
export const PICTURES_LOST_WAIT_MS = 60_000;
export const PICTURES_LOST_WAIT_MAX_MS = 8 * 60_000;
export const PICTURES_LOST_FORGET_MS = 30 * 60_000;
/** So many lost within an hour, of everybody, are said to the operator. */
export const PICTURES_LOST_ALERT = 3;
/** The same for answers in words, which people pay for (R-PQ10b): more than a few clumsy requests, and the sign that the model there has stopped drawing. */
export const PICTURES_EMPTY_ALERT = 10;
/** The service is asked about our balance this often; after it refused our key or balance first after that pause, then at twice the time each time, up to this. */
export const PICTURES_OPEN_ASK_MS = 15 * 60_000;
/** A balance for fewer usual pictures of the dearest way than this is said to the operator, once a day. */
export const PICTURES_OPEN_LOW = 50;
/** Dictation (dictation.js), the same way. */
export const DICTATIONS_PER_MINUTE = 10;
export const DICTATIONS_CONCURRENT = 1;
/**
 * For everybody together. A place is held for 1 to 3 seconds as a rule and for DICTATION_TOTAL_MS at most; 24 of them hold less than
 * 300 MB in the worst case. An account whose last recordings ended without a charge takes none of the second half.
 */
export const DICTATIONS_AT_ONCE = 24;
/** After this many recordings in a row that ended free through the recording or its length, an account waits a minute before the next, then twice as long each time, up to the most; forgotten after a paid one or this time. */
export const DICTATION_FREE_ENDINGS = 3;
export const DICTATION_WAIT_MS = 60_000;
export const DICTATION_WAIT_MAX_MS = 8 * 60_000;
export const DICTATION_FREE_FORGET_MS = 30 * 60_000;
/** Longest recording sent on, counted from its packets (audio-length.js): the app stops at P.DICTATION.MAX_SECONDS, a recorder a little later (127.6 s were seen for an honest one). */
export const DICTATION_LENGTH_MAX_S = 150;
/** The main route has this long to answer before the reserve is asked, and one recording this long in all. */
export const DICTATION_FIRST_MS = 8_000;
export const DICTATION_TOTAL_MS = 30_000;
/** After a failure the main route waits this long, twice as long after each further one, up to the most. */
export const DICTATION_PAUSE_MS = 60_000;
export const DICTATION_PAUSE_MAX_MS = 16 * 60_000;
/** Captcha (captcha.js): the same apart limits, counted in captchas, not in orders at the service. A captcha takes 5 to over 100 seconds there. */
export const CAPTCHAS_CONCURRENT = 10;
/** 2026-12-31. Each is one connection of an app here and at most two at the service (R-CP7), and holds a request of at most 1.2 MB. */
export const CAPTCHAS_AT_ONCE = 48;
export const CAPTCHAS_PER_MINUTE = 60;
/** One account's that wait beside those, as pictures do (turns.js), and how long: it is taken off the time the service gets, since the apps wait three minutes in all. */
export const CAPTCHAS_WAITING = 20;
export const CAPTCHA_WAIT_MS = 60_000;
/** How often the service is asked whether a task is ready: its own least is 5 s. */
export const CAPTCHA_POLL_MS = 5_000;
/**
 * R-CP7 (2026-12-30): how long after the first order the same captcha is ordered again, by kind; a kind that is not here is ordered once.
 * Measured 2026-12-28 to 30: no reCAPTCHA v2 or hCaptcha was solved within 17 s, so waiting would save no order and only cost time: at
 * once. Turnstile is there at the first question (5 s): again only when that one brought nothing. reCAPTCHA v3: hardly measured, so too.
 */
export const CAPTCHA_SECOND_MS = Object.freeze({ 'recaptcha-v2': 0, hcaptcha: 0, geetest: 0, turnstile: 6_000, 'recaptcha-v3': 6_000 });
