// Section 10 counters and the gateway's only logger. G5 / I1: no content anywhere.
//
// Both take names from fixed lists and values only as numbers or members of fixed enums, so no string that
// came from a request (prompt, answer, upstream error body, account id, request id) can reach a log line or a
// metric: anything outside the lists is dropped and counted as `dropped_field`.

import { ERR } from './protocol.js';
import { S } from './state.js';
import { ADMIN_OPS, ADMIN_RESULTS } from './admin.js';
import { READ_OUTCOMES } from './reader.js';

const REASONS = new Set([...Object.values(ERR), 'ok']);
const STATES = new Set(Object.values(S));
const PROOFS = new Set(['valid', 'invalid', 'missing', 'none_partial', 'channel_only', 'none']); // none: a model of grade open (R-O7)

/** provider-tee's alert names from the stack outage drill; health.js says which of them page. */
export const D_ALERTS = Object.freeze([
  'provider_rate_limited', 'provider_quota_low', 'provider_request_failed', 'key_unauthorized', 'route_down_slow',
  'route_probe_ok', 'recheck_kept_cached', 'tcb_grace_in_use', 'provider_state_write_failed',
  'usage_record_ambiguous', 'usage_record_fetch_failed', 'usage_record_too_many_rows', 'measurement_admitted_by_rule',
  'provider_balance_empty', 'provider_balance_low', 'provider_balance_back', 'provider_key_budget_empty',
]);
/** Pictures: anything provider-tee says about their route, a picture without a valid proof, or off since boot. They inform, never page. */
export const PICTURE_ALERTS = Object.freeze(['picture_route', 'picture_proof', 'pictures_off']);
/** The open way to draw (pictures-open.js): off since boot, or a way of it unused; the service has no money of ours or refuses the key; a picture cost more than was held (the ledger's). They inform, never page. */
export const PICTURE_OPEN_ALERTS = Object.freeze(['pictures_open_off', 'pictures_open_out', 'pictures_open_low', 'pictures_open_lost', 'pictures_open_empty', 'piece_loss']);
/** Studio (studio.js, the ledger's orders): off since boot, or a model of it not sold; the service is silent, refuses our key, or has too little of our balance for a video; a bill or an estimate above the price, and that model went off; billed and no file, or billed after it had ended free; an order in doubt, three of them, and then no new ones; a bill that rose. */
export const STUDIO_ALERTS = Object.freeze(['studio_off', 'studio_silent', 'studio_out', 'studio_low', 'studio_price', 'studio_no_file', 'studio_late_bill', 'order_in_doubt', 'orders_stopped', 'order_bill_rose']);
/** Why a picture of the open way did not come (picture-service.js). */
export const PICTURE_OPEN_FAILURES = Object.freeze(['declined', 'empty', 'busy', 'out', 'refused', 'failed', 'lost']);
/** Dictation: the same for its two routes; off since boot, or one of its routes unused. They inform, never page. */
export const DICTATION_ALERTS = Object.freeze(['dictation_route', 'dictation_off']);
/**
 * Pictures as input: a request with one cost more than was held; switched off for that (the ledger's); paused on a route after
 * failures, and back (provider-tee); left before the first word with no count from the provider, so free (R-B0). They never page.
 */
export const SIGHT_ALERTS = Object.freeze(['sight_loss', 'sight_off', 'sight_paused', 'sight_resumed', 'sight_left_uncounted', 'sight_marks_out']);
/** Large request bodies (body-budget.js): no room for one, or it came too slowly. A few addresses can fill the budget for everybody. The room for small ones, or all connections (crowd.js), were taken: whoever had the most lost one. */
export const BODY_ALERTS = Object.freeze(['body_busy', 'body_slow', 'body_small', 'connections_full']);
/** Captcha (captcha.js): off since boot (bad config, no key, or no kind above its cost), or the service has no balance or a bad key. They inform, never page. */
// one machine hands over to the next (R-U8 to R-U11): it has the epoch, or gave it away; it goes on after a hand-over that did not
// take place; ends that never came, or that the other machine refused
export const HANDOVER_ALERTS = Object.freeze(['took_over', 'handed_over', 'opened_again', 'update_stopped', 'reports_missing', 'report_refused']);
export const HANDOVER_PHASES = Object.freeze(['files', 'taking', 'serving', 'failed', 'copying', 'checking', 'ready', 'switching', 'moved', 'empty', 'stopped']); // handover-take.js, handover-give.js
export const CAPTCHA_ALERTS = Object.freeze(['captcha_off', 'captcha_out']);
/** Crypto top-ups (topup/topup.js, main.js); health.js says which of them page. */
export const TOPUP_ALERTS = Object.freeze([
  'topup_held', 'topup_holds_full', 'topup_duplicate', 'topup_unknown_token', 'topup_taken_back', 'topup_correction_unmatched', 'topup_dismissals_dropped', 'topup_clock', 'topup_queue_long', 'topup_large_payment', 'topup_hour_high', 'topup_day_high', 'topup_sums_differ', 'topup_sum_unanswered', 'topup_small_credits_full', 'topup_early_full', 'topup_early_not_final', 'topup_address_half', 'topup_addresses_low', 'topup_paused', 'topup_resumed', 'topup_token_day_high', 'topup_token_price_high', 'topup_token_live', 'topup_token_off', 'topup_bonus_corrected', 'topup_bad_answer', 'topup_unsigned_answer', 'topup_service_down', 'topup_poll_failed', 'topup_events_gap', 'topup_events_changed', 'topup_ledger_unknown',
  'topup_address_refused', 'topup_address_cap', 'topup_pool_empty', 'topup_assignments_paused', 'topup_state_lost', 'topup_state_write_failed', 'topup_state_refused', 'topup_key_missing',
]);
/** provider-tee's content-free log events (createProviders `log`); their fields pass only through the enums below. */
export const D_LOG_EVENTS = Object.freeze([
  'accepted_list_loaded', 'key_refused_shared_with_failed_machine', 'review_for_unconfigured_route', 'route_entries_dropped',
  'route_recheck_due', 'slow_for_unconfigured_route_dropped', 'session_renewal', 'near_builds_store',
]);

