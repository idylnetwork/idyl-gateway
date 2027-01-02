// IDYL ledger: accounts, reservations, settlement, agent sub-budgets, top-ups, and their rollback
// protection through the state anchor. Source of truth: the system logic; every rule id below refers to it.
//
// Two views of the state:
//   working    every accepted change, in memory; guards (G1, G2, G6, I14) are checked here, so two calls in
//              flight can never both pass one balance or one cap (JS runs each mutation in one tick: atomic).
//   committed  the last version the anchor recorded. Everything shown or acted on is read from it, and every
//              call that changes money resolves only once its change is in it (R-G3.3, I15).
// The checkpoint loop turns working into version n+1: pending on disk (fsync), anchor records it, commit
// (R-G3.2). Boot follows R-G3.4, then R-B4 recovers reservations held at a crash.
import fs from 'node:fs';
import path from 'node:path';
import { newWriterKey, sign, verify, checkpointMessage, takeoverMessage, HEX64 } from '../../anchor/src/wire.js';
import { AnchorRefused } from './anchor-client.js';
import { canonical, sha256hex } from './canonical.js';
import { Archive } from './archive.js';
import { reconcile as reconcileRecords } from './reconcile.js';
import { VersionedDisk, writeFileDurable } from './disk.js';
import { Journal } from './journal.js';
import { readRestoreMarker, clearRestoreMarker, RESTORE_MARKER, RESTORE_MARKER_TTL_MS, sealVersion, keyOf, ROLLBACK_CHANGED_FILE } from './backup.js';
import { NO_CHARGES, addTotals, chargedOf, countCharge, heldOf, proveTotals, recentOf, wellFormed } from './usage-totals.js';
import { canonicalWithParts, changedAccounts, sealNote } from './snapshots.js';
import { LedgerError, SimulatedCrash } from './errors.js';
import { elsewhere, openReport, signReport } from './handover.js';
import { costOf, exactCost, cachedOf, cachedPriceOf, maxCost, outputHeldBy, plausibleUsage, isCount, isAmount, inputBound, answerLength } from './money.js';
import { isSightCount, setSightIn, sightAsAllIn, sightCharge, sightOffIn, switchOffAfterLoss } from './sight.js';
import { trialOf, trialView, trialPrice, fitTrial, fitPiece, holdTrial, finishTrial, ratesOf, takeRates } from './trial.js';
import { BACK, GIFT, backOf, doubted, endOfGift, endOrder, isInHand, isOpen, isStale, orderNews, usualOf } from './orders.js';
import * as B from './bonus.js';
import * as C from './constants.js';
import * as A from './accounts.js';

/**
 * R-B2 / R-B4 (b): the cost of a PLAUSIBLE provider count. A count priced past the safe-integer range (only with a
 * price near the limit) never throws: `cost` is MAX_SAFE_INTEGER (every caller caps the charge at the reservation),
 * `exact` is the true cost as a decimal string and `out_of_range` is set, so a loss is never recorded as a made-up
 * number.
 */
function providerCost(prices, { input_tokens, output_tokens, cached_input_tokens }) {
  const cached = cachedOf({ input_tokens, cached_input_tokens });
  try {
    return { cost: costOf(prices, input_tokens, output_tokens, cached), out_of_range: false };
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    return { cost: Number.MAX_SAFE_INTEGER, out_of_range: true, exact: exactCost(prices, input_tokens, output_tokens, cached).toString() };
  }
}

/** Content-free counters of an approved rollback (the account list itself stays in ROLLBACK_CHANGED_FILE). */
function rollbackSummary(dir, marker, head) {
  let changed = null;
  try {
    changed = JSON.parse(fs.readFileSync(path.join(dir, ROLLBACK_CHANGED_FILE), 'utf8'));
  } catch {
    /* reported as unknown below */
  }
  return { n: head.n, epoch: head.epoch, from_n: marker.from_n, changed_accounts: changed?.accounts?.length ?? null, complete: changed?.complete ?? false, missing: changed?.missing ?? null, ancestry_verified: changed?.ancestry_verified ?? false, bad_notes: changed?.bad_notes ?? null };
}

const REQUEST_ID = /^[0-9a-f]{32}$/; // idyl-protocol v0 (aab7962): request_id = hex of 16 random bytes
const EVENT_ID = /^[\x21-\x7e]{1,200}$/;
const PROOFS = new Set(['valid', 'invalid', 'missing', 'none_partial', 'channel_only', 'none']); // none: grade open (R-O7)

/** R-O4: an account's consent that stands, or undefined. It is the last one; every earlier one has its end. */
const standing = (acct) => (acct?.open_consent ?? []).findLast((x) => x.ended_at === undefined);
const consentAnswer = (x) => (x ? { version: x.version, since: x.at } : null);

const HEX32 = /^[0-9a-f]{32}$/;
/** Ids the ledger makes (account, task, API key, request) are hex of 16 bytes: anything else never reaches state. */
function id32(x, what) {
  if (typeof x !== 'string' || !HEX32.test(x)) throw new LedgerError('bad_request', what);
  return x;
}
/** Other ids used as map keys (event, offering, route, provider): printable, bounded, never an Object.prototype name. */
function safeKey(x, what) {
  if (typeof x !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(x) || x === '__proto__' || x === 'prototype' || x in Object.prototype) throw new LedgerError('bad_request', what);
  return x;
}
/** provider_request_id only keys Maps: any printable string up to 256 chars (as the gateway's admin accepts); else null. */
const provId = (x) => (typeof x === 'string' && x.length >= 1 && x.length <= 256 && !/[\x00-\x1f\x7f]/.test(x) ? x : null);
/**
 * R-P5: the bytes a provider signs with its pre-agreed report key: domain ‖ canonical JSON
 * { issued_at, provider, provider_request_id }. The provider is inside the signed bytes, so provider X's key can
 * never speak for provider Y.
 */
export function abuseReportMessage({ provider, provider_request_id, issued_at }) {
  return Buffer.from(`${C.ABUSE_REPORT_DOMAIN}${canonical({ issued_at, provider, provider_request_id })}`, 'utf8');
}
function abuseReportKeysOf(keys) {
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) throw new TypeError('abuseReportKeys: { provider: pubHex | [pubHex] }');
  const out = new Map();
  for (const [provider, v] of Object.entries(keys)) {
    const list = Array.isArray(v) ? v : [v];
    try {
      safeKey(provider, 'provider');
    } catch {
      throw new TypeError(`abuseReportKeys: bad provider name ${JSON.stringify(provider)}`);
    }
    if (!list.length || !list.every((k) => typeof k === 'string' && HEX64.test(k))) throw new TypeError(`abuseReportKeys.${provider}: ed25519 public key(s), hex`);
    out.set(provider, [...list]);
  }
  return out;
}
const ID_MAPS = ['accounts', 'sessions', 'reservations', 'records', 'tasks', 'payment_events', 'recoveries', 'margins', 'tail_factors', 'refusals', 'orders'];
/** Every id-keyed map of the state has a null prototype, so no key can resolve to Object.prototype members. */
function hardenState(st) {
  for (const k of ID_MAPS) st[k] = Object.assign(Object.create(null), st[k] ?? {});
  if (wellFormed(st.usage_totals)) st.usage_totals.accounts = Object.assign(Object.create(null), st.usage_totals.accounts);
  return st;
}

export function emptyState() {
  return {
    v: 1,
    accounts: {},
    sessions: {}, // secretHash(token) → { account_id, expires_at }
    reservations: {}, // request_id → Reservation (state 'held' only; ended ones become records)
    records: {}, // request_id → RequestRecord
    orders: {}, // request_id → an order at a service outside that runs for minutes, and a charged one while it is followed (orders.js, ST15)
    tasks: {}, // task_id → AgentTask
    payment_events: {}, // event_id → { account_id, amount, applied_at, before_final?: true, asked_back?: { at, by }, taken_back?: [{ amount, at, by }] }   (R-B8); beside it topups_paused_at?: ms, topups_clock_doubt?: true, topup_token?: { mint, program, decimals, logo, state, … } (setTopupToken), pictures?: { on, … } (setPictures), sight?: { routes, accounts } (sight.js: pictures as input that are switched off); own_token?: true, and `bonus:<event_id>` beside it with bonus: { bps, promo_bps, promo_paid }
    recoveries: {}, // request_id → pending R-B4 (b) recovery
    margins: {}, // offering_id → input margin permille, raised after a loss (I4)
    tail_factors: {}, // route_id → R-B4 (c) tail factor permille, raised by R-B6
    refusals: {}, // request_id → refused-at-reserve record (R-B7), kept for the replay window only
    usage_totals: { n: 0, done: true, accounts: Object.create(null) }, // totals of the charged requests (usage-totals.js)
    // handed: { [writer_pub]: { at, until } }, only once a machine has handed the ledger over (handover.js); a reservation it held then has `with: writer_pub`
    losses: [], // { request_id, offering_id, amount, out_of_range?, amount_exact? (decimal string), at }   (I4); of a request with pictures also { sight: true, route_id, account_id, seen? }; of a piece that cost us more than was held { piece: true }
  };
}

/** What is sold by the piece and not by tokens: kind of offering → the field that counts it. */
const PIECES = Object.freeze({ image: 'images', speech: 'dictations', captcha: 'captchas', search: 'searches' });
const pieceOf = (r) => (r.images ? 'images' : r.dictations ? 'dictations' : r.captchas ? 'captchas' : r.searches ? 'searches' : null);

/** R-B7 settlement content; shape of idyl-protocol v0 frames.js SETTLEMENT_FIELDS. */
function settlementOf(rec) {
  const out = { request_id: rec.request_id, charge: rec.amount, quota_after: 0, balance_after: rec.balance_after, proof: rec.proof, usage: { tokens_in: rec.tokens_in, tokens_out: rec.tokens_out, source: rec.usage_source, ...(rec.tokens_cached > 0 ? { tokens_cached: rec.tokens_cached } : {}), ...(rec.images > 0 ? { images: rec.images } : {}), ...(rec.dictations > 0 ? { dictations: rec.dictations } : {}), ...(rec.captchas > 0 ? { captchas: rec.captchas } : {}), ...(rec.searches > 0 ? { searches: rec.searches } : {}) } };
  if (rec.task_after) out.task = { ...rec.task_after }; // the agent task after this charge (R-A2)
  return out;
}

/** The cached part of a provider's input count on a record: only when there is one (absent = 0, as in every older record). */
const cachedField = (usage) => { const n = usage ? cachedOf(usage) : 0; return n > 0 ? { tokens_cached: n } : {}; };
/** A lower price for cached input, kept with the reservation (and its recovery) like the other two; absent = price_in. */
const cachedPriceField = (p) => { const c = cachedPriceOf(p); return c < p.price_in ? { price_cached: c } : {}; };
const isPrice = (p) => isCount(p?.price_in) && isCount(p.price_out);
const isFit = (f) => isAmount(f?.least) && isAmount(f.usual) && isAmount(f.places);
/** What a request of this account can be held for now: its balance, its task's cap (G6) and its API key's monthly limit, whichever ends first. */
const roomFor = (acct, task, keyLeft) => Math.max(0, Math.min(acct.balance_usd_micro, task && task.budget_cap !== null ? task.budget_cap - task.spent - task.held : Infinity, keyLeft));

/**
 * API key money (protocol v0.14): { month, spent } on the key, only once it is first used. `spent` counts the calendar
 * month `month` (UTC) in which charges settled; `limit` (absent = none) bounds spent + held in a month. What is held is
 * read from the open reservations, never stored: a released ledger that ran in between (rollback) cannot leave it wrong.
 */
const monthOf = (ms) => new Date(ms).toISOString().slice(0, 7);
const apiKeyOf = (s, account_id, id) => (id ? s.accounts[account_id]?.api_keys.find((k) => k.id === id) : undefined);
const keySpent = (k, now) => (k.month === monthOf(now) ? k.spent : 0);
const keyHeld = (s, k) => Object.values(s.reservations).reduce((n, r) => (r.api_key_id === k.id ? n + r.max_cost : n), 0);
const keyRoom = (s, k, at) => (k?.limit != null ? k.limit - keySpent(k, at) - keyHeld(s, k) : Infinity);
/** How many requests of the account hold money now. */
const runningOf = (s, account_id) => Object.values(s.reservations).reduce((n, r) => n + (r.account_id === account_id), 0);
/** A charge on the key, in the month of `now`. */
function keyCharge(k, charge, now) {
  if (!k) return;
  k.spent = keySpent(k, now) + charge;
  k.month = monthOf(now);
}
/** Give back part of a charge made at `at` (R-B4 refund): only while the key still counts that month. */
function keyRefund(k, refund, at) {
  if (k && k.month === monthOf(at)) k.spent = Math.max(0, k.spent - refund);
}
const keyView = (s, k, now) => ({ id: k.id, label: k.label, created_at: k.created_at, revoked: k.revoked, last_used_at: k.last_used_at ?? null, limit: k.limit ?? null, spent: keySpent(k, now), held: keyHeld(s, k) });

const taskSnapshot = (t) => (t ? { task_id: t.task_id, budget_cap: t.budget_cap, spent: t.spent, held: t.held } : undefined);

export class Ledger {
  constructor({ dir, anchor, catalog, providers = null, bootId, vmBootId = readVmBootId(), now = Date.now, genesis = false, writerKey = null, onAlert = () => {}, faults = {}, signinDomain = 'idylnetwork.com', abuseReportKeys = {}, abuseReportsPerProvider = C.ABUSE_REPORTS_PER_PROVIDER, snapshots = null, archive = {}, checkpointIntervalMs = C.CHECKPOINT_INTERVAL_MS, journalIntervalMs = C.JOURNAL_INTERVAL_MS, anchorRetryMs = C.ANCHOR_RETRY_MS, recoveryRecheckMs = C.RECOVERY_RECHECK_MS, headCheckMs = C.HEAD_CHECK_MS, totalsRetryMs = C.TOTALS_RETRY_MS, totalsDayMs = C.TOTALS_DAY_MS }) {
    if (!dir || !anchor || !catalog) throw new TypeError('dir, anchor and catalog are required');
    if (typeof bootId !== 'string' || !bootId) throw new TypeError('bootId (the VM boot id) is required');
    // R-B4 (c) "only the process died, the VM lived": keyed on the VM's boot id (the kernel's, same for every
    // process of one VM boot), not on the gateway's per-process boot id (the gateway makes new R-G2 keys at each
    // start).
    if (vmBootId !== null && (typeof vmBootId !== 'string' || !vmBootId)) throw new TypeError('vmBootId: string or null');
    Object.assign(this, { dir, anchor, catalog, providers, bootId, vmBootId: vmBootId ?? null, now, genesis, writerKey, onAlert, faults, signinDomain });
    // R-P5: each provider's pre-agreed report key(s), ed25519 public hex (an array during a key change)
    this.abuseReportKeys = abuseReportKeysOf(abuseReportKeys);
    if (!Number.isSafeInteger(abuseReportsPerProvider) || abuseReportsPerProvider < 1) throw new TypeError('abuseReportsPerProvider ≥ 1');
    this.abuseReportsPerProvider = abuseReportsPerProvider;
    // Policy 2026-12-15 (12) "before real money": a sealed snapshot (and a change note) with every checkpoint.
    // On by default when a sink and key are passed; { enabled: false } or no option → off, alerted at boot.
    if (snapshots && snapshots.enabled !== false) {
      const { sink, key, timeoutMs = C.SINK_CALL_TIMEOUT_MS } = snapshots;
      if (!sink || !['put', 'get', 'putNote', 'notes'].every((m) => typeof sink[m] === 'function')) throw new TypeError('snapshots.sink: { put, get, has?, latest, list, putNote, notes }');
      if (!isAmount(timeoutMs)) throw new TypeError('snapshots.timeoutMs');
      this.snapshots = { sink, key: keyOf(key), timeoutMs };
    } else this.snapshots = null;
    // Old finished records leave the anchored state for the archive (archive.js). On unless { enabled: false }.
    // keepMs below REFUSAL_KEEP_MS (≥ 2 × the R-G8 window) would break replays: only with allowShortKeep (tests, soak).
    if (archive && archive.enabled !== false) {
      const { keepMs = C.RECORD_KEEP_MS, intervalMs = C.ARCHIVE_INTERVAL_MS, batch = C.ARCHIVE_BATCH, cacheMax = C.ARCHIVE_CACHE_MAX, allowShortKeep = false } = archive;
      if (!Number.isSafeInteger(keepMs) || (keepMs < C.REFUSAL_KEEP_MS && !allowShortKeep)) throw new TypeError('archive.keepMs: ≥ REFUSAL_KEEP_MS (2 × the replay window + margin)');
      if (!Number.isSafeInteger(batch) || batch < 1 || !Number.isSafeInteger(cacheMax) || cacheMax < 1) throw new TypeError('archive.batch, archive.cacheMax ≥ 1');
      this.archiveOpts = { keepMs, intervalMs, batch, cacheMax };
    } else this.archiveOpts = null;
    this.archive = null; // opened at boot
    this.totalsRetryMs = totalsRetryMs;
    this.totalsDayMs = totalsDayMs;
    this.totalsSeen = null; // request ids, while old charges are counted (#fillTotals)
    this.archiving = false;
    // keys (`map\nid`) removed since the last checkpoint without any change to their account: archived records and
    // pruned refusals. The change note of the next version does not list their accounts (policy (12) rollback).
    this.unchangedRemovals = new Set();
    this.intervals = { checkpoint: checkpointIntervalMs, journal: journalIntervalMs, anchorRetry: anchorRetryMs, recovery: recoveryRecheckMs, headCheck: headCheckMs };
    this.serving = false;
    this.timeMatchUnsafe = new Set(); // R-B4 (b) time-matched requests that can never be matched safely (cache)
    this.fenced = null; // reason, once fenced: nothing more is written or admitted (I6, I13)
    this.halted = false; // simulated crash (tests)
    this.handing = null; // from the last version on (handOff): nothing changes the state any more, ends become reports (R-U8, R-U10)
    this.onReport = null; // called with a request_id: a report waits to be sent
    this.draining = false;
    this.anchorDown = false;
    this.snapshotDown = false; // Policy (12): the sink failed; handled like R-G3.5, alerted on its own
    this.seq = 0; // number of mutations applied to working
    this.committedSeq = 0;
    this.inflight = null; // { n, hash, text, seq, prev, parts, changed, stored }: pending version sent to the anchor, re-sent unchanged until answered
    this.waiters = [];
    this.timers = new Set();
    this.checkpointing = false;
    this.checkpointTimes = []; // the last CHECKPOINT_TIMES_KEPT checkpoints: this machine's own work in ms (load())
    this.stateBytes = 0; // length of the last committed state text
    this.nonces = new Map(); // wallet sign-in nonces, memory only
    this.googleNonces = new Map(); // Google sign-in nonces (protocol v0.9), memory only: nonce → exp
    this.emailChallenges = new Map(); // memory only: emailHash → Map(client group key → { code_hash, exp, attempts })
    this.emailBudget = new Map(); // emailHash → { since, fails }: R-U2 address-wide guess ceiling across groups
    this.emailGroupBudget = new Map(); // `${emailHash}:${group key}` → { since, starts, fails }: U2, per client group
    this.task = {
      open: (a) => this.#taskOpen(a),
      update: (a) => this.#taskUpdate(a),
      close: (a) => this.#taskClose(a),
      get: (a) => this.#taskGet(a),
    };
    this.login = {
      walletChallenge: (w, opts) => this.#walletChallenge(w, opts),
      // admitNew: called just before a sign-in would make an account, nothing used up yet; it throws a LedgerError to refuse
      wallet: (a, { admitNew, trial } = {}) => this.#walletLogin(a, null, admitNew, trial),
      linkWallet: (account_id, a) => this.#walletLogin(a, account_id),
      googleChallenge: (binding) => this.#googleChallenge(binding),
      google: (a, { admitNew, trial } = {}) => this.#googleLogin(a, null, admitNew, trial),
      emailStart: (e, group) => this.#emailStart(e, group),
      /** Whether an email address already signs in to an account (the gateway's day cap lets these through). */
      emailHasAccount: (e) => {
        const n = A.normalizeEmail(e);
        return n !== null && this.byMethod.has(`email:${A.emailHash(n)}`);
      },
      emailFinish: (a, group, { admitNew, trial } = {}) => this.#emailFinish(a, null, group, admitNew, trial),
      linkEmail: (account_id, a, group) => this.#emailFinish(a, account_id, group),
    };
    // history reads (usage): one runs at a time, one per account; see #usageNext
    this.usageJobs = []; // waiting: { account_id, run, resolve, reject }
    this.usageBusy = new Set(); // accounts with a call waiting or running
    this.usageRead = new Map(); // account_id → { at, bytes } read in the current USAGE_WINDOW_MS, oldest first
    this.usageRunning = false;
    this.usageStopped = false; // draining: none is taken, the running one ends
    this.apiKeys = {
      create: (account_id, label, limit) => this.#apiKeyCreate(account_id, label, limit),
      update: (account_id, key_id, change) => this.#apiKeyUpdate(account_id, key_id, change),
      list: (account_id) => this.#apiKeyList(account_id),
      revoke: (account_id, key_id) => this.#apiKeyRevoke(account_id, key_id),
    };
  }

  // ---------------------------------------------------------------- boot (R-G3.4, I6)

