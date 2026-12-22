// Operator health (section 10 alerts), served by the admin op `health` (token, hybrid TLS) because the metrics
// port is inside the CVM only. Content-free (G5): states, counts, versions and times; no ids, amounts or addresses.
import { X509Certificate } from 'node:crypto';

/**
 * healthOf({ gateway, ledger, providers, releaseList, certPem, now }) → {
 *   started_at, state: serving | draining | fenced, inflight, anchor: up | down, ledger_fenced,
 *   routes: [{ id, status, entries, last_failure? { term, reason, at }, last_refusal? { reason, at } }], accepted_list: { version, expires_at } | null,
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

/** provider-tee's measurements admitted by a release rule (R-P3): public release names and digests, strict shapes only. */
const RULE_KINDS = ['tinfoil-config-digest', 'tinfoil-code-digest'];
export function ruleAdmissionsOf(list) {
  const name = (v, re) => (typeof v === 'string' && v.length <= 128 && re.test(v) ? v : 'other'); // never dropped: the digest still says which
  return (Array.isArray(list) ? list : [])
    .filter((x) => RULE_KINDS.includes(x?.kind) && /^[0-9a-f]{64}$/.test(x.measurement) && Number.isSafeInteger(x.at))
    .map((x) => ({ route: enumOr(x.route), kind: x.kind, project: name(x.project, /^(?:tinfoil-inference|tinfoilsh)\/[A-Za-z0-9][A-Za-z0-9._-]*$/), version: name(x.version, /^v?\d[A-Za-z0-9.+_-]*$/), measurement: x.measurement, at: x.at }));
}

export function healthOf({ gateway, ledger, providers, releaseList, certPem, extraCerts = null, startedAt = null, now = Date.now }) {
  const d = providers?.describe?.() ?? null;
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
    anchor: ledger.anchorDown ? 'down' : 'up',
    ledger_fenced: !!ledger.fenced,
    routes: (d?.routes ?? []).map((r) => {
      const lf = lastFailureOf(r.last_failure);
      const lr = lastRefusalOf(r.last_refusal);
      const ld = lastDownOf(r.last_down);
      return { id: r.id, status: r.status, entries: r.entries, ...(lf ? { last_failure: lf } : {}), ...(lr ? { last_refusal: lr } : {}), ...(ld ? { last_down: ld } : {}), ...(r.down_cause !== undefined ? { down_cause: enumOr(r.down_cause) } : {}) };
    }),
    // provider-tee: verify() calls for a route id it does not know, and providers whose probe key is missing (never probed)
    ...(d?.unknown_route && Number.isSafeInteger(d.unknown_route.count) ? { unknown_route: { count: d.unknown_route.count, at: Number.isSafeInteger(d.unknown_route.at) ? d.unknown_route.at : null } } : {}),
    ...(Array.isArray(d?.probe_keys_missing) ? { probe_keys_missing: d.probe_keys_missing.map(enumOr) } : {}),
    accepted_list: d ? { version: d.accepted_list_version ?? null, expires_at: d.accepted_list_expires_at ?? null } : null,
    ...(d?.admitted_by_rule?.length ? { admitted_by_rule: ruleAdmissionsOf(d.admitted_by_rule) } : {}),
    release_list: rl ? { version: rl.version, expires_at: rl.expires_at } : null,
    tls,
    // E5 routes down for slowness (provider-tee's describe().slow_routes), R-G6 last answer from a machine in TCB
    // grace, R-C1 offerings left out (price below the dearest route) or with a route of unknown cost
    ...(gateway.healthState?.() ?? {}),
    memory: { heap_mb: Math.round(process.memoryUsage().heapUsed / 2 ** 20), tables: gateway.memory?.() ?? null },
    alerts,
    refused,
  };
}

