// NEAR AI model machines on AMD SEV-SNP (policy 2026-12-20: accepted like Tinfoil's), pure: shared by the gateway's
// check and the client re-check, as near-verify.js, which calls verifySnpModel for a report without an Intel quote.
// @nearai/inference-sdk 0.4.0 (pinned) knows only TDX; 0.5.0 verifies these machines but fetches from AMD by itself
// (classical TLS, the machine's own clock), so it can serve neither the gateway (I8) nor an offline re-check. This
// file makes the same checks (read in the SDK's public source, tag v0.5.0) and more:
//   cpu          amd-snp.js: AMD's chain, CRL, the chip's certificate, the report's signature and guest policy;
//                reported, committed and launch TCB at or above NEAR's published floor (NEAR_SNP_FLOOR). The floor only
//                refuses: the verdict is G4's, from the signed TCB policy (amd_sev_snp, R-G6), none → refused;
//   nonce, binding   REPORT_DATA = signing key (32 bytes) ‖ nonce; signing public key = signing address;
//   gpu          NVIDIA NRAS over the same nonce (as TDX; not bound to the AMD report itself, as on TDX);
//   measurement  launch measurement (the OS image with its vCPU shape) → near-model-os `sev-snp:<hex>`; HOST_DATA = sha256 of dstack's
//                mr_config, whose compose_hash = sha256(app_compose) → near-model-compose and near-model-workload.
// Weaker than TDX, by construction: SNP has no runtime registers, so nothing after launch is measured; HOST_DATA is set
// by the host and enforced by the measured OS at boot. Two consequences are handled here:
//   - which KMS gave the machine its keys is not proven (mr_config only says 'kms'): a host running the genuine image
//     and compose against a KMS of its own would know the model key. That key is derived by NEAR's KMS for the app and
//     is the same on all its machines, so it is pinned in near-model-workload (`;key=`): another KMS cannot produce
//     it. The pin is as good as the review that first recorded it; a key NEAR rotates needs a new signed entry;
//   - the running workload is the compose itself: snpDeploymentCheck refuses the forms known to start something else or
//     let the operator steer the model proxy or engine. It is a filter, not a proof: the signed list pins the exact
//     compose, and its review (services/provider-tee near-provenance) is what vouches for it.
import crypto from 'node:crypto';
import { parseDocument } from 'yaml';
import { CheckFailed } from './errors.js';
import { amdTurinRoots, readTurinReport, verifyAmdCollateral, verifySnpReport } from './amd-snp.js';

const need = (c, term, reason) => {
  if (!c) throw new CheckFailed(term, reason);
};
const lower = (s) => String(s ?? '').toLowerCase().replace(/^0x/, '');
const sha256hex = (...parts) => {
  const h = crypto.createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest('hex');
};
const isHex = (s, bytes) => typeof s === 'string' && new RegExp(`^(0x)?[0-9a-fA-F]{${bytes * 2}}$`).test(s);

/**
 * NEAR's own floor for its machines' CPU (EPYC 9005 C1), as its SDK 0.5.0 enforces it: SEV firmware 1.58.10 and
 * microcode 0x0B002176, the levels AMD names for CVE-2026-0462 (AMD-SB-3059: TCB[SNP] = 0x8) and CVE-2026-40671
 * (AMD-SB-3061). Refuse only: it can never make a machine acceptable without the signed minimum, and a signed `turin`
 * minimum set lower (it is shared with other providers) never lowers it for NEAR.
 */
export const NEAR_SNP_FLOOR = Object.freeze({ fmc_spl: 1, bl_spl: 3, tee_spl: 3, snp_spl: 8, ucode_spl: 118 });
/** reported, committed and launch TCB (parseSnpReport's, Turin) at or above the floor, or CheckFailed('cpu'). */
export function requireFloor(snp) {
  for (const k of ['reported_tcb', 'committed_tcb', 'launch_tcb']) for (const [spl, min] of Object.entries(NEAR_SNP_FLOOR)) need(snp?.[k]?.[spl] >= min, 'cpu', `snp_floor:${spl}`);
}
/** The container that holds the model's signing key and answers for one model (MODEL_NAME). */
export const MODEL_PROXY_REPO = 'nearaidev/vllm-proxy-rs';
const MAX_ATTESTATION_HEX = 2 * 1024 * 1024;