  async boot() {
    const noService = (why) => {
      this.#emit({ type: 'no_service', reason: why });
      return new LedgerError('no_service', why);
    };
    this.disk = new VersionedDisk(this.dir);
    // Policy (15) pilot: the FileSink is on the gateway's disk but outside the state dir (never mixed with the
    // state files, the archive, or a restore's empty-dir checks). Real paths: a symlink cannot hide it.
    if (this.snapshots && typeof this.snapshots.sink.dir === 'string') {
      const sd = fs.realpathSync(this.snapshots.sink.dir);
      const ld = fs.realpathSync(this.dir);
      if (sd === ld || sd.startsWith(ld + path.sep)) throw new TypeError('snapshots.sink: the FileSink dir must be outside the ledger state dir');
    }
    let head;
    try {
      head = await this.anchor.head();
    } catch {
      throw noService('anchor_unreachable'); // R-G3.4: anchor unreachable → no service
    }
    let writer = this.disk.readWriter();
    let committed, pending, restored;
    try {
      committed = this.disk.read('committed');
      pending = this.disk.read('pending');
      restored = readRestoreMarker(this.dir); // written by backup.restore(): this VM restores a snapshot
    } catch {
      throw noService('state_file_corrupt');
    }
    // Policy (12) pilot rollback (snapshots.js prepareRollback): this VM never takes the epoch itself; the
    // anchor's rollback, signed by the named people of R-G3.8, names this VM's writer key. Until then: no service.
    const isRollback = restored?.kind === 'rollback';
    let rolledBack = null;
    // Policy (14): this boot settles a restored snapshot's held reservations (no journal); the marker is cleared
    // only once that recovery is anchored, so a crash in between redoes it in restore mode
    let restoreCtx = null;
    // A restored snapshot is taken over only if the anchor is still exactly where it was at restore time.
    const restoreOk = !isRollback && !!restored && !!committed && !pending && committed.n === restored.n && committed.hash === restored.hash &&
      this.now() - restored.created_at <= RESTORE_MARKER_TTL_MS &&
      head.epoch === restored.from_epoch && head.n === restored.n && head.hash === restored.hash;
    if (restored && writer && head.writer_pub === writer.pub) {
      // the takeover (or the signed rollback) was recorded. Restore mode only while nothing was anchored since: the
      // head is still the restored version (n, hash). Otherwise the marker is stale (the restored VM already served,
      // or its recovery was anchored before a crash): dropped, so its later reservations keep R-B4 (a)
      if (head.n === restored.n && head.hash === restored.hash) {
        if (isRollback) rolledBack = rollbackSummary(this.dir, restored, head);
        restoreCtx = { kind: isRollback ? 'rollback' : 'head', snapshot_at: restored.snapshot_at ?? null, restored_at: this.#stampRestored(restored) };
      } else {
        clearRestoreMarker(this.dir);
        this.#emit({ type: 'stale_restore_marker', n: restored.n, head_n: head.n });
      }
      restored = null;
    }
    if (restored && isRollback) throw noService('rollback_not_approved');
    if (!writer) {
      if (restored && !restoreOk) throw noService('restore_not_anchor_head');
      if (!restoreOk && (!this.genesis || head.n !== 0 || head.writer_pub || committed || pending)) throw noService('no_writer_key');
      writer = this.writerKey ?? newWriterKey(); // writerKey: made before the switch, so that the anchor knows this machine already (R-U8)
      this.disk.writeWriter(writer); // durable before the anchor learns the key, so a crash cannot lose it
    }
    this.writer = writer;
    if (head.writer_pub !== writer.pub) {
      // Pilot: no replication (R-G9 standby is not built), so a takeover is allowed only at genesis, or by a VM
      // restored from a snapshot equal to the anchor's head (backup.js).
      if (restored && !restoreOk) throw noService('restore_not_anchor_head');
      if (!restoreOk && !(this.genesis && head.n === 0 && !head.writer_pub && !committed && !pending)) throw noService('not_writer');
      const body = { writer_pub: writer.pub, from_epoch: head.epoch, n: head.n, hash: head.hash };
      // re-stamped on every takeover attempt: the anchor shows we are not the writer yet, so an earlier refused or
      // failed attempt's time must not shorten (c); durable before the takeover. This matters mostly when the old VM
      // is alive but cut off: it can still forward until it is fenced, which happens only at the takeover that succeeds
      const restoredAt = restored ? this.#stampRestored(restored, { again: true }) : null;
      try {
        head = await this.anchor.takeover({ ...body, sig: sign(writer.seed, takeoverMessage(body)) });
      } catch {
        throw noService('takeover_failed');
      }
      if (restored) {
        this.#emit({ type: restored.kind === 'handed' ? 'took_over' : 'restored_from_snapshot', n: head.n, epoch: head.epoch });
        restoreCtx = { kind: 'head', snapshot_at: null, restored_at: restoredAt };
      }
    }
    this.epoch = head.epoch;
    const cn = committed?.n ?? 0;
    const chash = committed?.hash ?? null;
    let text;
    if (cn === head.n && chash === head.hash) {
      if (pending) this.disk.discardPending(); // a pending version the anchor never recorded is discarded
      text = committed ? committed.state : canonical(emptyState());
    } else if (pending && pending.n === head.n && pending.hash === head.hash) {
      this.disk.commitPending(); // the anchor recorded it before the crash: commit
      text = pending.state;
    } else {
      throw noService(cn < head.n ? 'disk_older_than_anchor' : 'disk_not_anchor_state');
    }
    this.n = head.n;
    this.committedHash = head.hash;
    this.stateBytes = text.length;
    this.working = hardenState(JSON.parse(text));
    this.committed = hardenState(JSON.parse(text));
    this.#rebuildIndexes();
    this.#openTotals(head.n);
    if (this.snapshots) {
      // the base for the next change note, and the head itself in the sink (the option may be new, or the last put
      // happened on another VM): "the newest snapshot always equals the anchor's head" from the first version on
      this.parts = canonicalWithParts(this.working).parts;
      if (head.n > 0) {
        try {
          // always (re)put: refreshes the head's place in the sink's put order, so retention (newest puts) keeps it
          // also after a rollback, when the sink still holds the cut history's newer versions
          await this.#sinkPut(head.n, head.hash, sealVersion({ epoch: head.epoch, n: head.n, hash: head.hash, state: text }, this.snapshots.key, this.now()));
        } catch {
          throw noService('snapshot_sink_unreachable');
        }
      }
    } else this.#emit({ type: 'snapshots_off' }); // Policy (12): the pilot must see that they are off
    if (rolledBack) this.#emit({ type: 'rolled_back_to_snapshot', ...rolledBack });
    if (this.archiveOpts) this.archive = new Archive(this.dir, { cacheMax: this.archiveOpts.cacheMax }).open();
    this.journalFile = new Journal(this.dir);
    this.journalFile.open();
    // An older copy forgot what was given and taken after it, and who paused what: automatic top-ups wait for a person (R-B8)
    // and so does Studio (ST15h)
    if (restoreCtx?.kind === 'rollback') {
      const { seq } = this.#mutate((s) => {
        s.topups_paused_at ??= this.now();
        s.orders_paused_at ??= this.now();
        // R-PH3. A rollback to a non-head snapshot cannot prove what was disabled or admitted later.
        s.phala_stable = { unknown: true };
      });
      await this.#anchored(seq);
    }
    await this.#recoverOrders(); // before the journal is cleared: a number may stand only there
    await this.#recoverOrphans(restoreCtx); // R-B4 (policy (14) for a restored snapshot's held reservations)
    // R-U9: this machine wrote a last version and started again before anybody took it over. A version of its own comes
    // first, so that no copy of the last one is the newest any more; refused, somebody has taken over, and this one does not serve.
    if (this.working.handed?.[writer.pub]) await this.#anchored(this.#mutate((s) => this.#takeMarksOff(s)).seq);
    await this.#giveUp();
    if (restoreCtx) {
      this.#fault('before_restore_marker_clear');
      clearRestoreMarker(this.dir); // durable (dir fsync) before serving
    }
    this.serving = true;
    this.servingSince = this.now();
    this.#every(this.intervals.journal, () => this.journalFile.flush());
    this.#every(this.intervals.recovery, () => this.recoverTick().catch(() => {}));
    this.#every(this.intervals.headCheck, () => this.checkHead().catch(() => {}));
    this.#every(C.REFUSAL_PRUNE_MS, () => this.pruneRefusals());
    if (this.archive) this.#every(this.archiveOpts.intervalMs, () => void this.archiveTick());
    this.totalsFilled = this.#fillTotals(); // not awaited: a start does not wait for it (tests do)
    return this;
  }

  /**
   * Policy (14): the time of the restore, stamped into the marker (durably) before each takeover attempt and kept
   * once the takeover (or signed rollback) is recorded, so a re-boot (a recovery that could not be anchored, a crash)
   * never moves it later and the (c) estimate (run until the restore) cannot grow.
   */
  #stampRestored(marker, { again = false } = {}) {
    if (!again && Number.isSafeInteger(marker.restored_at)) return marker.restored_at;
    // never before the marker was written (a clock behind the restore tool's): later is the conservative side for (c)
    marker.restored_at = Math.max(this.now(), marker.created_at);
    writeFileDurable(path.join(this.dir, RESTORE_MARKER), JSON.stringify(marker));
    return marker.restored_at;
  }

  /** Drop recorded refusals older than the replay window (their envelopes are refused by R-G8 anyway). */
  pruneRefusals() {
    if (!this.serving || this.closed) return;
    const cut = this.now() - C.REFUSAL_KEEP_MS;
    const old = Object.keys(this.working.refusals ?? {}).filter((id) => this.working.refusals[id].started_at < cut);
    if (!old.length) return;
    this.#mutate((s) => {
      for (const id of old) {
        delete s.refusals[id];
        this.unchangedRemovals.add(`refusals\n${id}`); // no change to the account (change notes)
      }
    });
  }

  // ---------------------------------------------------------------- archive of old records (archive.js)

  /**
   * Finished, anchored records that may leave the state: finished before now − keepMs, final (no pending R-B4 (b)
   * recovery), equal in both views, and not inside the window a pending time-matched recovery (policy (9)/(13))
   * or a time-matched request in flight still compares against (#timeMatch: records finishing ≥ forward − 2 × skew).
   */
  #archivable() {
    let cut = this.now() - this.archiveOpts.keepMs;
    const guard = (provider, forwarded_at) => {
      if (C.TIME_MATCHED_PROVIDERS.has(provider) && Number.isFinite(forwarded_at)) cut = Math.min(cut, forwarded_at - 2 * C.TINFOIL_MATCH_SKEW_MS);
    };
    for (const view of [this.working, this.committed]) {
      for (const r of Object.values(view.recoveries)) guard(r.provider, r.forwarded_at ?? r.deadline - C.PROVIDER_RECORD_WINDOW_MS);
    }
    for (const [, e] of this.journalFile?.entries ?? []) guard(e.provider, e.forwarded_at);
    const out = [];
    const recs = this.committed.records;
    for (const id in recs) {
      const r = recs[id];
      if (!(Number.isSafeInteger(r.finished_at) && r.finished_at < cut)) continue;
      if (r.refund_rule === 'pending' || this.committed.recoveries[id] || this.working.recoveries[id] || this.working.reservations[id] || this.committed.orders[id] || this.working.orders[id]) continue;
      const w = this.working.records[id];
      if (!w || w.refund_rule === 'pending') continue;
      if (w !== r && canonical(w) !== canonical(r)) continue; // as the removal checks: never picked again and again
      out.push(r);
      if (out.length >= this.archiveOpts.batch) break;
    }
    return out;
  }

  /**
   * Move old records to the archive, in batches of ≤ archive.batch per mutation. Per batch: the archive write is
   * durable (fsync) BEFORE the mutation that removes those records from the state; that mutation is anchored like
   * any other. A crash in between leaves them in both (reads dedupe by request_id). Returns the count moved.
   */
  async archiveTick() {
    if (!this.archive || this.archiving || !this.serving || this.closed || this.halted || this.fenced || this.anchorDown || this.draining) return 0;
    this.archiving = true;
    let moved = 0;
    try {
      await this.#letOrdersGo();
      for (;;) {
        const batch = this.#archivable();
        if (!batch.length) break;
        await this.archive.append(batch);
        this.#fault('after_archive_write');
        if (this.halted || this.fenced || this.closed || this.handing || !this.serving) break;
        const { result: removed } = this.#mutate((s) => {
          let n = 0;
          for (const r of batch) {
            const cur = s.records[r.request_id];
            // a finished record never changes; checked anyway, in the same tick as the delete
            if (!cur || cur.refund_rule === 'pending' || s.recoveries[r.request_id] || canonical(cur) !== canonical(r)) continue;
            delete s.records[r.request_id];
            this.unchangedRemovals.add(`records\n${r.request_id}`); // no change to the account (change notes)
            if (r.provider && r.provider_request_id) {
              const k = `${r.provider}\n${r.provider_request_id}`;
              if (this.byProviderRequest.get(k) === r.request_id) this.byProviderRequest.delete(k);
            }
            n++;
          }
          return n;
        });
        moved += removed;
        if (!removed || batch.length < this.archiveOpts.batch) break;
        await new Promise((r) => setImmediate(r)); // let requests run between batches
      }
    } catch (e) {
      if (e instanceof SimulatedCrash) this.#halt();
      else this.#emit({ type: 'archive_failed', error: e?.message }); // state unchanged; retried next interval
    } finally {
      this.archiving = false;
    }
    return moved;
  }

  /** R-B6 over the anchored records of the state plus the archive, [from, to), one per request_id. */
  async reconcile({ from, to, bills } = {}) {
    const live = Object.values(this.committed.records); // taken before the archive is read: a record moved meanwhile is in both
    const { losses } = this.committed;
    if (!this.archive || !Number.isFinite(from) || !Number.isFinite(to) || from >= to) return reconcileRecords(live, bills, { from, to, losses });
    const seen = new Set(live.map((r) => r.request_id));
    const old = (await this.archive.between(from, to)).filter((r) => !seen.has(r.request_id));
    return reconcileRecords([...live, ...old], bills, { from, to, losses });
  }

  /** I6: a serving ledger still holds the epoch, also with no traffic; lost → fenced. Unreachable → R-G3.5. */
  async checkHead() {
    if (this.halted || this.fenced || this.handing || !this.serving) return;
    let head;
    try {
      head = await this.anchor.head();
    } catch {
      this.#anchorFailed();
      return;
    }
    if (this.halted || this.fenced || this.handing) return;
    if (head.writer_pub !== this.writer.pub || head.epoch !== this.epoch) return this.#fence('epoch_lost');
    // I6: the anchor's version must be ours (or the one we have in flight); a newer one means another writer
    const ours = (head.n === this.n && head.hash === this.committedHash) || (head.n < this.n) || (this.inflight && head.n === this.inflight.n && head.hash === this.inflight.hash);
    if (!ours) return this.#fence('version_mismatch');
    if (this.anchorDown && !this.inflight && this.seq === this.committedSeq) {
      this.anchorDown = false;
      this.#emit({ type: 'anchor_back' });
    }
  }

  #rebuildIndexes() {
    this.byMethod = new Map(); // 'wallet:<id>' | 'email:<hash>' → account_id
    this.byKey = new Map(); // secretHash(api key) → { account_id, key_id }
    this.eventsOf = new Map(); // account_id → its payment event ids; an event is never removed
    for (const [id, e] of Object.entries(this.working.payment_events)) this.#indexEvent(id, e.account_id);
    this.byProviderRequest = new Map(); // provider + '\n' + provider_request_id → request_id
    for (const a of Object.values(this.working.accounts)) {
      for (const m of a.login_methods) this.byMethod.set(`${m.type}:${m.id}`, a.id);
      for (const k of a.api_keys) this.byKey.set(k.sha256, { account_id: a.id, key_id: k.id });
    }
    for (const r of Object.values(this.working.records)) if (r.provider_request_id) this.byProviderRequest.set(`${r.provider}\n${r.provider_request_id}`, r.request_id);
  }

  /** Alerts are content-free counters (section 10); a failing sink must never break a mutation. */
  #emit(e) {
    try {
      this.onAlert(e);
    } catch {
      /* the alert sink failed: the ledger's state is not affected */
    }
  }

  #every(ms, fn) {
    const t = setInterval(() => {
      if (this.halted || this.fenced || this.handing) return;
      try {
        fn();
      } catch (e) {
        this.#emit({ type: 'ledger_task_failed', error: e.message });
      }
    }, ms);
    t.unref?.();
    this.timers.add(t);
  }

  #fault(point) {
    const f = this.faults[point];
    if (f) f(point); // tests: throw SimulatedCrash, or SIGKILL the process
  }

  // ---------------------------------------------------------------- mutations and checkpoints (R-G3.2, R-G3.3)

  /** Apply fn to working in one tick. fn must check everything before it changes anything (throw = no change). */
  #mutate(fn) {
    if (this.halted) throw new LedgerError('halted');
    if (this.closed) throw new LedgerError('closed');
    if (this.fenced) throw new LedgerError('fenced', this.fenced);
    if (this.handing && !this.handing.writes) throw new LedgerError('handed_over'); // the last version is the last
    const result = fn(this.working);
    const seq = ++this.seq;
    this.#schedule(this.intervals.checkpoint);
    return { result, seq };
  }

  /** Resolves once version ≥ seq is anchored and committed. failFast: reject at the first anchor failure. */
  #anchored(seq, { failFast = false } = {}) {
    if (this.committedSeq >= seq) return Promise.resolve();
    if (this.fenced) return Promise.reject(new LedgerError('fenced', this.fenced));
    return new Promise((resolve, reject) => this.waiters.push({ seq, resolve, reject, failFast }));
  }

  #schedule(ms) {
    if (this.timer || this.halted || this.fenced || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.#checkpoint();
    }, ms);
  }

  /**
   * How heavy the ledger is, for the operator's health report: counts and times only. `checkpoint_ms` is the median and
   * `checkpoint_max_ms` the longest of the last checkpoints, without the time the anchor takes to answer (null: none yet).
   */
  load() {
    const t = [...this.checkpointTimes].sort((a, b) => a - b);
    let accounts = 0;
    for (const _ in this.committed?.accounts) accounts++;
    return { accounts, state_kb: Math.round(this.stateBytes / 1024), checkpoints: t.length, checkpoint_ms: t.length ? Math.round(t[t.length >> 1]) : null, checkpoint_max_ms: t.length ? Math.round(t[t.length - 1]) : null };
  }

  async #checkpoint() {
    if (this.checkpointing || this.halted || this.fenced || this.closed) return;
    this.checkpointing = true;
    let from = performance.now(); // monotonic: a clock set back never gives a negative time
    try {
      if (!this.inflight) {
        if (this.seq === this.committedSeq) return;
        this.working.usage_totals.n = this.n + 1; // this version's totals are kept by this code (#openTotals)
        let text;
        let parts = null;
        let changed = null;
        if (this.snapshots) {
          ({ text, parts } = canonicalWithParts(this.working)); // same bytes as canonical()
          changed = changedAccounts(this.parts, parts, this.working, this.unchangedRemovals);
        } else text = canonical(this.working);
        this.unchangedRemovals = new Set(); // every removal so far is in this version
        const v = { epoch: this.epoch, n: this.n + 1, hash: sha256hex(text), state: text };
        this.#fault('before_pending_write');
        this.disk.writePending(v); // R-G3.2: pending on disk first
        this.inflight = { n: v.n, hash: v.hash, text, seq: this.seq, prev: this.committedHash, parts, changed, stored: !this.snapshots };
        this.#fault('after_pending_write');
      }
      const { n, hash, text, seq, parts } = this.inflight;
      if (!this.inflight.stored) {
        // Policy (12): "an encrypted snapshot is sent with every anchor checkpoint, so the newest snapshot always
        // equals the anchor's head". Stored BEFORE the anchor is asked, so every recorded version is in the sink.
        // A failed put is handled like an unreachable anchor (R-G3.5): nothing new is admitted, the same version
        // is retried.
        const { sink, key } = this.snapshots;
        try {
          await this.#sinkCall(() => sink.putNote(n, sealNote({ n, hash, prev_hash: this.inflight.prev, accounts: this.inflight.changed }, key, this.now())));
          await this.#sinkPut(n, hash, sealVersion({ epoch: this.epoch, n, hash, state: text }, key, this.now()));
        } catch (e) {
          if (this.halted) return;
          if (!this.snapshotDown) this.#emit({ type: 'snapshot_store_failed', error: e?.message });
          this.snapshotDown = true; // R-G3.5 semantics: admit nothing new, retry (a separate flag: the anchor is fine)
          this.#rejectFailFast();
          return;
        }
        if (this.halted || this.fenced) return;
        this.inflight.stored = true;
        if (this.snapshotDown) this.#emit({ type: 'snapshot_store_back' });
        this.snapshotDown = false;
        this.#fault('after_snapshot_put');
      }
      const work = performance.now() - from;
      try {
        // writer_pub (not signed, the anchor ignores it): the attested client binds it in its hello (R-G3.6)
        const ans = await this.anchor.checkpoint({ epoch: this.epoch, n, hash, writer_pub: this.writer.pub, sig: sign(this.writer.seed, checkpointMessage({ epoch: this.epoch, n, hash })) });
        if (ans?.epoch !== this.epoch || ans?.n !== n || ans?.hash !== hash || ans?.writer_pub !== this.writer.pub) throw new AnchorRefused('answer_mismatch');
      } catch (e) {
        if (this.halted) return;
        if (e instanceof AnchorRefused && this.handing?.opening) return this.#handedOver(); // R-U9: the next one was faster
        if (e instanceof AnchorRefused) return this.#fence(`anchor_${e.code}`); // I13: another writer holds the epoch
        this.#anchorFailed();
        return;
      }
      if (this.halted) return;
      from = performance.now() - work; // the anchor's time is not ours
      this.#fault('after_anchor_recorded');
      this.disk.commitPending();
      this.#fault('after_commit');
      this.n = n;
      this.committedHash = hash;
      this.inflight = null;
      this.committed = hardenState(JSON.parse(text));
      if (this.snapshots) this.parts = parts; // base of the next change note
      this.committedSeq = seq;
      if (this.anchorDown) this.#emit({ type: 'anchor_back' });
      this.anchorDown = false;
      this.waiters = this.waiters.filter((w) => (w.seq <= seq ? (w.resolve(), false) : true));
      this.stateBytes = text.length;
      this.checkpointTimes.push(performance.now() - from);
      if (this.checkpointTimes.length > C.CHECKPOINT_TIMES_KEPT) this.checkpointTimes.shift();
    } catch (e) {
      if (e instanceof SimulatedCrash) return this.#halt();
      this.#emit({ type: 'checkpoint_failed', error: e.message }); // e.g. disk error: retry
      this.#anchorFailed();
    } finally {
      this.checkpointing = false;
      if (!this.halted && !this.fenced && (this.inflight || this.seq !== this.committedSeq)) this.#schedule(this.anchorDown || this.snapshotDown ? this.intervals.anchorRetry : this.intervals.checkpoint);
    }
  }

  /** Every sink call is time-bound (a hung mount must not stall checkpoints): a timeout is a failure. */
  async #sinkCall(fn) {
    let timer;
    try {
      return await Promise.race([Promise.resolve().then(fn), new Promise((_, rej) => (timer = setTimeout(() => rej(new Error('sink timeout')), this.snapshots.timeoutMs)))]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** put, then check the sink holds exactly (n, hash): a put the sink lost or pruned at once counts as failed. */
  async #sinkPut(n, hash, sealed) {
    const { sink } = this.snapshots;
    await this.#sinkCall(() => sink.put(n, sealed));
    const held = await this.#sinkCall(() => (typeof sink.has === 'function' ? sink.has(n, hash) : sink.get(n, hash).then((x) => !!x)));
    if (!held) throw new Error(`sink does not hold version ${n} after the put`);
  }

  #anchorFailed(alert = 'anchor_unreachable') {
    if (!this.anchorDown && alert) this.#emit({ type: alert });
    this.anchorDown = true; // R-G3.5: admit nothing new until it answers
    this.#rejectFailFast();
  }

  /** R-G3.5: callers waiting fail-fast (reserve) get anchor_unavailable: nothing new is admitted. */
  #rejectFailFast() {
    this.waiters = this.waiters.filter((w) => (w.failFast ? (w.reject(new LedgerError('anchor_unavailable')), false) : true));
  }

  #fence(reason) {
    this.fenced = reason;
    this.serving = false;
    this.#emit({ type: 'ledger_fenced', reason });
    for (const w of this.waiters) w.reject(new LedgerError('fenced', reason));
    this.waiters = [];
    this.#stopTimers();
  }

  #halt() {
    this.halted = true;
    this.serving = false;
    for (const w of this.waiters) w.reject(new LedgerError('halted'));
    this.waiters = [];
    this.#stopTimers();
  }

  #stopTimers() {
    clearTimeout(this.timer);
    this.timer = null;
    for (const t of this.timers) clearInterval(t);
    this.timers.clear();
  }

  #admitting() {
    if (this.halted) throw new LedgerError('halted');
    if (this.fenced) throw new LedgerError('fenced', this.fenced);
    if (!this.serving) throw new LedgerError('no_service');
    if (this.draining) throw new LedgerError('draining');
    if (this.handing) throw new LedgerError('handed_over');
    if (this.anchorDown || this.snapshotDown) throw new LedgerError('anchor_unavailable'); // R-G3.5 (sink: policy (12))
  }

  // ---------------------------------------------------------------- authentication (G1, R-U1, R-U3)

  /** G1: account active ∧ API key not revoked. Read from both views: a revocation counts at once. */
  authenticate(credential) {
    if (!this.serving) throw new LedgerError('no_service');
    const fail = (code = 'unauthenticated') => {
      throw new LedgerError(code);
    };
    if (!credential || typeof credential !== 'object') fail();
    // idyl-protocol v0 envelope cred { kind, value }; { type, key | token } kept as an alias
    const kind = credential.kind ?? credential.type;
    const value = credential.value ?? (kind === 'api_key' ? credential.key : credential.token);
    let account_id;
    let api_key_id = null;
    if (kind === 'api_key' && typeof value === 'string' && value.startsWith(A.API_KEY_PREFIX)) {
      const sha = A.secretHash(value);
      const hit = this.byKey.get(sha);
      if (!hit) fail();
      for (const view of [this.working, this.committed]) {
        const k = view.accounts[hit.account_id]?.api_keys.find((x) => x.id === hit.key_id);
        if (!k || !A.safeEqualHex(k.sha256, sha)) fail(); // not anchored yet
        if (k.revoked) fail('revoked');
      }
      ({ account_id } = hit);
      api_key_id = hit.key_id;
    } else if (kind === 'session' && typeof value === 'string' && value.startsWith(A.SESSION_PREFIX)) {
      const h = A.secretHash(value);
      const s = this.committed.sessions[h];
      if (!s || !this.working.sessions[h] || s.expires_at <= this.now()) fail();
      ({ account_id } = s);
    } else fail();
    for (const view of [this.working, this.committed]) if (view.accounts[account_id]?.status !== 'active') fail('suspended');
    const acct = this.committed.accounts[account_id];
    return { account_id, api_key_id, via: kind, blocked_providers: [...new Set([...acct.blocked_providers, ...this.working.accounts[account_id].blocked_providers])], allow_relay: acct.prefs.allow_relay !== false, open_consent: this.openConsentOf(account_id) };
  }

  account(account_id, { trialFloor = 1 } = {}) {
    if (typeof account_id !== 'string' || !HEX32.test(account_id)) return null;
    const a = this.committed.accounts[account_id];
    if (!a) return null;
    // A payment processed by an older release also ends the trial, even after a reversal.
    const t = this.eventsOf.get(account_id)?.some((id) => this.committed.payment_events[id]) ? undefined : trialOf(a);
    // Compute the minimum with today's reservation margins. I4 can increase them while running.
    if (t && !t.closed && typeof trialFloor === 'function') {
      trialFloor = trialFloor((id) => this.#marginOf(this.working, this.catalog.offering(id)));
    }
    const trial = t ? trialView(this.committed, a, trialFloor) : undefined;
    return {
      id: a.id,
      ...(trial ? { trial } : {}),
      account_id: a.id,
      quota_tokens_left: 0, // no subscription in the first version
      status: a.status,
      balance_usd_micro: a.balance_usd_micro,
      blocked_providers: [...a.blocked_providers],
      login_methods: [...new Set(a.login_methods.map((m) => m.type))], // types, once each (several wallets are one 'wallet')
      api_keys: a.api_keys.map(({ id, label, created_at, revoked }) => ({ id, label, created_at, revoked })),
      prefs: { ...a.prefs },
      terms: (a.terms ?? []).map((x) => ({ ...x })), // the Terms it accepted: { version, where, at }
      open_consent: consentAnswer(standing(a)),
    };
  }

  /**
   * R-O4: the version of the warning this account has said yes to, or null. Both states must say so: a yes counts once it is
   * anchored, a no as soon as it was asked for.
   */
  openConsentOf(account_id) {
    const [w, c] = [this.working, this.committed].map((s) => standing(s.accounts[account_id])?.version ?? null);
    return w === c ? w : null;
  }

  // ---------------------------------------------------------------- reserve (R-B1, G2, G6, R-G8, I14, I5)

  /** Known request_id → its state. Another account's id is not shown (R-B7 settlements are the owner's). */
  #known(request_id, account_id) {
    const owner = (this.working.reservations[request_id] ?? this.working.records[request_id] ?? this.working.refusals?.[request_id] ?? this.working.orders[request_id])?.account_id;
    if (owner === undefined) {
      // older than the state keeps (RECORD_KEEP_MS): from the archive (an id filter first, so a new id costs no I/O)
      const old = this.archive?.get(request_id);
      if (!old) return null;
      if (account_id !== undefined && old.account_id !== account_id) return { status: 'conflict' };
      return { status: 'done', outcome: old.outcome, reason: old.reason ?? null, settlement: settlementOf(old) };
    }
    if (account_id !== undefined && owner !== account_id) return { status: 'conflict' };
    const committedRec = this.committed.records[request_id] ?? this.committed.refusals?.[request_id];
    // outcome and reason let the gateway replay a refusal as error + settlement (protocol v0 frames.js)
    if (committedRec) return { status: 'done', outcome: committedRec.outcome, reason: committedRec.reason ?? null, settlement: settlementOf(committedRec) };
    return { status: 'in_progress' };
  }

  /**
   * `sight`: the request has pictures as input (R-V6): one yes, and nothing about them. `fit`: the answer may be shorter where the money ends (R-B3).
   * `trial` (R-FC2): paid by the allowance, at `supplier_prices`, or for a piece at `trial_cost`, the most it can cost.
   * `piece_fit` (R-PQ10): { least, among }: a piece whose cost is known only afterwards. Held is what is free, of the account, its task and its key, up to
   * `max_tokens` and never less than `least` (both in units); `among`: so many pieces of the account share what is free, this one with them.
   */
  async reserve({ request_id, account_id, api_key_id = null, offering_id, input_tokens, max_tokens, task_id = null, prices: admitted = null, sight = false, fit = null, piece_fit = null, trial = false, supplier_prices = null, trial_cost = null } = {}) {
    if (typeof request_id !== 'string' || !REQUEST_ID.test(request_id)) throw new LedgerError('bad_request', 'request_id');
    id32(account_id, 'account_id');
    if (api_key_id !== null) id32(api_key_id, 'api_key_id');
    if (task_id !== null) id32(task_id, 'task_id');
    safeKey(offering_id, 'offering_id');
    if (typeof sight !== 'boolean') throw new LedgerError('bad_request', 'sight');
    const known = this.#known(request_id, account_id); // R-G8: known id → in progress or the recorded outcome, nothing reserved
    if (known?.status === 'conflict') throw new LedgerError('request_id_conflict'); // never a second reservation (I14)
    if (known) return known;
    this.#admitting();
    if (!isCount(input_tokens)) throw new LedgerError('bad_request', 'input_tokens');
    const offering = this.catalog.offering(offering_id);
    let maxTokens = max_tokens ?? offering?.default_max_tokens; // R-B1: the offering's default without one
    if (offering && !isAmount(maxTokens)) throw new LedgerError('bad_request', 'max_tokens');
    const margin = offering ? this.#marginOf(this.working, offering) : 0;
    // R-C1: the price of the route the gateway picked at admission; it stays with the reservation, whatever the catalog says later
    if (admitted !== null && !isPrice(admitted)) throw new LedgerError('bad_request', 'prices');
    const piece = Object.hasOwn(PIECES, offering?.kind ?? '');
    if (typeof trial !== 'boolean' || (!trial && (supplier_prices !== null || trial_cost !== null))) throw new LedgerError('bad_request', 'trial');
    if (trial && (api_key_id !== null || (piece ? supplier_prices !== null || !isAmount(trial_cost) : trial_cost !== null))) throw new LedgerError('bad_request', 'trial');
    const rates = trial && !piece ? trialPrice(supplier_prices) : null;
    // R-FC2: the user's price is zero. No supplier rate enters the durable record.
    const from = trial ? { price_in: 0, price_out: 0 } : admitted ?? offering;
    const prices = offering ? { price_in: from.price_in, price_out: from.price_out, ...cachedPriceField(from) } : null;
    // R-B3: { least, usual, shared, places } (money.js answerLength; places: how many requests of an account can run at once): the answer may be shorter than max_tokens, down to `least`, if the money there is asks for it
    if (fit !== null && !isFit(fit)) throw new LedgerError('bad_request', 'fit');
    if (piece_fit !== null && (!piece || trial || !isAmount(piece_fit.least) || piece_fit.least > maxTokens || !isAmount(piece_fit.among) || piece_fit.among > 1000)) throw new LedgerError('bad_request', 'piece_fit');
    let cost = 0;
    if (offering) {
      try {
        cost = maxCost(prices, input_tokens, maxTokens, margin);
      } catch (e) {
        if (e instanceof RangeError) throw new LedgerError('bad_request', 'cost'); // U6: an amount whose cost leaves the safe range
        throw e;
      }
    }
    const { seq, result: refusal } = this.#mutate((s) => {
      const acct = s.accounts[account_id];
      if (!acct) throw new LedgerError('unauthenticated'); // no account: nothing to record
      if (s.reservations[request_id] || s.records[request_id] || s.refusals?.[request_id]) throw new LedgerError('in_progress'); // I14 (unreachable: checked above in the same tick)
      let task = task_id !== null ? s.tasks[task_id] : null;
      if (task && task.account_id !== account_id) task = null;
      // R-B7: a refusal after admission is recorded (charge 0, I4a) so the request_id replays it and is never
      // reserved later (I14). All checks before any change; only the record is written.
      // Before admission (section 4 "Sealed --> Refused"): nothing is written.
      if (acct.status !== 'active') throw new LedgerError('suspended'); // G1
      if (api_key_id !== null && !acct.api_keys.some((k) => k.id === api_key_id && !k.revoked)) throw new LedgerError('revoked');
      if (!offering || offering.kind === 'order') throw new LedgerError('unknown_offering'); // an order has its own way (openOrder)
      if (task_id !== null && !task) throw new LedgerError('unknown_task');
      if (task && !task.open) throw new LedgerError('task_closed');
      // After admission (section 4 "Admitted --> Refused: no funds / agent cap reached"): recorded for R-B7.
      const key = apiKeyOf(s, account_id, api_key_id);
      const keyLeft = keyRoom(s, key, this.now());
      const sponsor = !trial || this.eventsOf.get(account_id)?.length ? null
        : piece ? fitPiece(s, acct, trial_cost, maxTokens) : fitTrial(s, acct, rates, input_tokens, maxTokens, margin);
      if (sponsor) maxTokens = sponsor.tokens;
      if (fit && !trial) {
        const room = roomFor(acct, task, keyLeft);
        maxTokens = answerLength(maxTokens, { room, prices, input_tokens, margin_permille: margin }, { ...fit, others: Math.max(0, fit.places - 1 - runningOf(s, account_id)) });
        cost = maxCost(prices, input_tokens, maxTokens, margin); // R-B1: held for exactly what goes upstream
      }
      if (piece_fit) {
        maxTokens = Math.min(maxTokens, Math.max(piece_fit.least, outputHeldBy(Math.floor(roomFor(acct, task, keyLeft) / piece_fit.among), prices, input_tokens, margin)));
        cost = maxCost(prices, input_tokens, maxTokens, margin);
      }
      let code = null;
      if ((trial && !sponsor) || acct.balance_usd_micro < cost) code = 'no_funds'; // G2 (quota is always 0: no subscription)
      // G6, same tick as G2; a task with no limit (budget_cap null, R-A2 2026-12-16) is bound by G2 only, so a top-up
      // counts at the next request
      else if (task && task.budget_cap !== null && task.spent + task.held + cost > task.budget_cap) code = 'cap_reached';
      // v0.14: the API key's own monthly limit, same tick, so parallel requests cannot pass it together
      if (!code && cost > keyLeft) code = 'key_limit_reached';
      if (key) key.last_used_at = this.now();
      if (code) {
        const t = this.now();
        // kept only for the replay window (R-G8 refuses older envelopes), so refusals cannot grow the state
        s.refusals ??= Object.create(null);
        s.refusals[request_id] = {
          request_id, account_id, api_key_id, offering_id: offering ? offering_id : null, agent_task_id: task ? task_id : null,
          route_id: null, provider: null, provider_key_id: null, provider_request_id: null,
          tokens_in: 0, tokens_out: 0, usage_source: null, amount: 0, paid_quota: 0, paid_balance: 0,
          balance_after: acct.balance_usd_micro, started_at: t, finished_at: t, outcome: 'refused', reason: code, proof: null,
          ...(task ? { task_after: taskSnapshot(task) } : {}),
        };
        return code;
      }
      acct.balance_usd_micro -= cost; // I5 holds: checked ≥ cost above
      if (task) task.held += cost;
      s.reservations[request_id] = {
        id: A.randomId(),
        request_id,
        account_id,
        api_key_id,
        offering_id,
        agent_task_id: task_id,
        max_cost: cost,
        quota_part: 0,
        balance_part: cost,
        input_tokens,
        max_tokens: maxTokens,
        price_in: prices.price_in,
        price_out: prices.price_out,
        ...cachedPriceField(prices),
        margin_permille: margin,
        ...(Object.hasOwn(PIECES, offering.kind ?? '') ? { [PIECES[offering.kind]]: 1 } : {}), // one picture or recording: 1M output units at price_out; all of it or nothing is charged, but for one with a `piece_fit`: the units its cost comes to
        ...(sight ? { sight: true } : {}),
        started_at: this.now(),
        state: 'held',
      };
      if (sponsor) holdTrial(acct, s.reservations[request_id], rates, sponsor);
    });
    if (refusal) {
      try {
        await this.#anchored(seq, { failFast: true }); // R-G3.3: shown only once anchored; anchor down → anchor_unavailable
      } catch (e) {
        // never shown: drop it, so a resend after the anchor returns is decided afresh (anchor_unavailable = nothing admitted)
        if (e.code === 'anchor_unavailable') this.#undo((st) => {
          if (st.refusals?.[request_id]) delete st.refusals[request_id];
        });
        throw e;
      }
      const err = new LedgerError(refusal);
      err.settlement = settlementOf(this.committed.refusals[request_id]); // R-B7 frame content
      throw err;
    }
    try {
      await this.#anchored(seq, { failFast: true }); // R-G3.3: forwarded only after its reservation is anchored
    } catch (e) {
      if (e.code === 'anchor_unavailable') {
        // R-G3.5 nothing new is admitted; R-G3.3 never acted on: drop the reservation entirely (balance and task
        // held restored, no record), so a resend with the same request_id is decided afresh.
        this.#undo((st) => {
          const r = st.reservations[request_id];
          if (!r || this.journalFile.get(request_id)) return; // already gone, or (cannot happen) forwarded
          if (r.trial_hold) finishTrial(st.accounts[r.account_id], r, false);
          st.accounts[r.account_id].balance_usd_micro += r.max_cost;
          if (r.agent_task_id && st.tasks[r.agent_task_id]) st.tasks[r.agent_task_id].held -= r.max_cost;
          delete st.reservations[request_id];
        });
      }
      throw e;
    }
    return { status: 'reserved', max_cost: cost, max_tokens: maxTokens };
  }

  /** Takes back what was reserved and never acted on; during a hand-over only once this machine has opened again. */
  #undo(fn) {
    if (this.handing) return void this.handing.undo.push(fn);
    try {
      this.#mutate(fn);
    } catch {
      /* fenced or halted meanwhile */
    }
  }

  /** R-B1 margin of an offering: its own (or the default), raised after losses (I4). */
  #marginOf(s, offering) {
    return Math.max(s.margins[offering.id] ?? 0, offering.input_margin_permille ?? C.INPUT_MARGIN_PERMILLE);
  }

  /**
   * I4: record a loss and raise the offering's margin so that the input part alone would have covered it
   * (the margin multiplies only input, R-B1): + ceil(loss / price_in / input_tokens), in permille. Capped.
   */
  #recordLoss(s, { request_id, offering_id, loss, loss_exact = null, margin_permille, price_in, input_tokens, sight = false, route_id, account_id }) {
    // loss_exact (decimal string): the loss left the safe range; `amount` is then a lower bound, flagged
    const beyond = loss_exact !== null ? { out_of_range: true, amount_exact: loss_exact } : {};
    s.losses.push({ request_id, offering_id, amount: loss, ...beyond, ...(sight ? { sight: true, route_id, account_id } : {}), at: this.now() });
    if (sight) { // R-V6: the margin is for text and stays; R-V6a: losses switch pictures off
      this.#emit({ type: 'sight_loss', offering_id, route_id, amount: loss, ...beyond });
      for (const off of switchOffAfterLoss(s, { route_id, account_id }, this.now())) this.#emit({ type: 'sight_off', ...off });
      return;
    }
    const o = this.catalog.offering(offering_id);
    const cur = Math.max(o ? this.#marginOf(s, o) : 0, margin_permille ?? C.INPUT_MARGIN_PERMILLE);
    let want = C.MAX_INPUT_MARGIN_PERMILLE + 1; // no input or free input, or out of range: a margin cannot cover it → cap + alert
    if (loss_exact === null && price_in > 0 && input_tokens > 0) {
      const den = BigInt(price_in) * BigInt(input_tokens);
      const add = (BigInt(loss) * 1_000_000_000n + den - 1n) / den;
      want = add > BigInt(C.MAX_INPUT_MARGIN_PERMILLE) ? C.MAX_INPUT_MARGIN_PERMILLE + 1 : cur + Number(add);
    }
    s.margins[offering_id] = Math.min(Math.max(want, cur), C.MAX_INPUT_MARGIN_PERMILLE);
    this.#emit({ type: 'provider_billed_beyond_reservation', offering_id, amount: loss, ...(loss_exact !== null ? { out_of_range: true, amount_exact: loss_exact } : {}) });
    if (want > C.MAX_INPUT_MARGIN_PERMILLE) this.#emit({ type: 'margin_cap_reached', offering_id });
  }

  // ---------------------------------------------------------------- forwarding and journal (R-B4)

  /**
   * R-P7: the provider refused this request before it began to answer and billed nothing. It goes once more, to another route, at that
   * route's `prices`: from here on it counts as never sent, so a crash before the next markForwarded costs nothing (R-B4 a), and one
   * after it is settled by that route and its price. What that price needs more is taken only now, from what is free now, so the requests
   * beside it lose nothing to a switch that never comes. `max_tokens`: the most that route may be asked for; less where the money ends,
   * by the same `fit` as in reserve (R-B3). → { max_tokens }, or null when the money is not enough for a real answer, or the account, its
   * key or its task has ended: then nothing has changed.
   */
  async moveOn(request_id, { prices, max_tokens, fit } = {}) {
    id32(request_id, 'request_id');
    if (!isPrice(prices) || !isAmount(max_tokens) || !isFit(fit)) throw new LedgerError('bad_request', 'moveOn');
    if (this.halted || this.fenced) throw new LedgerError(this.halted ? 'halted' : 'fenced');
    if (this.handing) throw new LedgerError('handed_over'); // R-U10: the last version says what was sent; nothing leaves after it
    const res = this.working.reservations[request_id];
    if (!res || this.committed.reservations[request_id]?.state !== 'held') throw new LedgerError('not_reserved');
    if (res.trial_hold || res.moved || pieceOf(res)) throw new LedgerError('already_forwarded'); // R-P1: two routes at most; a recording has its own way (markForwarded)
    const w = this.working;
    const [acct, task, key] = [w.accounts[res.account_id], w.tasks[res.agent_task_id] ?? null, apiKeyOf(w, res.account_id, res.api_key_id)];
    if (acct.status !== 'active' || (task && !task.open) || key?.revoked) return null; // as reserve: no new money is taken (G1)
    const room = res.max_cost + roomFor(acct, task, keyRoom(w, key, this.now()));
    const { input_tokens, margin_permille } = res;
    const tokens = answerLength(Math.min(res.max_tokens, max_tokens), { room, prices, input_tokens, margin_permille }, { ...fit, others: Math.max(0, fit.places - runningOf(w, res.account_id)) }); // itself is one of them
    const cost = maxCost(prices, input_tokens, tokens, margin_permille);
    if (cost > room) return null;
    this.journalFile.settled(request_id); // first, and durable: what was sent before is over and cost nothing
    const { seq } = this.#mutate((s) => {
      const r = s.reservations[request_id];
      delete r.forwarded;
      delete r.price_cached;
      const more = Math.max(0, cost - r.max_cost);
      s.accounts[r.account_id].balance_usd_micro -= more; // G2, G6: `cost` is within what is free, looked at in this same tick
      if (task) s.tasks[r.agent_task_id].held += more;
      Object.assign(r, { price_in: prices.price_in, price_out: prices.price_out, ...cachedPriceField(prices), max_tokens: tokens, max_cost: r.max_cost + more, balance_part: r.balance_part + more, moved: true });
    });
    await this.#anchored(seq, { failFast: true }); // before the second POST: a crash after it must not settle it at the first route's price
    return { max_tokens: tokens };
  }

  /** Must resolve before the upstream POST: makes "forwarded" durable, so R-B4 (a) never refunds a forwarded request. */
  markForwarded(request_id, { route_id, provider, provider_key_id = null } = {}) {
    id32(request_id, 'request_id');
    safeKey(route_id, 'route_id');
    safeKey(provider, 'provider');
    if (provider_key_id !== null) safeKey(provider_key_id, 'provider_key_id');
    if (this.halted || this.fenced) throw new LedgerError(this.halted ? 'halted' : 'fenced');
    if (this.handing) throw new LedgerError('handed_over'); // R-U10: as in moveOn
    const anchoredRes = this.committed.reservations[request_id];
    const res = this.working.reservations[request_id];
    if (!res || !anchoredRes || anchoredRes.state !== 'held') throw new LedgerError('not_reserved'); // R-G3.3
    if (typeof route_id !== 'string' || typeof provider !== 'string') throw new LedgerError('bad_request', 'route_id, provider');
    // R-P1: one POST per request, or two with moveOn between them (R-P7). A dictation may be sent once more, to another route, whatever
    // became of the first: the record then names the route that answered; it stays one reservation with one end, so there is never a second charge.
    const before = this.journalFile.get(request_id);
    if (before && !(res.dictations && !res.moved && before.route_id !== route_id)) throw new LedgerError('already_forwarded');
    const t = this.now();
    const rates = res.trial_hold && this.#unseen(route_id, 0) !== null ? ratesOf(res) : null; // R-FC4: what a crash of this call can have cost
    this.journalFile.forwarded(request_id, { t, boot: this.vmBootId, route: route_id, provider, key: provider_key_id, in: res.input_tokens, max: res.max_tokens, ...(rates ? { rates } : {}) });
    // Policy 2026-12-15 (14): the forward info also goes into the anchored state (content-free), batched into the
    // next checkpoint and not awaited, so a VM restored from a snapshot can settle the reservation by R-B4 (b)/(c)
    // although the journal is lost with the disk. The journal (durable before the POST, more recent) still wins.
    this.#mutate((st) => {
      const r = st.reservations[request_id];
      if (r) Object.assign(r, { forwarded: { at: t, route_id, provider, provider_key_id } }, before ? { moved: true } : null);
    });
  }

  journal(request_id, { out_tokens, provider_request_id } = {}) {
    if (this.halted || typeof request_id !== 'string' || !HEX32.test(request_id)) return false;
    if (provider_request_id != null && !provId(provider_request_id)) {
      this.#emit({ type: 'unusable_provider_request_id' });
      provider_request_id = undefined; // never block a settle over it; the journal just lacks it
    }
    const ok = this.journalFile.progress(request_id, { out_tokens, provider_request_id });
    // Policy (14): the first provider_request_id also goes into the anchored forward mark (one mutation per request)
    const f = provider_request_id != null ? this.working.reservations[request_id]?.forwarded : null;
    if (f && !f.provider_request_id && !this.fenced && !this.closed && !this.handing) {
      this.#mutate((st) => {
        const g = st.reservations[request_id]?.forwarded;
        if (g && !g.provider_request_id) g.provider_request_id = provider_request_id;
      });
    }
    return ok;
  }

  // ---------------------------------------------------------------- settle and refuse (R-B0, R-B2, R-B7, I4, I4a)

  /** Pick the usage to charge by R-B2 and the charge by R-B0/I4. Returns { usage, usage_source, charge, loss }. */
  #chargeFor(res, usage, estimate, journalOut = 0) {
    if (res.sight && isSightCount(usage)) return { ...sightCharge(res, res, usage), usage_source: 'provider' };
    let used = null;
    let usage_source;
    if (usage != null && !plausibleUsage(usage, { max_tokens: res.max_tokens, input_tokens: res.input_tokens, margin_permille: res.margin_permille ?? C.INPUT_MARGIN_PERMILLE })) {
      this.#emit({ type: 'implausible_provider_usage', offering_id: res.offering_id }); // section 10: estimated share
    }
    if (plausibleUsage(usage, { max_tokens: res.max_tokens, input_tokens: res.input_tokens, margin_permille: res.margin_permille ?? C.INPUT_MARGIN_PERMILLE })) {
      used = usage;
      usage_source = 'provider';
    } else if (estimate && isCount(estimate.input_tokens) && isCount(estimate.output_tokens)) {
      // R-B2 our own count, capped by the reservation: clamped to its bounds before pricing (U5: an absurd count never
      // throws and leaves the reservation held)
      const inMax = inputBound(res.input_tokens, res.margin_permille ?? C.INPUT_MARGIN_PERMILLE);
      used = { input_tokens: Math.min(estimate.input_tokens, inMax), output_tokens: Math.min(estimate.output_tokens, res.max_tokens) };
      usage_source = 'estimated';
    }
    if (!used) {
      // Forwarded but neither a plausible usage nor our count was passed (caller bug): never leave the reservation
      // held (Draining must end); charge the R-B2 floor we know: our full input + output seen in the journal.
      used = { input_tokens: res.input_tokens, output_tokens: Math.min(res.max_tokens, journalOut) };
      usage_source = 'estimated';
      this.#emit({ type: 'settle_without_count', offering_id: res.offering_id });
    }
    // our own count is clamped above, so only a provider count can leave the safe range (never masked for estimates)
    const p = usage_source === 'provider' ? providerCost(res, used) : { cost: costOf(res, used.input_tokens, used.output_tokens), out_of_range: false };
    if (p.out_of_range) this.#emit({ type: 'provider_cost_out_of_range', offering_id: res.offering_id });
    const charge = Math.min(p.cost, res.max_cost); // I4: charge ≤ reservation
    const loss = usage_source === 'provider' ? p.cost - charge : 0;
    return { usage: used, usage_source, charge, loss, loss_exact: p.out_of_range ? (BigInt(p.exact) - BigInt(charge)).toString() : null };
  }

  #closeReservation(request_id, { outcome, reason = null, forwarded, usage = null, trialLowerBound, trialUnbilled = false, trialWhole = false, trialCost, trialRan, estimate = null, proof = null, provider_request_id = null, piece_loss = 0, sent = undefined }) {
    const j = sent === undefined ? this.journalFile.get(request_id) : sent; // `sent`: what another machine sent (takeReport)
    const { result, seq } = this.#mutate((s) => {
      const res = s.reservations[request_id];
      if (!res) throw new LedgerError('unknown_request');
      const acct = s.accounts[res.account_id];
      const c = forwarded ? this.#chargeFor(res, usage, estimate, j?.out_tokens ?? 0) : { usage: null, usage_source: null, charge: 0, loss: 0 }; // I4a
      acct.balance_usd_micro += res.max_cost - c.charge; // release the rest to where it came from (5.3)
      const task = res.agent_task_id ? s.tasks[res.agent_task_id] : null;
      if (task) {
        task.held -= res.max_cost;
        task.spent += c.charge;
      }
      keyCharge(apiKeyOf(s, res.account_id, res.api_key_id), c.charge, this.now());
      if (c.loss > 0) this.#recordLoss(s, { request_id, offering_id: res.offering_id, loss: c.loss, loss_exact: c.loss_exact, margin_permille: res.margin_permille, price_in: res.price_in, input_tokens: res.input_tokens, sight: res.sight, route_id: j?.route_id ?? null, account_id: res.account_id });
      const sponsored = res.trial_hold ? finishTrial(acct, res, forwarded, usage, (e) => this.#emit(e), { outcome, proof, trialLowerBound, unbilled: trialUnbilled, whole: trialWhole, estimate, journalOut: j?.out_tokens, unseen: this.#unseen(j?.route_id, trialRan), piece: pieceOf(res) !== null, cost: trialCost }) : 0;
      const beyond = pieceOf(res) && forwarded && isAmount(piece_loss) ? piece_loss : 0;
      if (beyond) s.losses.push({ request_id, offering_id: res.offering_id, amount: beyond, piece: true, at: this.now() });
      const prid = provider_request_id ?? j?.provider_request_id ?? null;
      const rec = {
        request_id,
        account_id: res.account_id,
        api_key_id: res.api_key_id,
        offering_id: res.offering_id,
        agent_task_id: res.agent_task_id,
        route_id: j?.route_id ?? null,
        provider: j?.provider ?? null,
        provider_key_id: j?.provider_key_id ?? null,
        provider_request_id: prid,
        // a picture or a recording is no tokens: how many were made, and only when one was. A refusal made none, also one that is paid (R-PQ10b)
        tokens_in: pieceOf(res) ? 0 : c.usage?.input_tokens ?? 0,
        tokens_out: pieceOf(res) ? 0 : c.usage?.output_tokens ?? 0,
        ...(pieceOf(res) && outcome !== 'refused' && c.usage?.output_tokens > 0 ? { [pieceOf(res)]: res[pieceOf(res)] } : {}),
        ...(c.usage_source === 'provider' ? cachedField(c.usage) : {}),
        usage_source: c.usage_source,
        amount: c.charge,
        ...(sponsored ? { sponsored } : {}),
        paid_quota: 0,
        paid_balance: c.charge,
        balance_after: acct.balance_usd_micro,
        started_at: res.started_at,
        finished_at: this.now(),
        outcome,
        reason,
        proof: PROOFS.has(proof) ? proof : outcome === 'settled' ? 'none_partial' : null,
        ...(res.sight ? { sight: true } : {}),
      };
      if (task) rec.task_after = taskSnapshot(task);
      delete s.reservations[request_id];
      s.records[request_id] = rec;
      this.#count(s, rec, 0);
      if (prid && rec.provider) this.byProviderRequest.set(`${rec.provider}\n${prid}`, request_id);
      if (beyond) this.#emit({ type: 'piece_loss', offering_id: res.offering_id, amount: beyond });
      return { rec, loss: c.loss };
    });
    return { ...result, seq };
  }

  async #end(request_id, opts) {
    id32(request_id, 'request_id');
    if (opts.provider_request_id != null && !provId(opts.provider_request_id)) {
      this.#emit({ type: 'unusable_provider_request_id' });
      opts = { ...opts, provider_request_id: null };
    }
    const done = this.working.records[request_id];
    if (!done && !this.working.reservations[request_id]) {
      const old = this.archive?.get(request_id); // a late repeat of a settle whose record is archived
      if (old) return settlementOf(old);
    }
    if (done && !this.working.reservations[request_id]) {
      await this.#anchored(this.seq); // idempotent: answer the recorded outcome once anchored
      return settlementOf(this.committed.records[request_id]);
    }
    const forwarded = !!this.journalFile.get(request_id);
    const hasCount = (u) => !!u && isCount(u.input_tokens) && isCount(u.output_tokens);
    // Section 4/7: a refusal after forwarding is charged what the provider billed (usually 0). The ledger cannot
    // know that: the caller passes it (usage {0, 0} when the provider billed nothing). No guessing on refusals.
    if (opts.outcome === 'refused' && forwarded && !this.working.reservations[request_id]?.trial_hold && !hasCount(opts.usage) && !hasCount(opts.estimate)) throw new LedgerError('bad_request', 'refused after forwarding: usage required');
    if (forwarded && this.working.reservations[request_id]?.trial_hold) opts = { trialRan: this.#ranFor(this.journalFile.get(request_id)), ...opts }; // a report has its own from the moment of the end
    if (this.handing) return this.#report(request_id, opts);
    const { seq } = this.#closeReservation(request_id, { ...opts, forwarded });
    await this.#anchored(seq); // R-G3.5: in flight settles when the anchor answers again
    this.journalFile.settled(request_id); // journal entry removed at settle (R-B4)
    return settlementOf(this.committed.records[request_id]);
  }

  /** piece_loss: what a piece cost us beyond all that was held for it (R-PQ10), written down with it. trialCost: what of a sponsored piece was really ordered; trialWhole: a sponsored answer was read to its end though the person had left (R-FC4). R-B2 / R-B3 / R-K1: usage = provider usage or null; estimate = our own count. → R-B7 settlement content. */
  settle({ request_id, usage = null, trialLowerBound, trialWhole, trialCost, estimate = null, proof, outcome = 'settled', provider_request_id = null, piece_loss = 0 } = {}) {
    if (!PROOFS.has(proof)) return Promise.reject(new LedgerError('bad_request', 'proof'));
    return this.#end(request_id, { outcome: outcome === 'unverified' ? 'unverified' : 'settled', usage, trialLowerBound, trialWhole, trialCost, estimate, proof, provider_request_id, ...(piece_loss ? { piece_loss } : {}) });
  }

  /** Refused: charge 0 unless forwarded; after forwarding, what the provider billed (R-B0). piece_loss: as settle. */
  refuse({ request_id, reason = 'refused', usage = null, trialLowerBound, trialUnbilled = false, trialWhole, trialCost, estimate = null, piece_loss = 0 } = {}) {
    return this.#end(request_id, { outcome: 'refused', reason: String(reason).slice(0, 64), usage, trialLowerBound, trialUnbilled, trialWhole, trialCost, estimate, proof: null, ...(piece_loss ? { piece_loss } : {}) });
  }

  // ---------------------------------------------------------------- orders that run for minutes at a service outside (ST15, orders.js)

  /**
   * ST15a: holds `price`, what the person saw, for an order that is not sent yet. → { status: 'reserved', max_cost }, or what is known of this id, as
   * reserve. Nothing is recorded of one that is refused here: the app may ask again with the same id. `print`: fingerprint of the request.
   */
  async openOrder({ request_id, account_id, offering_id, price, print = null } = {}) {
    if (typeof request_id !== 'string' || !REQUEST_ID.test(request_id)) throw new LedgerError('bad_request', 'request_id');
    id32(account_id, 'account_id');
    safeKey(offering_id, 'offering_id');
    if (!isAmount(price)) throw new LedgerError('bad_request', 'price');
    if (print !== null && (typeof print !== 'string' || !HEX32.test(print))) throw new LedgerError('bad_request', 'print');
    const known = this.#known(request_id, account_id);
    if (known?.status === 'conflict') throw new LedgerError('request_id_conflict');
    if (known) return known;
    this.#admitting();
    if (this.ordersPaused() !== null) throw new LedgerError('orders_paused');
    if (this.catalog.offering(offering_id)?.kind !== 'order') throw new LedgerError('unknown_offering');
    const { seq } = this.#mutate((s) => {
      const acct = s.accounts[account_id];
      if (!acct) throw new LedgerError('unauthenticated');
      if (acct.status !== 'active') throw new LedgerError('suspended');
      if (acct.balance_usd_micro < price) throw new LedgerError('no_funds');
      acct.balance_usd_micro -= price;
      s.orders[request_id] = { request_id, account_id, offering_id, held: price, state: 'held', at: this.now(), ...(print ? { print } : {}) };
    });
    try {
      await this.#anchored(seq, { failFast: true });
    } catch (e) {
      if (e.code === 'anchor_unavailable') this.#undo((s) => { // nothing new is admitted, and nobody heard of it
        const o = s.orders[request_id];
        if (o?.state !== 'held') return;
        s.accounts[account_id].balance_usd_micro += o.held;
        delete s.orders[request_id];
      });
      throw e;
    }
    return { status: 'reserved', max_cost: price };
  }

  /** ST15a: must resolve before anything goes out: "sent" is on the disk and with the anchor. `again`: the same request with the same key, from doubt. */
  async orderSent(request_id, { route_id, provider, again = false } = {}) {
    id32(request_id, 'request_id');
    safeKey(route_id, 'route_id');
    safeKey(provider, 'provider');
    if (this.halted || this.fenced) throw new LedgerError(this.halted ? 'halted' : 'fenced');
    if (this.handing) throw new LedgerError('handed_over'); // nothing leaves after the last version
    const from = again ? 'doubt' : 'held';
    if (this.working.orders[request_id]?.state !== from || this.committed.orders[request_id]?.state !== from) throw new LedgerError('not_reserved');
    const { seq } = this.#mutate((s) => {
      const o = s.orders[request_id];
      Object.assign(o, { state: 'sent', route_id, provider, sent_at: o.sent_at ?? this.now() });
    });
    await this.#anchored(seq, { failFast: true });
    this.journalFile.forwarded(request_id, { t: this.now(), boot: this.vmBootId, route: route_id, provider, key: null, in: 0, max: 0 }); // its number will stand here first
  }

  /** ST15a: the service's number, on the disk at once and in the state before this resolves; only then the app hears of it. */
  async orderNumbered(request_id, number) {
    id32(request_id, 'request_id');
    if (!provId(number)) throw new LedgerError('bad_request', 'number');
    if (this.halted) throw new LedgerError('halted');
    this.journalFile.progress(request_id, { provider_request_id: number });
    if (this.handing) return this.#orderReport(request_id, { says: 'number', number }, () => this.orderNumbered(request_id, number));
    const { seq } = this.#mutate((s) => this.#numbered(s, s.orders[request_id], number));
    await this.#anchored(seq);
    this.journalFile.settled(request_id);
    return null;
  }

  #numbered(s, o, number) {
    if (o?.state !== 'sent') return; // it ended meanwhile, or has its number: another one changes nothing
    delete o.with;
    Object.assign(o, { state: 'running', number });
  }

  /** ST15c, ST15g: sent, and nobody can say whether it was ordered. It stays held until endOrder. */
  async orderDoubt(request_id) {
    id32(request_id, 'request_id');
    if (this.handing) return this.#orderReport(request_id, { says: 'doubt' }, () => this.orderDoubt(request_id));
    const { seq } = this.#mutate((s) => { const o = s.orders[request_id]; if (o && isInHand(o)) this.#leftAlone(s, o); });
    await this.#anchored(seq);
    return null;
  }

  /** The machine that had it is gone: free if it was never sent, else in doubt. */
  #leftAlone(s, o) {
    if (o.state === 'held') return this.#finish(s, o, { outcome: 'free', reason: 'restart' });
    delete o.with;
    o.state = 'doubt';
    this.#doubt(s, o);
  }

  #doubt(s, o) {
    if (!o.doubted) this.#emit({ type: 'order_in_doubt', offering_id: o.offering_id });
    if (doubted(s, o, this.now())) this.#emit({ type: 'orders_stopped' });
  }

  #finish(s, o, end) {
    if (o.state === 'sent' && end.reason === 'in_doubt') this.#doubt(s, o);
    const { rec, loss } = endOrder(s, o, end, this.now());
    this.#count(s, rec, 0);
    if (rec.provider && rec.provider_request_id) this.byProviderRequest.set(`${rec.provider}\n${rec.provider_request_id}`, rec.request_id);
    if (loss) this.#emit({ type: 'piece_loss', offering_id: rec.offering_id, amount: loss });
  }

  /**
   * ST15d: the one end of an order. outcome: 'paid' (the file is here), 'billed' (the bill is certain and the file is not here), 'free'. `charge`: what the
   * rule takes for it; `cost`: what the service bills, or may have billed where nobody knows it (in doubt, or no bill for a day).
   * `follow`: free, and asked about for a day more (rows 15, 21). → R-B7 settlement; of an ended one, the one that stands.
   */
  async endOrder(request_id, { outcome, cost = null, charge = 0, file = false, reason = null, follow = false } = {}) {
    id32(request_id, 'request_id');
    if (!['paid', 'billed', 'free'].includes(outcome) || (cost !== null && !isCount(cost)) || !isCount(charge)) throw new LedgerError('bad_request', 'end');
    const o = this.working.orders[request_id];
    if (o && isOpen(o)) {
      if (outcome !== 'free' && o.state !== 'running') throw new LedgerError('bad_request', 'an order without a number has no bill');
      const end = { outcome, cost, charge, file: file === true, reason: reason === null ? null : String(reason).slice(0, 64), follow: follow === true && o.state === 'running' };
      if (this.handing) {
        if (outcome !== 'free' || !isInHand(o)) throw new LedgerError('handed_over'); // the next machine follows it
        const says = end.reason === 'in_doubt' ? { says: 'doubt' } : { says: 'nothing', reason: end.reason }; // in doubt: the next machine ends it, with what it may have cost
        return this.#orderReport(request_id, says, () => this.endOrder(request_id, end));
      }
      const { seq } = this.#mutate((s) => this.#finish(s, s.orders[request_id], end));
      await this.#anchored(seq);
      this.journalFile.settled(request_id);
    }
    return this.#orderEnd(request_id);
  }

  async #orderEnd(request_id) {
    if (this.working.records[request_id]) {
      await this.#anchored(this.seq);
      if (this.committed.records[request_id]) return settlementOf(this.committed.records[request_id]);
    }
    const old = this.archive?.get(request_id);
    if (!old) throw new LedgerError('unknown_request');
    return settlementOf(old);
  }

  /**
   * ST15e, ST15f: what the service says about an order after its end. `charge`: the rule on that cost. Nobody is ever charged more by it. `last`: it is not
   * asked about any more; what comes after that changes nothing. → settlement: its row, which a credit no longer reaches once it is in the archive
   */
  async orderNews(request_id, { cost = null, charge = null, file = false, last = false } = {}) {
    id32(request_id, 'request_id');
    if (cost !== null && !(isCount(cost) && isCount(charge))) throw new LedgerError('bad_request', 'news');
    if (this.handing) throw new LedgerError('handed_over');
    const o = this.working.orders[request_id];
    if (o && isOpen(o)) throw new LedgerError('bad_request', 'it has not ended');
    if (o && (last || (cost !== null && cost !== o.cost) || (file && !o.file))) {
      const { seq } = this.#mutate((s) => {
        const n = orderNews(s, s.orders[request_id], { cost, charge, file: file === true }, this.now());
        if (n?.rec) this.#count(s, n.rec, n.was);
        if (n?.event) this.#indexEvent(n.event, o.account_id);
        if (n?.rose > 0) this.#emit({ type: 'order_bill_rose', offering_id: o.offering_id, amount: n.rose });
        if (n?.loss) this.#emit({ type: 'piece_loss', offering_id: o.offering_id, amount: n.loss });
        if (last) this.#letGo(s, request_id);
      });
      await this.#anchored(seq);
    }
    return this.#orderEnd(request_id);
  }

  /**
   * ST15k: a person read the bill at the service and ends the order: the smaller of hold and bill, without our share, once. One in doubt is free, its bill
   * ours. At 0 nobody has a bill: free, and what one like it costs us as a rule is our loss.
   */
  async orderByHand(request_id, { cost } = {}) {
    id32(request_id, 'request_id');
    if (!isCount(cost)) throw new LedgerError('bad_request', 'cost');
    const o = this.working.orders[request_id];
    if (o && isInHand(o)) throw new LedgerError('bad_request', 'it is being sent'); // also at 0: it would end free while it goes out
    const ours = cost > 0 || !o ? cost : this.#usualOf(o);
    if (o?.state === 'doubt') return this.endOrder(request_id, { outcome: 'free', cost: ours, reason: 'in_doubt' });
    return this.endOrder(request_id, cost > 0 ? { outcome: 'billed', cost, charge: cost, reason: 'by_hand' } : { outcome: 'free', cost: ours, reason: 'by_hand' });
  }

  #usualOf(o) {
    return usualOf(o, this.catalog.offering(o.offering_id));
  }

  /** What the owner may know of an order, anchored: { state, number, offering_id, print, file, charge, started_at, ended_at, reason }; state 'free' after a free end. null: none of this account. */
  orderOf(request_id, account_id) {
    id32(request_id, 'request_id');
    id32(account_id, 'account_id');
    const o = this.committed.orders[request_id];
    const rec = this.committed.records[request_id] ?? (o ? null : this.archive?.get(request_id));
    if ((o ?? rec)?.account_id !== account_id || (!o && !rec.order)) return null;
    return { state: o?.state ?? rec.order, number: o?.number ?? rec?.provider_request_id ?? null, offering_id: (o ?? rec).offering_id, print: o?.print ?? null, file: o ? o.file === true : rec.order === 'paid', charge: o?.charge ?? (rec ? rec.amount - backOf(this.committed, request_id) : null), started_at: o?.at ?? rec.started_at, ended_at: o?.ended_at ?? rec?.finished_at ?? null, reason: rec?.reason ?? null };
  }

  /** Every order that has not ended, and those still asked about after it: copies, for the gateway and the operator's list. */
  ordersOpen() {
    return Object.values(this.working.orders).map((o) => ({ number: null, cost: null, ...o, file: o.file === true, elsewhere: elsewhere(this.working, o, this.writer.pub) }));
  }

  /** ST15c: how many orders this machine holds or sends: until then it is not empty. */
  ordersHere() {
    const { pub } = this.writer;
    return Object.values(this.working.orders).filter((o) => isInHand(o) && (this.handing ? (o.with ?? pub) === pub && !this.handing.said.has(o.request_id) : !elsewhere(this.working, o, pub))).length;
  }

  /** ST15h, ST15l: since when no new order is taken, or null: the ledger went back to an older copy, or too many came into doubt, and nobody has looked yet. */
  ordersPaused() {
    return this.working.orders_paused_at ?? null;
  }

  /** The operator's setting for Studio (gateway, studio.js, which checks every value), or null while never set (then it is off). looked: somebody has, so orders are taken again (ordersPaused): only when Studio is switched on. The newest one, also on its way to the anchor: what is done by it is never anchored before it. */
  studio() {
    return structuredClone(this.working.studio ?? null);
  }
  async setStudio(setting, { looked = false } = {}) {
    if (typeof setting === 'function') setting = setting(this.studio()); // a change is made to the newest one, never to a copy read before
    if (setting === null || typeof setting !== 'object') throw new LedgerError('bad_request', 'studio');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    const { seq } = this.#mutate((s) => {
      s.studio = structuredClone(setting);
      if (looked) for (const k of ['orders_paused_at', 'orders_doubted']) delete s[k];
    });
    await this.#anchored(seq);
    return this.studio();
  }

  /** ST15c: what this machine has to say of an order after its last version. Without a mark it is this machine's too: openAgain() has taken them off, and its version is not with the anchor yet. */
  #orderReport(request_id, order, again) {
    const known = this.handing.reports.get(request_id);
    if (known) return known.promise;
    const o = this.working.orders[request_id]; // not the anchored one: it may be said before the last version is out
    if (!o || !isInHand(o) || (o.with ?? this.writer.pub) !== this.writer.pub || this.handing.said.has(request_id)) throw new LedgerError('unknown_request');
    return this.#sendReport(request_id, { again }, { order });
  }

  /** ST15c, on the machine that has the epoch. One that ended meanwhile, or comes twice, changes nothing. */
  async #takeOrder(request_id, by, { says, number, reason } = {}) {
    const o = this.working.orders[request_id];
    const mine = !!o && isInHand(o) && o.with === by;
    if (mine) {
      if (says === 'number' && !provId(number)) throw new LedgerError('bad_request', 'number');
      if (!['number', 'nothing', 'doubt'].includes(says)) throw new LedgerError('bad_request', 'report');
      this.#mutate((s) => {
        const own = s.orders[request_id];
        if (says === 'number') this.#numbered(s, own, number);
        else if (says === 'nothing') this.#finish(s, own, { outcome: 'free', reason: reason == null ? null : String(reason).slice(0, 64) });
        else this.#leftAlone(s, own);
      });
    } else if (!o && !this.working.records[request_id] && !this.archive?.get(request_id)) throw new LedgerError('unknown_request');
    await this.#anchored(this.seq);
    return { settlement: o && this.committed.orders[request_id] ? null : await this.#orderEnd(request_id), taken: mine };
  }

  /** A start: the machine that held or sent an order is gone. A number that stands only in the journal is its number. */
  async #recoverOrders() {
    const now = this.now();
    const orders = Object.values(this.working.orders);
    const gone = orders.filter((o) => isInHand(o) && !elsewhere(this.working, o, this.writer.pub));
    const byHand = orders.filter((o) => isOpen(o) && !gone.includes(o) && B.netOf(this.working.payment_events[GIFT + o.request_id]) > 0);
    if (!gone.length && !byHand.length) return;
    const { seq } = this.#mutate((s) => {
      for (const { request_id } of gone) {
        const o = s.orders[request_id];
        const number = o.state === 'sent' ? provId(this.journalFile.get(request_id)?.provider_request_id) : null;
        const end = endOfGift(s, o, now, this.#usualOf(o));
        if (end) this.#finish(s, o, end);
        else if (number) this.#numbered(s, o, number);
        else this.#leftAlone(s, o);
      }
      for (const { request_id } of byHand) { const o = s.orders[request_id]; const end = endOfGift(s, o, now, this.#usualOf(o)); if (end) this.#finish(s, o, end); }
    });
    await this.#anchored(seq);
  }

  /** An order that is asked about no more leaves the state; its row in `records` may then go to the archive. */
  #letGo(s, request_id) {
    delete s.orders[request_id];
    this.unchangedRemovals.add(`orders\n${request_id}`);
  }

  async #letOrdersGo() {
    const stale = Object.values(this.working.orders).filter((o) => isStale(o, this.servingSince, this.now()));
    if (!stale.length || this.handing) return;
    await this.#anchored(this.#mutate((s) => { for (const { request_id } of stale) this.#letGo(s, request_id); }).seq);
  }

  // ---------------------------------------------------------------- hand-over to the next machine (R-U8 to R-U11)

  /**
   * R-U8 (3): the last version. From this tick on nothing changes the state here: what runs is marked as this machine's
   * and its end becomes a report. → { epoch, n, hash, state, until }, committed, so it is the anchor's head. It throws when
   * the anchor does not answer; then openAgain() is the only way on. `orders: false` (row 18): the next release knows no orders. Then none may be being
   * sent (orders_sending: ask again), and one that is only held ends free with the last version; the others wait in it.
   */
  async handOff({ orders = true } = {}) {
    if (this.handing) throw new LedgerError('handed_over');
    this.#admitting();
    if (!orders && Object.values(this.working.orders).some((o) => o.state === 'sent')) throw new LedgerError('orders_sending');
    const at = this.now();
    const until = at + C.HANDOVER_ANSWERS_MS;
    const { pub } = this.writer;
    const { seq } = this.#mutate((s) => {
      s.handed = { ...s.handed, [pub]: { at, until } };
      for (const r of Object.values(s.reservations)) if (!elsewhere(s, r, pub)) r.with = pub;
      if (!orders) for (const o of Object.values(s.orders)) if (o.state === 'held') this.#finish(s, o, { outcome: 'free', reason: 'restart' });
      for (const o of Object.values(s.orders)) if (isInHand(o) && !elsewhere(s, o, pub)) o.with = pub; // ST15b: one with a number belongs to no machine
    });
    this.handing = { seq, at, until, reports: new Map(), said: new Set(), undo: [], opening: null, writes: false, moved: false };
    await this.#anchored(seq, { failFast: true });
    const v = this.disk.read('committed');
    if (v?.n !== this.n || v.hash !== this.committedHash) throw new LedgerError('internal', 'the last version is not on the disk');
    return { ...v, until };
  }

  /** The marks of this machine's own hand-over, taken off: what it held is its own again. */
  #takeMarksOff(s) {
    const { pub } = this.writer;
    delete s.handed[pub];
    for (const r of [...Object.values(s.reservations), ...Object.values(s.orders)]) if (r.with === pub) delete r.with;
  }

  /** R-U9: only the anchor says who goes on. → true when another machine has the epoch; throws when there is no answer. */
  async handedOver() {
    if (!this.handing) return false;
    if (!this.handing.moved && (await this.anchor.head()).writer_pub !== this.writer.pub) this.#handedOver();
    return this.handing.moved;
  }

  #handedOver() {
    const h = this.handing;
    if (h.moved) return;
    h.moved = true;
    this.disk.discardPending();
    this.inflight = null;
    this.seq = this.committedSeq; // nothing more to write
    for (const w of this.waiters) w.reject(new LedgerError('handed_over'));
    this.waiters = [];
    this.#emit({ type: 'handed_over', held: Object.keys(this.committed.reservations).length });
  }

  /**
   * R-U9: this machine goes on. It writes a version of its own first, so that no copy of the last version is the newest
   * any more; the anchor decides between that and a takeover. → true: it serves again, and the ends that came meanwhile are
   * settled here; false: another machine has the epoch. Throws while the anchor does not answer: ask again.
   */
  async openAgain() {
    const h = this.handing;
    if (!h) return true;
    if (await this.handedOver()) return false;
    try {
      h.opening ??= (async () => {
        await this.#anchored(h.seq); // the last version itself, if the answer to it was lost
        h.writes = true; // this one version
        const { seq } = this.#mutate((s) => {
          this.#takeMarksOff(s);
          for (const fn of h.undo) fn(s);
        });
        h.writes = false;
        await this.#anchored(seq);
      })();
      await h.opening;
    } catch (e) {
      h.opening = null;
      if (h.moved) return false;
      throw e;
    }
    if (this.handing !== h) return true; // asked twice
    this.handing = null;
    this.#emit({ type: 'opened_again' });
    this.totalsFilled = this.totalsFilled.then(() => { // stopped by the hand-over: counted again, as at a start
      if (this.working.usage_totals.done) return undefined;
      this.#openTotals(-1);
      return this.#fillTotals();
    });
    for (const [request_id, r] of h.reports) (r.again ? r.again() : this.#end(request_id, r.opts)).then(r.resolve, r.reject);
    return true;
  }

  /** R-U10: an end after the last version. Resolves with the settlement once the machine that has the epoch has charged it. */
  #report(request_id, opts) {
    const { reports } = this.handing;
    const known = reports.get(request_id);
    if (known) return known.promise;
    if (!this.committed.reservations[request_id]) throw new LedgerError('unknown_request');
    const j = this.journalFile.get(request_id);
    return this.#sendReport(request_id, { opts }, { end: opts, out_tokens: j?.out_tokens ?? 0, provider_request_id: j?.provider_request_id ?? null, trial_prices: ratesOf(this.working.reservations[request_id]) });
  }

  #sendReport(request_id, r, body) {
    const { reports } = this.handing;
    Object.assign(r, signReport(this.writer, { v: 1, request_id, ...body }));
    r.promise = new Promise((resolve, reject) => Object.assign(r, { resolve, reject }));
    r.promise.catch(() => {}); // said where it is awaited
    reports.set(request_id, r);
    this.onReport?.(request_id);
    return r.promise;
  }

  /** The reports still without an answer: [{ request_id, report, by, sig }]. */
  reports() {
    return [...(this.handing?.reports ?? [])].map(([request_id, { report, by, sig }]) => ({ request_id, report, by, sig }));
  }

  /** The answer to a report has come: only now the person is told (R-U10). */
  reportTaken(request_id, settlement) {
    const r = this.handing?.reports.get(request_id);
    if (!r) return;
    this.handing.reports.delete(request_id);
    this.handing.said.add(request_id);
    this.journalFile.settled(request_id);
    r.resolve(settlement);
  }

  /** The other machine will never take this report: the request ends without a settlement here. */
  reportRefused(request_id, code) {
    const r = this.handing?.reports.get(request_id);
    if (!r) return;
    this.handing.reports.delete(request_id);
    this.handing.said.add(request_id);
    r.reject(new LedgerError(code));
  }

  /**
   * R-U10, on the machine that has the epoch: another machine says how an answer ended. Charged once: a report that comes
   * twice, or after R-B4 has settled the reservation, changes nothing and gets the settlement that stands. Whether it was sent
   * at all, and by which route, is what the last version says, not the report. → { settlement, taken }
   */
  async takeReport(given) {
    if (this.handing) throw new LedgerError('handed_over'); // it goes to the next one
    if (this.fenced || this.halted || !this.serving) throw new LedgerError('no_service');
    const body = openReport(given);
    if (!body || !this.working.handed?.[given.by]) throw new LedgerError('bad_request', 'report');
    const request_id = id32(body.request_id, 'request_id');
    if (body.order) return this.#takeOrder(request_id, given.by, body.order);
    const res = this.working.reservations[request_id];
    if (res && res.with !== given.by) throw new LedgerError('bad_request', 'report'); // not one of its answers
    if (!res) {
      const done = this.working.records[request_id];
      if (done) await this.#anchored(this.seq);
      const rec = done ? this.committed.records[request_id] : this.archive?.get(request_id);
      if (!rec) throw new LedgerError('unknown_request');
      return { settlement: settlementOf(rec), taken: false };
    }
    const { end = {} } = body;
    const f = res.forwarded ?? null;
    const sent = f && { ...f, out_tokens: isCount(body.out_tokens) ? body.out_tokens : 0, provider_request_id: f.provider_request_id ?? provId(body.provider_request_id) };
    takeRates(res, body.trial_prices);
    const outcome = ['settled', 'unverified', 'refused'].includes(end.outcome) ? end.outcome : 'settled';
    const { seq } = this.#closeReservation(request_id, { ...end, outcome, reason: end.reason == null ? null : String(end.reason).slice(0, 64), provider_request_id: provId(end.provider_request_id), forwarded: !!f, sent });
    await this.#anchored(seq);
    return { settlement: settlementOf(this.committed.records[request_id]), taken: true };
  }

  /** R-U10: the time of another machine is over and no report came: R-B4 (a) for what it never sent, else (b), else (d). */
  async #giveUp() {
    const { handed } = this.working;
    if (!handed) return;
    const over = (pub) => this.now() >= handed[pub].until;
    const all = Object.values(this.working.reservations);
    const lost = all.filter((r) => elsewhere(this.working, r, this.writer.pub) && over(r.with));
    if (lost.length) {
      this.#emit({ type: 'reports_missing', count: lost.length });
      await this.#settleOrphans(lost, null, { reported: true });
    }
    const orders = Object.values(this.working.orders);
    const silent = orders.filter((o) => elsewhere(this.working, o, this.writer.pub) && over(o.with));
    if (silent.length) {
      this.#emit({ type: 'reports_missing', count: silent.length });
      await this.#anchored(this.#mutate((s) => { for (const { request_id } of silent) this.#leftAlone(s, s.orders[request_id]); }).seq);
    }
    const old = Object.keys(handed).filter((pub) => pub !== this.writer.pub && this.now() >= handed[pub].until + C.HANDOVER_ANSWERS_MS && ![...all, ...orders].some((r) => r.with === pub));
    if (old.length) this.#mutate((s) => { for (const pub of old) delete s.handed[pub]; });
  }

  /** R-B7: a client that missed the settlement frame asks by request_id. Anchored view only. */
  lookup(request_id, account_id) {
    id32(request_id, 'request_id');
    id32(account_id, 'account_id'); // owner only (R-B7)
    const k = this.#known(request_id, account_id);
    return k?.status === 'conflict' ? null : k;
  }

  // ---------------------------------------------------------------- Draining (section 4, R-B4)

  async drain({ pollMs = 20 } = {}) {
    this.draining = true; // admits nothing new
    for (;;) {
      if (this.fenced || this.halted) throw new LedgerError(this.fenced ? 'fenced' : 'halted');
      const own = Object.values(this.working.reservations).filter((r) => !elsewhere(this.working, r, this.writer.pub));
      if (this.handing ? this.handing.reports.size === 0 && this.ordersHere() === 0 : own.length === 0 && this.ordersHere() === 0 && this.committedSeq === this.seq && !this.inflight) break;
      if (this.seq !== this.committedSeq) await this.#anchored(this.seq).catch(() => {});
      else await new Promise((r) => setTimeout(r, pollMs));
    }
    this.journalFile.flush();
    this.journalFile.compact(new Set());
    return { held: 0, n: this.n };
  }

  // ---------------------------------------------------------------- crash recovery (R-B4 a–d, E7)

  /**
   * Policy (9), time-matched providers: a record can be ours only if no other request of ours on the same key and
   * route was live within the skew of our forward (the pool key is shared), and only once the export is final.
   * Returns 'safe' (ask now), 'wait' (the export is not final yet) or 'unsafe' (it can never be matched safely).
   * Policy 2026-12-15 (13): "A Tinfoil request that cannot be matched safely moves to R-B4 (c)/(d) 15 minutes
   * after the forward instead of waiting 24 hours." 'unsafe' is decided only once the export is final
   * (TIME_MATCH_FINAL_MS = 15 min after the forward), and every 'unsafe' cause is permanent from then on.
   */
  #timeMatch(request_id, j) {
    const f = j.forwarded_at;
    if (!Number.isSafeInteger(f)) return 'wait'; // cannot happen (the journal and recovery entries carry it)
    if (this.now() < f + C.TIME_MATCH_FINAL_MS) return 'wait';
    if (!j.provider_key_id) return 'unsafe'; // D cannot filter rows without the key: never matchable
    if (this.timeMatchUnsafe.has(request_id)) return 'unsafe'; // past the final time, an overlap never goes away
    // twice the match skew: margin for clock offset and for when the provider stamps its row
    const lo = f - 2 * C.TINFOIL_MATCH_SKEW_MS;
    const hi = f + 2 * C.TINFOIL_MATCH_SKEW_MS;
    // any route on the same provider key (two routes may serve one model)
    const same = (x) => x.provider === j.provider && x.provider_key_id === j.provider_key_id;
    let overlap = false;
    const recs = this.working.records;
    for (const id in recs) {
      const r = recs[id];
      if (id !== request_id && same(r) && !(r.started_at > hi) && !((r.finished_at ?? Infinity) < lo)) {
        overlap = true;
        break;
      }
    }
    // A request of ours still in flight (or an orphan of the same crash) forwarded no later than hi: it was live
    // from its forward until now (≥ f + 15 min > hi), so it was live inside [lo, hi]. That overlap is permanent too.
    if (!overlap) {
      for (const [id, e] of this.journalFile?.entries ?? []) {
        if (id !== request_id && same(e) && !(e.forwarded_at > hi)) {
          overlap = true;
          break;
        }
      }
    }
    // Policy (14), restored VM: after a rollback the versions after the snapshot are lost, so another request may
    // have been forwarded near ours unless the snapshot was taken after hi; held or restart orphans whose forward is
    // unknown (no mark) may have used this key
    if (!overlap && j.restored?.kind === 'rollback' && !(j.restored.snapshot_at > hi)) overlap = true;
    if (!overlap) {
      for (const id in this.working.reservations) {
        const r = this.working.reservations[id];
        if (id === request_id) continue;
        if (r.forwarded ? same(r.forwarded) && !(r.forwarded.at > hi) : !!j.restored && !(r.started_at > hi)) {
          overlap = true;
          break;
        }
      }
    }
    if (!overlap) {
      for (const id in recs) {
        const r = recs[id];
        if (id !== request_id && r.forward_unknown && !(r.started_at > hi) && !((r.finished_at ?? Infinity) < lo)) {
          overlap = true;
          break;
        }
      }
    }
    if (!overlap) return 'safe';
    this.timeMatchUnsafe.add(request_id);
    return 'unsafe';
  }

  async #providerRecord(j, request_id) {
    if (!this.providers?.usageRecord) return null;
    if (C.TIME_MATCHED_PROVIDERS.has(j.provider)) {
      const m = this.#timeMatch(request_id, j);
      if (m === 'unsafe') return 'unmatchable'; // Policy (13): next rule at once (#refundRule)
      if (m === 'wait') return null; // keep waiting
    }
    try {
      let timer;
      const timeout = new Promise((r) => (timer = setTimeout(() => r(null), C.PROVIDER_CALL_TIMEOUT_MS)));
      try {
        // provider_request_id may be null (cut before the first chunk): a provider that matches by key + model +
        // time (Tinfoil, policy 2026-12-15 (9)) still finds the record; null = not (yet) found, keep waiting.
        return await Promise.race([this.providers.usageRecord({ route_id: j.route_id, provider: j.provider, provider_request_id: j.provider_request_id ?? null, provider_key_id: j.provider_key_id ?? null, forwarded_at: j.forwarded_at ?? null, input_tokens: j.input_tokens, max_tokens: j.max_tokens }), timeout]);
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return null; // not available now: asked again until the window ends
    }
  }

  /** R-B4 (c): how fast the route writes and how long it goes on after a stop; null where that bounds nothing (it bills to its end). */
  #routeParams(route_id, unmeasured = null) {
    let p = null;
    try {
      p = this.providers?.routeParams?.(route_id) ?? unmeasured;
    } catch {
      p = null; // never blocks boot
    }
    return p && isCount(p.max_tps) && isCount(p.abort_delay_ms) ? p : null;
  }

  /** How long ago a request was sent (ms). */
  #ranFor(j) {
    return Math.ceil(Math.max(0, this.now() - j.forwarded_at, j.since === undefined ? 0 : performance.now() - j.since));
  }

  /** R-FC4 (2026-12-31): the most this route can have written `ran` ms after a request was sent, however little arrived; null: nothing bounds it. */
  #unseen(route_id, ran) {
    const p = route_id && isCount(ran) ? this.#routeParams(route_id, C.UNMEASURED_ROUTE) : null;
    if (!p) return null;
    const factor = Math.max(this.working.tail_factors?.[route_id] ?? 1000, p === C.UNMEASURED_ROUTE ? 1000 : C.UNSEEN_MARGIN_PERMILLE);
    return Math.ceil((p.max_tps * (ran + Math.max(p.abort_delay_ms, C.UNMEASURED_ROUTE.abort_delay_ms)) * factor) / 1_000_000);
  }

  /** R-B4 (d): what the usual length of the model would have held for this request; the hold itself may be many times that (R-B3). */
  #usualHold(info, prices) {
    let usual;
    try {
      usual = this.catalog.offering(info.offering_id)?.default_max_tokens;
    } catch {
      /* as a model that is gone */
    }
    return maxCost(prices, info.input_tokens, Math.min(info.max_tokens, isCount(usual) ? usual : C.USUAL_MAX_TOKENS), prices.margin_permille ?? C.INPUT_MARGIN_PERMILLE);
  }

  /** Policy (14), no forward mark: the fastest measured route of the offering (catalog offering.routes), or null. */
  #fastestRoute(offering_id) {
    let routes = [];
    try {
      routes = this.catalog.offering(offering_id)?.routes ?? [];
    } catch {
      routes = [];
    }
    let best = null;
    for (const r of Array.isArray(routes) ? routes : []) {
      const id = typeof r === 'string' ? r : r?.id ?? r?.route_id;
      const p = typeof id === 'string' ? this.#routeParams(id) : null;
      if (p && (!best || p.max_tps > best.p.max_tps)) best = { id, p };
    }
    return best;
  }

  #journalBound(rec) {
    if (!rec.vm_lived) return null;
    let route = rec.route_id;
    let p;
    if (rec.estimate === 'restored_unknown') {
      const best = this.#fastestRoute(rec.offering_id);
      if (!best) return null;
      ({ id: route, p } = best);
    } else p = this.#routeParams(rec.route_id, rec.estimate ? null : C.UNMEASURED_ROUTE); // without a journal a guess on a guess says nothing
    if (!p) return null; // (a), (b), (d) only
    const factor = this.working.tail_factors?.[route] ?? 1000; // raised by R-B6
    if (rec.estimate === 'restored' || rec.estimate === 'restored_unknown') {
      // Policy (14): no journal out_tokens; it may have generated from its forward (or, without a mark, its
      // reservation) for REQUEST_MAX_MS at the most, then the abort delay
      const start = rec.forwarded_at ?? rec.started_at;
      // up to the restore at the latest: the old VM was gone by then (a recovery decided later, e.g. after the 24 h
      // (b) window, must not grow the estimate); entries without restored_at fall back to now
      const until = rec.restored?.restored_at ?? this.now();
      const ran = Math.max(0, Math.min(until, start + C.REQUEST_MAX_MS) - start);
      const out = Math.min(rec.max_tokens, Math.ceil((p.max_tps * (ran + p.abort_delay_ms) * factor) / 1_000_000));
      return { input_tokens: rec.input_tokens, output_tokens: out };
    }
    const tail = Math.ceil((p.max_tps * (this.intervals.journal + p.abort_delay_ms) * factor) / 1_000_000);
    const out = Math.min(rec.max_tokens, rec.out_tokens + tail);
    return { input_tokens: rec.input_tokens, output_tokens: out };
  }

  /**
   * Boot: every held reservation is charged in full, then refunded by the first R-B4 rule that applies.
   * restoreCtx (a VM restored from a snapshot, policy 2026-12-15 (14)): "After a restore from a snapshot with held
   * reservations, each one is settled as after a gateway crash, in R-B4 order: (b) the provider's usage record if it
   * exists, else (c) the estimate from the route's measured speed, else (d)." The journal is lost with the disk, so:
   *   - a reservation with the anchored forward mark (markForwarded): (b) with its route, key, provider_request_id
   *     and forward time; else (c) as a speed estimate (no journal out_tokens: max_tps × time it may have run, up to
   *     REQUEST_MAX_MS, + the abort delay); else (d);
   *   - no mark (it may have been forwarded before the mark was anchored): never (a); no provider is known, so no
   *     (b); (c) with the fastest measured route of its offering (catalog offering.routes); else (d).
   * (c) is allowed on a restore although the VM died: the decision names it for restores.
   */
  async #recoverOrphans(restoreCtx = null) {
    // R-U10: what runs on the machine before this one is not an orphan: that machine reports how it ended
    const held = Object.values(this.working.reservations).filter((r) => !elsewhere(this.working, r, this.writer.pub));
    if (held.length) {
      this.#emit({ type: 'restart_with_held_reservations', count: held.length });
      await this.#settleOrphans(held, restoreCtx);
    }
    this.journalFile.compact(new Set());
  }

  /** `reported`: the answers of another machine that never reported them; the last version says which of them were sent. */
  async #settleOrphans(held, restoreCtx, { reported = false } = {}) {
    const decided = [];
    for (const res of held) {
      const j = this.journalFile.get(res.request_id);
      // Policy (14): without a journal entry on a restored VM, the anchored forward mark stands in for it
      const f = !j && (restoreCtx || reported) ? (res.forwarded ?? null) : null;
      const unknown = !j && !!restoreCtx && !f; // restored, no mark: forwarded or not is unknown
      const info = {
        request_id: res.request_id,
        offering_id: res.offering_id,
        forwarded: !!j || !!f || unknown, // never (a) on a restore (the decision lists only (b), (c), (d))
        route_id: j?.route_id ?? f?.route_id ?? null,
        provider: j?.provider ?? f?.provider ?? null,
        provider_key_id: j?.provider_key_id ?? f?.provider_key_id ?? null,
        provider_request_id: j?.provider_request_id ?? f?.provider_request_id ?? null,
        input_tokens: res.input_tokens,
        max_tokens: res.max_tokens,
        ...(res.sight ? { sight: true } : {}),
        out_tokens: j?.out_tokens ?? 0,
        vm_lived: j ? this.vmBootId !== null && j.boot_id === this.vmBootId : !!restoreCtx, // unknown VM boot id → (d)
        forwarded_at: j?.forwarded_at ?? f?.at ?? null,
        deadline: (j?.forwarded_at ?? f?.at ?? res.started_at) + C.PROVIDER_RECORD_WINDOW_MS,
      };
      if (res.trial_hold && j?.rates && info.vm_lived && this.now() >= j.forwarded_at) { // a clock set back meanwhile says no time
        try {
          takeRates(res, j.rates);
          info.ran = this.#ranFor(j);
        } catch {
          /* not readable: as without them */
        }
      }
      if (!j && restoreCtx) Object.assign(info, { estimate: unknown ? 'restored_unknown' : 'restored', started_at: res.started_at, restored: restoreCtx });
      decided.push({ info, res, j: j ?? (f ? { route_id: f.route_id, provider: f.provider, provider_key_id: f.provider_key_id ?? null, provider_request_id: f.provider_request_id ?? null, forwarded_at: f.at, input_tokens: res.input_tokens, max_tokens: res.max_tokens, restored: restoreCtx } : null) });
    }
    // provider calls in parallel, each bounded by PROVIDER_CALL_TIMEOUT_MS: boot waits at most one timeout
    await Promise.all(decided.map(async (d) => {
      d.info.record = d.j && !d.res.trial_hold ? await this.#providerRecord(d.j, d.info.request_id) : null;
    }));
    for (let i = 0; i < decided.length; i++) {
      const { info, res } = decided[i];
      info.rule = res.trial_hold ? { rule: info.forwarded ? 'd' : 'a', charge: 0, usage: null, source: 'reservation' } : this.#refundRule(info, res); // decided before the mutation: nothing in it can throw
      decided[i] = info;
    }
    if (restoreCtx) {
      const by_rule = {};
      for (const info of decided) by_rule[info.rule.rule] = (by_rule[info.rule.rule] ?? 0) + 1;
      const no_mark = decided.filter((x) => x.estimate === 'restored_unknown').length;
      this.#emit({ type: 'restored_held_reservations', kind: restoreCtx.kind, count: decided.length, by_rule, no_mark }); // Policy (14)
    }
    const { seq } = this.#mutate((s) => {
      for (const info of decided) {
        const res = s.reservations[info.request_id];
        if (!res) continue; // its report came while the provider was asked
        const acct = s.accounts[res.account_id];
        const task = res.agent_task_id ? s.tasks[res.agent_task_id] : null;
        // charged in full on boot (usage_source = reservation)
        if (task) {
          task.held -= res.max_cost;
          task.spent += res.max_cost;
        }
        keyCharge(apiKeyOf(s, res.account_id, res.api_key_id), res.max_cost, this.now());
        const rec = {
          request_id: res.request_id,
          account_id: res.account_id,
          api_key_id: res.api_key_id,
          offering_id: res.offering_id,
          agent_task_id: res.agent_task_id,
          route_id: info.route_id,
          provider: info.provider,
          provider_key_id: info.provider_key_id,
          provider_request_id: info.provider_request_id,
          tokens_in: 0,
          tokens_out: 0,
          usage_source: 'reservation',
          amount: res.max_cost,
          paid_quota: 0,
          paid_balance: res.max_cost,
          balance_after: acct.balance_usd_micro,
          started_at: res.started_at,
          finished_at: this.now(),
          outcome: 'restart',
          reason: null,
          proof: info.forwarded ? 'none_partial' : null,
          refund_rule: 'd',
          ...(res.sight ? { sight: true } : {}),
        };
        // R-FC4, as R-B4 (c): only this program died, so the provider stopped by now at the latest. Else, as (d), all that was held: at most the usual length.
        // No measured amount for reconciliation.
        if (res.trial_hold) finishTrial(acct, res, info.forwarded, null, undefined, info.ran === undefined ? {} : { journalOut: info.out_tokens, unseen: this.#unseen(info.route_id, info.ran) });
        if (info.estimate === 'restored_unknown') rec.forward_unknown = true; // Policy (14): may be on any route
        delete s.reservations[res.request_id];
        s.records[res.request_id] = rec;
        if (info.provider_request_id && info.provider) this.byProviderRequest.set(`${info.provider}\n${info.provider_request_id}`, res.request_id);
        const rule = info.rule;
        if (rule.rule === 'pending') {
          rec.refund_rule = 'pending';
          s.recoveries[res.request_id] = { price_in: res.price_in, price_out: res.price_out, ...cachedPriceField(res), margin_permille: res.margin_permille, route_id: info.route_id, provider: info.provider, provider_key_id: info.provider_key_id, forwarded_at: info.forwarded_at, provider_request_id: info.provider_request_id, input_tokens: info.input_tokens, max_tokens: info.max_tokens, out_tokens: info.out_tokens, vm_lived: info.vm_lived, deadline: info.deadline, ...(info.sight ? { sight: true } : {}), ...(info.restored ? { estimate: info.estimate, offering_id: info.offering_id, started_at: info.started_at, restored: info.restored } : {}) };
        } else this.#applyRefund(s, rec, rule);
        this.#count(s, rec, 0); // a pending one in full, as the balance lost it
        if (task) rec.task_after = taskSnapshot(task);
      }
    });
    await this.#anchored(seq); // R-G3.3: the recovery is anchored before anything is served
  }

  /** R-B4: (a) never forwarded → all; (b) provider record → exactly that; (c) VM lived → journal bound; (d) at most the usual length. */
  #refundRule(info, prices) {
    // A picture or a text the restart cut never reached the person: nothing is charged, whatever the provider made.
    if (pieceOf(prices)) return { rule: 'a', charge: 0, usage: null, source: 'reservation' };
    if (!info.forwarded) return { rule: 'a', charge: 0, usage: null, source: 'reservation' };
    let implausible = false;
    if (info.record && typeof info.record === 'object') {
      const u = info.record;
      if (info.sight && isSightCount(u)) return { rule: 'b', source: 'provider_record', ...sightCharge(prices, info, u) }; // R-V6
      const bounds = { max_tokens: info.max_tokens, input_tokens: info.input_tokens, margin_permille: prices.margin_permille ?? C.INPUT_MARGIN_PERMILLE };
      if (plausibleUsage(u, bounds)) {
        const p = providerCost(prices, u);
        if (p.out_of_range) this.#emit({ type: 'provider_cost_out_of_range', route_id: info.route_id });
        return { rule: 'b', usage: u, source: 'provider_record', charge: p.cost, exact: p.out_of_range ? p.exact : null, margin_permille: bounds.margin_permille, price_in: prices.price_in, input_tokens: info.input_tokens };
      }
      implausible = true; // R-B2 sense: not trusted; alerted, falls to (c) or (d)
      this.#emit({ type: 'implausible_provider_record', route_id: info.route_id });
    }
    // (b) applies only if a record can exist: id-matched providers need the provider_request_id; time-matched ones
    // (policy (9)) do not
    const noRecord = !info.provider_request_id && !C.TIME_MATCHED_PROVIDERS.has(info.provider);
    // Policy 2026-12-15 (13): a time-matched request that cannot be matched safely moves to (c)/(d) at once
    // instead of waiting out the 24 h window: 'unmatchable' from #timeMatch (overlap, no key), or from the provider
    // itself (an ambiguous match, provider-records.js usageRecordResult); both only once now ≥ forwarded_at +
    // TIME_MATCH_FINAL_MS, since the ledger asks a time-matched provider only then.
    // A safe request whose row is not there yet (record null) still waits up to the deadline.
    const unmatchable = info.record === 'unmatchable';
    const unsupported = implausible || unmatchable || info.record === 'unsupported' || !this.providers?.usageRecord || noRecord;
    if (!unsupported && this.now() < info.deadline) return { rule: 'pending' };
    const jb = this.#journalBound(info);
    if (jb) {
      const p = providerCost(prices, jb); // never throws during recovery; capped by #applyRefund
      if (p.out_of_range) this.#emit({ type: 'provider_cost_out_of_range', route_id: info.route_id });
      // the whole VM died: how long it wrote is a guess, which (d) bounds
      return { rule: 'c', usage: jb, source: 'journal_bound', charge: info.estimate ? Math.min(p.cost, this.#usualHold(info, prices)) : p.cost };
    }
    return { rule: 'd', usage: null, source: 'reservation', charge: this.#usualHold(info, prices) };
  }

  /** rec was charged the full reservation; refund down to rule.charge (never above the reservation, I4). */
  #applyRefund(s, rec, rule) {
    rec.refund_rule = rule.rule;
    const full = rec.amount;
    if (rule.rule === 'd' && rule.charge >= full) return;
    const charge = Math.min(rule.charge, full);
    if (rec.sight && rule.loss > 0) this.#recordLoss(s, { request_id: rec.request_id, offering_id: rec.offering_id, loss: rule.loss, loss_exact: rule.loss_exact, sight: true, route_id: rec.route_id, account_id: rec.account_id });
    if (rule.source === 'provider_record' && rule.charge > full) this.#recordLoss(s, { request_id: rec.request_id, offering_id: rec.offering_id, loss: rule.charge - full, loss_exact: rule.exact ? (BigInt(rule.exact) - BigInt(full)).toString() : null, margin_permille: rule.margin_permille, price_in: rule.price_in, input_tokens: rule.input_tokens });
    const refund = full - charge;
    const acct = s.accounts[rec.account_id];
    acct.balance_usd_micro += refund;
    const task = rec.agent_task_id ? s.tasks[rec.agent_task_id] : null;
    if (task) task.spent -= refund;
    keyRefund(apiKeyOf(s, rec.account_id, rec.api_key_id), refund, rec.finished_at);
    rec.amount = charge;
    rec.paid_balance = charge;
    rec.balance_after = acct.balance_usd_micro;
    rec.usage_source = rule.source;
    rec.tokens_in = rule.usage?.input_tokens ?? 0;
    rec.tokens_out = rule.usage?.output_tokens ?? 0;
    Object.assign(rec, cachedField(rule.usage));
    if (task) rec.task_after = taskSnapshot(task);
  }

  /** Pending R-B4 (b) recoveries: ask the provider again; past the window fall to (c) or (d). */
  async recoverTick() {
    if (!this.serving) return;
    await this.#giveUp();
    await this.#letOrdersGo();
    for (const [request_id, r] of Object.entries(this.working.recoveries)) {
      // entries recorded before forwarded_at/provider_key_id were kept: both are exact from the deadline and record
      const j = { ...r, forwarded_at: r.forwarded_at ?? r.deadline - C.PROVIDER_RECORD_WINDOW_MS, provider_key_id: r.provider_key_id ?? this.working.records[request_id]?.provider_key_id ?? null };
      const record = await this.#providerRecord(j, request_id);
      const info = { ...r, offering_id: r.offering_id ?? this.working.records[request_id]?.offering_id, forwarded: true, record };
      const rule = this.#refundRule(info, { price_in: r.price_in, price_out: r.price_out, price_cached: r.price_cached, margin_permille: r.margin_permille });
      if (rule.rule === 'pending') continue;
      const { seq } = this.#mutate((s) => {
        if (!s.recoveries[request_id]) return;
        delete s.recoveries[request_id];
        const rec = s.records[request_id];
        const was = rec.amount;
        this.#applyRefund(s, rec, rule);
        this.#count(s, rec, was); // on the day the request finished
      });
      await this.#anchored(seq);
    }
  }

  // ---------------------------------------------------------------- agent tasks (R-A2, G6, I9)

  // cap: an amount, or null for "no limit" (R-A2, 2026-12-16): only the balance (G2) bounds the task then
  async #taskOpen({ account_id, cap } = {}) {
    id32(account_id, 'account_id');
    if (cap !== null && !isAmount(cap)) throw new LedgerError('bad_request', 'cap');
    this.#admitting();
    const task_id = A.randomId();
    const { seq } = this.#mutate((s) => {
      if (s.accounts[account_id]?.status !== 'active') throw new LedgerError('unauthenticated');
      s.tasks[task_id] = { task_id, account_id, budget_cap: cap, spent: 0, held: 0, open: true };
    });
    await this.#anchored(seq);
    return this.#taskGet({ account_id, task_id });
  }

  async #taskUpdate({ account_id, task_id, cap } = {}) {
    id32(account_id, 'account_id');
    id32(task_id, 'task_id');
    if (cap !== null && !isAmount(cap)) throw new LedgerError('bad_request', 'cap');
    this.#admitting();
    const { seq } = this.#mutate((s) => {
      const t = s.tasks[task_id];
      if (!t || t.account_id !== account_id) throw new LedgerError('unknown_task');
      if (!t.open) throw new LedgerError('task_closed');
      if (cap !== null && cap < t.spent + t.held) throw new LedgerError('cap_below_used'); // I9 (no limit: nothing to break)
      t.budget_cap = cap;
    });
    await this.#anchored(seq);
    return this.#taskGet({ account_id, task_id });
  }

  async #taskClose({ account_id, task_id } = {}) {
    id32(account_id, 'account_id');
    id32(task_id, 'task_id');
    const { seq } = this.#mutate((s) => {
      const t = s.tasks[task_id];
      if (!t || t.account_id !== account_id) throw new LedgerError('unknown_task');
      t.open = false;
    });
    await this.#anchored(seq);
    return this.#taskGet({ account_id, task_id });
  }

  #taskGet({ account_id, task_id } = {}) {
    if (typeof task_id !== 'string' || !HEX32.test(task_id)) return null;
    const t = this.committed.tasks[task_id];
    if (!t || t.account_id !== account_id) return null;
    return { task_id: t.task_id, budget_cap: t.budget_cap, spent: t.spent, held: t.held, closed: !t.open }; // protocol v0 task result
  }

  // ---------------------------------------------------------------- abuse (R-P5)

  /**
   * R-P5: a provider's abuse report, accepted only when signed with that provider's pre-agreed report key
   * (`abuseReportKeys`) over abuseReportMessage(). Refused: no key for the provider or a bad signature
   * (`report_not_authenticated`), issued more than ABUSE_REPORT_MAX_AGE_MS ago or ABUSE_REPORT_FUTURE_SKEW_MS ahead
   * (`report_stale`), a report for the same (provider, provider_request_id) not issued later than the last one
   * accepted (`report_replayed`; kept in the anchored state for the age window, so a restart does not reopen it),
   * more than ABUSE_REPORTS_PER_PROVIDER live entries for one provider (`report_rate_limited`). Then as blockProvider (that provider's own request ids only).
   */
  async providerReport({ provider, provider_request_id, issued_at, signature } = {}) {
    safeKey(provider, 'provider');
    if (!provId(provider_request_id)) throw new LedgerError('bad_request', 'provider_request_id');
    if (!Number.isSafeInteger(issued_at) || issued_at < 0) throw new LedgerError('bad_request', 'issued_at');
    if (typeof signature !== 'string' || !/^[0-9a-f]{128}$/.test(signature)) throw new LedgerError('bad_request', 'signature');
    const msg = abuseReportMessage({ provider, provider_request_id, issued_at });
    const keys = this.abuseReportKeys.get(provider) ?? [];
    if (!keys.some((k) => verify(k, msg, signature))) {
      this.#emit({ type: 'abuse_report_refused', provider, reason: keys.length ? 'signature' : 'no_key' });
      throw new LedgerError('report_not_authenticated');
    }
    const now = this.now();
    if (issued_at < now - C.ABUSE_REPORT_MAX_AGE_MS || issued_at > now + C.ABUSE_REPORT_FUTURE_SKEW_MS) {
      this.#emit({ type: 'abuse_report_refused', provider, reason: 'stale' });
      throw new LedgerError('report_stale');
    }
    // replay guard keyed on (provider, provider_request_id): only a report issued later than the last one accepted
    const report_key = `${provider}\n${provider_request_id}`;
    const last = this.working.abuse_reports && Object.hasOwn(this.working.abuse_reports, report_key) ? this.working.abuse_reports[report_key] : null;
    if (last !== null && issued_at <= last) throw new LedgerError('report_replayed'); // fast path; checked again in the mutation
    return this.#block({ provider, provider_request_id }, { report_key, provider, issued_at, now });
  }

  /**
   * Block the account of the named provider's request for that provider only. Balance and other providers stay.
   * Admin path (the gateway's admin token); a provider's own report goes through providerReport() (R-P5).
   */
  async blockProvider({ provider, provider_request_id } = {}) {
    return this.#block({ provider, provider_request_id }, null);
  }

  async #block({ provider, provider_request_id }, report) {
    safeKey(provider, 'provider');
    if (!provId(provider_request_id)) throw new LedgerError('bad_request', 'provider_request_id');
    let request_id = this.byProviderRequest.get(`${provider}\n${provider_request_id}`);
    if (!request_id) {
      for (const [id, e] of this.journalFile.entries) if (e.provider === provider && e.provider_request_id === provider_request_id) request_id = id; // still in flight
    }
    request_id ??= Object.values(this.working.orders).find((o) => o.provider === provider && o.number === provider_request_id)?.request_id; // one that runs
    let archived = null;
    if (!request_id && this.archive) {
      archived = await this.archive.findProvider(provider, provider_request_id); // archived (rare: a scan of the day files)
      request_id = archived?.request_id;
    }
    if (!request_id) throw new LedgerError('unknown_provider_request'); // only that provider's own request ids match
    const account_id = (this.working.records[request_id] ?? this.working.reservations[request_id] ?? this.working.orders[request_id] ?? archived ?? this.archive?.get(request_id))?.account_id;
    if (!account_id) throw new LedgerError('unknown_provider_request');
    const { seq } = this.#mutate((s) => {
      if (report) {
        // R-P5 replay guard, in the anchored state; entries older than the acceptance window are dropped
        s.abuse_reports ??= {};
        const ar = s.abuse_reports;
        if (Object.hasOwn(ar, report.report_key) && report.issued_at <= ar[report.report_key]) throw new LedgerError('report_replayed');
        const horizon = report.now - C.ABUSE_REPORT_MAX_AGE_MS - C.ABUSE_REPORT_FUTURE_SKEW_MS;
        for (const [k, at] of Object.entries(ar)) if (at < horizon) delete ar[k]; // older ones are refused as stale anyway
        // bounded: one entry per (provider, request id), at most ABUSE_REPORTS_PER_PROVIDER live per provider
        const prefix = `${report.provider}\n`;
        if (!Object.hasOwn(ar, report.report_key) && Object.keys(ar).filter((k) => k.startsWith(prefix)).length >= this.abuseReportsPerProvider) throw new LedgerError('report_rate_limited');
        ar[report.report_key] = report.issued_at;
      }
      const a = s.accounts[account_id];
      if (!a.blocked_providers.includes(provider)) a.blocked_providers.push(provider);
    });
    this.#emit({ type: 'account_blocked_for_provider', provider, ...(report ? { via: 'provider_report' } : {}) });
    await this.#anchored(seq);
    return { account_id, blocked_providers: [...this.committed.accounts[account_id].blocked_providers] };
  }

  /** Admin: set an account's status (G1). Pilot: no automatic suspension exists. */
  async setStatus(account_id, status) {
    id32(account_id, 'account_id');
    if (status !== 'active' && status !== 'suspended') throw new LedgerError('bad_request', 'status');
    const { seq } = this.#mutate((s) => {
      if (!s.accounts[account_id]) throw new LedgerError('unknown_account');
      s.accounts[account_id].status = status;
    });
    await this.#anchored(seq);
  }

  /** A version of a text is its date, and not one still to come. */
  #pastDay(version) {
    const day = typeof version === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(version) ? Date.parse(`${version}T00:00:00Z`) : NaN;
    return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === version && day <= this.now() + 24 * 3600 * 1000;
  }

  /**
   * The person accepted the Terms of this version (their effective date), at `where`. The first time per version and place is
   * kept with the account, for ever; said again, that one is the answer.
   */
  async acceptTerms({ account_id, version, where } = {}) {
    id32(account_id, 'account_id');
    if (!this.#pastDay(version)) throw new LedgerError('bad_request', 'version');
    if (where !== 'sign_in' && where !== 'top_up') throw new LedgerError('bad_request', 'where');
    const of = (s) => (s.accounts[account_id]?.terms ?? []).find((x) => x.version === version && x.where === where);
    if (!of(this.committed)) this.#admitting(); // as a new key: never one that waits on an anchor that is away
    if (!of(this.working)) {
      const { seq } = this.#mutate((s) => {
        const acct = s.accounts[account_id];
        if (!acct) throw new LedgerError('unknown_account');
        if ((acct.terms ?? []).length >= C.TERMS_KEPT_MAX) throw new LedgerError('bad_request', 'terms');
        acct.terms = [...(acct.terms ?? []), { version, where, at: this.now() }];
      });
      await this.#anchored(seq);
    } else if (!of(this.committed)) await this.#anchored(this.seq); // said by another call, not durable yet
    return { version, where, accepted_at: of(this.committed).at };
  }

  /**
   * R-O4: the person says yes to the warning before models whose provider reads the text (`version`: its date), or takes it
   * back (null). For the account and its API keys. Each yes is kept with its time and its end. → { version, since }
   */
  async openConsent({ account_id, version } = {}) {
    id32(account_id, 'account_id');
    if (version !== null && !this.#pastDay(version)) throw new LedgerError('bad_request', 'version');
    const of = (s) => standing(s.accounts[account_id]);
    const said = (s) => (of(s)?.version ?? null) === version;
    if (!this.working.accounts[account_id]) throw new LedgerError('unknown_account');
    if (version !== null && !(said(this.working) && said(this.committed))) this.#admitting(); // a no is always taken
    if (!said(this.working)) {
      const { seq } = this.#mutate((s) => {
        const acct = s.accounts[account_id];
        const at = this.now();
        const list = (acct.open_consent ?? []).map((x) => (x.ended_at === undefined ? { ...x, ended_at: at } : x));
        if (version !== null) list.push({ version, at });
        acct.open_consent = list.slice(-C.OPEN_CONSENTS_KEPT_MAX);
      });
      await this.#anchored(seq);
    } else if (!said(this.committed)) await this.#anchored(this.seq);
    return consentAnswer(of(this.committed)) ?? { version: null, since: null };
  }

  /** R-B6: raise a route's R-B4 (c) tail after a reconciliation alert (factor in permille, capped). */
  async raiseTail(route_id, factor_permille = C.TAIL_RAISE_PERMILLE) {
    safeKey(route_id, 'route_id');
    if (!isAmount(factor_permille) || factor_permille < 1000) throw new LedgerError('bad_request');
    const { seq } = this.#mutate((s) => {
      s.tail_factors ??= Object.create(null);
      const cur = s.tail_factors[route_id] ?? 1000;
      s.tail_factors[route_id] = Math.min(Math.ceil((cur * factor_permille) / 1000), C.MAX_TAIL_FACTOR_PERMILLE);
    });
    await this.#anchored(seq);
    return { route_id, tail_factor_permille: this.committed.tail_factors[route_id] };
  }

  // ---------------------------------------------------------------- top-ups (R-B8)

  /**
   * Each event id applies once. `before_final`: the payment behind it is not final on its network yet; only such an
   * event can ever be taken back (takeBack). Decided here, once, when the event is applied: a later call with the same id
   * changes nothing.
   * `own_token` (a crypto top-up in IDYL's own token; the event is marked as one): { bps, promo: { bps, per_account_usd_micro, until, total_usd_micro } | null }. What is added on
   * top is an event of its own, `bonus:<event_id>`, written in the same step, so there is never one without the other. The rates of that
   * moment are kept with it. The promo's rate, in place of the ordinary one, is for the first per_account_usd_micro an account pays, counted here.
   */
  async grant({ event_id, account_id, amount, before_final = false, own_token = null } = {}) {
    if (typeof event_id !== 'string' || !EVENT_ID.test(event_id)) throw new LedgerError('bad_request', 'event_id');
    safeKey(event_id, 'event_id');
    id32(account_id, 'account_id');
    if (!isAmount(amount)) throw new LedgerError('bad_request', 'amount');
    if (typeof before_final !== 'boolean') throw new LedgerError('bad_request', 'before_final');
    if (own_token !== null && (!B.bonusRuleOk(own_token) || event_id.startsWith(B.BONUS) || !EVENT_ID.test(B.BONUS + event_id))) throw new LedgerError('bad_request', 'own_token');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    const { result, seq } = this.#mutate((s) => {
      const prior = s.payment_events[event_id];
      if (prior) return { applied: false, prior };
      if (event_id.startsWith(GIFT)) throw new LedgerError('bad_request', 'an order is ended by orderByHand'); // row 19: only for a release without orders
      if (!s.accounts[account_id]) throw new LedgerError('unknown_account');
      const terms = own_token && B.bonusTerms(s, this.#eventsOf(s, account_id), own_token, amount, this.now());
      const more = terms ? B.bonusOn(terms, amount) : 0;
      if (!Number.isSafeInteger(s.accounts[account_id].balance_usd_micro + amount + more)) throw new LedgerError('bad_request', 'amount');
      s.accounts[account_id].balance_usd_micro += amount + more;
      if (s.accounts[account_id].trial) s.accounts[account_id].trial.closed = true; // R-FC4 even if later taken back
      s.payment_events[event_id] = { account_id, amount, applied_at: this.now(), ...(before_final ? { before_final: true } : {}), ...(own_token ? { own_token: true } : {}) };
      this.#indexEvent(event_id, account_id);
      if (more > 0) {
        s.payment_events[B.BONUS + event_id] = { account_id, amount: more, applied_at: this.now(), bonus: terms };
        this.#indexEvent(B.BONUS + event_id, account_id);
      }
      return { applied: true };
    });
    await this.#anchored(seq);
    const ev = this.committed.payment_events[event_id];
    return { event_id, applied: result.applied, account_id: ev.account_id, amount: ev.amount, balance_usd_micro: this.committed.accounts[ev.account_id].balance_usd_micro };
  }

  /**
   * Takes back one earlier top-up, or a part of it, whose payment did not happen as it was credited: a transfer credited
   * before its network's finality that is gone, or came to less. The only operation that lowers a balance without a request,
   * so the ledger itself bounds it: one applied event, granted with `before_final`, not marked final since, at most
   * TAKE_BACK_MAX_AGE_MS old now or when askBack was called for it, the same account, in all at most what that event added.
   * The balance may fall below zero; then every paid request is refused (G2) until top-ups have made it up. A reservation held
   * at that moment settles as usual. Kept on the event itself (a list of { amount, at, by }), so it is anchored with the balance.
   * Its bonus goes back with it, in the same step: what is left of the bonus is what the rest of the payment earns at the same rates.
   * `by`: the id of the event that asked for it: each takes once, so a second call changes nothing. At most TAKES_PER_EVENT_MAX steps.
   */
  async takeBack({ event_id, account_id, amount, by } = {}) {
    safeKey(event_id, 'event_id');
    safeKey(by, 'by');
    id32(account_id, 'account_id');
    if (!isAmount(amount)) throw new LedgerError('bad_request', 'amount');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    const { result: applied, seq } = this.#mutate((s) => {
      const ev = s.payment_events[event_id];
      const acct = s.accounts[account_id];
      if (!ev || !acct || ev.account_id !== account_id) throw new LedgerError('unknown_event');
      const takes = ev.taken_back ?? [];
      if (takes.some((x) => x.by === by)) return false;
      if (amount > ev.amount - takes.reduce((n, x) => n + x.amount, 0)) throw new LedgerError('bad_request', 'amount');
      if (takes.length >= C.TAKES_PER_EVENT_MAX || !ev.before_final || (!ev.asked_back && this.now() - ev.applied_at > C.TAKE_BACK_MAX_AGE_MS)) throw new LedgerError('final_event');
      if (!Number.isSafeInteger(acct.balance_usd_micro - 2 * amount)) throw new LedgerError('bad_request', 'amount'); // a bonus is less than its payment
      acct.balance_usd_micro -= amount;
      ev.taken_back = [...takes, { amount, at: this.now(), by }];
      this.#trueBonus(s, event_id, by);
      delete ev.asked_back; // carried out: a later one must be asked for in time again
      return true;
    });
    await this.#anchored(seq);
    return { event_id, applied, account_id, amount: this.committed.payment_events[event_id].taken_back.find((x) => x.by === by).amount, balance_usd_micro: this.committed.accounts[account_id].balance_usd_micro };
  }

  /** The bonus of an event comes down to what is left of the event. It never goes up. → was there anything to take */
  #trueBonus(s, event_id, by) {
    const e = s.payment_events[B.BONUS + event_id];
    const more = e?.bonus ? B.netOf(e) - B.bonusOn(e.bonus, B.netOf(s.payment_events[event_id])) : 0;
    if (more <= 0) return false;
    s.accounts[e.account_id].balance_usd_micro -= more;
    e.taken_back = [...(e.taken_back ?? []), { amount: more, at: this.now(), by }];
    return true;
  }

  /**
   * After a release that does not know bonuses ran in between (rollback): it may have taken a payment back and left its bonus. Puts every such
   * bonus right. → how many
   */
  async trueBonuses() {
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    const off = Object.keys(this.working.payment_events).filter((id) => {
      const e = this.working.payment_events[id];
      return e.bonus && B.netOf(e) > B.bonusOn(e.bonus, B.netOf(this.working.payment_events[id.slice(B.BONUS.length)]));
    });
    if (!off.length) return 0;
    const { seq } = this.#mutate((s) => { for (const id of off) this.#trueBonus(s, id.slice(B.BONUS.length), 'after_rollback'); });
    await this.#anchored(seq);
    return off.length;
  }

  /** How much of what an account paid was at a promo's rate so far, less what was taken back. */
  promoPaid(account_id) {
    id32(account_id, 'account_id');
    return B.promoPaid(this.working, this.#eventsOf(this.working, account_id));
  }
  /** What `promo` still has for this account and for all: { own, all } in micro-USD of payments credited from now on. */
  promoLeft(account_id, promo) {
    id32(account_id, 'account_id');
    return B.promoLeft(this.working, this.#eventsOf(this.working, account_id), promo);
  }

  /**
   * IDYL's own token as a coin for top-ups: { mint, program, decimals, logo, state, bonus_bps, promo }, or null while there is none. The operator's
   * (gateway, topup/own-token.js, which checks every value); kept here so that it is anchored, and no lost side file can make room for another token.
   * The mint, its program and its decimals are said once: this ledger never takes others.
   */
  topupToken() {
    return structuredClone(this.committed.topup_token ?? null);
  }
  async setTopupToken(token) {
    if (!token || typeof token.mint !== 'string' || !token.mint) throw new LedgerError('bad_request', 'token');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    const { seq } = this.#mutate((s) => {
      const was = s.topup_token;
      if (was && ['mint', 'program', 'decimals'].some((k) => was[k] !== token[k])) throw new LedgerError('token_fixed');
      s.topup_token = structuredClone(token);
    });
    await this.#anchored(seq);
    return this.topupToken();
  }

  /** The operator's setting for pictures (gateway, pictures.js, which checks every value), or null while never set (then they are off). */
  pictures() {
    return structuredClone(this.committed.pictures ?? null);
  }
  async setPictures(setting) {
    if (typeof setting?.on !== 'boolean') throw new LedgerError('bad_request', 'pictures');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    const { seq } = this.#mutate((s) => { s.pictures = structuredClone(setting); });
    await this.#anchored(seq);
    return this.pictures();
  }

  /** The operator's setting for the open way to draw (gateway, pictures-open.js, which checks every value), or null while never set (then it is off). */
  picturesOpen() {
    return structuredClone(this.committed.pictures_open ?? null);
  }
  async setPicturesOpen(setting) {
    if (typeof setting?.on !== 'boolean') throw new LedgerError('bad_request', 'pictures_open');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    const { seq } = this.#mutate((s) => { s.pictures_open = structuredClone(setting); });
    await this.#anchored(seq);
    return this.picturesOpen();
  }
  /** What pieces of these offerings cost us beyond their holds, since ever: { times, usd_micro }. */
  pieceLosses(offerings) {
    const of = this.committed.losses.filter((x) => x.piece && offerings.includes(x.offering_id));
    return { times: of.length, usd_micro: of.reduce((n, x) => n + x.amount, 0) };
  }

  /**
   * R-V6a, R-V15: null while this account (none: everybody) may send pictures on this route, else { at, why } (why: 'closed', never
   * opened; 'operator'; 'losses'). Read from both views: a loss or an `off` counts at once, an `on` only when it is anchored.
   */
  sightOff({ route_id, account_id = null } = {}) {
    return structuredClone(sightOffIn(this.working, { route_id, account_id }) ?? sightOffIn(this.committed, { route_id, account_id }));
  }
  /** The switch as it stands: { routes, accounts } (sight.js). */
  sight() {
    return structuredClone(this.committed.sight ?? { routes: {}, accounts: {} });
  }
  /** How many requests with pictures are not settled: held, or waiting for what the provider says of them after a restart. */
  sightUnsettled() {
    const open = (s) => [...Object.values(s.reservations ?? {}), ...Object.values(s.recoveries ?? {})].filter((r) => r?.sight === true).length;
    return Math.max(open(this.working), open(this.committed));
  }
  /**
   * { on, route_id?, account_id?, routes? } or { as_all: true, account_id }: this account as everybody again (sight.js setSightIn, sightAsAllIn).
   * `routes`: every route that sees now, needed for `on` without a route.
   */
  async setSight({ route_id = null, account_id = null, on, as_all, routes = [] } = {}) {
    if (as_all === undefined ? typeof on !== 'boolean' : as_all !== true || on !== undefined || route_id !== null || account_id === null) throw new LedgerError('bad_request', 'sight');
    if (!Array.isArray(routes) || (on && route_id === null && routes.length === 0)) throw new LedgerError('bad_request', 'sight');
    for (const id of [...routes, ...(route_id === null ? [] : [route_id])]) if (safeKey(id, 'route_id') === '*') throw new LedgerError('bad_request', 'route_id');
    if (account_id !== null) id32(account_id, 'account_id');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    const { seq } = this.#mutate((s) => (as_all ? sightAsAllIn(s, account_id) : setSightIn(s, { route_id, account_id, on, routes }, this.now())));
    await this.#anchored(seq);
    return this.sight();
  }

  /** The operator's switch for dictation (gateway, dictation.js), or null while never set (then it is off). */
  dictation() {
    return structuredClone(this.committed.dictation ?? null);
  }
  async setDictation(setting) {
    if (typeof setting?.on !== 'boolean') throw new LedgerError('bad_request', 'dictation');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    const { seq } = this.#mutate((s) => { s.dictation = { on: setting.on }; });
    await this.#anchored(seq);
    return this.dictation();
  }

  /** The operator's switch for captchas (gateway, captcha.js), or null while never set (then they are on). */
  captcha() {
    return structuredClone(this.committed.captcha ?? null);
  }
  async setCaptcha(setting) {
    if (typeof setting?.on !== 'boolean') throw new LedgerError('bad_request', 'captcha');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    const { seq } = this.#mutate((s) => { s.captcha = { on: setting.on }; });
    await this.#anchored(seq);
    return this.captcha();
  }

  // R-PH3: the same anchored, single-writer state as the balances. A pending
  // switch or floor fences automatic use until it is committed.
  phalaState() {
    if (!this.serving || this.fenced || this.halted || this.handing || this.closed ||
        this.draining || this.anchorDown || this.snapshotDown ||
        canonical(this.committed.phala_stable ?? null) !== canonical(this.working.phala_stable ?? null)) return null;
    return structuredClone(this.committed.phala_stable ?? null);
  }

  async setPhalaState(expected, value) {
    if (!this.serving || this.handing || this.draining || this.fenced || this.closed || this.halted) throw new LedgerError('no_service');
    const { seq } = this.#mutate(s => {
      const old = s.phala_stable ?? null;
      if (old?.unknown || canonical(old) !== canonical(expected) || typeof value?.on !== 'boolean' ||
          !Number.isSafeInteger(value.list) || value.list < (old?.list ?? 1) ||
          !/^[a-f0-9]{64}$/.test(value.policy) ||
          (value.tag !== null && !/^gateway-stable-[0-9-]{10,90}$/.test(value.tag)) ||
          (value.tag === null ? value.hash !== null : !/^[a-f0-9]{64}$/.test(value.hash))) throw new LedgerError('bad_request','phala_stable');
      s.phala_stable = structuredClone(value);
    });
    await this.#anchored(seq);
    return this.phalaState();
  }

  /** The operator's switch for NEAR's build rule (gateway, near-rule.js; R-P3), or null while never set (then it is on). */
  nearRule() {
    return structuredClone(this.committed.near_rule ?? null);
  }
  async setNearRule(setting) {
    if (typeof setting?.on !== 'boolean') throw new LedgerError('bad_request', 'near_rule');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    const { seq } = this.#mutate((s) => { s.near_rule = { on: setting.on }; });
    await this.#anchored(seq);
    return this.nearRule();
  }

  /** The operator's switch for the counts of errors (gateway, error-counts.js; R-E5a), or null while never set (then nothing is counted). */
  errorCounts() {
    return structuredClone(this.committed.error_counts ?? null);
  }
  async setErrorCounts(setting) {
    if (typeof setting?.on !== 'boolean') throw new LedgerError('bad_request', 'error_counts');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    const { seq } = this.#mutate((s) => { s.error_counts = { on: setting.on }; });
    await this.#anchored(seq);
    return this.errorCounts();
  }

  /**
   * Notes that a take-back of this event was asked for in time, by the event `by`. The day's limit may let it wait beyond
   * TAKE_BACK_MAX_AGE_MS; it is then still allowed. No money moves here.
   */
  async askBack({ event_id, by } = {}) {
    safeKey(event_id, 'event_id');
    safeKey(by, 'by');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    const ev = this.working.payment_events[event_id];
    if (!ev) throw new LedgerError('unknown_event');
    if (ev.asked_back) {
      if (!this.committed.payment_events[event_id]?.asked_back) await this.#anchored(this.seq);
      return { event_id };
    }
    if (!ev.before_final || this.now() - ev.applied_at > C.TAKE_BACK_MAX_AGE_MS) throw new LedgerError('final_event');
    const { seq } = this.#mutate((s) => { s.payment_events[event_id].asked_back = { at: this.now(), by }; });
    await this.#anchored(seq);
    return { event_id };
  }

  /** The payment is there again: nothing is asked back any more. The time in which it can be asked for goes on. */
  async dropAsk(event_id) {
    safeKey(event_id, 'event_id');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    if (!this.working.payment_events[event_id]) throw new LedgerError('unknown_event');
    if (this.working.payment_events[event_id].asked_back) {
      const { seq } = this.#mutate((s) => { delete s.payment_events[event_id].asked_back; });
      await this.#anchored(seq);
    } else if (this.committed.payment_events[event_id]?.asked_back) await this.#anchored(this.seq);
    return { event_id };
  }

  /** The payment behind a top-up is final: it can never be taken back again. Nothing sets that back. */
  async markFinal(event_id) {
    safeKey(event_id, 'event_id');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    if (!this.working.payment_events[event_id]) throw new LedgerError('unknown_event');
    if (this.working.payment_events[event_id].before_final) {
      const { seq } = this.#mutate((s) => {
        delete s.payment_events[event_id].before_final;
        delete s.payment_events[event_id].asked_back;
      });
      await this.#anchored(seq);
    } else if (this.committed.payment_events[event_id]?.before_final) await this.#anchored(this.seq);
    return { event_id };
  }

  /** The operator's switch for automatic top-ups, kept here so that no lost side file switches them on again. → since when, or null */
  topupsPaused() {
    return this.working.topups_paused_at ?? null;
  }
  async pauseTopups(paused) {
    if (typeof paused !== 'boolean') throw new LedgerError('bad_request');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    if (paused !== (this.topupsPaused() !== null)) {
      const { seq } = this.#mutate((s) => {
        if (paused) s.topups_paused_at = this.now();
        else delete s.topups_paused_at;
      });
      await this.#anchored(seq);
    } else if (paused !== (this.committed.topups_paused_at !== undefined)) await this.#anchored(this.seq); // said by another call, not durable yet
    return this.topupsPaused();
  }

  /** The wall clock jumped and 24 hours cannot be counted with it yet (gateway, topup/clock.js). Kept here for the same reason. */
  topupsClockDoubt() {
    return this.working.topups_clock_doubt === true;
  }
  async doubtTopupsClock(doubt) {
    if (typeof doubt !== 'boolean') throw new LedgerError('bad_request');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    if (doubt === this.topupsClockDoubt()) {
      if (doubt !== (this.committed.topups_clock_doubt === true)) await this.#anchored(this.seq);
      return;
    }
    const { seq } = this.#mutate((s) => {
      if (doubt) s.topups_clock_doubt = true;
      else delete s.topups_clock_doubt;
    });
    await this.#anchored(seq);
  }

  // ---------------------------------------------------------------- login (R-U1, R-U2) and API keys (R-U3)

  /**
   * `domain`: the sign-in surface's host, named in the message (domain line and URI) so the wallet shows the address
   * the person is on; default the site's (signinDomain). The gateway passes its own public name for the web chat it
   * serves (v0.10 `surface: 'web'`). The signed message is stored with the nonce, so the check below is unchanged.
   */
  #walletChallenge(wallet, { domain = this.signinDomain } = {}) {
    if (!A.b58decode(wallet, 32)) throw new LedgerError('bad_request', 'wallet');
    if (typeof domain !== 'string' || !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/.test(domain)) throw new LedgerError('bad_request', 'domain');
    if (this.nonces.size >= C.MAX_PENDING_NONCES) this.nonces.delete(this.nonces.keys().next().value);
    const nonce = A.randomId();
    const issuedAt = this.now();
    const message = A.walletMessage({ domain, wallet, nonce, issuedAt });
    const exp = issuedAt + C.WALLET_NONCE_TTL_MS;
    this.nonces.set(nonce, { wallet, message, exp });
    return { nonce, message, challenge: message, expires_at: exp }; // protocol v0: { challenge, expires_at }
  }

  /** { wallet | address, nonce | challenge (the exact message), signature (base58) } */
  async #walletLogin({ wallet, address, nonce, challenge, signature } = {}, linkTo = null, admitNew = null, trial = false) {
    wallet ??= address;
    nonce ??= typeof challenge === 'string' ? /^Nonce: ([0-9a-f]{32})$/m.exec(challenge)?.[1] : undefined;
    const n = this.nonces.get(nonce);
    if (n && challenge !== undefined && challenge !== n.message) throw new LedgerError('unauthenticated');
    const pub = A.b58decode(wallet, 32);
    const sig = A.b58decode(signature, 64);
    if (!n || n.wallet !== wallet || n.exp <= this.now() || !pub || !sig || !A.verifyEd25519(pub, n.message, sig)) throw new LedgerError('unauthenticated');
    this.#mayEnter({ type: 'wallet', id: wallet }, linkTo, admitNew);
    this.nonces.delete(nonce);
    return this.#signIn({ type: 'wallet', id: wallet }, linkTo, trial);
  }

  /**
   * Google sign-in, first step: a single-use nonce the ID token must carry (the gateway checks the token), bound to
   * the app that asked: `binding` = sha256 hex of a random secret only that app holds, shown again at the last step.
   */
  #googleChallenge(binding) {
    if (typeof binding !== 'string' || !/^[0-9a-f]{64}$/.test(binding)) throw new LedgerError('bad_request', 'binding');
    const now = this.now();
    if (this.googleNonces.size >= C.MAX_PENDING_GOOGLE_NONCES) {
      for (const [k, v] of this.googleNonces) if (v.exp <= now) this.googleNonces.delete(k);
      if (this.googleNonces.size >= C.MAX_PENDING_GOOGLE_NONCES) this.googleNonces.delete(this.googleNonces.keys().next().value);
    }
    const nonce = A.randomId();
    const exp = now + C.GOOGLE_NONCE_TTL_MS;
    this.googleNonces.set(nonce, { exp, binding });
    return { nonce, expires_at: exp };
  }

  /**
   * { sub, nonce, k }: called by the gateway only after it verified the Google ID token (signature, issuer, audience,
   * time) and read these two claims from it; k is the app's secret behind the challenge's binding. A wrong k leaves
   * the nonce in place (the app that asked can still finish); the right one uses it up, so one token signs in once.
   */
  async #googleLogin({ sub, nonce, k } = {}, linkTo = null, admitNew = null, trial = false) {
    const n = typeof nonce === 'string' ? this.googleNonces.get(nonce) : undefined;
    if (!n || n.exp <= this.now() || typeof sub !== 'string' || !A.GOOGLE_SUB_RE.test(sub)) throw new LedgerError('unauthenticated');
    if (typeof k !== 'string' || !/^[0-9a-f]{64}$/.test(k) || !A.safeEqualHex(sha256hex(Buffer.from(k, 'hex')), n.binding)) throw new LedgerError('unauthenticated');
    this.#mayEnter({ type: 'google', id: A.googleIdHash(sub) }, linkTo, admitNew);
    this.googleNonces.delete(nonce);
    return this.#signIn({ type: 'google', id: A.googleIdHash(sub) }, linkTo, trial);
  }

  /**
   * U2: `group` is the client's address group from the gateway (opaque string, hashed, no address kept; none → one
   * shared group). Starts and wrong guesses are limited per (address, group): EMAIL_STARTS_PER_WINDOW and
   * EMAIL_FAILS_PER_WINDOW, so another network cannot use up the victim's budget. Wrong guesses also have an
   * address-wide ceiling (EMAIL_FAILS_PER_ADDRESS_WINDOW, R-U2: codes cannot be brute-forced from many groups). A start
   * replaces only its own group's code; codes of other groups are not dropped before they expire or a sign-in ends
   * them, except that at EMAIL_LIVE_CODES_PER_ADDRESS live codes a new group's start drops the oldest code of a group
   * that started twice or more this window (else it is refused).
   */
  #emailStart(email, group = null) {
    const e = A.normalizeEmail(email);
    if (!e) throw new LedgerError('bad_request', 'email');
    const gk = this.#groupKey(group);
    const challenge_id = A.emailHash(e);
    const b = this.#emailBudgetOf(challenge_id);
    const gb = this.#emailGroupBudgetOf(`${challenge_id}:${gk}`);
    if (b.fails >= C.EMAIL_FAILS_PER_ADDRESS_WINDOW || gb.fails >= C.EMAIL_FAILS_PER_WINDOW || gb.starts >= C.EMAIL_STARTS_PER_WINDOW) throw new LedgerError('rate_limited');
    const now = this.now();
    let codes = this.emailChallenges.get(challenge_id);
    if (codes) for (const [k, c] of codes) if (c.exp <= now) codes.delete(k);
    if (codes && !codes.has(gk) && codes.size >= C.EMAIL_LIVE_CODES_PER_ADDRESS) {
      // full: drop the oldest code of a group that has restarted this window (holding a slot takes restarts; a
      // victim who started once keeps the code), else refuse the new group
      let drop = null;
      for (const k of codes.keys()) {
        if ((this.emailGroupBudget.get(`${challenge_id}:${k}`)?.starts ?? 0) >= 2) {
          drop = k;
          break;
        }
      }
      if (drop === null) throw new LedgerError('rate_limited');
      codes.delete(drop);
    }
    gb.starts += 1;
    const code = A.emailCode();
    if (codes) this.emailChallenges.delete(challenge_id); // re-inserted below: eviction order = last start
    else codes = new Map();
    if (this.emailChallenges.size >= C.MAX_PENDING_EMAIL_CODES) this.emailChallenges.delete(this.emailChallenges.keys().next().value);
    this.emailChallenges.set(challenge_id, codes);
    codes.delete(gk); // this group's older code
    codes.set(gk, { code_hash: A.secretHash(code), exp: now + C.EMAIL_CODE_TTL_MS, attempts: 0 });
    return { challenge_id, code }; // the caller delivers the code by email; the ledger keeps only its hash
  }

  #groupKey(group) {
    if (group == null) return '';
    if (typeof group !== 'string' || group.length > 256) throw new LedgerError('bad_request', 'group');
    return sha256hex(`idyl-login-group-v0\n${group}`).slice(0, 32);
  }

  #emailGroupBudgetOf(k) {
    let b = this.emailGroupBudget.get(k);
    if (!b || this.now() - b.since >= C.EMAIL_WINDOW_MS) {
      this.emailGroupBudget.delete(k);
      if (this.emailGroupBudget.size >= C.MAX_PENDING_EMAIL_CODES) {
        let victim = null;
        for (const [key, v] of this.emailGroupBudget) {
          if (v.fails === 0 || this.now() - v.since >= C.EMAIL_WINDOW_MS) {
            victim = key;
            break;
          }
        }
        if (victim === null) throw new LedgerError('rate_limited'); // never drop a budget that holds failures
        this.emailGroupBudget.delete(victim);
      }
      b = { since: this.now(), starts: 0, fails: 0 };
      this.emailGroupBudget.set(k, b);
    }
    return b;
  }

  #emailBudgetOf(h) {
    let b = this.emailBudget.get(h);
    if (!b || this.now() - b.since >= C.EMAIL_WINDOW_MS) {
      if (this.emailBudget.size >= C.MAX_PENDING_EMAIL_CODES) {
        let victim = null;
        for (const [k, v] of this.emailBudget) {
          if (v.fails === 0 || this.now() - v.since >= C.EMAIL_WINDOW_MS) {
            victim = k;
            break;
          }
        }
        if (victim === null) throw new LedgerError('rate_limited'); // never drop a budget that holds failures
        this.emailBudget.delete(victim);
      }
      b = { since: this.now(), fails: 0 };
      this.emailBudget.set(h, b);
    }
    return b;
  }

  /** { email, code } (protocol v0) or { challenge_id, code } */
  async #emailFinish({ challenge_id, email, code } = {}, linkTo = null, group = null, admitNew = null, trial = false) {
    if (challenge_id === undefined && email !== undefined) {
      const e = A.normalizeEmail(email);
      challenge_id = e ? A.emailHash(e) : undefined;
    }
    const gk = this.#groupKey(group);
    const codes = typeof challenge_id === 'string' ? this.emailChallenges.get(challenge_id) : undefined;
    const now = this.now();
    if (codes) for (const [k, c] of codes) if (c.exp <= now) codes.delete(k);
    if (!codes || codes.size === 0) {
      if (codes) this.emailChallenges.delete(challenge_id);
      throw new LedgerError('unauthenticated');
    }
    const budget = this.#emailBudgetOf(challenge_id);
    const gb = this.#emailGroupBudgetOf(`${challenge_id}:${gk}`);
    if (budget.fails >= C.EMAIL_FAILS_PER_ADDRESS_WINDOW || gb.fails >= C.EMAIL_FAILS_PER_WINDOW) {
      const own = codes.get(gk);
      if (own) codes.delete(gk); // only the guessing group's own code ends: another group's code is never burned
      if (codes.size === 0) this.emailChallenges.delete(challenge_id);
      throw new LedgerError('rate_limited');
    }
    // A guess is checked against every live code of the address (a user may finish on another network), but it
    // spends an attempt only on the guessing group's own code; guesses at other groups' codes are bounded by the
    // group and address-wide fail budgets.
    const own = codes.get(gk);
    if (own) {
      own.attempts += 1;
      if (own.attempts > C.EMAIL_CODE_ATTEMPTS) {
        codes.delete(gk);
        if (codes.size === 0) this.emailChallenges.delete(challenge_id);
        throw new LedgerError('unauthenticated');
      }
    }
    const h = typeof code === 'string' ? A.secretHash(code) : null;
    let hit = false;
    for (const c of codes.values()) if (h !== null && A.safeEqualHex(h, c.code_hash)) hit = true;
    if (!hit) {
      budget.fails += 1; // per address, not per code: a new start does not reset it
      gb.fails += 1;
      throw new LedgerError('unauthenticated');
    }
    try {
      this.#mayEnter({ type: 'email', id: challenge_id }, linkTo, admitNew);
    } catch (e) {
      if (own) own.attempts -= 1; // the right code, refused for now: it stays good for its ten minutes
      throw e;
    }
    this.emailChallenges.delete(challenge_id); // signed in: every live code of the address ends
    return this.#signIn({ type: 'email', id: challenge_id }, linkTo, trial);
  }

  /**
   * Whether this proven sign-in may go on: one that finds its account always, one that would make an account when the gateway
   * admits it. Asked before the nonce or code is used up, so the person can try again with the same one.
   */
  #mayEnter(method, linkTo, admitNew) {
    if (linkTo === null && admitNew && !this.byMethod.has(`${method.type}:${method.id}`)) admitNew();
  }

  /** R-U1: any login method signs in; an unknown method makes a new account, or is linked to linkTo. */
  async #signIn(method, linkTo, trial) {
    if (linkTo !== null) id32(linkTo, 'account_id');
    if (this.fenced || this.halted || !this.serving) throw new LedgerError(this.fenced ? 'fenced' : 'no_service');
    const key = `${method.type}:${method.id}`;
    const token = A.newSecret(A.SESSION_PREFIX);
    const { result, seq } = this.#mutate((s) => {
      let account_id = this.byMethod.get(key) ?? null;
      let created = false;
      // all checks first: a throw must leave the state unchanged
      if (linkTo !== null) {
        if (!s.accounts[linkTo]) throw new LedgerError('unknown_account');
        if (account_id && account_id !== linkTo) throw new LedgerError('method_in_use');
      }
      const target = linkTo ?? account_id;
      if (target && s.accounts[target].status !== 'active') throw new LedgerError('suspended');
      if (linkTo !== null) {
        if (!account_id) s.accounts[linkTo].login_methods.push(method);
        account_id = linkTo;
      } else if (!account_id) {
        account_id = A.randomId();
        s.accounts[account_id] = A.emptyAccount(account_id, this.now());
        if (typeof trial === 'function' ? trial() === true : trial === true) s.accounts[account_id].trial = { used: 0, spent: 0 }; // asked only when the account is made
        s.accounts[account_id].login_methods.push(method);
        created = true;
      }
      const expires_at = this.now() + C.SESSION_TTL_MS;
      s.sessions[A.secretHash(token)] = { account_id, expires_at };
      this.byMethod.set(key, account_id);
      return { account_id, created, expires_at };
    });
    await this.#anchored(seq);
    // protocol v0 session result: { session, expires_at, account_id }
    return { account_id: result.account_id, created: result.created, session_token: token, session: token, expires_at: result.expires_at }; // not read back: endSessions may have ended it in the same commit
  }

  /** R-U3. limit: the most the key may spend in a calendar month (UTC), micro-USD, or null for none. */
  async #apiKeyCreate(account_id, label = '', limit = null) {
    id32(account_id, 'account_id');
    if (limit !== null && !isAmount(limit)) throw new LedgerError('bad_request', 'limit');
    this.#admitting(); // never a key that waits on an anchor that is away
    const key = A.newSecret(A.API_KEY_PREFIX);
    const id = A.randomId();
    const sha = A.secretHash(key);
    const { seq } = this.#mutate((s) => {
      const a = s.accounts[account_id];
      if (!a) throw new LedgerError('unknown_account');
      if (a.status !== 'active') throw new LedgerError('suspended');
      if (a.api_keys.filter((k) => !k.revoked).length >= C.API_KEYS_ACTIVE_MAX) throw new LedgerError('key_limit');
      while (a.api_keys.length >= C.API_KEYS_TOTAL_MAX) {
        // the revoked key unused longest makes room (its charges stay, the history then shows its id for its name), but
        // none whose request is still open or being recovered: a charge or refund may yet come to it
        const busy = new Set([...Object.values(s.reservations), ...Object.keys(s.recoveries).map((id) => s.records[id])].map((r) => r?.api_key_id));
        const old = a.api_keys.filter((k) => k.revoked && !busy.has(k.id)).sort((x, y) => (x.last_used_at ?? x.created_at) - (y.last_used_at ?? y.created_at))[0];
        if (!old) throw new LedgerError('key_limit');
        a.api_keys.splice(a.api_keys.indexOf(old), 1);
        this.byKey.delete(old.sha256);
      }
      a.api_keys.push({ id, sha256: sha, label: String(label).slice(0, 64), created_at: this.now(), revoked: false, ...(limit !== null ? { limit } : {}) });
      this.byKey.set(sha, { account_id, key_id: id });
    });
    await this.#anchored(seq);
    const k = this.committed.accounts[account_id].api_keys.find((x) => x.id === id);
    return { id, key, label: k.label, created_at: k.created_at, limit }; // R-U3: shown once; only the hash is stored
  }

  /** The account's keys, revoked ones too, never the key or its hash. */
  #apiKeyList(account_id) {
    if (typeof account_id !== 'string' || !HEX32.test(account_id)) return [];
    const t = this.now();
    return (this.committed.accounts[account_id]?.api_keys ?? []).map((k) => keyView(this.committed, k, t));
  }

  /** Rename an active key or change its monthly limit (null = none). A limit below what is spent stops the key until next month. */
  async #apiKeyUpdate(account_id, key_id, { label, limit } = {}) {
    id32(account_id, 'account_id');
    id32(key_id, 'key_id');
    if (limit != null && !isAmount(limit)) throw new LedgerError('bad_request', 'limit');
    this.#admitting();
    const { seq } = this.#mutate((s) => {
      const k = apiKeyOf(s, account_id, key_id);
      if (!k || k.revoked) throw new LedgerError('unknown_key');
      if (label !== undefined) k.label = String(label).slice(0, 64);
      if (limit === null) delete k.limit;
      else if (limit !== undefined) k.limit = limit;
    });
    await this.#anchored(seq);
    return keyView(this.committed, apiKeyOf(this.committed, account_id, key_id), this.now());
  }

  async #apiKeyRevoke(account_id, key_id) {
    id32(account_id, 'account_id');
    id32(key_id, 'key_id');
    const { seq } = this.#mutate((s) => {
      const k = apiKeyOf(s, account_id, key_id);
      if (!k) throw new LedgerError('unknown_key');
      k.revoked = true;
    });
    await this.#anchored(seq);
    return { id: key_id, revoked: true };
  }

  /**
   * For the operator: revoke one key of an account, or with key_id null all of them. After a rollback a key that was
   * revoked later than the copy works again, and its owner may not know. → { revoked: [ids it ended], active: keys left }.
   */
  async revokeKeys({ account_id, key_id = null } = {}) {
    id32(account_id, 'account_id');
    if (key_id !== null) id32(key_id, 'key_id');
    const revoked = [];
    const { seq } = this.#mutate((s) => {
      if (!s.accounts[account_id]) throw new LedgerError('unknown_account');
      if (key_id !== null && !apiKeyOf(s, account_id, key_id)) throw new LedgerError('unknown_key');
      for (const k of s.accounts[account_id].api_keys) {
        if (k.revoked || (key_id !== null && k.id !== key_id)) continue;
        k.revoked = true;
        revoked.push(k.id);
      }
    });
    await this.#anchored(seq);
    return { revoked, active: this.committed.accounts[account_id].api_keys.filter((k) => !k.revoked).length };
  }

  // ---------------------------------------------------------------- the account's own view (read only, committed state)

  /**
   * The account's finished requests, newest first: { entries, next }. `before` { finished_at, request_id }: only rows
   * strictly before it. Records still in the state, then the archive's day files, newest day first. One call stops
   * reading at the end of the day that takes it past USAGE_SCAN_MAX_BYTES; `next` then continues with the day before,
   * also when the page is short or empty. A request reserved and then refused before it was forwarded is a record and
   * listed (outcome refused, charge 0); one refused before its reservation (no funds, cap, rate) is not. No provider or
   * route in the rows.
   *
   * The files hold every account's records, so calls run one at a time, at most one per account (a second is
   * rate_limited), and the waiting account that read least in the last minute goes first: polling moves an account
   * back, never others. What remains: a call waits for the one running and for one call of each waiting account that
   * read no more than its own (at most USAGE_WAITING_MAX - 1, each up to USAGE_SCAN_MAX_BYTES or one day file, if
   * larger); only that many fresh accounts at once can make it rate_limited. Draining takes and finishes none.
   */
  async usage(account_id, { limit = 50, before = null, maxBytes = C.USAGE_SCAN_MAX_BYTES } = {}) {
    id32(account_id, 'account_id');
    if (!Number.isSafeInteger(limit) || limit < 1) throw new LedgerError('bad_request', 'limit');
    if (before !== null) {
      id32(before?.request_id, 'before');
      if (!Number.isSafeInteger(before.finished_at) || before.finished_at < 0) throw new LedgerError('bad_request', 'before');
    }
    if (!this.serving) throw new LedgerError('no_service');
    if (this.usageStopped) throw new LedgerError('draining');
    if (this.usageBusy.has(account_id)) throw new LedgerError('rate_limited');
    if (this.usageJobs.length >= C.USAGE_WAITING_MAX) {
      // full: the account that read most gives way, the newcomer if none read more
      const most = this.usageJobs.reduce((m, j) => (this.#usageBytes(j.account_id) >= this.#usageBytes(m.account_id) ? j : m));
      if (this.#usageBytes(most.account_id) <= this.#usageBytes(account_id)) throw new LedgerError('rate_limited');
      this.usageJobs.splice(this.usageJobs.indexOf(most), 1);
      most.reject(new LedgerError('rate_limited'));
    }
    this.usageBusy.add(account_id);
    try {
      return await new Promise((resolve, reject) => {
        this.usageJobs.push({ account_id, run: () => this.#usage(account_id, limit, before, maxBytes), resolve, reject });
        this.#usageNext();
      });
    } finally {
      this.usageBusy.delete(account_id);
    }
  }

  /** The gateway drains: history reads are refused from now on, the waiting ones too, and the running one stops. */
  stopUsage() {
    this.usageStopped = true;
    for (const j of this.usageJobs.splice(0)) j.reject(new LedgerError('draining'));
  }

  #usageNext() {
    if (this.usageRunning || !this.usageJobs.length) return;
    const job = this.usageJobs.reduce((m, j) => (this.#usageBytes(j.account_id) < this.#usageBytes(m.account_id) ? j : m));
    this.usageJobs.splice(this.usageJobs.indexOf(job), 1);
    this.usageRunning = true;
    this.#usageCount(job.account_id, 1); // a call that reads no file counts too
    job.run().then(job.resolve, job.reject).finally(() => {
      this.usageRunning = false;
      this.#usageNext();
    });
  }

  #usageBytes(account_id) {
    const u = this.usageRead.get(account_id);
    return u && Math.abs(this.now() - u.at) < C.USAGE_WINDOW_MS ? u.bytes : 0;
  }

  #usageCount(account_id, bytes) {
    const t = this.now();
    for (const [id, u] of this.usageRead) {
      if (Math.abs(t - u.at) < C.USAGE_WINDOW_MS) break;
      this.usageRead.delete(id);
    }
    const u = this.usageRead.get(account_id);
    if (u) u.bytes += bytes;
    else this.usageRead.set(account_id, { at: t, bytes });
  }

  async #usage(account_id, limit, before, maxBytes) {
    const newestFirst = (a, b) => b.finished_at - a.finished_at || (a.request_id < b.request_id ? 1 : a.request_id > b.request_id ? -1 : 0);
    const rows = new Map(); // by request_id: a record can be in both places after a crash (archive.js)
    const add = (r) => {
      if (r.account_id === account_id && (before === null || newestFirst(before, r) < 0) && !rows.has(r.request_id)) rows.set(r.request_id, r);
    };
    // the state first: a record archived meanwhile is durable in its day file before it leaves the state
    for (const id in this.committed.records) add(this.committed.records[id]);
    let floor = null; // everything at or after it has been read; null = everything
    let read = 0;
    const first = '0'.repeat(32);
    const going = () => { if (this.usageStopped) throw new LedgerError('draining'); };
    // days holding rows before the cursor (a cursor at a day's very start leaves that day out)
    const inReach = (d) => before === null || Date.parse(d) < before.finished_at || (Date.parse(d) === before.finished_at && before.request_id > first);
    const days = (this.archive?.days() ?? []).filter(inReach).reverse();
    for (const [i, day] of days.entries()) {
      going();
      const size = this.archive.daySize(day);
      this.#usageCount(account_id, size);
      read += size;
      for (const r of await this.archive.ofAccount(day, account_id, going)) add(r);
      const start = Date.parse(day);
      let have = 0;
      for (const r of rows.values()) if (r.finished_at >= start) have++;
      if (i + 1 < days.length && (have > limit || read >= maxBytes)) {
        floor = start;
        break;
      }
    }
    const sorted = [...rows.values()].filter((r) => floor === null || r.finished_at >= floor).sort(newestFirst);
    const page = sorted.slice(0, limit);
    const last = page.at(-1);
    const next = sorted.length > limit ? { finished_at: last.finished_at, request_id: last.request_id } : floor !== null ? { finished_at: floor, request_id: first } : null;
    return {
      entries: page.map((r) => ({
        request_id: r.request_id, offering_id: r.offering_id ?? null, started_at: r.started_at, finished_at: r.finished_at,
        tokens_in: r.tokens_in, tokens_out: r.tokens_out, tokens_cached: r.tokens_cached ?? 0, ...(r.studio_jobs ? { studio_jobs: 1 } : {}), ...(r.images > 0 ? { images: r.images } : {}), ...(r.dictations > 0 ? { dictations: r.dictations } : {}), ...(r.captchas > 0 ? { captchas: r.captchas } : {}), ...(r.searches > 0 ? { searches: r.searches } : {}), ...(r.reason === 'no_picture' ? { no_picture: true } : {}), amount: r.amount, outcome: r.outcome, api_key_id: r.api_key_id ?? null,
        refund_pending: r.refund_rule === 'pending',
      })),
      next,
    };
  }

  /**
   * What the account was charged in all, and in the last USAGE_DAYS days (UTC, today included), exact:
   *   { charged, requests, recent: { days, since, requests, charged } }, or null for an unknown account.
   * A request counts once it took something from the balance: refused, failed or refunded in full, it does not.
   * `charged` comes from the money itself (chargedOf). requests and recent are the kept counters, and null whenever
   * they are not proven by it: still being counted after the first start, or part of the old records is gone.
   */
  usageTotals(account_id) {
    id32(account_id, 'account_id');
    const s = this.committed;
    if (!s.accounts[account_id]) return null;
    const charged = chargedOf(s, account_id, this.eventsOf.get(account_id), heldOf(s, account_id).get(account_id));
    const totals = s.usage_totals;
    if (!wellFormed(totals) || !totals.done || totals.n !== this.n) return { charged, requests: null, recent: null };
    const a = totals.accounts[account_id] ?? NO_CHARGES;
    if (a.charged !== charged) {
      if (!this.totalsDoubt) this.#emit({ type: 'usage_totals_mismatch' });
      this.totalsDoubt = true;
      return { charged, requests: null, recent: null };
    }
    const recent = recentOf(a, this.now());
    return { charged, requests: a.gap_until === undefined ? a.requests : null, recent };
  }

  /**
   * Boot: the kept totals are right if this code wrote the version that was opened, which it says in the version itself
   * (`n`). Another one, of a release that knows no totals or knew them and was replaced for a while, is counted again:
   * the records in the state here, the archive in #fillTotals.
   */
  #openTotals(n) {
    const kept = this.working.usage_totals;
    if (wellFormed(kept) && kept.done && (kept.n === n || n === 0)) return;
    this.working.usage_totals = { n: 0, done: false, accounts: Object.create(null) };
    for (const r of Object.values(this.working.records)) countCharge(this.working.usage_totals, r, 0);
    this.totalsSeen = new Set(Object.keys(this.working.records)); // ids counted from the state, these and every one that ends until the archive is counted
  }

  /** rec's charge was `was` (0: it is new); in the mutation that changed the balance. */
  #count(s, rec, was) {
    this.totalsSeen?.add(rec.request_id);
    countCharge(s.usage_totals, rec, was);
  }

  /**
   * Adds what the archive holds, then lets the totals be shown. Starts, charges and the archive go on meanwhile: what was
   * counted from the state (totalsSeen) is not counted again when it is found in the archive. Reading yields between lines,
   * the counting every TOTALS_STEP_MS. Files that cannot be read are tried again after each of `totalsRetryMs`, with an alert
   * each time; those that still cannot be read are left out, and proveTotals finds the accounts they are missing from.
   */
  async #fillTotals() {
    if (this.working.usage_totals.done) return;
    const stopped = () => this.halted || this.fenced || this.closed || this.handing || !this.serving; // the next start counts again
    const old = { accounts: Object.create(null) };
    try {
      let left = null; // days not read yet; null: not even listed
      for (let i = 0; ; i++) {
        let failed = null;
        try {
          left ??= this.archive?.days() ?? [];
        } catch (e) {
          failed = e;
        }
        const again = [];
        while (left?.length) {
          const day = left.shift();
          try {
            let n = 0;
            for (const [id, r] of await this.#archivedDay(day)) {
              if (!this.totalsSeen.has(id)) countCharge(old, r, 0);
              if (++n % 5000 === 0) await new Promise((next) => { setImmediate(next); });
            }
          } catch (e) {
            failed = e;
            again.push(day);
            if (e?.late) break; // the disk hangs: the other days wait for the next time too
          }
          if (stopped()) return;
        }
        if (left) left = [...left, ...again]; // the ones that failed last
        if (!failed) break;
        this.#emit({ type: 'usage_totals_failed', error: failed.message });
        if (i >= this.totalsRetryMs.length) break;
        await new Promise((next) => { setTimeout(next, this.totalsRetryMs[i]).unref?.(); });
        if (stopped()) return;
      }
      const ids = Object.keys(this.working.accounts); // a newer one is counted whole already
      for (let i = 0, seq; ;) {
        if (stopped()) return;
        ({ seq } = this.#mutate((s) => {
          const held = heldOf(s);
          for (const end = performance.now() + C.TOTALS_STEP_MS; i < ids.length && performance.now() < end; i++) {
            const id = ids[i];
            addTotals(s.usage_totals, id, old.accounts[id]);
            proveTotals(s.usage_totals, id, chargedOf(s, id, this.eventsOf.get(id), held.get(id)), this.now());
          }
          s.usage_totals.done = i >= ids.length;
        }));
        if (i < ids.length) await new Promise((next) => { setImmediate(next); });
        else {
          this.totalsSeen = null;
          await this.#anchored(seq).catch(() => {}); // fenced or halted meanwhile: said elsewhere
          return;
        }
      }
    } catch (e) {
      this.#emit({ type: 'usage_totals_failed', error: e?.message });
    }
  }

  /** One archived day, id → { account_id, amount, finished_at }; a read that takes longer than totalsDayMs has failed. */
  async #archivedDay(day) {
    let timer;
    let late = false;
    try {
      return await Promise.race([
        this.archive.charges(day, () => { if (late) throw new Error('given up'); }),
        new Promise((_, no) => { timer = setTimeout(() => { late = true; no(Object.assign(new Error('archive: a day took too long to read'), { late })); }, this.totalsDayMs); timer.unref?.(); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The account's payment events in state `s`: [event_id, event]. By the index, so nobody's reads go through everybody's payments. */
  #eventsOf(s, account_id) {
    return (this.eventsOf.get(account_id) ?? []).filter((id) => s.payment_events[id]).map((id) => [id, s.payment_events[id]]);
  }
  #indexEvent(event_id, account_id) {
    const own = this.eventsOf.get(account_id);
    if (own) own.push(event_id);
    else this.eventsOf.set(account_id, [event_id]);
  }

  /** R-B8: balance added to the account, newest first, and what of it was taken back. The event id stays inside (it is the team's or processor's). */
  credits(account_id, { limit = 100 } = {}) {
    id32(account_id, 'account_id');
    const all = this.#eventsOf(this.committed, account_id).map(([, e]) => e).sort((a, b) => b.applied_at - a.applied_at);
    return { credits: all.slice(0, limit).map((e) => ({ amount: e.amount, at: e.applied_at, ...(e.taken_back ? { taken_back: e.taken_back.reduce((n, x) => n + x.amount, 0) } : {}), ...(e.bonus ? { bonus: true } : {}) })), more: all.length > limit };
  }

  /**
   * For the operator: what was added to the account, newest first, each with its event id and whether it was paid for, and
   * the Terms it accepted. `kind`: by the start of the id, `cps:` (crypto) and `paid:` are paid, `paid:back-` is what an order cost less later (ST15e), `gift:` is a gift, `bonus:` came with a crypto top-up; an
   * older id without one is `unmarked`. Null for an unknown account.
   */
  accountCredits(account_id, { limit = 500 } = {}) {
    id32(account_id, 'account_id');
    const acct = this.committed.accounts[account_id];
    if (!acct) return null;
    const all = this.#eventsOf(this.committed, account_id).sort(([, a], [, b]) => b.applied_at - a.applied_at);
    const kind = (id) => (id.startsWith(BACK) ? 'back' : /^(cps|paid):/.test(id) ? 'paid' : id.startsWith('gift:') ? 'gift' : id.startsWith(B.BONUS) ? 'bonus' : 'unmarked');
    return {
      account_id, status: acct.status, balance_usd_micro: acct.balance_usd_micro, terms: (acct.terms ?? []).map((x) => ({ ...x })), open_consent: (acct.open_consent ?? []).map((x) => ({ ...x })),
      credits: all.slice(0, limit).map(([event_id, e]) => ({ event_id, kind: kind(event_id), amount: e.amount, at: e.applied_at, taken_back: (e.taken_back ?? []).reduce((n, x) => n + x.amount, 0) })), more: all.length > limit,
    };
  }

  /** Whether this event id was applied before (or is being applied now). */
  knowsEvent(event_id) {
    return typeof event_id === 'string' && Object.hasOwn(this.working.payment_events, event_id);
  }

  /**
   * R-B8: the applied payment events whose id starts with `prefix`, for the gateway's own check before and after a
   * grant (crypto top-ups). From the working state, so an event still being anchored is seen; `anchored` says whether
   * its credit is durable yet, `taken_back` what takeBack took of it in all, `takes` each step, `own_token` whether it was paid in IDYL's own token, `bonus` what is left of what came on top. Read only.
   */
  paymentEvents(prefix, account_id = null) {
    if (typeof prefix !== 'string' || !prefix) throw new LedgerError('bad_request', 'prefix');
    if (account_id !== null) id32(account_id, 'account_id');
    const out = [];
    for (const [event_id, e] of account_id === null ? Object.entries(this.working.payment_events) : this.#eventsOf(this.working, account_id)) {
      if (!event_id.startsWith(prefix)) continue;
      out.push({ event_id, account_id: e.account_id, amount: e.amount, applied_at: e.applied_at, anchored: Object.hasOwn(this.committed.payment_events, event_id), before_final: e.before_final === true, asked_back: !!e.asked_back, taken_back: (e.taken_back ?? []).reduce((n, x) => n + x.amount, 0), takes: (e.taken_back ?? []).map((x) => ({ ...x })), own_token: e.own_token === true, bonus: B.netOf(this.working.payment_events[B.BONUS + event_id]) });
    }
    return out;
  }

  /** The account's valid sign-ins, newest first. `current`: the one whose token is given. Nothing else is known of one. */
  sessions(account_id, token = null, { limit = 100 } = {}) {
    id32(account_id, 'account_id');
    const own = token === null ? null : A.secretHash(token);
    const t = this.now();
    const all = Object.entries(this.committed.sessions).filter(([, s]) => s.account_id === account_id && s.expires_at > t)
      .map(([h, s]) => ({ signed_in_at: Math.max(0, s.expires_at - C.SESSION_TTL_MS), expires_at: s.expires_at, current: h === own }))
      .sort((a, b) => Number(b.current) - Number(a.current) || b.expires_at - a.expires_at);
    return { sessions: all.slice(0, limit), more: all.length > limit };
  }

  /**
   * Sign out: the session with this token ends, no other. Counts at once and resolves once anchored, like endSessions.
   * Repeatable: a session already over (or never there) changes nothing; one still being ended waits for the same anchor.
   */
  async endSession(token) {
    if (!this.serving) throw new LedgerError('no_service');
    if (typeof token !== 'string' || !token.startsWith(A.SESSION_PREFIX)) return { ended: true };
    const h = A.secretHash(token);
    if (this.working.sessions[h]) {
      const { seq } = this.#mutate((s) => { delete s.sessions[h]; });
      await this.#anchored(seq);
    } else if (this.committed.sessions[h]) await this.#anchored(this.seq);
    return { ended: true };
  }

  /**
   * Sign out everywhere: every session of the account ends, the asking one too. Counts at once (authenticate reads the
   * working state too) and resolves once anchored, so a restart cannot bring one back. A sign-in made after it is new.
   */
  async endSessions(account_id) {
    id32(account_id, 'account_id');
    const { result, seq } = this.#mutate((s) => {
      const own = Object.keys(s.sessions).filter((h) => s.sessions[h].account_id === account_id);
      for (const h of own) delete s.sessions[h];
      return own.length;
    });
    await this.#anchored(seq);
    return { ended: result };
  }

  // ---------------------------------------------------------------- shutdown

  async close() {
    this.serving = false;
    if (!this.halted && !this.fenced && this.seq !== this.committedSeq) {
      let timer;
      await Promise.race([this.#anchored(this.seq).catch(() => {}), new Promise((r) => (timer = setTimeout(r, C.CLOSE_WAIT_MS)))]);
      clearTimeout(timer);
    }
    this.closed = true; // no further mutation or checkpoint is scheduled
    for (const w of this.waiters) w.reject(new LedgerError('closed')); // not anchored: R-B4 recovers it at boot
    this.waiters = [];
    for (const r of this.handing?.reports.values() ?? []) r.reject(new LedgerError('closed')); // no report: the other machine settles it when the time is over
    this.#stopTimers();
    if (!this.halted) this.journalFile?.close();
  }

  /** Tests: stop as if the process died now (no further disk or anchor writes). */
  crash() {
    this.#halt();
  }

  /** Tests: run the checkpoint loop now and wait for it. */
  async flushNow() {
    clearTimeout(this.timer);
    this.timer = null;
    await this.#checkpoint();
  }
}

/** The kernel's boot id (Linux): one value per VM boot, shared by every process of it. null where unavailable. */
export function readVmBootId(file = '/proc/sys/kernel/random/boot_id') {
  try {
    const v = fs.readFileSync(file, 'utf8').trim();
    return /^[0-9a-f-]{8,64}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

export async function openLedger(opts) {
  const l = new Ledger(opts);
  await l.boot();
  return l;
}

export { inputBound };
