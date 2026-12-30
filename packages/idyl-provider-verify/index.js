// Requirement labels in comments (R-G8, G4, I14, section N, ...) are explained in GLOSSARY.md at the repository root.
// @idyl/provider-verify — client-side re-check of provider evidence (R-K2: "Desktop and SDK/broker re-check provider
// evidence fully"), extracted from services/provider-tee, which imports these same functions for its
// own gateway check (G4) and keeps only the network side (hybrid-TLS fetching, PCCS collateral, NRAS, JWKS).
//
// Pure: NO NETWORK AT ALL. Inputs are the evidence bytes, the signed AcceptedList (and its TCB policy, R-G6), the
// release keys and threshold (R-G7), NVIDIA's NRAS keys (from the evidence only when their x5c chain verifies to the
// pinned NVIDIA intermediate; else the client's own JWKS), and the collateral bundled in the evidence.
// Electron-safe: no sha3/shake through node:crypto (BoringSSL has none).
//
// Main entry (for idyl-verify's createClient({ providerVerifiers })):
//   createProviderVerifiers({ releaseKeys, releaseThreshold = 1, acceptedList, routeProjects, jwks, tinfoilVerifier?,
//     extra? }) → { tinfoil, near, phala }
//     releaseKeys       release public key(s) that sign the AcceptedList (required; none → 'no_release_key')
//     acceptedList      (version) → signed AcceptedList doc of that version (required; none → 'accepted_list_missing')
//     routeProjects     (route_id) → Tinfoil project pinned in the measured route config (Tinfoil only)
//     jwks              NVIDIA's JWKS keys (array or { keys }), fallback to the evidence's chain-verified nras_keys;
//                       neither usable → { ok: false, 'jwks_missing' } (not judged)
//     each verifier: async (provider_evidence_b64, bundleBody) → { ok: true } | { ok: false, reason }; never throws
//
// Building blocks (also used by the gateway):
//   decodeEvidence(bytes|b64) → body; encodeEvidence(fields) → gzip bytes                      (src/evidence.js)
//   evaluateMachine(provider, facts, { acceptedList, now }) → { ok, measurement } | throws CheckFailed;
//     measurementString(provider, m); NONCE_MAX_AGE_MS                                           (src/g4.js)
//   verifyNrasTokens(tokens, { nonce, jwks, now, expectCount }) → { count, models }; verifyJwt  (src/nras.js)
//   verifyDocument(docBytes, { verifier, project, nonce, when, tcbPolicy, gpu }) → { doc, tlsFp, facts, gpuTokens };
//     snpCpu(doc, tcbPolicy); parseDocument(bytes, nonceHex); gpuEvidenceOf(doc); defaultTinfoilVerifier()
//                                                                                              (src/tinfoil.js)
//   releasesOf(doc, verifiedFacts) → { kind: release }; releaseAdmits(entries, provider, kind, value, release) → bool
//                                                                                              (src/release-rule.js)
//   judgeMachine({ entries, facts, g, m, route, have }) → { releases, refused }; buildAdmits(...) → bool: NEAR's build rule
//     (src/build-rule.js; its proofs src/build-proof.js, its comparison of configurations src/build-compare.js)
//   nearRecheck(body, { tcbPolicy, jwks, qvl?, entries? }) → facts; nearFactsOf(...)            (src/near.js)
//     NEAR's AMD SEV-SNP machines: src/near-snp.js over src/amd-snp.js (AMD chain, CRL, report; offline)
//   phalaRecheck(data, { checkedAt, tcbPolicy, jwks, qvl? }) → facts;
//     verifyEvidence(data, { now, tcbPolicy, jwks, qvl? }) → { facts, handle, detail };
//     collateralFromData(d), collateralToData(c), workerEvidenceOf(session)                     (src/phala.js)
//   CheckFailed(term, reason, { quarantine })                                                   (src/errors.js)
//   MEASUREMENT_KINDS, MIN_PROTOCOL, G4_TERMS, HYBRID_TLS_GROUPS, EVIDENCE_TYPE, EVIDENCE_MAX_BYTES (src/constants.js)
// SEV-SNP TCB: parseSnpReport / evalSnpTcb (packages/idyl-protocol/src/tcb.js). Intel TDX quotes:
// createDcapQuoteVerifier (packages/idyl-verify/src/quote/dcap.js) with @phala/dcap-qvl from this package.
export { createProviderVerifiers } from './src/recheck.js';
export { decodeEvidence, encodeEvidence } from './src/evidence.js';
export { evaluateMachine, measurementString, NONCE_MAX_AGE_MS } from './src/g4.js';
export { verifyNrasTokens, verifyJwt, NRAS_URL, nvidiaKeysOf, nvidiaCrl, nrasKeysUsed, NVIDIA_NRAS_ROOT_PEM, NVIDIA_NRAS_ROOT_CERT_SHA256 } from './src/nras.js';
export { verifyDocument, verifyRouter, snpCpu, parseDocument, gpuEvidenceOf, defaultTinfoilVerifier } from './src/tinfoil.js';
export { releasesOf, routerReleaseOf, releaseAdmits } from './src/release-rule.js';
export { judgeMachine, buildAdmits, buildEvidence } from './src/build-rule.js';
export { recheck as nearRecheck, factsOf as nearFactsOf } from './src/near.js';
export { recheck as phalaRecheck, verifyEvidence, collateralFromData, collateralToData, workerEvidenceOf } from './src/phala.js';
export { CheckFailed } from './src/errors.js';
export { MEASUREMENT_KINDS, ROUTER_KINDS, MIN_PROTOCOL, G4_TERMS, HYBRID_TLS_GROUPS, EVIDENCE_TYPE, EVIDENCE_MAX_BYTES } from './src/constants.js';
