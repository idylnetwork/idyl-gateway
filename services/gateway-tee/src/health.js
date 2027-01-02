// Operator health (section 10 alerts), served by the admin op `health` (token, hybrid TLS) because the metrics
// port is inside the CVM only. Content-free (G5): states, counts, versions and times; no ids, amounts or addresses.
import { X509Certificate, createHash } from 'node:crypto';

/**
 * healthOf({ gateway, ledger, providers, releaseList, certPem, now }) → {
 *   started_at, state: serving | draining (also behind a closed door) | fenced, inflight, answers (chats, pictures and dictations among
 *   them), anchor: up | down, ledger_fenced,
 *   routes: [{ id, status, entries, last_failure? { term, reason, at }, last_refusal? { reason, at }, failing_since? (no check passed since) }], accepted_list: { version, expires_at } | null,
 *   release_list: { version, expires_at } | null, tls: { ca_issued, expires_at, also? } | null, alerts: { name: count } }
 */
// provider-tee's content-free last failed check per route ({ term, reason, at }). Re-checked here (defence in
// depth): enum-like strings only, no hex run that could be a key, machine id or address; anything else → 'other'.
const ENUM_RE = /^[A-Za-z0-9_:.,-]{1,160}$/;
const HEXISH_RE = /[0-9a-fA-F]{8}|[0-9a-fA-F]+[.:-][0-9a-fA-F]+[.:-][0-9a-fA-F]+/;
const enumOr = (v) => (typeof v === 'string' && ENUM_RE.test(v) && !HEXISH_RE.test(v) ? v : 'other');
/** provider-tee's last verify() refusal per route ({ reason, at }), same rules. */
function lastRefusalOf(f) {
  if (!f || typeof f !== 'object' || !Number.isSafeInteger(f.at)) return null;
  return { reason: enumOr(f.reason), at: f.at };
}
/** provider-tee's last time a route was marked down ({ cause, at }), same rules. */
function lastDownOf(f) {
  if (!f || typeof f !== 'object' || !Number.isSafeInteger(f.at)) return null;
  return { cause: enumOr(f.cause), at: f.at };
}
function lastFailureOf(f) {
  if (!f || typeof f !== 'object' || !Number.isSafeInteger(f.at)) return null;
  return { term: enumOr(f.term), reason: enumOr(f.reason), at: f.at };
}

/** What NEAR's build rule covers (R-P3). A measurement as health and the log name it: a workload is long, there its hash stands for it. */
export const NEAR_RULE_KINDS = Object.freeze(['near-gateway-compose', 'near-model-compose', 'near-model-workload']);
export const shortMeasurement = (kind, value) => (kind === 'near-model-workload' ? createHash('sha256').update(String(value)).digest('hex') : value);
/** The fields of the alert measurement_admitted_by_rule, as the log takes them (observe.js RULE_FIELDS). */
export const admittedFields = (f) => ({ ...f, measurement: shortMeasurement(f?.kind, f?.measurement) });
/** A route id: out of the measured config. */
const routeName = (v) => (typeof v === 'string' && /^[a-z]{1,16}:[A-Za-z0-9._/:-]{1,200}$/.test(v) ? v : 'other');