/** Why provider-tee refused a request itself (its constants.js OWN_REFUSALS; a test holds the two together). */
export const OWN_REFUSALS = Object.freeze({
  request: Object.freeze(['field', 'max_tokens', 'messages', 'tools', 'tool_choice', 'parallel_tool_calls', 'param', 'effort', 'message_field', 'role', 'content', 'reasoning', 'tool_call', 'call_unanswered', 'result_unmatched', 'empty_message', 'last_message', 'body', 'paid_extra', 'not_text', 'tools_mode', 'encrypt']),
  moment: Object.freeze(['route_down', 'check_gone', 'account', 'key_gone', 'key_moved', 'probe_slot', 'signal', 'session_ended', 'session_ended_cut', 'not_marked', 'tls_pin', 'own_wait']),
});
const HTTP_NAMED = Object.freeze([400, 401, 402, 403, 404, 408, 409, 413, 422, 429]);
/**
 * too_long: a 400, 413 or 422 because the request is longer than the model's context window: it may be by our upper
 * bound, and the provider said so (its words alone may repeat the request's) or our count is certain. over_window: it may be, and the provider gave no such reason.
 */
export const CHAT_REFUSALS = Object.freeze([...OWN_REFUSALS.request, ...OWN_REFUSALS.moment, ...HTTP_NAMED.map((n) => `http_${n}`), 'http_4xx', 'http_5xx', 'too_long', 'over_window', 'unreachable', 'no_balance', 'error', 'other']);
/** The one word a failed provider call before any answer is counted under. e: provider-tee's error; over: false | 'maybe' | 'surely', longer than the window by our count. */
export function chatRefusal(e, over = false) {
  if (typeof e?.why === 'string') return CHAT_REFUSALS.includes(e.why) ? e.why : 'other';
  if (Number.isInteger(e?.http)) {
    if ([400, 413, 422].includes(e.http) && over) return e.too_long === true || over === 'surely' ? 'too_long' : 'over_window';
    if (HTTP_NAMED.includes(e.http)) return `http_${e.http}`;
    return e.http >= 500 ? 'http_5xx' : e.http >= 400 ? 'http_4xx' : 'other';
  }
  if (e?.unreachable === true) return 'unreachable';
  return e?.code === 'unavailable' ? 'no_balance' : e?.code === 'error' ? 'error' : 'other';
}

