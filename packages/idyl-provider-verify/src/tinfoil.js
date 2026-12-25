// Tinfoil attestation (grade e2e), the offline part shared by the gateway check (services/provider-tee
// src/providers/tinfoil.js fetches the document over hybrid TLS and asks NRAS) and the client re-check (R-K2):
//   verifyDocument: @tinfoilsh/verifier verifyV3At(doc, nonce, { project }, when): CPU quote (AMD SEV-SNP or Intel
//   TDX), Sigstore provenance of code, config and platform, freshness, policy (measurements vs the release), nonce
//   binding, all against the trust material embedded in the verifier (no network); SEV-SNP TCB by IDYL's signed policy
//   (snpCpu); GPU evidence bound to the CPU quote (gpuEvidenceOf) and judged by the caller's gpu() (NRAS tokens).
import crypto from 'node:crypto';
import { CheckFailed } from './errors.js';
import { releasesOf, routerReleaseOf } from './release-rule.js';
import { TINFOIL_ROUTER_IDENTITY } from '../../idyl-protocol/src/lists.js';
import { parseSnpReport, evalSnpTcb } from '../../idyl-protocol/src/tcb.js';

/** A Tinfoil project name (the catalog's and the measured route config's). */
export const PROJECT_RE = /^tinfoil-inference\/[a-z0-9][a-z0-9.-]{0,99}$/;
const ATTESTATION_FORMAT = 'https://tinfoil.sh/predicate/attestation/v3';
const DEVICE_FORMAT = 'https://tinfoil.sh/device-evidence/v1';

let verifierPromise = null;
/** The default verifier: @tinfoilsh/verifier with its embedded trust material, created once. → { lib, v } */
export async function defaultTinfoilVerifier() {
  verifierPromise ??= import('@tinfoilsh/verifier')
    .then(async (m) => ({ lib: m, v: await m.Verifier.create() }))
    .catch((e) => {
      verifierPromise = null; // a failed creation is retried on the next check, never cached
      throw e;
    });
  return verifierPromise;
}

const hex = (b) => Buffer.from(b).toString('hex');
const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');

/**
 * SEV-SNP TCB (R-G6, protocol v0.3; policy 2026-12-15). Runs after the verifier accepted the report (VCEK
 * signature, chain, CRL, and Tinfoil's endorsed minimum TCB), on the same report bytes. IDYL's signed TCB policy
 * decides when it has an `amd_sev_snp` field (refuse wins: both minimums must hold); without the field
 * (`no_snp_policy`) the interim rule stands: Tinfoil's endorsement minimum, already enforced by the verifier.
 */
export function snpCpu(d, tcbPolicy, now = Date.now()) {
  let facts;
  try {
    facts = parseSnpReport(Buffer.from(String(d?.cpu_evidence?.report_base64 ?? ''), 'base64'));
  } catch {
    throw new CheckFailed('cpu', 'snp_report');
  }
  const r = evalSnpTcb(tcbPolicy, facts, now, 'tinfoil');
  // R-G6 (TCB policy 2026-12-16): between the previous and the current signed AMD minimum → accepted in grace (G4 alerts)
  if (r.ok) return { kind: 'sev-snp', verified: true, min_tcb_enforced: true, snp_policy: 'idyl', ...(r.grace ? { grace_until: r.grace_until } : {}) };
  if (r.reason === 'no_snp_policy') return { kind: 'sev-snp', verified: true, min_tcb_enforced: true, snp_policy: 'provider_endorsement' };
  throw new CheckFailed('cpu', `snp_${r.reason}`);
}

/** Parse and check the parts of a v3 document D checks itself (the verifier checks the rest). Throws CheckFailed. */
export function parseDocument(bytes, nonceHex) {
  let d;
  try {
    d = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new CheckFailed('fetch', 'doc_not_json');
  }
  if (d?.format !== ATTESTATION_FORMAT) throw new CheckFailed('protocol', 'doc_format');
  if (d.challenge?.nonce !== nonceHex) throw new CheckFailed('nonce', 'not_echoed');
  return d;
}

/** GPU evidence of a v3 document: bound to the CPU quote (endorsed hash) and to the nonce. Throws CheckFailed('gpu'). */
export function gpuEvidenceOf(d) {
  let dev;
  let raw;
  try {
    raw = Buffer.from(d.device_evidence, 'base64');
    dev = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new CheckFailed('gpu', 'device_evidence_format');
  }
  if (sha256hex(raw) !== d.cpu_evidence?.endorsed?.device_evidence_hash) throw new CheckFailed('gpu', 'device_evidence_not_bound');
  if (dev?.format !== DEVICE_FORMAT || !Array.isArray(dev.items) || dev.items.length === 0) throw new CheckFailed('gpu', 'no_gpu_evidence');
  const arch = dev.items[0]?.evidence?.arch;
  const ids = new Set();
  const list = [];
  for (const g of dev.items) {
    if (g?.vendor !== 'nvidia' || g.evidence?.arch !== arch || g.evidence?.nonce !== d.challenge.nonce || ids.has(g.id)) {
      throw new CheckFailed('gpu', 'gpu_evidence_mismatch');
    }
    ids.add(g.id);
    list.push({ evidence: g.evidence.evidence, certificate: g.evidence.certificate });
  }
  return { arch, list };
}

