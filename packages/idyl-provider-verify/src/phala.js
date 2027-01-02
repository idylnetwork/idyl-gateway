// Phala (grade relay), the offline part shared by the gateway check (services/provider-tee src/providers/phala.js
// fetches the report, the worker session, the Intel collateral and the NVIDIA tokens over hybrid TLS) and the client
// re-check (R-K2): verifyEvidence re-verifies recorded evidence fully (PAP's gateway checks id-1..6 with
// @phala/aci-verifier's pure functions, the dcap verifier and our own code; the worker session and its GPUs), no
// network. G4 and the binding cover Phala's gateway enclave only (R-P2); the worker is pinned per request through an
// attested session id but is not bound to IDYL's nonce (R-P6).
import { computeSessionId, checkSessionApiVersion, checkSessionEvidence, verifyReportBinding, E2EE_V2_1_X25519 } from '@phala/aci-verifier';
import { createDcapQuoteVerifier, fixedCollateralSource } from '../../idyl-verify/src/quote/dcap.js';
import { evalTcb } from '../../idyl-protocol/src/tcb.js';
import { graceEnd } from './g4.js';
import { CheckFailed } from './errors.js';
import { verifyNrasTokens } from './nras.js';
import { loadQvl } from './dcap-qvl.js';
import { tdDebug, replayEventLog, dstackIdentity, custodyChain, sha256hex } from './phala-dstack.js';

export const PHALA_URL = 'https://inference.phala.com';
export const HOST = new URL(PHALA_URL).hostname;
/** How the GPU fact of a relay route is to be read (R-P2, R-P6): named in the evidence data. */
export const WORKER_SCOPE = 'worker session, not bound per request';
export const SESSION_MIN_LEFT_S = 120; // a session chosen at check time has at least this long left (reference)
// ... and at least this long when a request is sent on it. The receipt's served_at is the moment the gateway enclave decides to
// forward, not the end of the answer (ACI spec 7.3, read 2026-12-23), so this only has to cover the way there:
// longer than a connection may take (15 s), and asked again when it stands (services/provider-tee phala.js).
export const CHAT_MIN_LEFT_S = 23;
const SESSION_CLAIMS = ['tee_attested', 'tcb_up_to_date', 'no_unattested_accelerators', 'os_known_good'];

const fail = (term, reason) => {
  throw new CheckFailed(term, reason);
};
export function parseJson(text, term, reason) {
  try {
    return JSON.parse(typeof text === 'string' ? text : Buffer.from(text).toString('utf8'));
  } catch {
    return fail(term, reason);
  }
}

// ---- evidence data (R-K2) ----------------------------------------------------------------------------------------
// Collateral binary parts are base64 in the evidence (dcap-qvl keeps them as arrays of numbers).
const COLLATERAL_BIN = ['root_ca_crl', 'pck_crl', 'tcb_info_signature', 'qe_identity_signature'];
export function collateralToData(c) {
  const out = { ...c };
  for (const k of COLLATERAL_BIN) out[k] = Buffer.from(c[k]).toString('base64');
  return out;
}
export function collateralFromData(d) {
  if (!d || typeof d !== 'object') fail('cpu', 'collateral_missing');
  const out = { ...d };
  for (const k of COLLATERAL_BIN) {
    if (typeof d[k] !== 'string') fail('cpu', 'collateral_missing');
    out[k] = Array.from(Buffer.from(d[k], 'base64'));
  }
  return out;
}

/** The worker's raw evidence inside a session document (data: URI, base64 JSON). Throws CheckFailed('gpu'). */
export function workerEvidenceOf(session) {
  const data = session?.evidence?.data;
  const comma = typeof data === 'string' ? data.indexOf(',') : -1;
  if (comma < 0 || !data.slice(0, comma).endsWith(';base64')) fail('gpu', 'session_evidence_format');
  const w = parseJson(Buffer.from(data.slice(comma + 1), 'base64'), 'gpu', 'session_evidence_format');
  const payload = parseJson(w?.nvidia_payload ?? '', 'gpu', 'nvidia_payload_format');
  if (!Array.isArray(payload?.evidence_list) || payload.evidence_list.length === 0) fail('gpu', 'no_gpu_evidence');
  return { w, payload };
}