/** provider-tee's measurements admitted by a release rule (R-P3): public release names and digests, strict shapes only. */
const RULE_KINDS = ['tinfoil-config-digest', 'tinfoil-code-digest', 'phala-gateway-compose', ...NEAR_RULE_KINDS];
export function ruleAdmissionsOf(list) {
  const name = (v, re) => (typeof v === 'string' && v.length <= 128 && re.test(v) ? v : 'other'); // never dropped: the digest still says which
  return (Array.isArray(list) ? list : [])
    .map((x) => (x?.kind === 'near-model-workload' ? admittedFields(x) : x))
    .filter((x) => RULE_KINDS.includes(x?.kind) && /^[0-9a-f]{64}$/.test(x.measurement) && Number.isSafeInteger(x.at))
    // project and version null: NEAR changed a set-up without a new build, there is no commit to name
    .map((x) => ({ route: routeName(x.route), kind: x.kind, project: x.project === null ? null : name(x.project, /^(?:tinfoil-inference|tinfoilsh|nearai|Dstack-TEE)\/[A-Za-z0-9][A-Za-z0-9._-]*$/), version: x.version === null ? null : name(x.version, /^(?:gateway-stable-[0-9-]+|v?\d[A-Za-z0-9.+_-]*|[0-9a-f]{40})$/), measurement: x.measurement, at: x.at }));
}
/** R-P3 build rule: { on, in_list, waiting: [{ route, kind, value, reason, about, since, at }] }. `about` is a name out of NEAR's public files. */
export function nearRuleOf(r) {
  const at = (v) => (Number.isSafeInteger(v) ? v : null);
  return {
    on: r?.on === true, in_list: r?.in_list === true,
    waiting: (Array.isArray(r?.waiting) ? r.waiting : []).slice(0, 32).map((x) => ({
      route: routeName(x?.route), kind: x?.kind === null ? null : enumOr(x?.kind), value: /^[0-9a-f]{64}$/.test(x?.value) ? x.value : null,
      reason: enumOr(x?.reason), about: typeof x?.about === 'string' && /^[A-Za-z0-9_.@/:?=-]{1,200}$/.test(x.about) ? x.about : null, since: at(x?.since), at: at(x?.at),
    })),
  };
}

/** Pictures (pictures.js): { on, available, reason?, cause?, out_since, last_failure? }, or { off: why } when a boot left them off. Same rules. */
function picturesHealth({ pictures: p, ...rest }, off) {
  if (off) return { ...rest, pictures: { off: enumOr(off) } };
  if (!p) return rest;
  const lf = lastFailureOf(p.last_failure);
  return { ...rest, pictures: { on: p.on === true, available: p.available === true, ...(p.reason ? { reason: enumOr(p.reason) } : {}), ...(p.cause ? { cause: enumOr(p.cause) } : {}), out_since: Number.isSafeInteger(p.out_since) ? p.out_since : null, ...(lf ? { last_failure: lf } : {}) } };
}

/** Dictation (dictation.js): { on, available, out_since, reserve_since, in_flight, switched, routes: [{ id, up, cause?, paused, done, last_failure? }] }, or { off: why }. Same rules. */
/** Captcha (captcha.js): { on, available, host, key_set, in_flight, solved, failed, twice: [kinds ordered twice], out_since }, or { off: why } when off since boot. Same rules. */
function captchaHealth({ captcha: c, ...rest }, off) {
  if (off) return { ...rest, captcha: { off: enumOr(off) } };
  if (!c) return rest;
  const at = (v) => (Number.isSafeInteger(v) ? v : null);
  return { ...rest, captcha: { on: c.on === true, available: c.available === true, host: enumOr(c.host), key_set: c.key_set === true, in_flight: at(c.in_flight) ?? 0, solved: at(c.solved) ?? 0, failed: at(c.failed) ?? 0, twice: (c.twice ?? []).map((k) => enumOr(k)), out_since: at(c.out_since) } };
}

/** The open way to draw (pictures-open.js): { on, free, without, key_set, in_flight, out_since, ways: [{ offering, studio?, available, made, declined, failed, lost, uncounted, odd }], beyond }, or { off: why }. Same rules. */
function picturesOpenHealth(p, off) {
  if (off) return { pictures_open: { off: enumOr(off) } };
  if (!p) return {};
  const at = (v) => (Number.isSafeInteger(v) ? v : null);
  const counts = (w) => Object.fromEntries(['made', 'declined', 'empty', 'failed', 'lost', 'uncounted', 'odd'].map((k) => [k, at(w[k]) ?? 0]));
  return { pictures_open: { on: p.on === true, free: p.free === true, without: p.without.map((x) => enumOr(x)), key_set: p.key_set === true, key_refused: p.key_refused === true, balance_low: p.balance_low === true, in_flight: at(p.in_flight) ?? 0, out_since: at(p.out_since), ways: p.ways.map((w) => ({ offering: enumOr(w.offering), ...(w.studio === true ? { studio: true } : {}), available: w.available === true, ...counts(w) })), beyond: { times: at(p.beyond.times) ?? 0, usd_micro: at(p.beyond.usd_micro) ?? 0 } } };
}