/** A model report without an Intel quote that carries a dstack attestation. Anything with a quote stays on TDX's path. */
export const isSnpReport = (a) => !!a && typeof a === 'object' && a.intel_quote === '' && typeof a.dstack_attestation === 'string' && a.dstack_attestation !== '';

/**
 * dstack's attestation envelope (SCALE: version 0, platform 3 = SEV-SNP) → { report, mrConfig, reportData }. The
 * certificates, runtime events and config it may carry are read past and never used: nothing on SNP proves them.
 */
export function decodeDstackSnp(hex) {
  need(typeof hex === 'string' && hex.length <= MAX_ATTESTATION_HEX && hex.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(hex), 'cpu', 'snp_envelope');
  const b = Buffer.from(hex, 'hex');
  need(b[0] === 0x00 && b[1] === 0x03, 'cpu', 'snp_envelope'); // a TDX or unknown platform without a quote: refused
  let o = 2;
  const take = (n) => {
    need(o + n <= b.length, 'cpu', 'snp_envelope');
    return b.subarray(o, (o += n));
  };
  const compact = () => {
    const first = take(1)[0];
    const mode = first & 3;
    if (mode === 0) return first >> 2;
    if (mode === 1) return (first | (take(1)[0] << 8)) >>> 2;
    need(mode === 2, 'cpu', 'snp_envelope');
    const r = take(3);
    return (first | (r[0] << 8) | (r[1] << 16) | (r[2] << 24)) >>> 2;
  };
  const bytes = () => take(compact());
  const report = bytes();
  for (let n = compact(); n > 0; n--) bytes(); // certificates
  const mrConfig = bytes();
  for (let n = compact(); n > 0; n--) {
    bytes(); // runtime event: name, payload
    bytes();
  }
  const reportData = take(64);
  bytes(); // config
  need(o === b.length, 'cpu', 'snp_envelope');
  return { report: Buffer.from(report), mrConfig: Buffer.from(mrConfig), reportData: Buffer.from(reportData) };
}

const hexBytes = (h) => {
  need(typeof h === 'string' && h.length <= 131072 && h.length % 2 === 0 && /^[0-9a-f]+$/.test(h), 'cpu', 'collateral_format');
  return Buffer.from(h, 'hex');
};
/** Which AMD certificate and CRL a report needs: the collateral key and the KDS query (AMD's and its mirrors'). */
export function snpCollateralKeyOf(report) {
  const { chip, parsed } = readTurinReport(report);
  const t = parsed.reported_tcb;
  const id = chip.toString('hex');
  return {
    tee: 'snp',
    key: `snp:turin:${id}:${[t.fmc_spl, t.bl_spl, t.tee_spl, t.snp_spl, t.ucode_spl].join('.')}`,
    vcekPath: `/vcek/v1/Turin/${id}?fmcSPL=${t.fmc_spl}&blSPL=${t.bl_spl}&teeSPL=${t.tee_spl}&snpSPL=${t.snp_spl}&ucodeSPL=${t.ucode_spl}`,
    crlPath: '/vcek/v1/Turin/crl',
    /** Throws unless { vcek, crl } (hex) verify for this report at `at`: so a mirror's bad answer is never cached. */
    check: (c, at) => void verifyAmdCollateral({ report, vcek: hexBytes(c?.vcek), crl: hexBytes(c?.crl), at }),
  };
}

