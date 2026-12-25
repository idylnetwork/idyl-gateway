// Constants the client-side provider verifiers share with the gateway (services/provider-tee re-exports them from
// here; one definition). Rules: G4 (system logic 5.1), R-P3, R-P6, R-K2, I8.

/** I8, G4 "hybrid PQ TLS": the only TLS groups any provider-side connection may use. Same list as idyl-protocol. */
export { HYBRID_TLS_GROUPS } from '../../idyl-protocol/src/constants.js';

/**
 * R-P3: measurement kinds per provider. A machine is accepted only if, for EVERY kind its provider requires, the
 * machine's value is an entry {provider, kind, measurement} of the AcceptedList in force. Values are compared exactly.
 */
export const MEASUREMENT_KINDS = Object.freeze({
  // Tinfoil (R-P6: config digest pinned): the config release the enclave runs, and the runtime image (code digest).
  tinfoil: Object.freeze(['tinfoil-config-digest', 'tinfoil-code-digest']),
  // NEAR (R-P6 H3: OS and firmware compared): gateway and model CVMs, each by OS image registers and compose hash.
  // P4 (R-P6 H2): near-model-workload = "<route model>|<running compose files@sha256>;manager=<image@digest>" from the
  // compose manager's log (the manager image pinned too: it can be swapped without a compose change).
  // Model machines on AMD SEV-SNP (near-snp.js) use the same kinds: near-model-os = "sev-snp:<launch measurement>",
  // near-model-workload = "<route model>|app-compose@<sha256>;manager=none;key=<model key>" (no manager: the compose
  // is what runs; the key is pinned because SNP does not prove which KMS issued it).
  near: Object.freeze(['near-gateway-compose', 'near-gateway-os', 'near-model-compose', 'near-model-os', 'near-model-workload']),
  // Phala (R-P6: compose, app id and KMS pinned): Phala's gateway enclave (relay grade: the gateway only, R-P2).
  phala: Object.freeze(['phala-gateway-compose', 'phala-gateway-os', 'phala-gateway-app', 'phala-gateway-kms']),
});

/** Tinfoil's router (routes of kind `speech`): its own code release is everything it runs; no config, no GPU. */
export const ROUTER_KINDS = Object.freeze(['tinfoil-code-digest']);

/**
 * G4 "protocol ≥ minimum": the lowest provider protocol versions IDYL accepts (each provider's attestation / body
 * encryption protocol, as named by that provider).
 */
export const MIN_PROTOCOL = Object.freeze({
  tinfoil: 3, // attestation document https://tinfoil.sh/predicate/attestation/v3
  near: 4, // E2EE v4 (X25519 inner layer until NEAR offers the hybrid: policy 2026-12-15, R-P6)
  phala: 2.1, // E2EE v2.1
});

/** G4 terms, in check order. Every term must pass for every machine; any failure → that machine is not used. */
export const G4_TERMS = Object.freeze(['tls', 'protocol', 'nonce', 'cpu', 'gpu', 'binding', 'measurement']);

/** Provider evidence handed to the gateway (R-K2): gzip of canonical JSON with this type tag. */
export const EVIDENCE_TYPE = 'idyl.provider-evidence';
/** Largest provider evidence D builds (compressed bytes); bigger → the check fails closed. */
export const EVIDENCE_MAX_BYTES = 1024 * 1024;
