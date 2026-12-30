// AcceptedList renewal (R-P3; lists expire after LIMITS.ACCEPTED_LIST_EXPIRY_MS, 7 days in the pilot by policy
// 2026-12-15): compare what the
// providers' machines show today (src/measure.js) with the last signed list and say, in plain words, whether the
// list can simply be re-signed (`ceremony.mjs refresh`, same entries) or a new body is needed (`ceremony.mjs sign`).
// Pure: no network, no key. The proposal only ever ADDS what was measured; an entry no machine showed today stays in
// the list and is only reported (removing it is a human decision: a machine may be down for a moment).
import { projectEntries, tinfoilRuleEntries } from './measure.js';
import { isOpenRoute } from './constants.js';
import { RELEASE_RULE_KIND } from '../../../packages/idyl-protocol/src/lists.js';
import { releaseAdmits } from '../../../packages/idyl-provider-verify/src/release-rule.js';
import { BUILD_RULE_KIND, buildRuleEntry, buildRuleOf, buildRuleWords } from '../../../packages/idyl-protocol/src/build-rule.js';
import { BUILD_KINDS, buildAdmits } from '../../../packages/idyl-provider-verify/src/build-rule.js';

const PROVIDER_NAME = { tinfoil: 'Tinfoil', near: 'NEAR AI', phala: 'Phala' };
/** Where a person can look at what a build rule accepted. */
const commitLink = (x) => (/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(x.project ?? '') && /^[0-9a-f]{7,40}$/.test(x.version ?? '') ? `https://github.com/${x.project}/commit/${x.version}` : null);
const short = (v) => (typeof v === 'string' && v.length > 28 ? `${v.slice(0, 16)}…` : String(v));
const idOf = (e, sep) => [e.provider, e.kind, ...(e.kind === 'project' ? [e.route] : e.kind === RELEASE_RULE_KIND ? [e.admits, e.project] : [e.measurement])].join(sep);
const keyOf = (e) => idOf(e, '|');
/** The name ceremony.mjs `--remove` takes for an entry (provider/kind/measurement, provider/project/<route>, or
 * provider/release-rule/<admits>/<project>). */
export const removeName = (e) => idOf(e, '/');

/**
 * planRefresh({ current, measured, routes, hold, rules, nearRule, admitted, now }) →
 *   { change: boolean, incomplete: boolean, notMeasured: [route id], added: [...], replacedProjects: [...], held: [...], leftOut: [...], unproven: [...], unseen: [...], refused, entries, lines }
 * current   the last signed list's body (verified by the caller)
 * measured  measure() result: { machines, refused, entries }
 * routes    the measured route config (array): Tinfoil routes carry `project`, pinned as `project` entries
 * hold      kinds never proposed (e.g. 'near-model-workload' while NEAR's answer is pending): reported only
 * rules     true: also propose the Tinfoil release rules the list lacks (R-P3); never proposed by itself
 * nearRule  true: also propose NEAR's build rule (R-P3) if the list lacks it, or has another text of it
 * admitted  what the gateway says it accepted by the build rule since the last list (ops.mjs near-rule --save): [{ kind, measurement, … }].
 *           Nothing in it is believed: a value becomes an entry (a signed value, and a base for the next comparison) only when a machine
 *           shows it today and this tool's own check by the rule of the signed list accepted it (measure() with `builds`)
 * leftOut   (result) [{ kind, measurement, why }]: what the file names and that check did not confirm; never in the entries
 * unproven  (result) those of them that a machine shows today
 * byRule    (result) unlisted values that a release rule of the list, or a proposed one, admits: no entry needed
 * entries   what a new body would hold (current, with route projects updated, plus the additions); null if no change
 */