const depFail = (reason) => {
  throw new CheckFailed('measurement', reason);
};
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
/** Image of the inference engine (and its router). */
export const ENGINE_REPO = 'nearaidev/vllm';
// What NEAR's two composes of 2026-12-20 use. Any other key is refused until it has been looked at.
const SERVICE_KEYS = new Set(['image', 'container_name', 'restart', 'entrypoint', 'command', 'volumes', 'environment', 'logging', 'labels', 'tmpfs', 'depends_on', 'ports', 'configs', 'stop_grace_period', 'healthcheck', 'user', 'privileged', 'runtime', 'ipc', 'ulimits', 'init', 'cap_drop', 'security_opt', 'shm_size', 'deploy', 'cap_add', 'mem_limit', 'networks', 'read_only', 'network_mode', 'pid', 'extra_hosts']);
const TOP_KEYS = new Set(['services', 'configs', 'volumes', 'networks', 'name', 'version']);
const HOST_MOUNTS = new Set(['/var/run/dstack.sock:/var/run/dstack.sock', '/var/lib/docker/containers:/var/lib/docker/containers:ro']);
/** The only settings of the model proxy an operator's value may fill: credentials. */
const PROXY_OPERATOR_ENV = new Set(['CLOUD_API_USAGE_TOKEN', 'TOKEN', 'WEB_CONTEXT_SEARCH_API_KEY']);
const LOADER_ENV = /^(LD_|DYLD_|PYTHON|NODE_|BASH_|PERL|RUBY|JAVA_|PATH$|ENV$|IFS$)/;
/** Compose variables ($X, ${X...}, nested too; `$$` is a literal dollar) used in a value. */
const variablesIn = (v) => [...JSON.stringify(v ?? null).replaceAll('$$', '').matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);

/**
 * The compose of an SNP machine, the only record of what runs there: every service has an image pinned by digest (not
 * overridable by the operator); only known keys (so no build, extends, include, env_file, profiles, secrets, devices);
 * no compose manager; named volumes and two known host paths only; operator variables only in labels, configs and
 * environment, never in the engine's, and only credentials in the model proxy's; neither mounts a config that holds one;
 * NEAR's proxy serves the route's model. Not judged here, left to the person who reviews the compose before its hash is
 * listed: ipc, cap_add, security_opt and the pre-launch script.
 * → { workload }. imageRef: near-verify.js's (passed in: that module imports this one).
 */
