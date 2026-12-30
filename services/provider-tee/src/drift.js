// AcceptedList drift watch (R-P3; section 10 operator alerts): compare what the providers' live machines show now
// (src/measure.js) with the AcceptedList in force, so the operator hears about a new provider measurement while the
// route is still served by other machines, or at least before the next user asks. The gateway itself refuses such a
// machine (G4 measurement term; quarantine + alert machine_quarantined); this watch adds the per-route picture and a
// record for the drift tally (how often each provider changes, so IDYL can judge the list lifetime, section 13).
// Pure: no network, no key, no clock of its own. Nothing here changes the list or the gateway.
import { MEASUREMENT_KINDS, isOpenRoute, kindsOf } from './constants.js';
import { releaseAdmits } from '../../../packages/idyl-provider-verify/src/release-rule.js';
import { buildRuleOf } from '../../../packages/idyl-protocol/src/build-rule.js';
import { BUILD_KINDS } from '../../../packages/idyl-provider-verify/src/build-rule.js';

const K = (...parts) => JSON.stringify(parts); // unambiguous keys: NEAR workload values contain '|'

const PROVIDER_NAME = { tinfoil: 'Tinfoil', near: 'NEAR AI', phala: 'Phala' };
const short = (v) => (typeof v === 'string' && v.length > 28 ? `${v.slice(0, 16)}…` : String(v));
const LEVEL = { ok: 0, warn: 1, page: 2 };
export const DEFAULT_EXPIRING_WITHIN_MS = 24 * 3_600_000; // a day's notice (pilot lists live 7 days, policy 2026-12-15)

/**
 * checkDrift({ list, signed, measured, routes, prev, now, expiringWithinMs }) → {
 *   list:   { version, signed, issued_at, expires_at }
 *   routes: [{ route, provider, status, machines, drifted, refused }]
 *           status: 'ok' | 'partial' (some machines drifted, the others still serve) | 'all' (every measured machine
 *           drifted, or the rest share an enclave key with a drifted or refused machine: the gateway refuses the route
 *           now) | 'refused' (no drift, but every machine shares its key with one that failed another check) |
 *           'not_measured' (no machine passed the other checks, or an unknown provider: drift unknown)
 *           serving: machines the gateway would accept (I2 per enclave key, as api.js)
 *   drift:  [{ route, provider, kind, value, machines, since, new }]   values the list does not accept, per route
 *   by_rule: [{ route, kind, value, project, version }]   values not listed but admitted by a release rule (R-P3): no drift
 *   by_build_rule: [{ route, kind, value }]   values of NEAR's not listed, while the list has its build rule: the gateway judges them itself
 *           (its health and its notices say how; this watch fetches no proofs), so they are neither drift nor an alert here
 *   projects: [{ route, config, listed }]   Tinfoil routes whose list `project` entry is missing (listed null) or differs
 *           from the route config (v0.4 apps' re-check; the gateway does not read these entries)
 *   alerts: [{ level: 'warn'|'page', what, ...fields }]
 *   level:  'ok' | 'warn' | 'page'   always 'ok' for an unsigned body (tally only; its alerts are information)
 *   lines:  one-screen summary
 * }
 * list      the AcceptedList body in force (entries, version, issued_at, expires_at)
 * signed    true when the caller verified the list's signature; false for an unsigned body (tally only: no expiry alert)
 * measured  measure() result { machines, refused, entries }
 * routes    the route config (array; Tinfoil routes carry `project`)
 * prev      earlier drift items under the same list (the caller keeps, per route, those of the last run that measured
 *           it): carries `since` so a lasting drift keeps its first time
 */