/** The verifier's verdict over one document, for a registry project (a model machine) or a repository (the router). */
async function judged(docBytes, v, nonce, pin, when) {
  const d = parseDocument(docBytes, hex(nonce));
  let report;
  try {
    report = await v.verifyV3At(new Uint8Array(docBytes), new Uint8Array(nonce), pin, when);
  } catch (e) {
    const layer = e?.layer ?? 'internal';
    const term = layer === 'envelope' ? 'nonce' : layer === 'quote' ? 'cpu' : layer === 'provenance' || layer === 'policy' ? 'measurement' : 'internal';
    throw new CheckFailed(term, `tinfoil_${layer}`);
  }
  const f = report.verifiedFacts;
  if (!f) throw new CheckFailed('internal', 'no_facts');
  return { d, f };
}

function tlsKeyOf(f) {
  if (typeof f.tlsPublicKeyFP !== 'string' || !/^[0-9a-f]{64}$/.test(f.tlsPublicKeyFP)) throw new CheckFailed('binding', 'no_tls_key');
  return f.tlsPublicKeyFP;
}

/** The CPU facts for G4 (SEV-SNP or TDX), under IDYL's signed TCB policy. */
function cpuOf(f, d, tcbPolicy, when) {
  // Only the verifier's own platform verdict counts (no guess from the document): it decides SNP acceptance.
  const platform = f.enclaveMeasurement?.platform;
  if (platform === 'sev-snp') return snpCpu(d, tcbPolicy, when instanceof Date ? when.getTime() : Date.now());
  if (platform === 'tdx') {
    // Tinfoil's verifier accepts only UpToDate (platform, TDX module and QE) and does not expose advisory ids: under
    // a policy that lists advisory ids (not '*') this cannot be judged → fail closed.
    if (!tcbPolicy?.accept_advisories?.includes('*')) throw new CheckFailed('cpu', 'advisories_unknown');
    return { kind: 'tdx', verified: true, tcb: { status: 'UpToDate', advisory_ids: [] } };
  }
  throw new CheckFailed('cpu', 'unknown_platform');
}

/**
 * Verify one fetched document fully (gateway check and client re-check share this). Returns facts minus tls/nonce.at
 * (the caller adds those). opts: { verifier, project, nonce (bytes), when (Date), tcbPolicy, gpu: async (arch, list) }
 */
export async function verifyDocument(docBytes, { verifier, project, nonce, when, tcbPolicy, gpu }) {
  const nonceHex = hex(nonce);
  const { d, f } = await judged(docBytes, verifier.v, nonce, { project }, when);
  const cfg = f.config;
  if (!cfg || cfg.registryID !== verifier.lib.PUBLIC_REGISTRY_ID || typeof cfg.name !== 'string' || !cfg.name.startsWith(`/${project}/`)) {
    throw new CheckFailed('measurement', 'config_not_catalog_project');
  }
  const tlsFp = tlsKeyOf(f);
  const cpu = cpuOf(f, d, tcbPolicy, when);
  const { arch, list } = gpuEvidenceOf(d);
  const g = await gpu(arch, list, nonceHex);
  return {
    doc: d,
    tlsFp,
    facts: {
      enclave_key: tlsFp,
      protocol: 3,
      nonce: { sent: nonceHex, echoed: d.challenge.nonce },
      cpu,
      ...(Number.isSafeInteger(cpu.grace_until) ? { tcb_grace_until: cpu.grace_until } : {}),
      gpu: { verified: true, count: g.count, models: g.models, arch },
      measurements: { 'tinfoil-config-digest': cfg.digest, 'tinfoil-code-digest': f.codeDigest },
      releases: releasesOf(d, f), // the signed, logged releases that name these measurements (R-P3 release rule)
      // the release approvals and CPU collateral were judged at `when`: the result ends when the first of them does
      ...(f.freshnessExpiresAt instanceof Date ? { valid_until: f.freshnessExpiresAt.getTime() } : {}),
    },
    gpuTokens: g.tokens,
    gpuKeys: g.keys ?? null,
    gpuCrl: g.crl ?? null,
  };
}

/**
 * Verify one document of Tinfoil's router (`inference.tinfoil.sh`), the relay enclave of the speech routes: the same
 * checks as for a model machine, except that its code is a signed GitHub release (collateral `code`) instead of a registry
 * config, and it has no GPU. The model machine behind it is verified by the router, not here (R-P2, relay). Shared by the
 * gateway and the client re-check. → { tlsFp, facts }
 */
export async function verifyRouter(docBytes, { verifier, nonce, when, tcbPolicy }) {
  const { d, f } = await judged(docBytes, verifier.v, nonce, { repo: TINFOIL_ROUTER_IDENTITY.project }, when);
  if (f.configRepo !== TINFOIL_ROUTER_IDENTITY.project || f.config || f.runtime) throw new CheckFailed('measurement', 'not_the_router');
  const tlsFp = tlsKeyOf(f);
  const cpu = cpuOf(f, d, tcbPolicy, when);
  return {
    tlsFp,
    facts: {
      enclave_key: tlsFp,
      protocol: 3,
      nonce: { sent: hex(nonce), echoed: d.challenge.nonce },
      cpu,
      ...(Number.isSafeInteger(cpu.grace_until) ? { tcb_grace_until: cpu.grace_until } : {}),
      measurements: { 'tinfoil-code-digest': f.codeDigest },
      releases: routerReleaseOf(d, f),
      ...(f.freshnessExpiresAt instanceof Date ? { valid_until: f.freshnessExpiresAt.getTime() } : {}),
    },
  };
}
