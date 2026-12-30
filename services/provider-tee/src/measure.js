// Provider release review (R-P3; section 13: an IDYL owner signs new provider measurements, an agent prepares the
// comparison): run each route's full cryptographic check with the real provider modules (every G4 term except the
// AcceptedList itself, under the real TCB policy) and collect the measurements the machines show. Used by
// bin/measure.mjs (entries for a new list) and bin/accepted-refresh.mjs (the daily comparison). Nothing is signed or
// sent to a model; the public attestation endpoints need no API key.
import { isOpenRoute, isRouterRoute, kindsOf } from './constants.js';
import { DEFAULT_TCB_POLICY } from '../../../packages/idyl-protocol/src/tcb.js';
import { TINFOIL_RELEASE_IDENTITY, TINFOIL_ROUTER_IDENTITY, RELEASE_RULE_KIND } from '../../../packages/idyl-protocol/src/lists.js';
import { evaluateMachine } from '../../../packages/idyl-provider-verify/src/g4.js';

/**
 * measure(routes, { modules, now, tcbPolicy, builds, entries }) → {
 *   machines: [{ route, provider, machine, enclave_key, measurements: { kind: value }, releases? }]   every machine that passed
 *             releases: the signed, logged release that names a value (R-P3): Tinfoil's; NEAR's when `builds` (near-builds.js) judged
 *             it by the build rule in `entries`; build_refused: why that did not accept a value of this machine
 *   refused:  [{ route, machine|null, enclave_key|null, term, reason }]   a route or machine that failed a term
 * enclave_key (null when the module gave none): the gateway accepts a key only when every machine reporting it passed
 * (I2; NEAR shares one model key across an app's machines), so the drift watch needs it.
 *   entries:  [{ provider, kind, measurement }]                                 distinct, in route order
 * }
 * routes: iterable of the measured route config ({ id, provider, upstream_model, project? }).
 */
export async function measure(routes, { modules, now = Date.now, tcbPolicy = DEFAULT_TCB_POLICY, builds = null, entries = [] } = {}) {
  const machines = [];
  const refused = [];
  const out = new Map();
  // a stand-in list that lists everything: every G4 term but the list itself is judged
  const anyList = { tcbPolicy: () => tcbPolicy, version: () => 0, accepts: () => true };
  for (const r of routes) {
    if (isOpenRoute(r)) continue; // no TEE: nothing to measure
    const mod = modules[r.provider];
    if (!mod) {
      refused.push({ route: r.id, machine: null, term: 'module', reason: 'no_module' });
      continue;
    }
    let res;
    try {
      res = await mod.check(r, { now, tcbPolicy, ...(builds && r.provider === 'near' ? { builds, entries } : {}) });
    } catch (e) {
      refused.push({ route: r.id, machine: null, term: e?.term ?? 'fetch', reason: e?.reason ?? e?.code ?? 'error' });
      continue;
    }
    for (const m of res?.machines ?? []) {
      const name = m?.facts?.machine ?? null;
      const key = typeof m?.facts?.enclave_key === 'string' ? m.facts.enclave_key : null;
      if (m?.error) {
        refused.push({ route: r.id, machine: name, enclave_key: key, term: m.error.term ?? 'internal', reason: m.error.reason ?? 'error' });
        continue;
      }
      try {
        evaluateMachine(r.provider, m.facts, { acceptedList: anyList, now: now(), router: isRouterRoute(r) });
      } catch (e) {
        refused.push({ route: r.id, machine: name, enclave_key: key, term: e?.term ?? 'internal', reason: e?.reason ?? 'error' });
        continue;
      }
      const ms = {};
      for (const kind of kindsOf(r)) {
        ms[kind] = m.facts.measurements[kind];
        out.set(`${r.provider}|${kind}|${ms[kind]}`, { provider: r.provider, kind, measurement: ms[kind] });
      }
      machines.push({ route: r.id, provider: r.provider, machine: name, enclave_key: key, measurements: ms, ...(m.facts.releases ? { releases: m.facts.releases } : {}), ...(m.facts.refused ? { build_refused: m.facts.refused } : {}) });
    }
  }
  return { machines, refused, entries: [...out.values()] };
}

/**
 * The Tinfoil `project` pins of the routes (protocol v0.4: one AcceptedList entry per Tinfoil route,
 * { provider: 'tinfoil', kind: 'project', route, value }). The signed list is where the apps read a route's project;
 * the gateway checks the route config's project against Tinfoil's catalog. Not a measurement: it
 * comes from the route config, so a route that could not be measured today still gets its pin.
 * → { entries, unpinned: [route id] }   unpinned: Tinfoil routes with no `project` (the gateway refuses them)
 */
export function projectEntries(routes) {
  const entries = [];
  const unpinned = [];
  for (const r of routes) {
    if (r.provider !== 'tinfoil') continue;
    if (typeof r.project === 'string' && r.project.length > 0) entries.push({ provider: 'tinfoil', kind: 'project', route: r.id, value: r.project });
    else unpinned.push(r.id);
  }
  return { entries, unpinned };
}

/**
 * The release rules (R-P3, protocol v0.7) that would cover the routes' Tinfoil machines: one per project for the config
 * digest, one for the runtime's code digest. Only proposed when the operator asks; a release-key holder signs them.
 */
export function tinfoilRuleEntries(routes) {
  const rule = (admits, fields) => ({ provider: 'tinfoil', kind: RELEASE_RULE_KIND, admits, ...fields, ...TINFOIL_RELEASE_IDENTITY[admits] });
  const all = [...new Set(projectEntries(routes).entries.map((e) => e.value))];
  const projects = all.filter((p) => p !== TINFOIL_ROUTER_IDENTITY.project);
  return [
    ...(projects.length ? [...projects.map((project) => rule('tinfoil-config-digest', { project })), rule('tinfoil-code-digest', {})] : []),
    ...(projects.length < all.length ? [{ ...rule('tinfoil-code-digest', {}), ...TINFOIL_ROUTER_IDENTITY }] : []), // the speech routes' router
  ];
}
