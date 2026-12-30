// Errors that only an app sees, as counts (v0.28, op `errors.report`; R-E4, 2026-12-29). Fixed lists for the
// app that counts and the gateway that takes the counts: a word that is not on its list is counted as `other` (R-E1, R-E2), never kept.

/** What happened: a task that stopped or had to wait, or a part of the app that failed. What the gateway refused itself it counts itself. */
export const ERROR_REPORT = Object.freeze({
  KINDS: Object.freeze([
    'offline', 'gateway_check_failed', 'answer_cut', 'proof_failed', 'sign_in_failed', // the connection and what is checked on it
    'answer_too_long', 'history_too_long', 'step_limit', 'cap_reached', // a task at one of its ends
    'command_failed_to_start', 'command_timeout', 'sandbox_unavailable', 'blocked_by_system', 'file_failed', 'snapshot_failed', 'undo_failed',
    'task_resume_failed', 'unfinished_tool', 'task_store_failed', 'helper_failed',
    'browser_failed', 'computer_use_failed', 'tool_server_failed', 'dictation_failed', 'update_failed', 'app_error', 'app_crashed', 'other',
  ]),
  SYSTEMS: Object.freeze(['mac', 'windows', 'linux', 'other']),
  ROWS_MAX: 64, // of one report
  TIMES_MAX: 10_000, // of one row
  EVERY_MS: 3_600_000, // one report an hour, of one day
  DAYS_MAX: 7, // so old may the day of a report be
});

const VERSION = /^[01]\.1?\d\.1?\d$/;
/** An app version of the fixed list 0.0.0 to 1.19.19, or `other`. */
export const appVersionOf = (v) => (typeof v === 'string' && VERSION.test(v) ? v : 'other');
export const appSystemOf = (v) => (ERROR_REPORT.SYSTEMS.includes(v) ? v : 'other');
export const errorKindOf = (v) => (ERROR_REPORT.KINDS.includes(v) ? v : 'other');
