// Requirement labels in comments (R-G8, G4, I14, section N, ...) are explained in GLOSSARY.md at the repository root.
// @idyl/verify: the IDYL client's verification library (Node main process, no browser).
//
// README
//   import { createClient, fileStore } from '@idyl/verify';
//   const client = createClient({ gatewayUrl, releaseKey, store: fileStore(dir), credential, quoteVerifier });
//   (or releaseKeys: [k1, k2], threshold: n during a key rotation or with several signers, R-G7)
//   await client.verifyGateway();                         // G0 (optional: call() runs it when needed)
//   const frames = client.call('chat', { offering, messages }, { signal });   // frames.requestId
//   for await (const f of frames) { /* f.t: 'data' | 'error' | 'settlement' | 'evidence' | 'result' (frames.js) */ }
//   Every frame is yielded as protocol v0 defines it; gateway error frames are yielded, not thrown; the evidence
//   frame is yielded only after its bundle verified (I17). Client-side failures throw ProtocolError with a code of
//   @idyl/protocol errors.js: g0_* (`sent`: false = nothing of this request was sent, true = it may have been
//   carried out), 'reverify' (another gateway after each of three re-checks), 'draining', 'busy' (no room
//   for a large request now: free, try again), 'bad_envelope', 'cut' (mark the answer cut), 'bad_frame', 'bad_evidence' (mark it unverified), and the client-side 'g0_store' (not a protocol code): the store cannot be trusted (corrupt highest list version, lock
//   busy); fails closed with nothing sent. A corrupt verified-gateway record is just re-verified.
//   store: memoryStore() or fileStore(dir), or any { get, set, transaction, raiseTo } (store.js).
//   client.result(requestId, { credential }) re-fetches a recorded outcome; client.recheckEvidence(entry, { credential, signal, fetch = true })
//   → { ok, provider, detail }: provider evidence too large for one frame (v0.2) is fetched online with evidence.get
//   using `credential` (pass it when the client has none), joined, bound and stored; fetch: false stays offline.
//   client.fetchProviderEvidence(entry, { credential, signal }) does only the fetch.
//   quoteVerifier(quoteHex, { collateral }) → { mrtd, rtmr0..3, report_data, tcb } is REQUIRED and has no default: the real DCAP
//   verifier is dcapQuoteVerifier({ now, fallbackCollateralSource }) (src/quote-verifier.js over
//   src/quote/dcap.js, spike S3; needs npm ci in src/quote). A FAKE quote is accepted only when a test injects parseFakeQuote as the verifier.
//   transport defaults to createNodeTransport() (hybrid-only TLS, SPKI pin checked before sending); tests inject one.
//   Modules: g0.js (pure G0), client.js, store.js, transport.js.
export { createClient, providerOf, toolCoverageOf } from './client.js';
export { toolsModeOf, TOOLS_MODES, TOOL_COVERAGE, routesOf, ROUTE_PROVIDERS /* @deprecated until the gateway's routing moves */, PROOF_GRADES, GRADES } from './protocol.js'; // v0.4: catalog offering → 'native' | 'text' | 'none'
export { verifyGatewayEvidence, checkTls, recordFresh } from './g0.js';
export { memoryStore, fileStore, KEYS, isActivityKey } from './store.js';
export { createNodeTransport, spkiSha256, TRANSPORT_LIMITS } from './transport.js';
export { dcapQuoteVerifier } from './quote-verifier.js';
export { ERROR_CODES, LIMITS, ProtocolError } from './protocol.js';
