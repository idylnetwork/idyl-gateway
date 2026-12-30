// NEAR AI verification, pure (no network of its own): shared by the gateway's check (near.js) and the client re-check
// (R-K2, recheck in near.js). Built on @nearai/inference-sdk 0.4.0 (pinned; MIT), called with IDYL's own verifiers so
// that nothing in it opens a connection:
//   - tdxQuote: Intel DCAP through the verifier (packages/idyl-verify/src/quote/dcap.js) over @phala/dcap-qvl 0.7.5,
//     collateral supplied by the caller (fetched from Phala's PCCS over hybrid TLS, or the copy in the evidence);
//     its full report (MRTD, RTMR0-3, TCB with evaluation number and out_of_date_since) is kept per quote for G4;
//   - gpuEvidence: NVIDIA NRAS v4 (src/nras.js), bound to the same nonce, tokens kept for the evidence;
//   - deployment: the compose checks of an earlier IDYL reference client (gatewayDeployment,
//     modelDeployment) that need no GitHub: every image pinned by digest and not overridable by an allowed env, only
//     known image repositories in the gateway, a signed compose-manager log from the same configuration, manager image
//     from nearaidev/compose-manager. Sigstore/GitHub build provenance is not checked here (GitHub refuses hybrid-only
//     TLS): it runs in the review before an AcceptedList is signed (services/provider-tee bin/near-provenance.mjs), on
//     the compose hashes and compose-manager image the list then pins, and for values that only a signed build rule lets in, from
//     Docker Hub's copies of the proofs (build-rule.js).
// The SDK checks: quote report_data binding (gateway: sha256(signing address ‖ TLS SPKI) ‖ nonce; model: signing
// address ‖ nonce), debug off, app_compose ↔ MRCONFIGID, event log replay ↔ RTMR3, model public key = signing address,
// compose-manager actions hash ↔ its quote, NVIDIA payload nonce = client nonce.
// Model machines on AMD SEV-SNP (no Intel quote) do not go through the SDK at all: near-snp.js.
// The TCB verdict is G4's (evalTcb with the AcceptedList's policy): the SDK is given every status so it never decides.
import crypto from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { verifyGatewayAttestation, verifyModelAttestation, VerificationError } from '@nearai/inference-sdk';
let modelSdk = verifyModelAttestation;
/** Tests only (`node --test`): stand in for the SDK's model verification (e.g. one that lets a spliced log through). */
export const TEST_HOOKS = Object.freeze({
  setModelSdk(fn) {
    if (!process.env.NODE_TEST_CONTEXT) throw new Error('test hook outside node --test');
    modelSdk = fn ?? verifyModelAttestation;
  },
});
import { createDcapQuoteVerifier } from '../../idyl-verify/src/quote/dcap.js';
import { evalTcb } from '../../idyl-protocol/src/tcb.js';
import { graceEnd } from './g4.js';
import { CheckFailed } from './errors.js';
import { loadQvl } from './dcap-qvl.js';
import { collateralKeyOf, deserializeCollateral } from './near-collateral.js';
import { isSnpReport, verifySnpModel } from './near-snp.js';

export const SIGNING_ALGO = 'ed25519';
export const E2EE_VERSION = 4;
const SDK_TCB_ALL = ['UpToDate', 'SWHardeningNeeded', 'ConfigurationNeeded', 'ConfigurationAndSWHardeningNeeded', 'OutOfDate', 'OutOfDateConfigurationNeeded', 'TDRelaunchAdvised', 'TDRelaunchAdvisedConfigurationNeeded', 'Revoked'];
const HEX64 = /^[0-9a-f]{64}$/;

// Images of the reference client (near.mjs PROVENANCE keys and GATEWAY_THIRD_PARTY).
export const GATEWAY_IMAGES_NEAR = Object.freeze(['nearaidev/cloud-api', 'nearaidev/cvm-ingress', 'nearaidev/compose-manager', 'nearaidev/compose-manager-otelcol']);
export const GATEWAY_IMAGES_THIRD_PARTY = Object.freeze(['alpine', 'otel/opentelemetry-collector-contrib']);
export const COMPOSE_MANAGER_REPO = 'nearaidev/compose-manager';

