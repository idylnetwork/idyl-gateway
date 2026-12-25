// G4 (system logic 5.1), per machine: "the enclave key the request is encrypted to was verified by the gateway: nonce
// fresh, GPU (NVIDIA), CPU (TCB per R-G6), key binding, measurement ∈ current AcceptedList (R-P3), protocol ≥ minimum,
// hybrid PQ TLS; result age ≤ 1 h per (route, enclave key). On relay routes: the provider's gateway enclave only".
//
// Provider modules do the cryptography (quote signatures, certificate chains, NVIDIA JWTs, report-data binding) and
// return FACTS for each machine; a cryptographic failure throws CheckFailed(term) there. This file applies the policy
// terms uniformly to those facts, fail closed: any missing or false fact fails its term. Measurement is evaluated
// last, so a machine whose ONLY failure is a measurement outside the AcceptedList is quarantined (R-P3), never one
// that also failed a cryptographic term.
//
// Facts (all required unless noted):
//   { enclave_key: string, machine: string,
//     tls: { group },                                 group of the attested channel (pq-transport info)
//     protocol: number,                               provider protocol version (MIN_PROTOCOL)
//     nonce: { sent: hex, echoed: hex, at: ms },      nonce IDYL chose for this check and the one the evidence binds
//     cpu: { kind: 'tdx'|'sev-snp', verified: true,
//       tcb?: { status, advisory_ids, ... },          tdx: evalTcb(policy, tcb)
//       min_tcb_enforced?: true,                      sev-snp, Tinfoil: its verifier enforced its signed minimum
//       snp?: { family, model, guest_svn, policy, reported_tcb, committed_tcb, launch_tcb } }  sev-snp, NEAR: evalSnpTcb
//     gpu: { verified: true, count: n ≥ 1 },          NVIDIA attestation through NRAS, bound to the same nonce
//     binding: true,                                  enclave_key (and the channel key) bound into the attested report
//     measurements: { [kind]: value },                every kind of MEASUREMENT_KINDS[provider]
//     releases?: { [kind]: release } }                proven signed releases naming them (release-rule.js; R-P3)
import { evalTcb, evalSnpTcb } from '../../idyl-protocol/src/tcb.js';
import { TINFOIL_ROUTER_IDENTITY } from '../../idyl-protocol/src/lists.js';
import { G4_TERMS, HYBRID_TLS_GROUPS, MIN_PROTOCOL, MEASUREMENT_KINDS, ROUTER_KINDS } from './constants.js';
import { CheckFailed } from './errors.js';

/**
 * AMD SEV-SNP has no Intel TCB status, so R-G6's written policy says nothing about it. Policy (2026-12-15, "accept
 * Tinfoil's SEV-SNP machines"): an SNP machine is accepted when Tinfoil's verifier accepted its TCB
 * against the minimum in Tinfoil's signed platform endorsement (the module reports min_tcb_enforced: true only then).
 * NEAR's SEV-SNP machines (policy 2026-12-20) come with no signed vendor minimum: they are accepted only against
 * the AMD minimum in IDYL's own signed TCB policy (amd_sev_snp); while a list carries none they are refused
 * (no_snp_policy). Anything else fails closed.
 */

/** Nonce freshness: the nonce was chosen by IDYL for this check, at most this long ago. */
export const NONCE_MAX_AGE_MS = 10 * 60_000;

/**
 * evaluateMachine(provider, facts, { acceptedList, now }) → { ok: true, measurement, tcb_grace_until, admitted_by_rule } | throws CheckFailed
 *   admitted_by_rule: the measurement kinds accepted by a signed release rule and not listed themselves (R-P3)
 *   tcb_grace_until: end of the R-G6 grace when a TCB is accepted only inside it, else null
 *   router: true only for a route pinned to Tinfoil's router (kind `speech`, relay grade: the gateway enclave only). Then its
 *   code release alone is judged and it has no GPU to verify. A machine that runs the router passes nowhere else, and no
 *   other machine passes as the router, whatever a list says.
 * measurement: the canonical string of the machine's measurements (kind=value;...), for evidence and logs.
 */