/** Section 10: counts by reason. Label values must be in the enum given. */
const COUNTERS = Object.freeze({
  refused: REASONS, // Refused, per guard / reason
  picture_refused: REASONS, // pictures (pictures.js), apart from the models' `refused`
  picture_failure: new Set(CHAT_REFUSALS),
  pictures_made: null,
  picture_open_refused: REASONS, // the open way (pictures-open.js), apart from both
  picture_open_failure: new Set(PICTURE_OPEN_FAILURES),
  pictures_open_made: null,
  dictation_refused: REASONS, // dictation (dictation.js), apart too; a failure is one of an attempt: the reserve may have answered
  dictation_failure: new Set([...CHAT_REFUSALS, 'late', 'length', 'long_text']),
  dictations_made: null,
  search_refused: REASONS,
  searches_made: null,
  pages_read: new Set(READ_OUTCOMES), // how reads of web pages ended (reader.js), never which
  captcha_refused: REASONS, // captcha (captcha.js), apart too
  captchas_made: null,
  chat_refusal: new Set(CHAT_REFUSALS), // why a provider call failed before any answer: our own rule, or the provider's HTTP status
  ended: STATES, // end state reached
  proof: PROOFS, // proof by value
  unverified: null,
  replays_refused: REASONS, // G7 / R-G8 refusals (expired, other release, in progress)
  replays_answered: null, // R-G8 recorded result returned
  usage_estimated: null, // usage estimated share (numerator)
  usage_malformed: null, // U1: provider usage that was not two safe non-negative integers, treated as absent
  usage_total: null, // denominator
  draining_refused: null,
  restarts_with_held_reservations: null, // set by the ledger at boot; listed here so the name exists
  ledger_boot_retries: null, // maintenance.js: a transient no_service at boot, retried
  alert_sink_sent: null, // O4: the gateway's own sender, removed 2026-12-16 (alerts.mjs sends): stays 0
  alert_sink_dropped: null, // O4: as alert_sink_sent, stays 0
  // a provider billing beyond a reservation (I4 loss) is alerted by the ledger, which sees the charge
  // The gateway's own alerts, then the ledger's (onAlert types): section 10 "anchor mismatch or refused checkpoint",
  // "restarts with held reservations", "provider bills beyond a reservation" are raised by the ledger and counted here.
  alert: new Set([
    'proof_invalid', 'proof_missing', 'provider_check_failure', 'anchor_unavailable', 'provider_evidence_too_large', 'provider_evidence_evicted',
    'anchor_unreachable', 'anchor_back', 'checkpoint_failed', 'ledger_fenced', 'no_service',
    'provider_billed_beyond_reservation', 'margin_cap_reached', 'implausible_provider_usage',
    'implausible_provider_record', 'settle_without_count', 'restart_with_held_reservations',
    'account_blocked_for_provider', 'ledger_task_failed',
    // Ledger: record archive, snapshots and restore (policy (12)-(15)); `restored_with_held_reservations` renamed
    'archive_failed', 'restored_from_snapshot', 'restored_held_reservations', 'rolled_back_to_snapshot', 'snapshots_off',
    'snapshot_store_failed', 'snapshot_store_back', 'stale_restore_marker', 'unusable_provider_request_id',
    // provider-tee (onAlert): quarantines and review states (G4, R-K1)
    'machine_quarantined', 'route_quarantined', 'route_review_missing_rate', 'accepted_list_refused',
    'accepted_list_conflict', 'key_banned', 'key_pool_exhausted', 'reconcile_loss', 'replay_store_failed', 'billing_public_ids_missing', 'accepted_archive_failed', 'maintenance_mode', 'vm_boot_id_missing', 'result_shape_refused',
    // Gateway: R-C1 route not used (sold below its cost) or cached price dropped, R-G6 answer from a machine in its TCB grace, E5
    // route down after first-token timeouts
    'offering_price_below_cost', 'cached_price_below_cost', 'tcb_grace', 'closed_maybe_billed', 'own_refusal_store_failed', 'usage_totals_failed', 'usage_totals_mismatch',
    // R-G3.6: the anchor did not take a release list the gateway accepted (anchor-wiring.js; offered again later)
    'anchor_release_list_offer_failed', 'release_list_checker_refused',
    'mail_send_failed', // email sign-in: the mail service did not take a code (mailer.js); a warning
    'new_accounts_full', // sign-in: so many new accounts that some were refused (login.js NEW_ACCOUNTS_HOUR, _DAY); once an hour
    'mail_day_cap', // email sign-in: MAIL_PER_DAY codes sent in 24 hours, sends to new addresses refused (login.js); a warning, once per 24 h
    'probe_key_missing', // a provider with pool keys and no probe key (boot)
    'alert_sink_failed', // O4: a page alert could not be pushed (hybrid-only TLS refused, timeout, non-2xx); a warning
    // provider-tee's usage_record_fetch_failed 3 times in a row (usage-streak.js); pages
    'usage_record_fetch_failing',
    ...PICTURE_ALERTS,
    ...PICTURE_OPEN_ALERTS,
    ...STUDIO_ALERTS,
    ...DICTATION_ALERTS,
    ...SIGHT_ALERTS,
    ...CAPTCHA_ALERTS,
    ...HANDOVER_ALERTS,
    ...BODY_ALERTS,
    'web_chat_off', // web.js: the image's web chat files were refused at boot (main.js webOf); the API serves without it
    // provider-tee, stack outage drill: were counted as dropped_field
    ...D_ALERTS,
    ...TOPUP_ALERTS,
  ]),
  body_refused: new Set(['full', 'sender', 'slow', 'small', 'small_slow']), // answered `busy` before sign-in: the whole budget, its sender's part, too slow; up to 1 MB: its sender held most of a full room, too slow
  fast_changes: new Set(['qualified', 'withdrawn']), // R-C3
  gateway_probe_failed: new Set(['rejected', 'rate_limited', 'error', 'check_failed']), // E5 gateway probe, no verdict
  dropped_field: null,
});