const lower = (s) => String(s ?? '').toLowerCase().replace(/^0x/, '');
const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Map any failure (SDK VerificationError/ApiError, our CheckFailed in its cause chain) to a G4 CheckFailed. */
export function toCheckFailed(e, fallbackTerm = 'internal') {
  for (let x = e, i = 0; x && i < 10; x = x.cause, i++) if (x instanceof CheckFailed) return x;
  const code = e?.failure?.code;
  if (typeof code === 'string') {
    const reason = code.replace(/\./g, '_');
    if (code === 'binding.nonce_mismatch' || code === 'api.nonce_mismatch') return new CheckFailed('nonce', reason);
    if (code.startsWith('quote.') || code === 'policy.debug_enabled' || code === 'policy.tcb_status_not_allowed') return new CheckFailed('cpu', reason);
    if (code.startsWith('gpu.') || code === 'policy.gpu_evidence_required') return new CheckFailed('gpu', reason);
    if (code.startsWith('binding.')) return new CheckFailed('binding', reason);
    if (code.startsWith('measurement.')) return new CheckFailed('measurement', reason); // not a quarantine: crypto
    if (code.startsWith('provenance.')) return new CheckFailed('measurement', reason);
    if (code.startsWith('api.')) return new CheckFailed('fetch', reason);
  }
  return new CheckFailed(fallbackTerm, 'verify_error');
}

// ---- wire decoding (Cloud API snake_case → the SDK's evidence shape; mirrors the SDK's boundaries/cloud-api.ts) ----
const need = (c, term, reason) => {
  if (!c) throw new CheckFailed(term, reason);
};
const isHex = (s, bytes) => typeof s === 'string' && /^(0x)?[0-9a-fA-F]+$/.test(s) && (bytes == null ? s.replace(/^0x/, '').length % 2 === 0 : s.replace(/^0x/, '').length === bytes * 2);

function evidenceOf(a) {
  need(a && typeof a === 'object' && !Array.isArray(a), 'protocol', 'report_shape');
  need(a.signing_algo === SIGNING_ALGO, 'protocol', 'signing_algo');
  need(isHex(a.signing_address, 32), 'binding', 'signing_address');
  need(isHex(a.request_nonce, 32), 'nonce', 'request_nonce');
  need(typeof a.intel_quote === 'string' && isHex(a.intel_quote), 'cpu', 'intel_quote');
  need(typeof a.event_log === 'string' || Array.isArray(a.event_log), 'measurement', 'event_log');
  let tcbInfo = a.info?.tcb_info;
  if (typeof tcbInfo === 'string') {
    try {
      tcbInfo = JSON.parse(tcbInfo);
    } catch {
      tcbInfo = null;
    }
  }
  need(typeof tcbInfo?.app_compose === 'string', 'measurement', 'app_compose');
  return {
    nonce: a.request_nonce,
    signer: { signingAlgo: a.signing_algo, signingAddress: a.signing_address },
    intelQuote: a.intel_quote,
    eventLog: a.event_log,
    appCompose: tcbInfo.app_compose,
  };
}

/** Gateway report JSON (as received) → the SDK's GatewayAttestation. Throws CheckFailed. */
export function decodeGatewayReport(json) {
  const a = json?.gateway_attestation;
  const ev = evidenceOf(a);
  need(typeof a.report_data === 'string', 'binding', 'report_data');
  need(a.tls_cert_fingerprint == null || isHex(a.tls_cert_fingerprint, 32), 'binding', 'tls_fingerprint');
  return { ...ev, reportedQuoteData: a.report_data, ...(a.tls_cert_fingerprint == null ? {} : { spkiFingerprint: a.tls_cert_fingerprint }) };
}

/** One model attestation object (as received) → the SDK's ModelAttestation. Throws CheckFailed. */
export function decodeModelReport(a) {
  const ev = evidenceOf(a);
  const out = { ...ev };
  if (a.signing_public_key != null) {
    need(isHex(a.signing_public_key), 'binding', 'signing_public_key');
    out.signingPublicKey = a.signing_public_key;
  }
  if (a.report_data != null) out.reportedQuoteData = a.report_data;
  if (a.nvidia_payload != null) out.nvidiaPayload = a.nvidia_payload;
  const cm = a.compose_manager_attestation;
  if (cm != null) {
    need(Array.isArray(cm.actions) && typeof cm.actions_hash === 'string' && typeof cm.nonce === 'string' && typeof cm.quote === 'string', 'measurement', 'compose_manager_shape');
    out.composeManagerAttestation = {
      actions: cm.actions,
      actionsHash: cm.actions_hash,
      nonce: cm.nonce,
      intelQuote: cm.quote,
      eventLog: cm.event_log,
      ...(cm.report_data == null ? {} : { reportedQuoteData: cm.report_data }),
    };
  }
  return out;
}