async function quoteOf(quoteHex, collateralData, now, qvl, term) {
  if (typeof quoteHex !== 'string') fail(term, 'no_quote');
  let q;
  try {
    q = await createDcapQuoteVerifier({ collateralSource: fixedCollateralSource(collateralFromData(collateralData)), now, qvl }).verify(quoteHex);
  } catch (e) {
    if (e instanceof CheckFailed) throw new CheckFailed(term, e.reason);
    fail(term, 'quote');
  }
  if (tdDebug(Buffer.from(quoteHex, 'hex'))) fail(term, term === 'cpu' ? 'debug' : 'worker_debug');
  return q;
}

/**
 * Verify recorded Phala evidence fully (the gateway's check and a client's re-check share this; no network).
 *   data: { gateway: { url, nonce, attestation (raw text), tls: { group, spki_sha256 }, collateral },
 *           worker: { scope, session_id, session (raw text), nras (NRAS answer), collateral } }
 *   opts: { now (ms: the check time, or the evidence's checked_at on a re-check), tcbPolicy (the worker's TCB is
 *           judged here; the gateway's by G4), jwks (NVIDIA's JWKS, fetched by the verifier itself), qvl }
 * Returns { facts, handle }. facts = everything G4 reads except nonce.at; throws CheckFailed(term, reason).
 */