/** An allow-listed alert name (COUNTERS.alert): the cron check's messages name nothing else (alert-sink.js isPageAlert). */
export const isAllowedAlert = (name) => COUNTERS.alert.has(name);

export function createCounters() {
  const values = new Map();
  let onAlert = null;
  return {
    inc(name, label = null, by = 1) {
      const allowed = COUNTERS[name];
      if (allowed === undefined || (allowed === null && label !== null) || (allowed && !allowed.has(label))) {
        name = 'dropped_field';
        label = null;
      }
      const key = label === null ? name : `${name}{${label}}`;
      values.set(key, (values.get(key) || 0) + by);
      if (name === 'alert' && onAlert) {
        try {
          onAlert(label, by); // O4: the alert sink (never awaits, never throws into the caller)
        } catch {
          /* never into the caller's path */
        }
      }
    },
    /** O4: one listener for allow-listed alert increments (main.js: the alert sink). */
    setAlertListener(fn) {
      onAlert = typeof fn === 'function' ? fn : null;
    },
    get(name, label = null) {
      return values.get(label === null ? name : `${name}{${label}}`) || 0;
    },
    /** Prometheus-style text; every line is a fixed name, an enum label and a number. */
    render() {
      return [...values].map(([k, v]) => `idyl_gateway_${k.replace('{', '{reason="').replace('}', '"}')} ${v}`).join('\n') + '\n';
    },
    snapshot() {
      return Object.fromEntries(values);
    },
  };
}

const EVENTS = new Set([
  'boot',
  'listening', 'route_speed_save_failed',
  'request_end',
  'draining',
  'drained',
  'door_closed', // the operator's door before an update (gateway.js door)
  'door_opened',
  'handover', // one machine hands over to the next: how far it is
  'boot_refused',
  'alert',
  'internal_error',
  'drain_failed',
  'admin_op',
  'code_check', // main.js: a TEST staging compose skipped the code-hash boot check (code-hash.js isStagingCompose)
  ...D_LOG_EVENTS,
]);
const FIELD_ENUMS = Object.freeze({
  state: STATES,
  reason: REASONS,
  proof: PROOFS,
  alert: COUNTERS.alert,
  admin_op: new Set(ADMIN_OPS),
  admin_result: new Set(ADMIN_RESULTS),
  code_check: new Set(['staging']),
  handover: new Set(HANDOVER_PHASES),
  phase: new Set(['open', 'auth', 'reserve', 'route', 'verify', 'forward', 'stream', 'settle', 'boot', 'drain', 'admin_listen']),
});
// R-P3: a measurement admitted by a release rule is logged with its public release; only with that alert, strict shapes
const RULE_FIELDS = Object.freeze({
  kind: /^(?:tinfoil-(?:config|code)-digest|near-(?:gateway|model)-compose|near-model-workload|phala-gateway-compose)$/,
  project: /^(?:tinfoil-inference|tinfoilsh|nearai|Dstack-TEE)\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/,
  version: /^(?:gateway-stable-[0-9-]{10,90}|v?\d[A-Za-z0-9.+_-]{0,99}|[0-9a-f]{40})$/, // a release, or (NEAR's build rule) a commit
  measurement: /^[0-9a-f]{64}$/,
});
const NUMERIC_FIELDS = new Set(['ms', 'inflight', 'count', 'port']);

/**
 * The only logger in gateway-tee. `write` is the sink (stdout in production; a buffer in tests).
 * Strings are accepted only for fields with an enum and only when the value is in it; numbers only for
 * NUMERIC_FIELDS. Errors are never logged: callers pass a phase and a reason code.
 * `offerings`: the catalog's offering ids (measured config, never request data), the enum of field `offering`.
 */
export function createLogger(write = (line) => process.stdout.write(line), { offerings = [] } = {}) {
  const enums = { ...FIELD_ENUMS, offering: new Set(offerings) };
  return function log(event, fields = {}) {
    if (!EVENTS.has(event)) return;
    const line = { event };
    for (const [k, v] of Object.entries(fields)) {
      if (enums[k] && typeof v === 'string' && enums[k].has(v)) line[k] = v;
      else if (fields.alert === 'measurement_admitted_by_rule' && Object.hasOwn(RULE_FIELDS, k) && typeof v === 'string' && RULE_FIELDS[k].test(v)) line[k] = v;
      else if (NUMERIC_FIELDS.has(k) && Number.isFinite(v)) line[k] = v;
    }
    try {
      write(JSON.stringify(line) + '\n');
    } catch {
      /* logging never throws */
    }
  };
}