// ---- quote verifier for the SDK ------------------------------------------------------------------------------------

/**
 * createQuoteVerifier({ collateralFor, at, qvl }) → { verify (SDK TdxQuoteVerifier), reports: Map(quoteHex → G0 report),
 * collateral: Map(key → serialized), amdCollateral(keyInfo) (SEV-SNP machines) }. collateralFor(keyInfo) → serialized collateral (network or evidence).
 */
export function createQuoteVerifier({ collateralFor, at, qvl = loadQvl() }) {
  const reports = new Map();
  const collateral = new Map();
  const dcap = createDcapQuoteVerifier({
    qvl,
    now: at,
    collateralSource: async (raw) => {
      const k = collateralKeyOf(raw, qvl);
      const s = await collateralFor(k);
      collateral.set(k.key, s);
      return deserializeCollateral(s);
    },
  });
  async function verify(quoteHex) {
    const hex = lower(quoteHex);
    let rep;
    try {
      rep = await dcap.verify(hex);
    } catch (e) {
      for (let x = e, i = 0; x && i < 5; x = x.cause, i++) if (x instanceof CheckFailed) throw x;
      throw new CheckFailed('cpu', 'quote_refused');
    }
    let td;
    try {
      td = qvl.Quote.parse(Buffer.from(hex, 'hex')).report.asTd10();
    } catch {
      td = null;
    }
    if (!td) throw new CheckFailed('cpu', 'not_tdx');
    reports.set(hex, rep);
    return {
      tcbStatus: rep.tcb.status,
      advisoryIds: [...rep.tcb.advisory_ids],
      debugEnabled: (Buffer.from(td.tdAttributes)[0] & 0x01) !== 0,
      reportData: Buffer.from(rep.report_data, 'hex'),
      mrConfigId: Buffer.from(td.mrConfigId),
      rtMr3: Buffer.from(rep.rtmr3, 'hex'),
    };
  }
  /** AMD's certificate and CRL for an SNP report (near-snp.js), kept for the evidence like Intel's collateral. */
  async function amdCollateral(k) {
    const s = await collateralFor(k);
    collateral.set(k.key, s);
    return s;
  }
  return { verify, reports, collateral, amdCollateral };
}

/** R-P6 H3: the OS image registers of a verified quote, MRTD:RTMR0:RTMR1:RTMR2 (hex). */
export const osMeasurement = (rep) => [rep.mrtd, rep.rtmr0, rep.rtmr1, rep.rtmr2].join(':');

// ---- deployment checks (port of the reference, without GitHub provenance) ------------------------------------------
const depFail = (reason) => {
  throw new CheckFailed('measurement', reason);
};

/** Image reference of a compose service: { repo, digest }. ${VAR:-default} only if VAR is not operator-settable. */
export function imageRef(raw, allowedEnvs = []) {
  let image = raw;
  const v = /^\$\{([A-Z0-9_]+):-([^}]+)\}$/.exec(raw || '');
  if (v) {
    // dstack also takes entries of the form 'NAME: spec'
    if (allowedEnvs.some((e) => String(e).split(':')[0].trim() === v[1])) depFail('image_overridable');
    image = v[2];
  }
  if (!image || image.includes('$')) depFail('image_variable');
  image = image.replace(/^(?:index\.|registry-1\.)?docker\.io\//, ''); // Docker Hub's names: one repository, one name
  const m = /^([a-z0-9][a-z0-9._/-]*?)(?::[\w.-]+)?@(sha256:[0-9a-f]{64})$/.exec(image);
  if (!m) depFail('image_not_pinned');
  return { repo: m[1], digest: m[2] };
}

function composeServices(appCompose) {
  let ac;
  let dc;
  try {
    ac = JSON.parse(appCompose);
    dc = parseYaml(ac.docker_compose_file);
  } catch {
    depFail('compose_parse');
  }
  const allowed = Array.isArray(ac?.allowed_envs) ? ac.allowed_envs : [];
  return { services: Object.entries(dc?.services ?? {}), allowed };
}