// Lists live 7 days (policy 2026-12-15, weekly signing): warn two days before one runs out.
export const HEALTH_RULES = Object.freeze({ LIST_EXPIRY_WARN_MS: 48 * 3_600_000, TLS_EXPIRY_WARN_MS: 14 * 86_400_000, REFUSAL_SPIKE: 10, TCB_GRACE_WARN_MS: 24 * 3_600_000 });
/** Alert counters whose rise is a warning, not a page: state the policy accepts for now but someone must act on. */
// Provider module (outage drill): an outage or lost state pages (provider_request_failed, key_unauthorized,
// route_down_slow, provider_state_write_failed); limits and record-matching problems warn. usage_record_fetch_failed
// warns each time;
// three in a row page as usage_record_fetch_failing (usage-streak.js).
export const WARN_ALERTS = new Set([
  'anchor_back', 'snapshot_store_back', 'tcb_grace', 'offering_price_below_cost', 'anchor_release_list_offer_failed', 'release_list_checker_refused', 'mail_send_failed', 'mail_day_cap', 'probe_key_missing', 'alert_sink_failed',
  'provider_rate_limited', 'provider_quota_low', 'recheck_kept_cached', 'tcb_grace_in_use',
  'usage_record_ambiguous', 'usage_record_fetch_failed', 'usage_record_too_many_rows',
  'measurement_admitted_by_rule', // R-P3: a provider release nobody at IDYL signed for is in use; said in full below
]);
/** Recovery signals, counted (health `alerts`) but never an alert themselves. */
export const COUNT_ONLY_ALERTS = new Set(['route_probe_ok']);
/** Refusal reasons that point at a provider (section 10: "any provider check failure spike"). */
export const PROVIDER_REFUSALS = Object.freeze(['provider_check_failed', 'provider_refused', 'provider_error', 'no_route', 'first_token_timeout']);

/**
 * Operator alert rules over a health report (pure; deploy/gateway-tee/alerts.mjs). `previous` = the last report
 * (alert counters are cumulative: a rise since then is an alert). → [{ level: 'page' | 'warn', what }]
 */
export function evaluateHealth(h, previous = null, now = h.at) {
  const out = [];
  const page = (what) => out.push({ level: 'page', what });
  const warn = (what) => out.push({ level: 'warn', what });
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
  if ((h.routes ?? []).length && !(h.routes ?? []).some((r) => r.status === 'up')) page('no provider route up');
  for (const r of h.slow_routes ?? []) warn(`route ${r.id} ${r.state} after first-token timeouts (E5), cool-down ${Math.round(r.cooldown_ms / 60_000)} min`);
  if (h.tcb_grace_at != null && now - h.tcb_grace_at < HEALTH_RULES.TCB_GRACE_WARN_MS) warn(`a provider machine is accepted in its TCB grace period (R-G6): OutOfDate, refused when the grace ends${Number.isSafeInteger(h.tcb_grace_until) ? ` (${new Date(h.tcb_grace_until).toISOString().slice(0, 10)})` : ''}`);
  if (h.offerings_below_cost > 0) warn(`${h.offerings_below_cost} offering(s) not published: price below the dearest route (R-C1)`);
  if (h.offerings_cost_unknown > 0) warn(`${h.offerings_cost_unknown} offering(s) with a route of unknown cost: not published: R-C1 cannot be checked (no price in IDYL_PROVIDER_PRICES)`);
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
    for (const a of h.tls.also ?? []) if (a.ca_issued && a.expires_at - now < HEALTH_RULES.TLS_EXPIRY_WARN_MS) page(`TLS certificate of ${a.name} expires within 14 days (ACME renewal failing?)`);
  }
  const sameProcess = previous && previous.started_at === h.started_at;
  if (previous && !sameProcess) warn('gateway restarted since the last check (alert counters start again from 0)');
  for (const [name, n] of Object.entries(h.alerts ?? {})) {
    const before = sameProcess ? (previous.alerts?.[name] ?? 0) : 0;
    if (n > before && !COUNT_ONLY_ALERTS.has(name)) (WARN_ALERTS.has(name) ? warn : page)(`alert ${name} +${n - before}`);
  }
  for (const x of h.admitted_by_rule ?? []) {
    if (!sameProcess || x.at > previous.at) warn(`${x.project} ${x.version} accepted by Tinfoil's release rule, not signed by IDYL (R-P3): ${x.kind} ${x.measurement}, first on ${x.route}`);
  }
  for (const reason of PROVIDER_REFUSALS) {
    const rise = (h.refused?.[reason] ?? 0) - (sameProcess ? (previous.refused?.[reason] ?? 0) : 0);
    if (previous && rise >= HEALTH_RULES.REFUSAL_SPIKE) page(`${rise} requests refused with ${reason} since the last check`);
  }
  return out;
}