export function planRefresh({ current, measured, routes = [], hold = [], rules = false, nearRule = false, admitted = [], now = Date.now() }) {
  const cur = Array.isArray(current?.entries) ? current.entries : [];
  const have = new Set(cur.map(keyOf));
  const usedBy = new Map(); // measurement key → [route, machine][]
  for (const m of measured.machines) {
    for (const [kind, v] of Object.entries(m.measurements)) {
      const k = `${m.provider}|${kind}|${v}`;
      if (!usedBy.has(k)) usedBy.set(k, []);
      usedBy.get(k).push([m.route, m.machine]);
    }
  }
  const seen = new Set(measured.entries.map(keyOf));
  // a listed rule with another signing identity than Tinfoil's known one is replaced, not doubled
  const sameRule = (a, b) => Object.keys(b).every((k) => a[k] === b[k]);
  const added = rules ? tinfoilRuleEntries(routes).filter((e) => !cur.some((x) => sameRule(x, e))) : [];
  const replaced = new Set(added.map(keyOf));
  const build = buildRuleEntry();
  const newBuildRule = nearRule && !(buildRuleOf(cur) && cur.some((e) => e.kind === BUILD_RULE_KIND && e.measurement === build.measurement));
  if (newBuildRule) added.push(build);
  const kept = cur.filter((e) => !replaced.has(keyOf(e)) && !(newBuildRule && e.kind === BUILD_RULE_KIND));
  const ruleSet = [...kept, ...added];
  const byRule = [];
  const held = [];
  // what the gateway accepted by the build rule: checked here again, whatever the file says
  const proven = new Map();
  const everyone = (e, ok) => showing(e).length > 0 && showing(e).every(ok);
  const showing = (e) => measured.machines.filter((m) => m.provider === e.provider && m.measurements[e.kind] === e.measurement);
  for (const e of measured.entries) if (e.provider === 'near' && everyone(e, (m) => buildAdmits(cur, 'near', e.kind, e.measurement, m.releases?.[e.kind]))) proven.set(keyOf(e), showing(e)[0].releases[e.kind]);
  const refusal = (e) => {
    const no = showing(e).find((m) => m.build_refused?.value === e.measurement)?.build_refused;
    return no ? `the build rule does not accept it: ${no.reason}${no.about ? ` (${no.about})` : ''}` : null;
  };
  const leftOut = [];
  for (const x of admitted) {
    const e = { provider: 'near', kind: x?.kind, measurement: x?.measurement };
    if (!BUILD_KINDS.includes(e.kind) || typeof e.measurement !== 'string') throw new Error('--admitted: not a file of ops.mjs near-rule --save');
    if (have.has(keyOf(e)) || proven.has(keyOf(e))) continue;
    leftOut.push({ ...e, why: showing(e).length === 0 ? 'no machine shows it now, so it cannot be checked' : (refusal(e) ?? 'it could not be checked') });
  }
  const out = new Set(leftOut.map(keyOf));
  for (const e of measured.entries) {
    if (have.has(keyOf(e)) || out.has(keyOf(e))) continue;
    if (everyone(e, (m) => releaseAdmits(ruleSet, e.provider, e.kind, e.measurement, m.releases?.[e.kind]))) {
      byRule.push({ ...e, release: showing(e)[0].releases[e.kind] });
      continue;
    }
    (hold.includes(e.kind) ? held : added).push(e);
  }
  // Tinfoil projects: one per route, from the route config (D refuses a machine whose catalog project differs)
  const replacedProjects = [];
  const projects = [];
  for (const e of projectEntries(routes).entries) {
    const r = { id: e.route, project: e.value };
    seen.add(keyOf(e));
    const old = cur.find((x) => x.provider === 'tinfoil' && x.kind === 'project' && x.route === r.id);
    if (!old) added.push(e);
    else if (old.value !== r.project) replacedProjects.push({ route: r.id, from: old.value, to: r.project });
    projects.push(e);
  }
  // a rule is not a value: it is out of use only when no route has its project
  for (const e of cur) if (e.kind === RELEASE_RULE_KIND && (e.admits === 'tinfoil-code-digest' || projects.some((p) => p.value === e.project))) seen.add(keyOf(e));
  if (routes.some((r) => r.provider === 'near')) for (const e of cur) if (e.kind === BUILD_RULE_KIND) seen.add(keyOf(e));
  const unseen = cur.filter((e) => !seen.has(keyOf(e)));
  const change = added.length > 0 || replacedProjects.length > 0;
  // A route with no machine measured, or any refusal: new values there are unknown, so "no change" cannot be said.
  const measuredRoutes = new Set(measured.machines.map((m) => m.route));
  const notMeasured = routes.filter((r) => !measuredRoutes.has(r.id) && !isOpenRoute(r)).map((r) => r.id);
  const incomplete = notMeasured.length > 0 || measured.refused.length > 0;
  const entries = change
    ? [...kept.map((e) => (e.kind === 'project' ? (projects.find((p) => p.route === e.route) ?? e) : e)), ...added]
    : null;

  // one screen, plain words
  const lines = [];
  const left = Number.isFinite(current?.expires_at) ? current.expires_at - now : NaN;
  lines.push(`Current AcceptedList: version ${current?.version}, ${cur.length} entries, expires ${Number.isFinite(left) ? new Date(current.expires_at).toISOString() : '?'}${Number.isFinite(left) ? ` (${left > 0 ? `in ${(left / 3_600_000).toFixed(1)} h` : 'ALREADY EXPIRED'})` : ''}.`);
  lines.push(`Measured today: ${measured.machines.length} machines on ${new Set(measured.machines.map((m) => m.route)).size} routes passed every check except the list itself.`);
  if (incomplete) lines.push(`INCOMPLETE: ${notMeasured.length} route(s) with no machine measured${notMeasured.length ? ` (${notMeasured.join(', ')})` : ''} and ${measured.refused.length} refusal(s); new values there are unknown, and machines showing them would stay quarantined.`);
  const unproven = leftOut.filter((e) => showing(e).length > 0); // machines run these today: neither "no change" nor "nothing new"
  if (!change && unproven.length) lines.push(`NOTHING TO PROPOSE, BUT NOT DONE: machines show ${unproven.length} value(s) today that are not in the list and that this tool could not confirm (LEFT OUT below). Look at them first.`);
  else if (!change && !incomplete) lines.push(held.length ? 'NO CHANGE to propose: apart from the held-back values below, every machine that passed shows only values already in the list. Re-sign the same entries (ceremony refresh).' : byRule.length ? 'NO CHANGE: every machine that passed shows only values in the list or admitted by its release rules. Re-sign the same entries (ceremony refresh).' : 'NO CHANGE: every machine that passed shows only values already in the list. Re-sign the same entries (ceremony refresh).');
  else if (!change) lines.push('Nothing new among the machines that were measured; re-signing the same entries is possible, but see INCOMPLETE above.');
  else lines.push(`CHANGES: ${added.length + replacedProjects.length}. Until a list with them is signed, the machines showing them are quarantined (not used)${buildRuleOf(cur) ? ", except what the gateway accepts by NEAR's build rule" : ''}.`);
  for (const e of added) {
    if (e.kind === RELEASE_RULE_KIND) {
      lines.push(`  + ${PROVIDER_NAME.tinfoil} RELEASE RULE ${e.project}: any ${e.admits} that Tinfoil's own signed, publicly logged release of this project names is accepted, without a signature by IDYL${have.has(keyOf(e)) ? ' (replaces the rule with another signing identity)' : ''}.`);
      continue;
    }
    if (e.kind === BUILD_RULE_KIND) {
      lines.push(`  + ${PROVIDER_NAME.near} BUILD RULE${cur.some((x) => x.kind === BUILD_RULE_KIND) ? ' (replaces the one with another text)' : ''}:`, ...buildRuleWords(buildRuleOf([e])).map((w) => `      ${w}`));
      continue;
    }
    const x = proven.get(keyOf(e));
    const how = x ? ` Checked here now: the build rule accepts it${commitLink(x) ? `: ${commitLink(x)}` : ''}.` : buildRuleOf(cur) && e.provider === 'near' && BUILD_KINDS.includes(e.kind) ? ` ${refusal(e) ?? 'the build rule was not asked about it here'}: look at it before you sign.` : '';
    const who = e.kind === 'project' ? [[e.route, null]] : (usedBy.get(keyOf(e)) ?? []);
    const routesTxt = [...new Set(who.map(([r]) => r))].join(', ');
    const machines = who.filter(([, m]) => m).length;
    lines.push(
      e.kind === 'project'
        ? `  + ${PROVIDER_NAME.tinfoil} route ${e.route}: pin project ${e.value} (new route).`
        : `  + ${PROVIDER_NAME[e.provider] ?? e.provider} ${e.kind} ${short(e.measurement)}: new value, shown by ${machines ? `${machines} machine(s) of ${routesTxt}` : 'no machine right now'}.${how}`,
    );
  }
  if (leftOut.length) {
    lines.push(`LEFT OUT: ${leftOut.length} value(s) that the file of the gateway names. This tool's own check did not confirm them; they are not in the new list:`);
    for (const x of leftOut) lines.push(`  - ${PROVIDER_NAME.near} ${x.kind} ${/^[\x20-\x7e]*$/.test(x.measurement) ? short(x.measurement) : '(not a value)'}: ${x.why}.`);
  }
  for (const e of byRule) lines.push(`  = ${PROVIDER_NAME[e.provider]} ${e.kind} ${short(e.measurement)}: not listed; release ${e.release.project} ${e.release.version} is admitted by a release rule.`);
  for (const p of replacedProjects) lines.push(`  ~ Tinfoil route ${p.route}: project changes from ${p.from} to ${p.to} (route config).`);
  if (held.length) lines.push(`Held back (not proposed, kinds ${hold.join(', ')}): ${held.length} value(s) measured but not in the list; those machines stay quarantined.`);
  if (unseen.length) {
    lines.push(`Not seen today (kept; remove only if the provider retired them): ${unseen.length}.`);
    // full names (pasted into ceremony --remove); not for a provider with a route that was not fully measured today:
    // its values may only be unseen because nothing was measured, and removing one would quarantine those machines
    const partial = new Set([...notMeasured, ...measured.refused.map((f) => f.route)].map((id) => routes.find((r) => r.id === id)?.provider ?? String(id).split(':')[0]));
    for (const e of unseen) lines.push(partial.has(e.provider) ? `  ? ${removeName(e)} (not measured today: keep)` : `  ? --remove ${removeName(e)}`);
  }
  if (measured.refused.length) {
    lines.push(`Refused today (a check term failed, not a list question): ${measured.refused.length}.`);
    for (const f of measured.refused.slice(0, 6)) lines.push(`  ! ${f.route}${f.machine ? ` ${f.machine}` : ''}: ${f.term}: ${f.reason}`);
    if (measured.refused.length > 6) lines.push(`  ! … ${measured.refused.length - 6} more`);
  }
  return { change, incomplete, notMeasured, added, replacedProjects, held, leftOut, unproven, byRule, unseen, refused: measured.refused, entries, lines };
}