export function checkDrift({ list, signed = false, measured, routes = [], prev = null, now = Date.now(), expiringWithinMs = DEFAULT_EXPIRING_WITHIN_MS }) {
  const entries = Array.isArray(list?.entries) ? list.entries : [];
  const listed = new Set(entries.filter((e) => typeof e.measurement === 'string').map((e) => K(e.provider, e.kind, e.measurement)));
  const prevSince = new Map((Array.isArray(prev) ? prev : []).map((d) => [K(d.route, d.kind, d.value), d.since]));
  const at = new Date(now).toISOString();
  const left = Number.isFinite(list?.expires_at) ? list.expires_at - now : NaN;
  const expired = signed && Number.isFinite(left) && left <= 0;
  const out = [];
  const drift = [];
  const byRule = new Map();
  const byBuildRule = new Map();
  const hasBuildRule = buildRuleOf(entries) !== null;
  const projects = [];
  const alerts = [];
  for (const r of routes) {
    if (isOpenRoute(r)) continue; // no TEE: nothing to compare
    const kinds = kindsOf(r);
    const machines = kinds ? measured.machines.filter((m) => m.route === r.id) : []; // unknown provider: the gateway refuses it (unknown_provider)
    const refused = measured.refused.filter((f) => f.route === r.id);
    const values = new Map(); // `${kind}|${value}` → { kind, value, machines }
    let drifted = 0;
    const failedKeys = new Set(refused.map((f) => f.enclave_key).filter((k) => typeof k === 'string'));
    const isDrifted = new Set();
    for (const m of machines) {
      let any = false;
      for (const kind of kinds) {
        const v = m.measurements[kind];
        if (listed.has(K(r.provider, kind, v))) continue;
        const release = m.releases?.[kind];
        if (releaseAdmits(entries, r.provider, kind, v, release)) {
          byRule.set(K(r.id, kind, v), { route: r.id, kind, value: v, project: release.project, version: release.version });
          continue;
        }
        if (hasBuildRule && r.provider === 'near' && BUILD_KINDS.includes(kind)) {
          byBuildRule.set(K(r.id, kind, v), { route: r.id, kind, value: v });
          continue;
        }
        any = true;
        const k = K(kind, v);
        if (!values.has(k)) values.set(k, { kind, value: v, machines: 0 });
        values.get(k).machines += 1;
      }
      if (any) {
        drifted += 1;
        isDrifted.add(m);
        if (typeof m.enclave_key === 'string') failedKeys.add(m.enclave_key);
      }
    }
    // I2 per enclave key, as the gateway (api.js): a key is accepted only when every machine reporting it passed, so a
    // clean machine sharing its key with a drifted or refused one does not serve either (NEAR: one model key per app)
    const serving = machines.filter((m) => !isDrifted.has(m) && !(typeof m.enclave_key === 'string' && failedKeys.has(m.enclave_key))).length;
    const status = machines.length === 0 ? 'not_measured' : serving === 0 ? (drifted > 0 ? 'all' : 'refused') : drifted === 0 ? 'ok' : 'partial';
    out.push({ route: r.id, provider: r.provider, status, machines: machines.length, drifted, serving, refused: refused.length });
    for (const d of values.values()) {
      const key = K(r.id, d.kind, d.value);
      drift.push({ route: r.id, provider: r.provider, kind: d.kind, value: d.value, machines: d.machines, since: prevSince.get(key) ?? at, new: !prevSince.has(key) });
    }
    if (status === 'all' || status === 'partial') {
      const vals = [...values.values()].map((d) => `${d.kind} ${short(d.value)}`).join(', ');
      alerts.push({
        level: status === 'all' ? 'page' : 'warn',
        what: status === 'all'
          ? `route ${r.id}: ${drifted} of ${machines.length} measured machine(s) show values not in the AcceptedList (${vals})${drifted < machines.length ? ' and the others share an enclave key with a failed machine' : ''}; ${signed ? 'the gateway refuses this route now' : 'the gateway would refuse this route under this list'}`
          : `route ${r.id}: ${drifted} of ${machines.length} machine(s) show values not in the AcceptedList (${vals}); still served by ${serving} machine(s)`,
        alert: 'accepted_list_drift',
        route: r.id,
        provider: r.provider,
      });
    } else if (status === 'refused') {
      const why = refused.slice(0, 2).map((f) => `${f.term}: ${f.reason}`).join('; ');
      alerts.push({ level: 'warn', what: `route ${r.id}: no drift, but every measured machine shares its enclave key with a machine that failed a check (${why}); the gateway refuses this route now (its own alerts say why)`, alert: 'drift_watch_key_refused', route: r.id, provider: r.provider });
    } else if (status === 'not_measured') {
      const why = kinds ? refused.slice(0, 2).map((f) => `${f.term}: ${f.reason}`).join('; ') : 'unknown provider';
      alerts.push({ level: 'warn', what: `route ${r.id}: no machine could be measured${why ? ` (${why})` : ''}; drift unknown`, alert: 'drift_watch_not_measured', route: r.id, provider: r.provider });
    }
    // Tinfoil `project` entries (v0.4): the gateway does not read them (it checks the route config's project against
    // Tinfoil's catalog); v0.4 apps re-check Tinfoil evidence against the listed project, else their own route table.
    // A listed project that differs from the route config makes that re-check refuse; no entry is only noted.
    if (r.provider === 'tinfoil') {
      const pinned = entries.find((e) => e.provider === 'tinfoil' && e.kind === 'project' && e.route === r.id); // as lists.js routeProjectOf
      if (!pinned) projects.push({ route: r.id, config: r.project ?? null, listed: null });
      else if (pinned.value !== r.project) {
        projects.push({ route: r.id, config: r.project ?? null, listed: pinned.value });
        alerts.push({ level: 'warn', what: `route ${r.id}: the AcceptedList pins Tinfoil project ${pinned.value} but the route config has ${r.project}; v0.4 apps' re-check refuses this route's evidence (the gateway is not affected)`, alert: 'accepted_list_project_mismatch', route: r.id, provider: r.provider });
      }
    }
  }
  if (signed && Number.isFinite(left)) {
    if (expired) alerts.push({ level: 'page', what: `AcceptedList version ${list.version} has EXPIRED: the gateway refuses every route until a new list is signed`, alert: 'accepted_list_expired' });
    else if (left <= expiringWithinMs) alerts.push({ level: 'warn', what: `AcceptedList version ${list.version} expires in ${(left / 3_600_000).toFixed(1)} h`, alert: 'accepted_list_expiring' });
  }
  // an unsigned body is judged by no gateway: its alerts are information for the tally, never a warning or a page
  const level = signed ? alerts.reduce((a, x) => (LEVEL[x.level] > LEVEL[a] ? x.level : a), 'ok') : 'ok';

  const lines = [];
  const issued = Number.isFinite(list?.issued_at) ? new Date(list.issued_at).toISOString() : '?';
  lines.push(`Drift watch ${at}: AcceptedList version ${list?.version ?? '?'} issued ${issued}${signed ? '' : ' (UNSIGNED body: tally only)'}, ${entries.length} entries${Number.isFinite(left) ? `, expires ${new Date(list.expires_at).toISOString()} (${left > 0 ? `in ${(left / 3_600_000).toFixed(1)} h` : 'EXPIRED'})` : ''}.`);
  if (expired) lines.push('! The list has EXPIRED: the gateway refuses EVERY route until a new list is signed, whatever the comparison below says.');
  const count = (s) => out.filter((x) => x.status === s).length;
  lines.push(`Routes: ${count('ok')} match, ${count('partial')} partly drifted, ${count('all')} fully drifted, ${count('refused')} refused for another check, ${count('not_measured')} not measured (of ${out.length}).`);
  if (drift.length === 0 && count('not_measured') === 0 && count('refused') === 0 && !expired) lines.push(`NO DRIFT: every measured machine shows only values in the list${byRule.size ? ' or admitted by its release rules' : ''}${byBuildRule.size ? ' or judged by its build rule' : ''}.`);
  for (const x of byRule.values()) lines.push(`  = ${x.route}: ${x.kind} ${short(x.value)} (release ${x.project} ${x.version}) accepted by release rule, not signed by IDYL.`);
  for (const x of byBuildRule.values()) lines.push(`  = ${x.route}: ${x.kind} ${short(x.value)} not listed: the gateway judges it by NEAR's build rule (ops.mjs near-rule says how).`);
  for (const x of out) {
    if (x.status === 'ok') continue;
    const name = PROVIDER_NAME[x.provider] ?? x.provider;
    if (x.status === 'refused') {
      lines.push(`  ? ${x.route} (${name}): no drift, but no machine serves: its key is shared with a machine that failed a check.`);
      continue;
    }
    if (x.status === 'not_measured') {
      const why = MEASUREMENT_KINDS[x.provider] ? measured.refused.filter((f) => f.route === x.route).slice(0, 2).map((f) => `${f.term}: ${f.reason}`).join('; ') : 'unknown provider';
      lines.push(`  ? ${x.route} (${name}): not measured (${x.refused} refusal(s)${why ? `: ${why}` : ''}); drift unknown.`);
      continue;
    }
    lines.push(`  ${x.status === 'all' ? '!' : '~'} ${x.route} (${name}): ${x.status === 'all' ? (signed ? 'REFUSED NOW' : 'WOULD BE REFUSED') : 'still served'}; ${x.drifted} of ${x.machines} machine(s) drifted, ${x.serving} serving.`);
    for (const d of drift.filter((y) => y.route === x.route)) lines.push(`      ${d.kind} ${short(d.value)} on ${d.machines} machine(s), since ${d.since}${d.new ? ' (new)' : ''}`);
  }
  for (const p of projects) {
    lines.push(p.listed === null
      ? `  - ${p.route}: the list pins no Tinfoil project (v0.4 apps use their own route table; the gateway is not affected).`
      : `  ~ ${p.route}: the list pins project ${p.listed}, the route config has ${p.config}: v0.4 apps' re-check refuses this route's evidence.`);
  }
  for (const a of alerts) if (a.alert === 'accepted_list_expiring') lines.push(`  ~ ${a.what}.`);
  if (drift.length) lines.push('Next: run accepted-refresh.mjs for a new body with these values (a release-key holder reviews and signs).');
  return { list: { version: list?.version ?? null, signed, issued_at: list?.issued_at ?? null, expires_at: list?.expires_at ?? null }, routes: out, drift, by_rule: [...byRule.values()], by_build_rule: [...byBuildRule.values()], projects, alerts, level, lines };
}