export async function verifyEvidence(data, { now, tcbPolicy, jwks, qvl = loadQvl() } = {}) {
  const g = data?.gateway;
  const wk = data?.worker;
  if (!g || !wk) fail('fetch', 'evidence_incomplete');
  const nonce = g.nonce;
  if (typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce)) fail('nonce', 'format');
  const tls = g.tls ?? {};

  // -- gateway report and protocol (aci/1, E2EE v2.1) --
  const report = parseJson(g.attestation, 'fetch', 'attestation_not_json');
  if (report?.api_version !== 'aci/1') fail('protocol', 'aci_version');
  const att = report.attestation ?? {};
  const ks = att.workload_keyset;
  if (att.tee_type !== 'tdx') fail('cpu', 'tee_type');
  const ev = att.evidence ?? {};
  const e2ee = (Array.isArray(ks?.e2ee_public_keys) ? ks.e2ee_public_keys : []).filter((k) => k?.algo === E2EE_V2_1_X25519);
  const versions = report.service_capabilities?.supported_e2ee_versions;
  if (!Array.isArray(versions) || !versions.includes('2.1') || e2ee.length !== 1 || !/^[0-9a-f]{64}$/.test(e2ee[0].public_key ?? '')) fail('protocol', 'no_e2ee_v2_1');

  // -- cpu: the gateway's TDX quote at `now` (TCB judged by G4) --
  const q = await quoteOf(ev.quote, g.collateral, now, qvl, 'cpu');

  // -- binding and nonce (PAP id-2, id-3): quote ← report_data ← statement(keyset digest, our nonce) --
  if (typeof att.report_data !== 'string' || q.report_data !== att.report_data + '0'.repeat(64)) fail('binding', 'quote_report_data');
  let b;
  try {
    b = await verifyReportBinding(report, nonce, { now: Math.floor(now / 1000) });
  } catch {
    fail('binding', 'keyset_format');
  }
  const ok = (name) => b.checks.find((c) => c.name === name)?.ok === true;
  if (!ok('api_version')) fail('protocol', 'aci_version');
  if (!ok('workload_keyset_digest')) fail('binding', 'keyset_digest');
  if (!ok('report_data')) fail('nonce', 'not_bound'); // the keyset digest matched, so the statement's nonce did not
  if (!ok('not_after')) fail('binding', 'keyset_expired');
  const digest = b.workloadKeysetDigest;

  // -- measurement identity: RTMR3 replay, compose (PAP id-4), app id, key provider, OS registers --
  const { events } = replayEventLog(ev.event_log, q.rtmr3, 'measurement');
  const id = dstackIdentity(events, 'measurement');
  if (typeof ev.app_compose !== 'string' || sha256hex(ev.app_compose) !== id.compose_hash) fail('measurement', 'compose_mismatch');
  // PAP id-4 (as the reference client): the report declares the source the compose was built from (repo URL +
  // commit, or an image digest; aci-verifier transcript.js); a report without one is refused. It is recorded (detail)
  // for the review before an AcceptedList is signed; the compose itself is pinned by the list.
  const sp = att.source_provenance;
  const declared = (typeof sp?.repo_url === 'string' && sp.repo_url && typeof sp.repo_commit === 'string' && sp.repo_commit) || (typeof sp?.image_digest === 'string' && sp.image_digest);
  if (!declared) fail('measurement', 'no_source_provenance');

  // -- binding: custody (PAP id-5) of the receipt key and the E2EE v2.1 key, under the measured app id --
  const kc = ev.key_custody;
  if (kc?.provider !== 'dstack-kms' || !Array.isArray(kc.keys)) fail('binding', 'custody_missing');
  const receiptKeys = Array.isArray(ks.receipt_signing_keys) ? ks.receipt_signing_keys : [];
  if (receiptKeys.length !== 1 || receiptKeys[0]?.algo !== 'ed25519') fail('binding', 'receipt_key');
  const want = [
    ['receipt', receiptKeys[0].public_key],
    ['e2ee-x25519', e2ee[0].public_key],
  ];
  const roots = new Set();
  const appKeys = new Set();
  for (const [role, pub] of want) {
    const k = kc.keys.filter((x) => x?.role === role);
    if (k.length !== 1 || k[0].public_key !== pub) fail('binding', `custody_key:${role}`);
  }
  for (const k of kc.keys) {
    const c = custodyChain(k, id.app_id);
    roots.add(c.root);
    appKeys.add(c.app_key);
  }
  if (roots.size !== 1 || appKeys.size !== 1) fail('binding', 'custody_roots');
  const kmsRoot = [...roots][0];

  // -- binding: the TLS key of the connection the report came over is the attested one for this host (PAP id-6) --
  const pins = (Array.isArray(ks.tls_public_keys) ? ks.tls_public_keys : []).filter((k) => String(k?.domain ?? '').toLowerCase() === HOST).map((k) => String(k.spki_sha256).toLowerCase());
  const spkiBound = typeof tls.spki_sha256 === 'string' && pins.includes(tls.spki_sha256);

  // -- gpu: the model worker's session (worker session, not bound per request) --
  const sid = wk.session_id;
  if (typeof sid !== 'string' || !/^[0-9a-f]{64}$/.test(sid)) fail('gpu', 'session_id');
  const sd = parseJson(wk.session, 'gpu', 'session_not_json');
  if ((await computeSessionId(sd)) !== sid || !checkSessionApiVersion(sd) || !(await checkSessionEvidence(sd.evidence))) fail('gpu', 'session_integrity');
  const extra = sd.claims?.extra ?? {};
  if (extra.evidence_scope !== 'model_instance' || extra.trust_boundary !== 'phala-dstack-cvm') fail('gpu', 'session_scope');
  for (const c of SESSION_CLAIMS) if (sd.claims?.[c]?.status !== 'asserted') fail('gpu', `session_claim:${c}`);
  const nowS = Math.floor(now / 1000);
  if (!(Number.isSafeInteger(sd.established_at) && Number.isSafeInteger(sd.expires_at) && sd.established_at <= nowS + 60 && nowS + SESSION_MIN_LEFT_S < sd.expires_at)) fail('gpu', 'session_window');
  const { w, payload } = workerEvidenceOf(sd);
  const wq = await quoteOf(w.quote, wk.collateral, now, qvl, 'gpu');
  const wt = evalTcb(tcbPolicy, wq.tcb, now, 'phala');
  if (!wt.ok) fail('gpu', `worker_tcb_${wt.reason}`);
  const { events: wev, order } = replayEventLog(w.event_log, wq.rtmr3, 'gpu');
  const wid = dstackIdentity(wev, 'gpu');
  if (sha256hex(String(w.info?.tcb_info?.app_compose ?? '')) !== wid.compose_hash || extra.compose_hash !== wid.compose_hash) fail('gpu', 'worker_compose');
  let bound = false;
  try {
    const keyBytes = Buffer.concat([Buffer.from(String(w.signing_address).replace(/^0x/, ''), 'hex'), Buffer.from(String(w.tls_cert_fingerprint), 'hex')]);
    bound = wq.report_data === sha256hex(keyBytes) + String(w.request_nonce);
  } catch {
    bound = false;
  }
  if (!bound || !/^[0-9a-f]{64}$/.test(w.request_nonce ?? '')) fail('gpu', 'worker_binding');
  if (!(Array.isArray(sd.channel_binding) && sd.channel_binding.some((x) => x?.origin === sd.endpoint && x?.spki_sha256 === w.tls_cert_fingerprint))) fail('gpu', 'worker_channel');
  const vm = parseJson(w.vm_config ?? '', 'gpu', 'worker_vm_config');
  if (vm?.hotplug_off !== true) fail('gpu', 'worker_hotplug');
  if (!wev['gpu-attestation'] || !(order.indexOf('gpu-attestation') < order.indexOf('system-ready'))) fail('gpu', 'gpu_boot_event');
  const boot = parseJson(wev['gpu-attestation'], 'gpu', 'gpu_boot_event');
  if (!(boot?.cc_mode === 'on' && boot.secboot === true && boot.devtools === false && boot.dbgstat === 'disabled')) fail('gpu', 'gpu_boot_state');
  if (payload.nonce !== w.request_nonce) fail('gpu', 'nonce_mismatch');
  const nv = verifyNrasTokens(wk.nras, { nonce: w.request_nonce, jwks, now, expectCount: payload.evidence_list.length });
  if (!(nv.count === boot.devices && nv.count === vm.num_gpus)) fail('gpu', 'gpu_count');

  const facts = {
    enclave_key: digest,
    machine: `${HOST}/${id.instance_id}`,
    tls: { group: tls.group },
    protocol: 2.1,
    nonce: { sent: nonce, echoed: nonce }, // echoed: report_data = statement(keyset digest, this nonce) verified above
    cpu: { kind: 'tdx', verified: true, tcb: q.tcb },
    tcb_grace_until: graceEnd(wt), // R-G6: the worker's quote (the gateway's is G4's)
    gpu: { verified: true, count: nv.count, models: nv.models, arch: payload.arch, scope: WORKER_SCOPE, session_id: sid, model_id: extra.canonical_model_id ?? null },
    binding: spkiBound,
    deployment: { url:g.url, spki:tls.spki_sha256, os:id.os_image_hash, repo:sp.repo_url, commit:sp.repo_commit },
    measurements: {
      'phala-gateway-compose': id.compose_hash,
      'phala-gateway-os': `${q.mrtd}:${q.rtmr0}:${q.rtmr1}:${q.rtmr2}`,
      'phala-gateway-app': id.app_id,
      'phala-gateway-kms': `root:${kmsRoot};key-provider:${id.key_provider}`,
    },
    valid_until: Math.min(ks.not_after * 1000, (sd.expires_at - CHAT_MIN_LEFT_S) * 1000),
  };
  const handle = {
    url: PHALA_URL,
    spki: tls.spki_sha256,
    keyset: ks,
    keyset_digest: digest,
    session_id: sid,
    session: sd,
    session_expires_at: sd.expires_at,
    upstream: null,
  };
  return { facts, handle, detail: { gateway_os_image_hash: id.os_image_hash, worker_compose: wid.compose_hash, worker_os_image_hash: wid.os_image_hash, worker_tcb: wq.tcb, source: att.source_provenance ?? null } };
}

/**
 * Client re-check (R-K2): re-verify the evidence data at its checked_at. Returns the facts (the client applies its
 * own G4 terms and AcceptedList to them). opts: { checkedAt (ms), tcbPolicy, jwks (NVIDIA's, fetched by the client),
 * qvl }. The TLS group and SPKI in the data are what the gateway observed; a client cannot re-observe them.
 */
export async function recheck(data, { checkedAt, tcbPolicy, jwks, qvl } = {}) {
  const { facts } = await verifyEvidence(data, { now: checkedAt, tcbPolicy, jwks, qvl });
  return facts;
}