/** Gateway compose: only NEAR's own images and the two pinned third-party bases; cloud-api present. */
export function gatewayDeploymentCheck(d) {
  const { services, allowed } = composeServices(d.appCompose);
  const images = {};
  for (const [svc, cfg] of services) {
    if (!cfg?.image) continue;
    const { repo, digest } = imageRef(cfg.image, allowed);
    if (!GATEWAY_IMAGES_NEAR.includes(repo) && !GATEWAY_IMAGES_THIRD_PARTY.includes(repo)) depFail('gateway_unknown_image');
    images[svc] = `${repo}@${digest}`;
  }
  if (!Object.values(images).some((x) => x.startsWith('nearaidev/cloud-api@'))) depFail('gateway_no_cloud_api');
  return images;
}

/**
 * P4 / R-P6 H2: what the model CVM runs now, from its compose manager's quote-bound action log (the SDK checks
 * sha256(actions) = actions_hash = report_data[0:32] of the compose manager's quote, its RTMR3 and that it is the
 * model's app, before the deployment verifier runs; verifyModel also requires the same instance-id). Replayed per
 * (file, service) to the version it runs, a version being the file's sha256 and the repository commit it came from
 * (files it references by relative path change with the commit): compose_up sets the listed services (none listed:
 * the whole file, `*`, clearing the rest); compose_down removes the listed services (none listed: the whole file) and
 * a subset stopped out of a whole-file up is kept visible as `!service`; compose_stage only stages; docker_restart
 * (one container restarted as it was) changes nothing; any other action fails closed. → "file@sha256#commit[svc+svc],…"
 * sorted. The AcceptedList pins it per model (`near-model-workload` = "<route model>|<this>;manager=<image@digest>").
 * Throws CheckFailed.
 */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export function runningWorkload(actions) {
  const files = new Map(); // file → Map(service | '*' | '!service' → version)
  for (const a of Array.isArray(actions) ? actions : []) {
    if (!KNOWN_ACTIONS.has(a?.action)) depFail('workload_unknown_action'); // an action we cannot replay: fail closed
    if (a.action === 'docker_restart') {
      // A restart of an existing container (same image and configuration): the workload does not change. Seen live
      // 2026-12-16 on a NEAR DeepSeek machine the reference client accepts; refusing it would break a working
      // provider. Only the container name is checked.
      if (typeof a.container !== 'string' || !NAME.test(a.container)) depFail('workload_services');
      continue;
    }
    if (a.action !== 'compose_up' && a.action !== 'compose_down') continue;
    if (typeof a.file !== 'string' || !/^[A-Za-z0-9._/-]{1,200}$/.test(a.file)) depFail('workload_file');
    if (a.services != null && (!Array.isArray(a.services) || !a.services.every((x) => typeof x === 'string' && NAME.test(x)))) depFail('workload_services');
    const svcs = a.services?.length ? a.services : null;
    if (a.action === 'compose_down') {
      if (!svcs) files.delete(a.file);
      else if (files.has(a.file)) {
        const m = files.get(a.file);
        for (const x of svcs) {
          m.delete(x);
          if (m.has('*')) m.set(`!${x}`, m.get('*')); // stopped out of a whole-file up: visible, never silently "*"
        }
        if (m.size === 0) files.delete(a.file);
      }
      continue;
    }
    if (typeof a.file_sha256 !== 'string' || !HEX64.test(a.file_sha256.toLowerCase())) depFail('workload_digest');
    if (a.commit != null && (typeof a.commit !== 'string' || !/^[0-9a-f]{7,64}$/.test(a.commit.toLowerCase()))) depFail('workload_commit');
    const ver = `${a.file_sha256.toLowerCase()}#${a.commit ? a.commit.toLowerCase() : '-'}`;
    if (!files.has(a.file)) files.set(a.file, new Map());
    const m = files.get(a.file);
    if (!svcs) m.clear(); // the whole file (re)started at this version
    for (const x of svcs ?? ['*']) {
      m.delete(`!${x}`); // started again
      if (x !== '*' && m.get('*') === ver) m.delete(x); // at the whole file's version: one state, one measurement
      else m.set(x, ver);
    }
  }
  const groups = new Map(); // `file@version` → [services]
  for (const [f, m] of files) for (const [svc, ver] of m) groups.set(`${f}@${ver}`, [...(groups.get(`${f}@${ver}`) ?? []), svc]);
  if (groups.size === 0) depFail('no_workload');
  const out = [...groups].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([k, v]) => `${k}[${v.sort().join('+')}]`).join(',');
  if (out.length > WORKLOAD_MAX) depFail('workload_too_long'); // the AcceptedList measurement limit (4096) with the model
  return out;
}
const WORKLOAD_MAX = 3700; // + model (256) + '|' + ';manager=' + manager image (≤ 120): within 4096
const KNOWN_ACTIONS = new Set(['compose_manager_started', 'compose_stage', 'compose_up', 'compose_down', 'docker_restart']);

