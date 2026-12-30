// Boot of the ledger with retries for transient refusals, and maintenance mode when it refuses to serve for good
// (recovery.js has the ops). Kept apart from main.js so tests run it without a CVM.
//
// The ledger's boot refusals (`no_service`, services/ledger/src/ledger.js), by what fixes them:
//   transient (retried here with backoff, then maintenance):  anchor_unreachable, takeover_failed,
//                                                             snapshot_sink_unreachable
//   restore (procedure A):    no_writer_key, disk_older_than_anchor, state_file_corrupt, restore_not_anchor_head
//   rollback (procedure B):   rollback_not_approved
//   no restore applies (a human decides; the runbook says what to check): not_writer, disk_not_anchor_state
import { createAdmin } from './admin.js';
import { noServiceLedger, TRANSIENT_REASONS } from './recovery.js';
import { standIn } from './stand-in.js';

export { TRANSIENT_REASONS };
export const NO_SERVICE_REASONS = Object.freeze([
  ...TRANSIENT_REASONS,
  'no_writer_key', 'not_writer', 'disk_older_than_anchor', 'disk_not_anchor_state', 'rollback_not_approved',
  'state_file_corrupt', 'restore_not_anchor_head',
]);

/** What the operator does, per reason (health and the runbook, section 8). Fixed text, no values. */
export const REASON_ACTION = Object.freeze({
  anchor_unreachable: 'the anchor did not answer during the boot retries: fix the anchor or the network, then restart',
  takeover_failed: 'the anchor refused or lost the epoch takeover during the boot retries: check the anchor, then restart',
  snapshot_sink_unreachable: 'the snapshot dir on the encrypted disk could not be written: check the disk, then restart',
  no_writer_key: 'no writer key in the state dir (state lost or a new VM): runbook 8, procedure A (move-state-aside if the dir is not empty, restore-from-sink)',
  disk_older_than_anchor: 'the state dir is older than the anchor: runbook 8, procedure A (move-state-aside, restore-from-sink)',
  state_file_corrupt: 'a state file does not parse: runbook 8, procedure A (move-state-aside, restore-from-sink)',
  restore_not_anchor_head: 'the restored state is not the anchor head: runbook 8, procedure A (move-state-aside, restore-from-sink)',
  rollback_not_approved: 'a rollback is prepared but not applied at the anchor: runbook 8, procedure B (signatures)',
  not_writer: 'this state dir holds another writer key than the anchor, or the anchor lost or went back: recovery-info, the "anchor lost" recovery procedure; a human decides (runbook 8, move-state-aside only with --confirm)',
  disk_not_anchor_state: 'the state dir is not a version the anchor recorded: stop, a human decides (runbook 8)',
  other: 'the ledger refused to open for a reason this release does not know: stop, a human decides (runbook 8)',
});

/** The same for a machine with an empty disk, which waits (R-U7). */
export const WAITING_ACTION = 'an empty disk: it waits for the files of the machine that serves (an update with a second machine). If there is no other machine, the disk is lost: runbook 8, procedure A (publish-list, snapshot-import, restore-from-sink, then restart)';

export const BOOT_RETRY_WINDOW_MS = 10 * 60_000; // then maintenance mode, which pages
const BOOT_RETRY_FIRST_MS = 1000;
const BOOT_RETRY_MAX_MS = 30_000;

/**
 * open() until it serves. A transient no_service is retried with backoff (1 s doubling to 30 s) for windowMs; then,
 * or at once for any other no_service, returns { reason }. Errors other than no_service are thrown (boot refused).
 * @returns {Promise<{ ledger } | { reason: string }>}
 */
export async function openWithRetry(open, { log = () => {}, counters, windowMs = BOOT_RETRY_WINDOW_MS, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const until = now() + windowMs;
  for (let wait = BOOT_RETRY_FIRST_MS; ; wait = Math.min(wait * 2, BOOT_RETRY_MAX_MS)) {
    try {
      return { ledger: await open() };
    } catch (e) {
      if (e?.code !== 'no_service') throw e;
      const reason = NO_SERVICE_REASONS.includes(e.message) ? e.message : 'other';
      if (!TRANSIENT_REASONS.includes(reason) || now() + wait > until) return { reason };
      counters?.inc('ledger_boot_retries');
      log('ledger_boot_retry', { reason, wait_ms: wait });
      await sleep(wait);
    }
  }
}

/**
 * Maintenance mode's admin endpoint and gateway: the recovery ops and health, every ledger op no_service, every
 * client request 503 no_service. main.js serves both on the same TLS key and port.
 * waiting: () → how far the hand-over to this new machine is (R-U7): nothing is wrong, it only does not serve yet.
 */
export function maintenanceApp({ reason, recovery, counters, tokenSha256, log = () => {}, now = Date.now, publishReleaseList = null, waiting = null }) {
  if (!waiting) {
    counters.inc('alert', 'maintenance_mode');
    log('alert', { alert: 'maintenance_mode' });
  }
  const startedAt = now();
  const alerts = () => Object.fromEntries(Object.entries(counters.snapshot()).filter(([k]) => k.startsWith('alert{')).map(([k, v]) => [k.slice(6, -1), v]));
  const refuse = async () => {
    throw Object.assign(new Error('no_service'), { code: 'no_service' });
  };
  const admin = createAdmin({
    ledger: noServiceLedger(),
    tokenSha256,
    log,
    now,
    extra: { reconcile: refuse, door: refuse, handover: refuse, publishReleaseList: publishReleaseList ?? refuse, publishAcceptedList: refuse, ...recovery, health: () => (waiting ? { at: now(), started_at: startedAt, state: 'waiting', action: WAITING_ACTION, handover: waiting(), alerts: alerts() } : { at: now(), started_at: startedAt, state: 'maintenance', reason, action: REASON_ACTION[reason] ?? REASON_ACTION.other, alerts: alerts() }) },
  });
  return { admin, gateway: standIn({ status: 503, body: { code: 'no_service' } }) };
}