/** Videos (studio.js): { on: false | 'everybody' | how many accounts, without, paused_since, key_set, under_way, in_doubt, followed, silent_since, files_kept and the counts since the start }, or { off: why }. Same rules. */
function studioHealth(s, off) {
  if (!s) return off ? { studio: { off: enumOr(off) } } : {};
  const at = (v) => (Number.isSafeInteger(v) ? v : null);
  const counts = Object.fromEntries(['under_way', 'in_doubt', 'followed', 'files_kept', 'ordered', 'ready', 'billed', 'free', 'doubt'].map((k) => [k, at(s[k]) ?? 0]));
  return { studio: { ...(off ? { off: enumOr(off) } : {}), on: s.on === 'everybody' ? s.on : at(s.on) ?? false, without: s.without.map((x) => enumOr(x)), paused_since: at(s.paused_since), key_set: s.key_set === true, silent_since: at(s.silent_since), ...counts } };
}

function dictationHealth({ dictation: d, ...rest }, off) {
  if (off) return { ...rest, dictation: { off: enumOr(off) } };
  if (!d) return rest;
  const at = (v) => (Number.isSafeInteger(v) ? v : null);
  const routes = d.routes.map((r) => {
    const lf = lastFailureOf(r.last_failure);
    return { id: r.id, up: r.up === true, ...(r.cause ? { cause: enumOr(r.cause) } : {}), paused: r.paused === true, done: at(r.done) ?? 0, ...(lf ? { last_failure: lf } : {}) };
  });
  return { ...rest, dictation: { on: d.on === true, available: d.available === true, out_since: at(d.out_since), reserve_since: at(d.reserve_since), in_flight: at(d.in_flight) ?? 0, switched: at(d.switched) ?? 0, routes } };
}