/** P4: both event logs (replayed to their quotes' RTMR3 by the SDK) name the same non-empty dstack instance-id. */
export function sameInstance(modelEventLog, managerEventLog) {
  const mi = runtimeEvent(modelEventLog, 'instance-id');
  const ci = runtimeEvent(managerEventLog, 'instance-id');
  return typeof mi === 'string' && /^[0-9a-f]{16,128}$/.test(mi) && mi === ci;
}

/** Model compose: every image pinned; compose-manager log from the same configuration; manager image NEAR's. */
export function modelDeploymentCheck(d) {
  const { services, allowed } = composeServices(d.appCompose);
  for (const [, cfg] of services) if (cfg?.image) imageRef(cfg.image, allowed);
  const cm = d.composeManager;
  if (!cm || !Array.isArray(cm.actions) || cm.actions.length === 0) depFail('no_compose_manager_log');
  if (cm.runtimeMeasurements?.composeHash == null || cm.runtimeMeasurements.composeHash !== d.runtimeMeasurements?.composeHash) depFail('compose_manager_other_machine');
  const started = [...cm.actions].reverse().find((a) => a?.action === 'compose_manager_started');
  if (!started?.image) depFail('compose_manager_no_image');
  const mgr = imageRef(started.image, []);
  if (mgr.repo !== COMPOSE_MANAGER_REPO) depFail('compose_manager_image');
  return { manager: `${mgr.repo}@${mgr.digest}`, workload: runningWorkload(cm.actions) };
}

// ---- GPU verifier for the SDK ----------------------------------------------------------------------------------------

/** NEAR's nvidia_payload → NRAS v4 inputs. Every GPU item: same arch, same nonce as the payload. Throws CheckFailed. */
export function gpuInputsOf(payload) {
  let p;
  try {
    p = JSON.parse(payload);
  } catch {
    throw new CheckFailed('gpu', 'payload_json');
  }
  const list = Array.isArray(p?.evidence_list) ? p.evidence_list : [];
  if (list.length === 0) throw new CheckFailed('gpu', 'no_gpu_evidence');
  const arch = p.arch;
  for (const g of list) {
    if (g?.arch !== undefined && g.arch !== arch) throw new CheckFailed('gpu', 'gpu_evidence_mismatch');
    if (g?.nonce !== undefined && lower(g.nonce) !== lower(p.nonce)) throw new CheckFailed('gpu', 'gpu_evidence_nonce');
    if (typeof g?.evidence !== 'string' || typeof g?.certificate !== 'string') throw new CheckFailed('gpu', 'gpu_evidence_format');
  }
  return { nonce: lower(p.nonce), arch, evidenceList: list.map((g) => ({ evidence: g.evidence, certificate: g.certificate })) };
}

/**
 * Payload (hex, lowercase) of a dstack runtime event in RTMR3, or null. Only call after the SDK replayed the log to the
 * quote's RTMR3: for runtime events (type 0x08000001) it recomputed each digest from the event name and payload, so the
 * value is quote-authenticated. Used for the CVM's instance-id: NEAR's model CVMs of one app share one signing key
 * (KMS-derived), so the key does not identify a machine.
 */