export function snpDeploymentCheck(appCompose, model, { imageRef, managerRepo }) {
  let ac;
  let dc;
  try {
    ac = JSON.parse(appCompose);
    const doc = parseDocument(ac.docker_compose_file, { merge: true });
    if (doc.errors.length || doc.warnings.length) throw new Error('yaml'); // duplicate keys, unknown tags (!reset)
    dc = doc.toJS();
  } catch {
    depFail('compose_parse');
  }
  if (!isObj(ac) || ac.runner !== 'docker-compose') depFail('compose_runner');
  if (ac.init_script) depFail('compose_init_script');
  const allowed = ac.allowed_envs ?? [];
  // A variable that steers Compose, Docker or a loader itself is no plain setting
  if (!Array.isArray(allowed) || !allowed.every((n) => typeof n === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(n) && !/^(COMPOSE_|DOCKER_)/.test(n) && (n === 'ENV' || !LOADER_ENV.test(n)))) depFail('compose_allowed_envs');
  const operator = (v) => variablesIn(v).some((n) => allowed.includes(n));
  if (!isObj(dc)) depFail('compose_parse');
  for (const k of Object.keys(dc)) if (!TOP_KEYS.has(k) && !k.startsWith('x-')) depFail('compose_key');
  for (const k of ['services', 'configs', 'volumes', 'networks']) if (dc[k] != null && !isObj(dc[k])) depFail('compose_parse');
  for (const c of Object.values(dc.configs ?? {})) if (!isObj(c) || typeof c.content !== 'string' || Object.keys(c).length !== 1) depFail('compose_configs');
  for (const v of Object.values(dc.volumes ?? {})) if (v != null && !(isObj(v) && Object.keys(v).length === 0)) depFail('compose_volumes');
  const services = Object.values(dc.services ?? {});
  if (services.length === 0) depFail('no_workload');
  let serves = 0;
  for (const cfg of services) {
    if (!isObj(cfg) || typeof cfg.image !== 'string') depFail('image_missing');
    for (const k of Object.keys(cfg)) if (!SERVICE_KEYS.has(k)) depFail('compose_key');
    const { repo } = imageRef(cfg.image, allowed);
    if (repo === managerRepo) depFail('snp_compose_manager');
    if (cfg.volumes != null && !Array.isArray(cfg.volumes)) depFail('compose_volumes');
    for (const v of cfg.volumes ?? []) {
      if (HOST_MOUNTS.has(v)) continue;
      const m = typeof v === 'string' ? /^([A-Za-z0-9][A-Za-z0-9_.-]*):\/[A-Za-z0-9_./-]+(:ro)?$/.exec(v) : null;
      if (!m || !Object.hasOwn(dc.volumes ?? {}, m[1])) depFail('compose_volumes');
    }
    for (const k of ['pid', 'network_mode']) if (cfg[k] != null && !/^service:[A-Za-z0-9_.-]+$/.test(cfg[k])) depFail('compose_host_namespace');
    if (cfg.privileged != null && cfg.privileged !== false && repo !== MODEL_PROXY_REPO) depFail('compose_privileged');
    if (cfg.deploy != null && !(isObj(cfg.deploy) && Object.keys(cfg.deploy).every((k) => k === 'resources'))) depFail('compose_deploy');
    const { environment, labels, ...rest } = cfg;
    if (operator(rest) || operator(Object.keys(isObj(labels) ? labels : {}))) depFail('compose_operator_value');
    // [name, value]; an entry without a value takes the operator's environment: refused
    const env = Array.isArray(environment) ? environment.map((x) => (typeof x === 'string' && x.indexOf('=') > 0 ? [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)] : depFail('compose_environment'))) : environment == null ? [] : isObj(environment) ? Object.entries(environment) : depFail('compose_environment');
    const names = env.map(([k]) => k);
    if (env.some(([k, v]) => v == null || typeof v === 'object' || variablesIn(k).length) || new Set(names).size !== names.length) depFail('compose_environment');
    for (const [k, v] of env) if (operator(v) && (LOADER_ENV.test(k) ? k !== 'ENV' : repo === ENGINE_REPO || (repo === MODEL_PROXY_REPO && !PROXY_OPERATOR_ENV.has(k)))) depFail('compose_operator_value');
    // a config file is as good as a setting or a command: the engine and the proxy mount none an operator fills
    if (cfg.configs != null && (repo === ENGINE_REPO || repo === MODEL_PROXY_REPO)) {
      for (const c of Array.isArray(cfg.configs) ? cfg.configs : depFail('compose_configs')) {
        const name = isObj(c) ? c.source : c;
        if (typeof name !== 'string' || !Object.hasOwn(dc.configs ?? {}, name)) depFail('compose_configs');
        if (operator(dc.configs[name].content)) depFail('compose_operator_value');
      }
    }
    if (repo === MODEL_PROXY_REPO && env.some(([k, v]) => k === 'MODEL_NAME' && v === model)) serves++;
  }
  if (serves !== 1) depFail('model_not_in_compose');
  return { workload: `app-compose@${sha256hex(appCompose)};manager=none` };
}

/** dstack's mr_config, bound by HOST_DATA, → { compose, instance }. Throws CheckFailed('measurement'). */
function mrConfigOf(bytes, hostData) {
  if (sha256hex('dstack-mr-config-v3:\0', bytes) !== hostData) depFail('snp_host_data');
  let c;
  try {
    c = JSON.parse(bytes.toString('utf8'));
  } catch {
    depFail('snp_mr_config');
  }
  if (c?.version !== 3 || c.key_provider !== 'kms' || !isHex(c.compose_hash, 32) || !/^[0-9a-f]{16,128}$/.test(lower(c.instance_id))) depFail('snp_mr_config');
  return { compose: lower(c.compose_hash), instance: lower(c.instance_id) };
}

