// Requirement labels in comments (R-G8, G4, I14, section N, ...) are explained in GLOSSARY.md at the repository root.
// @idyl/protocol v0: formats and codecs shared by every IDYL Desktop pilot component.
export * from './constants.js';
export * from './errors.js';
export { canonical, canonicalBytes, parseCanonical } from './canonical.js';
export { HYBRID_ALG, hybridKeygen, hybridSign, hybridVerify, parsePublicKey, fingerprint, fromReleaseKeyJson } from './hybrid-sig.js';
export { XWING, xwingKeygen, xwingEncaps, xwingDecaps } from './xwing.js';
export { hpkeSeal, hpkeOpen, keySchedule, suiteOf } from './hpke.js';
export { TCB_STATUS, TcbPolicy, DEFAULT_TCB_POLICY, evalTcb, SNP_POLICY_BITS, SnpPolicy, parseSnpReport, evalSnpTcb, snpProduct, SNP_REPORT_VERSIONS, GRACE_SUBJECTS } from './tcb.js';
export { ReleaseEntry, ReleaseListBody, AcceptedEntry, AcceptedListBody, signList, addSignature, verifyList, releaseHash, matchRelease, LIST_FIELDS_SINCE, LIST_ENTRY_KINDS_SINCE, ProjectEntry, routeProjectOf, ReleaseRuleEntry, RELEASE_RULE_KIND, TINFOIL_RELEASE_IDENTITY, TINFOIL_ROUTER_IDENTITY, releaseRulesOf, NEAR_WORKLOAD_KIND, parseNearWorkload, lintAcceptedList, minProtoOf } from './lists.js';
export { BUILD_RULE_KIND, BUILD_RULE_SINCE, NEAR_BUILD_SOURCES, parseBuildRule, buildRuleOf, buildRuleEntry, buildRuleWords } from './build-rule.js';
export { DSTACK_RUNTIME_EVENT, AttestationResponse, parseAttestation, keyIdOf, reportDataFor, reportDataV2For, codeLabelOf, isStagingComposeFile, PLACEHOLDER_CODE_SHA256, runtimeEventDigest, replayRtmr, runtimeEvent, identityFromEventLog } from './attestation.js';
export { ENVELOPE_VERSION, Request, requestProto, checkRequest, newRequestId, requestHash, sealRequest, envelopeKeyId, frameKeys, RESPONSE_NONCE_BYTES, openRequest, createFrameWriter, createFrameReader } from './envelope.js';
export { PROOF, OPEN_PROOF, USAGE_SOURCE, Settlement, checkFrame, settlementOf, createSequenceChecker, POST_ADMISSION_CODES, PRE_ADMISSION_CODES, CUT_CODES, FRAME_FIELDS_SINCE, FINISH_REASONS, ANSWER_OPS, settlementFor } from './frames.js';
export { OPS, PAGES, ROUTE_PARAMS, checkOpPayload, RESULTS, RESULT_OF, checkResult, TOOLS_MODES, UNAVAILABLE_REASONS, toolsModeOf, PROOF_GRADES, GRADES, OPEN_SINCE, REASONING_EFFORTS, nearestEffort, routesOf, ROUTE_PROVIDERS, RESULT_FIELDS_SINCE, OPS_SINCE, SESSION_OPS, TOPUP_OPS, TOPUP, TOPUP_STATUSES, TOPUP_WAITS, TOPUP_NETWORK_STATES, opAllowed, resultFor, LOGIN_METHODS, loginMethodsFor } from './ops.js';
export { EvidenceBody, TOOL_COVERAGE, EVIDENCE_FIELDS_SINCE, evidenceBodyFor, evidenceFitsProto, signEvidence, verifyEvidence, answerHasher, splitProviderEvidence, createEvidenceAssembler } from './evidence.js';
export { DICTATION, AUDIO_TYPES, audioType, isSpokenText, createDictationReader } from './dictation.js';
export { PICTURE, PICTURE_PARTS_MAX, splitPicture, createPictureAssembler, pictureInfo } from './pictures.js';
export { CAPTCHA, CaptchaPayload, createCaptchaReader } from './captcha.js';
export { STUDIO, STUDIO_OPS, STUDIO_PARTS_MAX } from './studio.js';
export { ERROR_REPORT, appVersionOf, appSystemOf, errorKindOf } from './error-report.js';
export { SIGHT, readPicture, checkSight, checkPictures, sightPart, sightTokens } from './sight.js';
export { T, check } from './schema.js';
export { makeFakeQuote, parseFakeQuote } from './fake-quote.js';

export { PHALA_STABLE_SINCE } from './phala-rule.js';