export function runtimeEvent(eventLog, name) {
  let ev = eventLog;
  if (typeof ev === 'string') {
    try {
      ev = JSON.parse(ev);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(ev)) return null;
  const hits = ev.filter((e) => e?.imr === 3 && e.event_type === 0x08000001 && e.event === name && typeof e.event_payload === 'string');
  return hits.length === 1 ? lower(hits[0].event_payload) : null;
}

/**
 * R-P3 build rule: which app of the provider's this machine runs and which key service gave it its keys, out of its own event log
 * (runtimeEvent: only after the replay to the quote). → { app_id, mr_kms, key_provider: '<name>:<id>' }, each null when it is not said once.
 */
export function machineFrom(eventLog) {
  let kp = null;
  try {
    const j = JSON.parse(Buffer.from(runtimeEvent(eventLog, 'key-provider'), 'hex').toString('utf8'));
    if (typeof j?.name === 'string' && typeof j.id === 'string') kp = `${j.name}:${j.id}`;
  } catch {
    /* null */
  }
  return { app_id: runtimeEvent(eventLog, 'app-id'), mr_kms: runtimeEvent(eventLog, 'mr-kms'), key_provider: kp };
}

// ---- gateway and model verification ---------------------------------------------------------------------------------

/**
 * verifyGateway({ json, nonce, observedSpki, quotes, tcbPolicy, at }) → { spki, signer, compose, os, tcb, images, text, from }
 * The gateway is common to every model machine: a failure here fails the whole check.
 */
export async function verifyGateway({ json, nonce, observedSpki, quotes, tcbPolicy, at }) {
  const attestation = decodeGatewayReport(json);
  if (lower(attestation.nonce) !== lower(nonce)) throw new CheckFailed('nonce', 'gateway_not_echoed');
  if (attestation.spkiFingerprint == null) throw new CheckFailed('binding', 'gateway_no_tls_fingerprint');
  let images = null;
  let v;
  try {
    v = await verifyGatewayAttestation({
      attestation,
      clientBinding: { nonce, spkiFingerprint: observedSpki },
      policy: { acceptedTcbStatuses: SDK_TCB_ALL },
      verifiers: { tdxQuote: quotes.verify, deployment: (d) => void (images = gatewayDeploymentCheck(d)) },
    });
  } catch (e) {
    throw toCheckFailed(e);
  }
  if (v.tlsBinding?.kind !== 'attested' || lower(v.tlsBinding.spkiFingerprint) !== lower(observedSpki)) throw new CheckFailed('binding', 'gateway_spki');
  const rep = quotes.reports.get(lower(attestation.intelQuote));
  if (!rep) throw new CheckFailed('cpu', 'gateway_quote_unrecorded');
  const t = evalTcb(tcbPolicy, rep.tcb, at, 'near');
  if (!t.ok) throw new CheckFailed('cpu', `gateway_tcb_${t.reason}`);
  const compose = sha256hex(v.deployment.appCompose);
  const rc = v.deployment.runtimeMeasurements?.composeHash;
  if (rc != null && lower(rc) !== compose) throw new CheckFailed('measurement', 'gateway_compose_hash');
  return { spki: lower(v.tlsBinding.spkiFingerprint), signer: lower(v.signer.signingAddress), compose, os: osMeasurement(rep), tcb: rep.tcb, images, tcb_grace_until: graceEnd(t), text: v.deployment.appCompose, from: machineFrom(attestation.eventLog) };
}

/**
 * verifyModel({ attestation (raw object), nonce, quotes, gpu (async (inputs) → { tokens, count, models }), tcbPolicy,
 *   at, model }) → { key, instance, compose, os, tcb | cpu, gpu: {count, models, arch, tokens}, manager, workload }
 * A machine on AMD SEV-SNP (no Intel quote, a dstack attestation instead) is verified by near-snp.js: `cpu` holds its
 * facts instead of `tcb`, and G4 judges them by the signed AMD minimum (none → refused).
 */
export async function verifyModel({ raw, nonce, quotes, gpu, tcbPolicy, at, model }) {
  const snp = isSnpReport(raw);
  const attestation = snp ? null : decodeModelReport(raw);
  if (!snp && lower(attestation.nonce) !== lower(nonce)) throw new CheckFailed('nonce', 'model_not_echoed');
  if (typeof model !== 'string' || !/^[A-Za-z0-9._/:-]{1,256}$/.test(model)) throw new CheckFailed('measurement', 'no_route_model'); // P4: pinned per model
  if (raw.model_name != null && raw.model_name !== model) throw new CheckFailed('measurement', 'model_name');
  if (snp) return verifySnpModel({ raw, nonce, amdCollateral: quotes.amdCollateral, gpu, at, model, signingAlgo: SIGNING_ALGO, imageRef, managerRepo: COMPOSE_MANAGER_REPO, gpuInputsOf });
  let gpuResult = null;
  let manager = null;
  let v;
  try {
    v = await modelSdk({
      attestation,
      clientBinding: { nonce },
      policy: { acceptedTcbStatuses: SDK_TCB_ALL, gpuEvidence: 'required' },
      verifiers: {
        tdxQuote: quotes.verify,
        deployment: (d) => void (manager = modelDeploymentCheck(d)),
        gpuEvidence: async (payload) => {
          const inputs = gpuInputsOf(payload);
          if (inputs.nonce !== lower(nonce)) throw new CheckFailed('nonce', 'gpu_not_echoed');
          const g = await gpu(inputs);
          gpuResult = { count: g.count, models: g.models, arch: inputs.arch, tokens: g.tokens, keys: g.keys ?? null, crl: g.crl ?? null };
        },
      },
    });
  } catch (e) {
    throw toCheckFailed(e);
  }
  if (v.gpuEvidence !== 'verified' || !gpuResult) throw new CheckFailed('gpu', 'not_verified');
  if (v.deploymentProvenance !== 'verified' || !manager) throw new CheckFailed('measurement', 'deployment_unchecked');
  const key = lower(v.signingPublicKey);
  if (!HEX64.test(key) || key !== lower(v.signer.signingAddress) || v.signer.signingAlgo !== SIGNING_ALGO) throw new CheckFailed('binding', 'model_key');
  const rep = quotes.reports.get(lower(attestation.intelQuote));
  if (!rep) throw new CheckFailed('cpu', 'model_quote_unrecorded');
  // The compose manager's own quote: same TCB policy (the reference required UpToDate).
  const cmQuote = attestation.composeManagerAttestation?.intelQuote;
  const cmRep = cmQuote && quotes.reports.get(lower(cmQuote));
  if (!cmRep) throw new CheckFailed('cpu', 'compose_manager_quote_unrecorded');
  const cmTcb = evalTcb(tcbPolicy, cmRep.tcb, at, 'near');
  if (!cmTcb.ok) throw new CheckFailed('cpu', `compose_manager_tcb_${cmTcb.reason}`);
  const compose = sha256hex(v.deployment.appCompose);
  const rc = v.deployment.runtimeMeasurements?.composeHash;
  if (rc != null && lower(rc) !== compose) throw new CheckFailed('measurement', 'model_compose_hash');
  // P4: the compose manager's log (the workload) is this machine's: same dstack instance-id as the model quote (both
  // event logs were replayed to their quotes' RTMR3 by the SDK), never another CVM of the same app
  if (!sameInstance(attestation.eventLog, attestation.composeManagerAttestation?.eventLog)) throw new CheckFailed('binding', 'compose_manager_other_instance');
  return {
    key,
    instance: runtimeEvent(attestation.eventLog, 'instance-id') ?? `quote:${sha256hex(lower(attestation.intelQuote)).slice(0, 40)}`,
    signer: { signingAlgo: v.signer.signingAlgo, signingAddress: key },
    compose,
    os: osMeasurement(rep),
    tcb: rep.tcb,
    gpu: gpuResult,
    manager: manager.manager,
    // P4: the route's model with the workload this machine runs (the model name NEAR reports is not authenticated;
    // the route's is what IDYL reviewed it for)
    // The running compose-manager image is pinned with it: NEAR's launcher can swap the manager image at runtime
    // while the model compose stays the same, and the reference proves that image on every check; IDYL cannot reach
    // GitHub per check (hybrid TLS), so a swapped manager needs a new review (bin/near-provenance.mjs) and list entry.
    // Limit (the reference has it too): the image name comes from the manager's own quoted log, not from RTMR3, so
    // this detects an honest swap; a manager that lies about its own image is not caught here.
    workload: `${model}|${manager.workload};manager=${manager.manager}`,
    tcb_grace_until: graceEnd(cmTcb), // R-G6: the compose manager's quote (the model's is G4's)
    text: v.deployment.appCompose, // R-P3 build rule: judged only when the list does not name its hash
    from: machineFrom(attestation.eventLog),
  };
}