export function healthOf({ gateway, ledger, providers, releaseList, certPem, extraCerts = null, topup = null, picturesOff = null, dictationOff = null, alsoByRule = [], nearRule = null, phalaRule = null, captchaOff = null, picturesOpenOff = null, studioOff = null, reader = null, startedAt = null, now = Date.now }) {
  const d = providers?.describe?.() ?? null;
  const admitted = [...(d?.admitted_by_rule ?? []), ...alsoByRule.flatMap((x) => x?.describe?.()?.admitted_by_rule ?? [])]; // alsoByRule: the provider-tee of pictures and of dictation
  let tls = null;
  try {
    const x = new X509Certificate(String(certPem).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)[0]);
    tls = { ca_issued: x.issuer !== x.subject, expires_at: x.validToDate.getTime() };
    if (extraCerts?.length) tls.also = extraCerts; // extra-names.js health(): the names of tls.also
  } catch {}
  const snap = gateway.counters.snapshot();
  const labelled = (name) => Object.fromEntries(Object.entries(snap).filter(([k]) => k.startsWith(`${name}{`)).map(([k, v]) => [k.slice(name.length + 1, -1), v]));
  const alerts = labelled('alert');
  const refused = labelled('refused'); // per reason: a provider check failure spike shows here (section 10)
  const rl = releaseList?.()?.body ?? null;
  return {
    at: now(),
    started_at: startedAt, // this process's start: counters below restart from 0 with it
    state: ledger.fenced ? 'fenced' : gateway.draining ? 'draining' : 'serving',
    inflight: gateway.inflight,
    ...(gateway.answers === undefined ? {} : { answers: gateway.answers }),
    anchor: ledger.anchorDown ? 'down' : 'up',
    ledger_fenced: !!ledger.fenced,
    routes: (d?.routes ?? []).map((r) => {
      const lf = lastFailureOf(r.last_failure);
      const lr = lastRefusalOf(r.last_refusal);
      const ld = lastDownOf(r.last_down);
      return { id: r.id, status: r.status, entries: r.entries, ...(lf ? { last_failure: lf } : {}), ...(lr ? { last_refusal: lr } : {}), ...(ld ? { last_down: ld } : {}), ...(r.down_cause !== undefined ? { down_cause: enumOr(r.down_cause) } : {}), ...(Number.isSafeInteger(r.failing_since) ? { failing_since: r.failing_since } : {}) };
    }),
    // provider-tee: verify() calls for a route id it does not know, and providers whose probe key is missing (never probed)
    ...(d?.unknown_route && Number.isSafeInteger(d.unknown_route.count) ? { unknown_route: { count: d.unknown_route.count, at: Number.isSafeInteger(d.unknown_route.at) ? d.unknown_route.at : null } } : {}),
    ...(Array.isArray(d?.probe_keys_missing) ? { probe_keys_missing: d.probe_keys_missing.map(enumOr) } : {}),
    accepted_list: d ? { version: d.accepted_list_version ?? null, expires_at: d.accepted_list_expires_at ?? null } : null,
    ...(admitted.length ? { admitted_by_rule: ruleAdmissionsOf(admitted) } : {}),
    ...(phalaRule ? { phala_rule: phalaRule.health() } : {}),
    ...(nearRule ? { near_rule: nearRuleOf(nearRule.health()) } : {}),
    release_list: rl ? { version: rl.version, expires_at: rl.expires_at } : null,
    tls,
    // E5 routes down for slowness (provider-tee's describe().slow_routes), R-G6 last answer from a machine in TCB
    // grace, R-C1 offerings with a route left out by the boot price check, or with a route of unknown cost
    ...dictationHealth(picturesHealth(gateway.healthState?.() ?? {}, picturesOff), dictationOff), ...captchaHealth(gateway.healthState?.() ?? {}, captchaOff), ...picturesOpenHealth(gateway.healthState?.()?.pictures_open, picturesOpenOff), ...studioHealth(gateway.healthState?.()?.studio, studioOff),
    ...(topup ? { topup } : {}), // crypto top-ups: { state, since, last_ok_at, full_since, credited_hour, credited_day, largest_day, taken_back_day, day_limit (null: none), take_back_limit, holds, queued, rechecks, paused } (topup.js health)
    ...(ledger.load ? { ledger_load: ledger.load() } : {}), // { accounts, state_kb, checkpoints, checkpoint_ms, checkpoint_max_ms } (ledger.js load)
    // MB: heap of the gateway; resident of it, and of the processes beside it that read pages (R-WL4), with the most those held since the start
    memory: { heap_mb: Math.round(process.memoryUsage().heapUsed / 2 ** 20), rss_mb: Math.round(process.memoryUsage.rss() / 2 ** 20), ...(reader ? { reading: reader.memory() } : {}), tables: gateway.memory?.() ?? null },
    alerts,
    refused,
    body_refused: labelled('body_refused'), // large requests answered `busy` (body-budget.js): the budget full, a sender's part, too slow; small ones: `small`, `small_slow`
    chat_refusals: labelled('chat_refusal'), // why provider calls failed before any answer (observe.js CHAT_REFUSALS): our own rule or the HTTP status
  };
}