/**
 * Earlier drift items to carry `since` from: per route, those of the latest run that measured the route under the same
 * list version (a run where the route was not measured, or a broken run, does not reset a lasting drift).
 */
export function carriedDrift(records, version, routeIds, signed = true) {
  const out = [];
  for (const id of routeIds) {
    for (let i = records.length - 1; i >= 0; i--) {
      const rec = records[i];
      if (!Array.isArray(rec?.routes)) continue; // broken run
      if (rec.list?.version !== version || rec.list?.signed !== signed) break; // another list: its drift does not carry over
      const st = rec.routes.find((x) => x.route === id);
      if (!st || st.status === 'not_measured') continue;
      out.push(...(rec.drift ?? []).filter((d) => d.route === id));
      break;
    }
  }
  return out;
}

/**
 * tallyDrift(records) → { providers: [...], lines }   records: the drift watch's log lines, oldest first.
 * Per provider: runs in which a machine of it was measured, the distinct values first seen on a route measured before
 * (a provider change; a route's first measured run only shows what was there; a value that comes back, A→B→A, is
 * counted once, and a change first seen on a route's first run is not counted), runs with drift against the list in force at the time, and the hours from that list's issue to its first
 * drift as observed (if the watch started after the change, this is the watch's first run, not the provider's change).
 * A value first seen on a route that was measured before counts as new even if a machine with it was only refused on
 * that route's first run. Pure; the time window comes from the records.
 */