export function evaluateMachine(provider, facts, { acceptedList, now = Date.now(), router = false } = {}) {
  const byRule = [];
  let graceUntil = null; // R-G6 grace end when the TCB is accepted only inside the grace period
  const f = facts ?? {};
  const fail = (term, reason, opt) => {
    throw new CheckFailed(term, reason, opt);
  };
  if (typeof f.enclave_key !== 'string' || f.enclave_key.length === 0) fail('binding', 'no_enclave_key');
  const policy = acceptedList?.tcbPolicy?.();
  if (!policy || acceptedList.version() == null) fail('measurement', 'no_accepted_list'); // no list in force: fail closed

  const kinds = router ? (provider === 'tinfoil' ? ROUTER_KINDS : null) : MEASUREMENT_KINDS[provider];
  const isRouter = f.releases?.['tinfoil-code-digest']?.project === TINFOIL_ROUTER_IDENTITY.project;
  if (router !== isRouter) fail('measurement', router ? 'router_release_unproven' : 'router_on_a_model_route');

  for (const term of G4_TERMS) {
    switch (term) {
      case 'tls':
        if (!f.tls || !HYBRID_TLS_GROUPS.includes(f.tls.group)) fail('tls', 'not_hybrid');
        break;
      case 'protocol':
        if (!(typeof f.protocol === 'number' && f.protocol >= MIN_PROTOCOL[provider])) fail('protocol', 'below_minimum');
        break;
      case 'nonce': {
        const n = f.nonce;
        if (!n || typeof n.sent !== 'string' || n.sent.length < 32 || n.sent !== n.echoed) fail('nonce', 'not_bound');
        if (!(Number.isSafeInteger(n.at) && n.at <= now && now - n.at <= NONCE_MAX_AGE_MS)) fail('nonce', 'stale');
        break;
      }
      case 'cpu': {
        const c = f.cpu;
        if (!c || c.verified !== true) fail('cpu', 'not_verified');
        if (c.kind === 'tdx') {
          const r = evalTcb(policy, c.tcb, now, provider); // provider: its signed grace extension, if any
          if (!r.ok) fail('cpu', `tcb_${r.reason}`);
          if (r.grace) graceUntil = r.grace_until; // R-G6: accepted inside the OutOfDate grace period, "with an alert"
          // the other TDX quotes a module judged itself (NEAR gateway / compose manager, Phala worker)
          if (Number.isSafeInteger(f.tcb_grace_until)) {
            if (f.tcb_grace_until <= now) fail('cpu', 'tcb_grace_expired'); // never an entry born expired
            graceUntil = graceUntil == null ? f.tcb_grace_until : Math.min(graceUntil, f.tcb_grace_until);
          }
        } else if (c.kind === 'sev-snp') {
          if (provider === 'tinfoil') {
            // Accepted only when the provider's verifier enforced its signed minimum TCB (see the note above).
            if (c.min_tcb_enforced !== true) fail('cpu', 'snp_tcb_unchecked');
          } else if (provider === 'near') {
            // No vendor statement judges NEAR's AMD machines: only the signed TCB policy's AMD minimum does, for the
            // TCB in force (reported), the one the host cannot roll back below (committed) and the one at launch.
            for (const k of ['reported_tcb', 'committed_tcb', 'launch_tcb']) {
              const r = evalSnpTcb(policy, { ...c.snp, reported_tcb: c.snp?.[k] }, now, provider);
              if (!r.ok) fail('cpu', r.reason === 'no_snp_policy' ? 'no_snp_policy' : `snp_${r.reason}`);
              if (r.grace) graceUntil = graceUntil == null ? r.grace_until : Math.min(graceUntil, r.grace_until);
            }
          } else fail('cpu', 'snp_not_accepted'); // the decisions cover Tinfoil's and NEAR's SNP machines only
          // R-G6: Tinfoil: a machine between the previous and the current signed AMD minimum, in grace; NEAR: the
          // gateway's own TDX quote in grace
          if (Number.isSafeInteger(f.tcb_grace_until)) {
            if (f.tcb_grace_until <= now) fail('cpu', 'tcb_grace_expired');
            graceUntil = graceUntil == null ? f.tcb_grace_until : Math.min(graceUntil, f.tcb_grace_until);
          }
        } else fail('cpu', 'unknown_cpu');
        break;
      }
      case 'gpu':
        if (router) break;
        if (!f.gpu || f.gpu.verified !== true || !(Number.isSafeInteger(f.gpu.count) && f.gpu.count >= 1)) fail('gpu', 'not_verified');
        break;
      case 'binding':
        if (f.binding !== true) fail('binding', 'not_bound');
        break;
      case 'measurement': {
        if (!kinds) fail('measurement', 'unknown_provider');
        const m = f.measurements ?? {};
        for (const k of kinds) {
          if (typeof m[k] !== 'string' || m[k].length === 0) fail('measurement', `missing_${k}`);
        }
        const outside = kinds.filter((k) => {
          if (acceptedList.accepts(provider, k, m[k])) return false;
          if (acceptedList.admits?.(provider, k, m[k], f.releases?.[k]) !== true) return true;
          byRule.push(k);
          return false;
        });
        if (outside.length) fail('measurement', `not_accepted:${outside.join(',')}`, { quarantine: true });
        break;
      }
      default:
        fail('internal', 'unknown_term');
    }
  }
  return { ok: true, measurement: kinds.map((k) => `${k}=${f.measurements[k]}`).join(';'), tcb_grace_until: graceUntil, admitted_by_rule: byRule };
}

/** R-G6: the grace end of an evalTcb result accepted only inside the OutOfDate grace, else null. */
export const graceEnd = (t) => (t?.ok && t.grace && Number.isSafeInteger(t.grace_until) ? t.grace_until : null);

/** Canonical "kind=value;kind=value" in MEASUREMENT_KINDS order. */
export function measurementString(provider, m) {
  return (MEASUREMENT_KINDS[provider] ?? []).map((k) => `${k}=${m?.[k] ?? ''}`).join(';');
}