// Lists live 7 days (policy 2026-12-15, weekly signing): warn two days before one runs out.
export const HEALTH_RULES = Object.freeze({ LIST_EXPIRY_WARN_MS: 48 * 3_600_000, TLS_EXPIRY_WARN_MS: 14 * 86_400_000, NAME_WITHOUT_CERT_WARN_MS: 24 * 3_600_000, REFUSAL_SPIKE: 10, TCB_GRACE_WARN_MS: 24 * 3_600_000, MEMORY_MB: 1_200, TOPUP_DOWN_PAGE_MS: 30 * 60_000, TOPUP_FULL_PAGE_MS: 6 * 3_600_000, TOPUP_DAY_WARN: 25, TOPUP_DAY_PAGE: 60,
  // The ledger writes its whole state at every checkpoint. Measured on one CPU: 0.1 s with 5,000 accounts, fine; 0.25 s with 10,000,
  // people notice; 0.5 s with 20,000, too slow. The time counts from LEDGER_TIMES_MIN checkpoints on.
  LEDGER_ACCOUNTS_WARN: 5_000, LEDGER_ACCOUNTS_PAGE: 9_000, LEDGER_CHECKPOINT_WARN_MS: 150, LEDGER_CHECKPOINT_PAGE_MS: 250, LEDGER_TIMES_MIN: 20,
  PICTURES_OUT_MS: 10 * 60_000, DICTATION_OUT_MS: 10 * 60_000 }); // a check that heals within a retry or two is nothing to tell
/** Alert counters whose rise is a warning, not a page: state the policy accepts for now but someone must act on. */
// Provider module (outage drill): an outage or lost state pages (provider_request_failed, key_unauthorized,
// route_down_slow, provider_state_write_failed); limits and record-matching problems warn. usage_record_fetch_failed
// warns each time;
// three in a row page as usage_record_fetch_failing (usage-streak.js).
export const WARN_ALERTS = new Set([
  'anchor_back', 'snapshot_store_back', 'tcb_grace', 'closed_maybe_billed', 'offering_price_below_cost', 'cached_price_below_cost', 'anchor_release_list_offer_failed', 'release_list_checker_refused', 'mail_send_failed', 'mail_day_cap', 'new_accounts_full', 'probe_key_missing', 'alert_sink_failed',
  'provider_balance_empty', // said by the provider's own sentence below, for as long as it lasts
  'provider_rate_limited', 'provider_quota_low', 'recheck_kept_cached', 'tcb_grace_in_use',
  'usage_record_ambiguous', 'usage_record_fetch_failed', 'usage_record_too_many_rows',
  // crypto top-ups: the service down or its stream read again changes no balance; a long outage pages below
  'topup_service_down', 'topup_events_gap', 'topup_key_missing', 'topup_duplicate', 'topup_correction_unmatched', 'topup_paused', 'topup_resumed', 'topup_token_live', 'topup_token_off', 'topup_bonus_corrected',
  'topup_small_credits_full', 'topup_early_full', 'topup_address_half', 'topup_addresses_low', 'topup_sum_unanswered',
  'measurement_admitted_by_rule', // R-P3: a provider release nobody at IDYL signed for is in use; said in full below
  'picture_route', 'picture_proof', 'pictures_off', // pictures inform, they never page; the models go on
  'pictures_open_off', 'pictures_open_out', 'pictures_open_low', 'pictures_open_lost', 'pictures_open_empty', 'piece_loss', // the open way to draw: off since boot, or one way of it unused; no money of ours there or a bad key; little money left there; pictures billed that never came; many billed answers in words only; a picture cost more than was held
  'dictation_route', 'dictation_off', // the same for dictation
  'studio_off', 'studio_silent', 'studio_out', 'studio_low', 'studio_price', 'studio_no_file', 'studio_late_bill', 'order_in_doubt', 'orders_stopped', 'order_bill_rose', // videos (studio.js) and their orders (the ledger's)
  'captcha_off', 'captcha_out', // captcha: off since boot (bad config, no key, or no kind above its cost); the service has no balance or a bad key
  'sight_loss', 'sight_off', 'sight_paused', 'sight_left_uncounted', 'sight_marks_out', // pictures as input: text goes on
  'body_busy', 'body_slow', // large requests found no room: small ones go on
  'body_small', 'connections_full', // the room for small requests, or all connections, were taken: whoever had the most lost one, everybody else goes on
  'update_stopped', 'reports_missing', 'report_refused', // a hand-over to the next machine that did not take place (this one goes on), or an answer whose end never came over
]);
/** Warnings that are told to a person all the same, once each (deploy/gateway-tee/alert-causes.mjs: NOTICE). */
export const NOTICE_ALERTS = new Set(['picture_proof', 'pictures_off', 'pictures_open_off', 'pictures_open_out', 'pictures_open_low', 'pictures_open_lost', 'pictures_open_empty', 'piece_loss', 'studio_off', 'studio_silent', 'studio_out', 'studio_low', 'studio_price', 'studio_no_file', 'studio_late_bill', 'orders_stopped', 'order_bill_rose', 'dictation_off', 'captcha_off', 'captcha_out', 'sight_off', 'sight_left_uncounted', 'sight_marks_out', 'body_busy', 'body_slow', 'body_small', 'connections_full', 'topup_sum_unanswered', 'new_accounts_full', 'topup_address_half', 'topup_addresses_low', 'topup_small_credits_full', 'topup_early_full']);
/** Told to a person at every rise, once each: something to look at now, which may well be fine (alert-causes.mjs: CHECK NOW). */
export const LOOK_ALERTS = new Set(['topup_large_payment', 'topup_hour_high', 'topup_day_high', 'topup_token_day_high']);
/** Recovery signals, counted (health `alerts`) but never an alert themselves. */
export const COUNT_ONLY_ALERTS = new Set(['took_over', 'handed_over', 'opened_again', 'route_probe_ok', 'provider_balance_back', 'sight_resumed']);
/** Refusal reasons that point at a provider (section 10: "any provider check failure spike"). */
export const PROVIDER_REFUSALS = Object.freeze(['provider_check_failed', 'provider_refused', 'request_not_sent', 'provider_error', 'no_route', 'first_token_timeout']);