export function tallyDrift(records) {
  const recs = records.filter((x) => x && typeof x.at === 'string' && Array.isArray(x.machines)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const providers = new Map();
  const P = (p) => {
    if (!providers.has(p)) providers.set(p, { provider: p, runs: 0, first: null, last: null, values: new Map(), driftRuns: 0, firstDrift: new Map(), current: [] });
    return providers.get(p);
  };
  const routesSeen = new Set(); // a route's first measured run gives its values as found, not as a provider change
  for (const rec of recs) {
    const seenThisRun = new Set();
    const routesNow = new Set(rec.machines.map((m) => m.route));
    // a value new this run is a provider change if any already-measured route shows it (decided per run, not per machine)
    const onOldRoute = new Set();
    for (const m of rec.machines) if (routesSeen.has(m.route)) for (const [kind, v] of Object.entries(m.measurements ?? {})) onOldRoute.add(K(m.provider, kind, v));
    for (const m of rec.machines) {
      const p = P(m.provider);
      seenThisRun.add(m.provider);
      for (const [kind, v] of Object.entries(m.measurements ?? {})) {
        const k = K(kind, v);
        const old = routesSeen.has(m.route);
        if (!p.values.has(k)) p.values.set(k, { kind, value: v, first: rec.at, last: rec.at, initial: !onOldRoute.has(K(m.provider, kind, v)), routes: new Set() });
        const e0 = p.values.get(k);
        // found on a new route first, then on an already-measured route that did not show it: a change there, now
        if (e0.initial && old && !e0.routes.has(m.route)) Object.assign(e0, { initial: false, first: rec.at });
        const e = p.values.get(k);
        e.last = rec.at;
        e.routes.add(m.route);
      }
    }
    for (const r of routesNow) routesSeen.add(r);
    for (const prov of seenThisRun) {
      const p = P(prov);
      p.runs += 1;
      p.first ??= rec.at;
      p.last = rec.at;
    }
    const driftBy = new Map();
    for (const d of rec.drift ?? []) {
      if (d.kind === 'project') continue;
      if (!driftBy.has(d.provider)) driftBy.set(d.provider, []);
      driftBy.get(d.provider).push(d);
    }
    for (const [prov, ds] of driftBy) {
      const p = P(prov);
      p.driftRuns += 1;
      const lv = `${rec.list?.version ?? '?'}${rec.list?.signed === false ? ' (unsigned)' : ''}`;
      if (!p.firstDrift.has(lv)) p.firstDrift.set(lv, { at: rec.at, issued_at: rec.list?.issued_at ?? null });
      p.current = ds;
    }
    for (const p of providers.values()) if (!driftBy.has(p.provider) && seenThisRun.has(p.provider)) p.current = [];
  }
  const lines = [];
  const first = recs[0]?.at;
  const last = recs.at(-1)?.at;
  const hours = first ? (Date.parse(last) - Date.parse(first)) / 3_600_000 : 0;
  lines.push(`Drift tally: ${recs.length} run(s) from ${first ?? '-'} to ${last ?? '-'} (${hours.toFixed(1)} h).`);
  lines.push('');
  lines.push('| Provider | Runs measured | Distinct new values | Runs with drift vs the list in force | First drift observed after list issue |');
  lines.push('|---|---|---|---|---|');
  const result = [];
  for (const p of [...providers.values()].sort((a, b) => a.provider.localeCompare(b.provider))) {
    const fresh = [...p.values.values()].filter((v) => !v.initial);
    const fd = [...p.firstDrift.entries()].map(([v, f]) => (Number.isFinite(f.issued_at) ? `v${v}: ${((Date.parse(f.at) - f.issued_at) / 3_600_000).toFixed(1)} h` : `v${v}: ${f.at}`)).join('; ');
    lines.push(`| ${PROVIDER_NAME[p.provider] ?? p.provider} | ${p.runs} | ${fresh.length} | ${p.driftRuns} | ${fd || 'none'} |`);
    result.push({ provider: p.provider, runs: p.runs, first: p.first, last: p.last, newValues: fresh.map((v) => ({ kind: v.kind, value: v.value, first: v.first, last: v.last, routes: [...v.routes] })), driftRuns: p.driftRuns, current: p.current });
  }
  const changes = result.flatMap((p) => p.newValues.map((v) => ({ ...v, provider: p.provider }))).sort((a, b) => Date.parse(a.first) - Date.parse(b.first));
  if (changes.length) {
    lines.push('');
    lines.push('New values (first seen on a route that was already measured before):');
    for (const v of changes) lines.push(`- ${PROVIDER_NAME[v.provider] ?? v.provider} ${v.kind} ${short(v.value)}: first ${v.first}, last ${v.last}, routes ${v.routes.join(', ')}`);
  }
  const stillDrifted = result.filter((p) => p.current.length);
  if (stillDrifted.length) {
    lines.push('');
    lines.push(`Drift at each provider's last measured run: ${stillDrifted.map((p) => `${PROVIDER_NAME[p.provider] ?? p.provider} ${new Set(p.current.map((d) => K(d.kind, d.value))).size} value(s)`).join(', ')}.`);
  }
  return { providers: result, lines };
}
