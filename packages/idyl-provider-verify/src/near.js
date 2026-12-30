// NEAR AI Cloud (grade e2e), the offline part shared by the gateway check (services/provider-tee
// src/providers/near.js fetches the reports over hybrid TLS, the Intel collateral from Phala's PCCS and the NVIDIA
// tokens from NRAS) and the client re-check (R-K2): factsOf builds the G4 facts of one model machine; recheck
// re-verifies one machine's provider evidence offline (near-verify.js: quotes, TLS binding, compose, GPU tokens).
import { CheckFailed } from './errors.js';
import { verifyNrasTokens } from './nras.js';
import { createQuoteVerifier, verifyGateway, verifyModel, E2EE_VERSION } from './near-verify.js';
import { judgeMachine, haveFromEvidence } from './build-rule.js';

const lower = (s) => String(s ?? '').toLowerCase().replace(/^0x/, '');

const earliest = (...xs) => {
  const v = xs.filter(Number.isSafeInteger);
  return v.length ? Math.min(...v) : null;
};

/** G4 facts of one verified model machine (g: verifyGateway's result, m: verifyModel's). */
export function factsOf({ g, m, nonce, echoed, at, group, binding }) {
  return {
    enclave_key: m.key,
    machine: m.instance, // dstack instance-id from RTMR3 (SNP: from mr_config, bound by HOST_DATA): NEAR's model CVMs of one app share one key
    tls: { group },
    protocol: E2EE_VERSION,
    nonce: { sent: nonce, echoed, at },
    cpu: m.cpu ?? { kind: 'tdx', verified: true, tcb: m.tcb }, // m.cpu: an AMD SEV-SNP machine (near-snp.js)
    gpu: { verified: true, count: m.gpu.count, models: m.gpu.models, arch: m.gpu.arch },
    binding,
    measurements: { 'near-gateway-compose': g.compose, 'near-gateway-os': g.os, 'near-model-compose': m.compose, 'near-model-os': m.os, 'near-model-workload': m.workload },
    // R-G6: the earliest grace end of the other TDX quotes judged here (gateway, compose manager); G4 adds the model's
    tcb_grace_until: earliest(g.tcb_grace_until, m.tcb_grace_until),
  };
}

function requireJwks(jwks) {
  // R-K2: an independent re-check verifies NVIDIA's tokens with the client's own NVIDIA keys, never the evidence's copy.
  if (!jwks) throw new CheckFailed('gpu', 'jwks_required');
  return jwks;
}

/**
 * recheck(evidenceBody, { tcbPolicy, jwks, qvl? }) → facts (G4 shape; tls is the gateway's record of its connection)
 * Re-verifies one machine's provider evidence (decodeEvidence output) offline at its checked_at: the gateway quote and
 * TLS binding to the SPKI the gateway recorded, the model quote, key binding and compose-manager log, NVIDIA's NRAS
 * tokens (under the caller's own NVIDIA JWKS, required: never the copy in the evidence) and Intel or AMD collateral
 * (the copy in the evidence, signed by Intel or AMD). The caller applies G4 (evaluateMachine with its AcceptedList) to the facts
 * returned. Throws CheckFailed on any failure.
 */
export async function recheck(body, { tcbPolicy, jwks, qvl, entries = [] } = {}) {
  const d = body?.data;
  if (body?.provider !== 'near' || d?.v !== 1 || typeof body.nonce !== 'string' || d.nonce !== body.nonce || !Number.isSafeInteger(body.checked_at)) {
    throw new CheckFailed('internal', 'evidence_format');
  }
  // P4: the model judged is the route's (the model name in the evidence is the gateway's word only)
  if (typeof d.model !== 'string' || body.route !== `near:${d.model}`) throw new CheckFailed('binding', 'evidence_route_model');
  const at = body.checked_at;
  const nonce = body.nonce;
  const quotes = createQuoteVerifier({
    at,
    qvl,
    collateralFor: async (k) => {
      const c = d.collateral?.[k.key];
      if (!c) throw new CheckFailed('cpu', 'collateral_not_in_evidence');
      return c;
    },
  });
  const g = await verifyGateway({ json: d.gateway?.report, nonce, observedSpki: d.gateway?.spki, quotes, tcbPolicy, at });
  const m = await verifyModel({
    raw: d.attestation,
    nonce,
    quotes,
    tcbPolicy,
    at,
    model: d.model,
    gpu: async (inputs) => ({ tokens: d.nras, ...verifyNrasTokens(d.nras, { nonce: inputs.nonce, jwks: requireJwks(jwks), now: at, expectCount: inputs.evidenceList.length }) }),
  });
  const facts = factsOf({ g, m, nonce, echoed: lower(d.attestation.request_nonce), at, group: d.gateway.group, binding: true });
  if (facts.enclave_key !== body.enclave_key) throw new CheckFailed('binding', 'evidence_key');
  for (const [k, v] of Object.entries(facts.measurements)) if (body.measurements?.[k] !== v) throw new CheckFailed('measurement', 'evidence_measurements');
  // R-P3 build rule: a value the list does not name is judged again from what the gateway put into the evidence.
  const { releases, refused } = await judgeMachine({ entries, facts, g, m, route: { model: d.model }, have: haveFromEvidence(d.build) });
  return { ...facts, releases, refused };
}