/**
 * Operator alert rules over a health report (pure; deploy/gateway-tee/alerts.mjs). `previous` = the last report
 * (alert counters are cumulative: a rise since then is an alert). → [{ level: 'page' | 'warn', what }]
 */
export function evaluateHealth(h, previous = null, now = h.at) {
  const out = [];
  const page = (what) => out.push({ level: 'page', what });
  const warn = (what) => out.push({ level: 'warn', what });
  if (h.state === 'waiting') return out; // R-U7: a new machine beside the one that serves
  if (h.state === 'maintenance') {
    // the ledger did not open (recovery.js): only the admin endpoint serves until a restore/rollback and a restart
    page(`maintenance mode: no service, ledger refused to open (${h.reason ?? 'unknown'}): ${h.action ?? 'see runbook 8'}`);
    return out;
  }
  if (h.state === 'fenced' || h.ledger_fenced) page('ledger fenced: no service (R-G3)');
  if (h.state === 'draining') warn('gateway draining');
  if (h.anchor === 'down') page('anchor unreachable: no new requests admitted (R-G3.5)');
  for (const r of h.routes ?? []) {
    if (r.status === 'review') page(`route ${r.id} in review (R-K1): clearReview after checking`);
    else if (r.status !== 'up') warn(`route ${r.id} ${r.status}`);
  }
  for (const b of h.no_balance ?? []) if (b.scope === 'account' && /^[a-z]{1,16}$/.test(b.provider)) page(`provider ${b.provider} takes no requests: our balance there is used up`);
  if ((h.routes ?? []).length && !(h.routes ?? []).some((r) => r.status === 'up')) page('no provider route up');
  for (const r of h.slow_routes ?? []) warn(`route ${r.id} ${r.state} after first-token timeouts (E5), cool-down ${Math.round(r.cooldown_ms / 60_000)} min`);
  if (h.tcb_grace_at != null && now - h.tcb_grace_at < HEALTH_RULES.TCB_GRACE_WARN_MS) warn(`a provider machine is accepted in its TCB grace period (R-G6): OutOfDate, refused when the grace ends${Number.isSafeInteger(h.tcb_grace_until) ? ` (${new Date(h.tcb_grace_until).toISOString().slice(0, 10)})` : ''}`);
  if (h.offerings_below_cost > 0) warn(`${h.offerings_below_cost} offering(s) with a route priced below its cost: that route is not used (R-C1)`);
  if (h.cached_below_cost > 0) warn(`${h.cached_below_cost} offering(s) with a cached price below cost: cached input is sold at the input price (R-C1)`);
  if (h.offerings_cost_unknown > 0) warn(`${h.offerings_cost_unknown} offering(s) with a route of unknown cost: not published: R-C1 cannot be checked (no price in IDYL_PROVIDER_PRICES)`);
  if (h.fast_withdrawn?.length > 0) warn(`fast offerings withdrawn, not fast enough now (R-C3): ${h.fast_withdrawn.length}`);
  const exp = (name, l) => {
    if (!l || l.expires_at == null) return page(`${name}: none in force`);
    if (l.expires_at <= now) page(`${name} expired`);
    else if (l.expires_at - now < HEALTH_RULES.LIST_EXPIRY_WARN_MS) {
      const min = Math.round((l.expires_at - now) / 60_000);
      warn(`${name} expires in ${min > 120 ? `${Math.round(min / 60)} h` : `${min} min`}: re-sign`);
    }
  };
  exp('release list', h.release_list);
  exp('AcceptedList', h.accepted_list);
  if (!h.tls) page('no TLS certificate readable');
  else {
    if (!h.tls.ca_issued) warn('TLS: bootstrap self-signed certificate (ACME not done yet)');
    if (h.tls.expires_at - now < HEALTH_RULES.TLS_EXPIRY_WARN_MS) page('TLS certificate expires within 14 days (ACME renewal failing?)');
    // an extra name without a certificate is normal until its DNS records exist; one that had one must be renewed
    for (const a of h.tls.also ?? []) if (!a.ca_issued && h.started_at != null && now - h.started_at > HEALTH_RULES.NAME_WITHOUT_CERT_WARN_MS) warn(`${a.name} has no certificate a day after the start: are its DNS records there?`);
    for (const a of h.tls.also ?? []) if (a.ca_issued && a.expires_at - now < HEALTH_RULES.TLS_EXPIRY_WARN_MS) page(`TLS certificate of ${a.name} expires within 14 days (ACME renewal failing?)`);
  }
  if (h.topup) {
    if (h.topup.holds > 0) warn(`${h.topup.holds} crypto top-up incident(s) open: topup-holds`);
    if (h.topup.paused != null) warn('crypto top-ups are paused: nothing is credited or taken back until topup-resume (after a restore look at topup-holds first)');
    if (h.topup.since != null && now - h.topup.since > HEALTH_RULES.TOPUP_DOWN_PAGE_MS) page(`crypto top-ups: no usable answer from the payment service for ${Math.round((now - h.topup.since) / 60_000)} min`);
    else if (h.topup.last_ok_at != null && now - h.topup.last_ok_at > HEALTH_RULES.TOPUP_DOWN_PAGE_MS) page(`crypto top-ups: no reading finished for ${Math.round((now - h.topup.last_ok_at) / 60_000)} min`);
    if (h.topup.full_since != null && now - h.topup.full_since > HEALTH_RULES.TOPUP_FULL_PAGE_MS) page('crypto top-ups: the full comparison with the payment service has not finished for hours');
    // a hacked service that stays below the limits contradicts nothing: only the sum shows it. What is credited without a limit has
    // alarm values instead (topup.js: topup_large_payment, topup_hour_high, topup_day_high)
    for (const [what, n, most] of [['credited', h.topup.credited_day, h.topup.day_limit], ['taken back', h.topup.taken_back_day, h.topup.take_back_limit]]) {
      const percent = Math.floor((100 * (n ?? 0)) / (most || Infinity));
      if (percent >= HEALTH_RULES.TOPUP_DAY_WARN) (percent >= HEALTH_RULES.TOPUP_DAY_PAGE ? page : warn)(`crypto top-ups: ${percent} % of the day's limit ${what} in 24 hours: compare with the chain, topup-pause if it is not real`);
    }
  }
  if (h.studio?.paused_since != null) warn('videos: no new order is taken until somebody has looked at the open ones');
  if (h.pictures?.on && !h.pictures.available && h.pictures.out_since != null && now - h.pictures.out_since > HEALTH_RULES.PICTURES_OUT_MS) warn(`pictures are not available now (${h.pictures.cause ?? 'other'})`);
  if (h.dictation?.on) {
    const out = (since) => since != null && now - since > HEALTH_RULES.DICTATION_OUT_MS;
    const why = h.dictation.routes?.[0]?.cause ?? (h.dictation.routes?.[0]?.paused ? 'failing' : 'other');
    if (out(h.dictation.out_since)) warn(`dictation is not available now (${why})`);
    else if (out(h.dictation.reserve_since)) warn(`dictation runs on its reserve route (${why})`);
  }
  if (h.ledger_load) {
    const { accounts = 0, checkpoints = 0, checkpoint_ms = null } = h.ledger_load;
    const ms = checkpoints >= HEALTH_RULES.LEDGER_TIMES_MIN ? checkpoint_ms : 0;
    const level = accounts >= HEALTH_RULES.LEDGER_ACCOUNTS_PAGE || ms >= HEALTH_RULES.LEDGER_CHECKPOINT_PAGE_MS ? page : accounts >= HEALTH_RULES.LEDGER_ACCOUNTS_WARN || ms >= HEALTH_RULES.LEDGER_CHECKPOINT_WARN_MS ? warn : null;
    level?.(`ledger size: ${accounts} accounts, a checkpoint takes ${checkpoint_ms ?? '?'} ms`);
  }
  if (h.memory?.rss_mb > HEALTH_RULES.MEMORY_MB) page(`gateway memory: ${h.memory.rss_mb} MB`);
  const sameProcess = previous && previous.started_at === h.started_at;
  if (previous && !sameProcess) warn('gateway restarted since the last check (alert counters start again from 0)');
  for (const [name, n] of Object.entries(h.alerts ?? {})) {
    const before = sameProcess ? (previous.alerts?.[name] ?? 0) : 0;
    if (n > before && !COUNT_ONLY_ALERTS.has(name)) (WARN_ALERTS.has(name) ? warn : page)(`alert ${name} +${n - before}`);
  }
  for (const x of h.admitted_by_rule ?? []) {
    if (!sameProcess || x.at > previous.at) warn(`${x.project ?? 'a set-up without a new build'} ${x.version ?? ''} accepted by ${x.kind === 'phala-gateway-compose' ? "Phala Stable" : NEAR_RULE_KINDS.includes(x.kind) ? "NEAR's build rule" : "Tinfoil's release rule"}, not signed by IDYL (R-P3): ${x.kind} ${x.measurement}, first on ${x.route}`);
  }
  for (const reason of PROVIDER_REFUSALS) {
    const rise = (h.refused?.[reason] ?? 0) - (sameProcess ? (previous.refused?.[reason] ?? 0) : 0);
    if (previous && rise >= HEALTH_RULES.REFUSAL_SPIKE) page(`${rise} requests refused with ${reason} since the last check`);
  }
  return out;
}