/**
 * verifySnpModel({ raw, nonce, amdCollateral, gpu, at, model, signingAlgo, imageRef, managerRepo, gpuInputsOf }) →
 *   verifyModel's result, with `cpu` (G4's sev-snp facts) instead of a TDX tcb. Called by verifyModel only.
 * amdCollateral(keyInfo) → { vcek, crl } (hex, DER): fetched by the gateway, or the copy in the evidence. roots: tests
 * only (verifyModel never passes it: AMD's pinned chain).
 */
export async function verifySnpModel({ raw: a, nonce, amdCollateral, gpu, at, model, signingAlgo, imageRef, managerRepo, gpuInputsOf, roots = amdTurinRoots() }) {
  need(isSnpReport(a), 'cpu', 'snp_envelope');
  need(a.signing_algo === signingAlgo, 'protocol', 'signing_algo');
  need(isHex(a.signing_address, 32), 'binding', 'signing_address');
  need(isHex(a.request_nonce, 32) && lower(a.request_nonce) === lower(nonce), 'nonce', 'model_not_echoed');
  const key = lower(a.signing_address);
  need(isHex(a.signing_public_key, 32) && lower(a.signing_public_key) === key, 'binding', 'model_key');
  // A compose manager's log needs a runtime register to prove it: on SNP nothing does (NEAR's SDK refuses it too).
  need(a.compose_manager_attestation == null, 'measurement', 'snp_compose_manager');

  const env = decodeDstackSnp(a.dstack_attestation);
  const c = await amdCollateral(snpCollateralKeyOf(env.report));
  const v = verifySnpReport({ report: env.report, vcek: hexBytes(c?.vcek), crl: hexBytes(c?.crl), at, roots });
  requireFloor(v.snp);

  need(v.report_data === env.reportData.toString('hex'), 'binding', 'snp_report_data');
  need(a.report_data == null || lower(a.report_data) === v.report_data, 'binding', 'snp_report_data');
  need(v.report_data.slice(0, 64) === key, 'binding', 'snp_signing_key');
  need(v.report_data.slice(64) === lower(nonce), 'nonce', 'snp_nonce');

  need(typeof a.nvidia_payload === 'string', 'gpu', 'no_gpu_evidence');
  const inputs = gpuInputsOf(a.nvidia_payload);
  need(inputs.nonce === lower(nonce), 'nonce', 'gpu_not_echoed');
  const g = await gpu(inputs);
  need(Number.isSafeInteger(g?.count) && g.count >= 1 && g.count === inputs.evidenceList.length, 'gpu', 'not_verified');

  need(!/^0+$/.test(v.measurement), 'measurement', 'snp_launch_measurement');
  const mr = mrConfigOf(env.mrConfig, v.host_data);
  let info = a.info?.tcb_info;
  if (typeof info === 'string') {
    try {
      info = JSON.parse(info);
    } catch {
      info = null;
    }
  }
  need(typeof info?.app_compose === 'string', 'measurement', 'app_compose');
  need(sha256hex(info.app_compose) === mr.compose, 'measurement', 'model_compose_hash');
  const { workload } = snpDeploymentCheck(info.app_compose, model, { imageRef, managerRepo });
  return {
    key,
    instance: mr.instance,
    signer: { signingAlgo, signingAddress: key },
    compose: mr.compose,
    os: `sev-snp:${v.measurement}`, // never equal to a TDX image's MRTD:RTMR0:RTMR1:RTMR2
    cpu: { kind: 'sev-snp', verified: true, snp: v.snp },
    gpu: { count: g.count, models: g.models, arch: inputs.arch, tokens: g.tokens, keys: g.keys ?? null, crl: g.crl ?? null },
    manager: null,
    workload: `${model}|${workload};key=${key}`, // the key pinned: see the KMS note above
    tcb_grace_until: null, // the AMD grace is G4's
  };
}
