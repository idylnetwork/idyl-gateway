// NEAR build provenance for the AcceptedList review, as the reference client verifies NEAR (its provenance,
// gatewayDeployment and modelDeployment). The reference requires a GitHub Actions build attestation (Sigstore bundle,
// SLSA v1 provenance from NEAR's public repository, a workflow under .github/workflows, a 40-hex commit) for every
// NEAR image of the gateway compose, a cloud-api among them, third-party bases (alpine, otel collector) pinned by
// digest only; and for each model CVM, the same attestation for the compose-manager image its quote-bound log names.
// GitHub refuses hybrid post-quantum TLS, so the gateway (I8) cannot fetch it per check. The AcceptedList pins what was
// reviewed instead: near-gateway-compose, and near-model-workload, which carries the running compose-manager image
// (NEAR's launcher can swap it without a compose change; the name comes from the manager's own quoted log, so
// an honest swap is detected, a lying manager is not: the reference has the same limit). This check runs in the review before the list is signed
// (bin/near-provenance.mjs): what is not proven is not listed. Same checks as the reference, once per pinned value
// instead of once per session.
// A model machine on AMD SEV-SNP has no compose manager: its compose is all that runs there, so every image of it is
// reviewed: NEAR's own by build attestation, the others only as known third-party images pinned by digest,
// and its pre-launch script must be one that was read. Images only: commands, configs and code the containers download
// (the weights downloader installs huggingface_hub from PyPI at boot) are for the person who reviews the compose.
import { fetchImageProvenance, verifyImageProvenance } from '@nearai/inference-sdk';
import { decodeGatewayReport, decodeModelReport, imageRef, GATEWAY_IMAGES_THIRD_PARTY, COMPOSE_MANAGER_REPO } from '../../../packages/idyl-provider-verify/src/near-verify.js';
import { isSnpReport, MODEL_PROXY_REPO } from '../../../packages/idyl-provider-verify/src/near-snp.js';
import { parse as parseYaml } from 'yaml';
import crypto from 'node:crypto';

/** Image repository → NEAR's public GitHub repository that must have built it (the reference's PROVENANCE). */
export const PROVENANCE = Object.freeze({
  'nearaidev/cloud-api': 'nearai/cloud-api',
  'nearaidev/cvm-ingress': 'nearai/cvm-ingress',
  'nearaidev/compose-manager': 'nearai/compose-manager',
  'nearaidev/compose-manager-otelcol': 'nearai/compose-manager',
  // SNP model machines (repositories as in NEAR's published golden-measurements catalog, 2026-12-19)
  [MODEL_PROXY_REPO]: 'nearai/inference-proxy',
  'nearaidev/vllm': 'nearai/cvm-compose-files',
});
/** Third-party images of NEAR's SNP model composes (seen 2026-12-20): pinned by digest, no NEAR build to prove. */
export const SNP_MODEL_IMAGES_THIRD_PARTY = Object.freeze(['certbot/dns-cloudflare', 'curlimages/curl', 'ghcr.io/astral-sh/uv', 'nginx', 'nvcr.io/nvidia/k8s/dcgm-exporter', 'otel/opentelemetry-collector-contrib', 'prom/node-exporter']);
/** Pre-launch scripts of NEAR's SNP composes that were read (sha256): 2026-12-20, accepts guest memory early, no more. */
export const SNP_PRE_LAUNCH_READ = Object.freeze(['c805a257f9236ba8fd73680588c591f45a7c11c28ebce8cbd2bbb143d021a579']);
const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');

/**
 * One image's provenance, as the reference: the first bundle whose DSSE payload is SLSA v1 from the repository's
 * workflow at a full commit and that verifies (Sigstore) under exactly that policy. → { repository, workflow, commit }
 * or throws Error('provenance_unconfirmed' | 'no_rule').
 */
export async function provenanceOf(repo, digest, { fetchBundles = fetchImageProvenance, verifyBundles = verifyImageProvenance, githubToken } = {}) {
  const ghRepo = PROVENANCE[repo];
  if (!ghRepo) throw new Error('no_rule');
  const bundles = await fetchBundles({ repository: ghRepo, digest, githubToken: githubToken || undefined });
  for (const b of bundles) {
    let p;
    try {
      p = JSON.parse(Buffer.from(JSON.parse(b).dsseEnvelope.payload, 'base64'));
    } catch {
      continue;
    }
    const wf = p?.predicate?.buildDefinition?.externalParameters?.workflow;
    if (p.predicateType !== 'https://slsa.dev/provenance/v1' || wf?.repository !== `https://github.com/${ghRepo}` || !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(wf?.path || '')) continue;
    const dep = p.predicate.buildDefinition.resolvedDependencies?.find((d) => d?.uri?.startsWith(`git+https://github.com/${ghRepo}@`));
    const commit = dep?.digest?.gitCommit;
    if (!/^[0-9a-f]{40}$/.test(commit || '')) continue;
    try {
      await verifyBundles({ bundles: [b], digest, policy: { repository: ghRepo, workflow: wf.path, commit } });
    } catch {
      continue;
    }
    return { repository: ghRepo, workflow: wf.path, commit };
  }
  throw new Error('provenance_unconfirmed');
}

/** The images to prove for one verified NEAR machine's evidence data (near.js check: data). */
export function imagesToProve(data) {
  const gw = decodeGatewayReport(data.gateway.report);
  const ac = JSON.parse(gw.appCompose);
  const services = Object.entries(parseYaml(ac.docker_compose_file)?.services ?? {});
  const gateway = [];
  for (const [svc, cfg] of services) {
    if (!cfg?.image) continue;
    const { repo, digest } = imageRef(cfg.image, Array.isArray(ac.allowed_envs) ? ac.allowed_envs : []);
    gateway.push({ svc, repo, digest, kind: PROVENANCE[repo] ? 'prove' : GATEWAY_IMAGES_THIRD_PARTY.includes(repo) ? 'pinned' : 'unknown' });
  }
  if (isSnpReport(data.attestation)) {
    const info = data.attestation.info?.tcb_info;
    const text = (typeof info === 'string' ? JSON.parse(info) : info).app_compose;
    const mc = JSON.parse(text);
    const model = Object.entries(parseYaml(mc.docker_compose_file, { merge: true })?.services ?? {}).map(([svc, cfg]) => {
      const { repo, digest } = imageRef(cfg?.image, Array.isArray(mc.allowed_envs) ? mc.allowed_envs : []);
      return { svc, repo, digest, kind: PROVENANCE[repo] ? 'prove' : SNP_MODEL_IMAGES_THIRD_PARTY.includes(repo) ? 'pinned' : 'unknown' };
    });
    return { gatewayCompose: sha256hex(gw.appCompose), modelCompose: sha256hex(text), gateway, manager: null, model, preLaunch: mc.pre_launch_script ? sha256hex(mc.pre_launch_script) : null };
  }
  const m = decodeModelReport(data.attestation);
  const started = [...(m.composeManagerAttestation?.actions ?? [])].reverse().find((a) => a?.action === 'compose_manager_started');
  const mgr = started?.image ? imageRef(started.image, []) : null;
  return { gatewayCompose: sha256hex(gw.appCompose), modelCompose: sha256hex(m.appCompose), gateway, manager: mgr };
}

/**
 * Review of a set of verified NEAR machines' data. → { ok, composes: [{ kind: 'gateway'|'model', compose, ok,
 * images: [{ svc?, image, ok, why?, repository?, workflow?, commit? }] }] }. One GitHub lookup per image.
 */
export async function reviewNear(datas, opts = {}) {
  const cache = new Map();
  const prove = async (repo, digest) => {
    const k = `${repo}@${digest}`;
    if (!cache.has(k)) cache.set(k, provenanceOf(repo, digest, opts).then((v) => ({ ok: true, ...v }), (e) => ({ ok: false, why: e?.message === 'no_rule' ? 'no_rule' : 'provenance_unconfirmed' })));
    return cache.get(k);
  };
  const review = async (list) => {
    const images = [];
    for (const i of list) {
      const image = `${i.repo}@${i.digest}`;
      if (i.kind === 'pinned') images.push({ svc: i.svc, image, ok: true, why: 'third_party_pinned' });
      else if (i.kind === 'unknown') images.push({ svc: i.svc, image, ok: false, why: 'unknown_image' });
      else images.push({ svc: i.svc, image, ...(await prove(i.repo, i.digest)) });
    }
    return images;
  };
  const seen = new Set();
  const composes = [];
  for (const d of datas) {
    let x;
    try {
      x = imagesToProve(d);
    } catch {
      composes.push({ kind: 'evidence', compose: null, ok: false, images: [{ image: null, ok: false, why: 'evidence_unreadable' }] });
      continue;
    }
    if (!seen.has(`g${x.gatewayCompose}`)) {
      seen.add(`g${x.gatewayCompose}`);
      const images = await review(x.gateway);
      const cloudApi = images.some((i) => i.ok && i.commit && i.image.startsWith('nearaidev/cloud-api@'));
      if (!cloudApi) images.push({ image: 'nearaidev/cloud-api', ok: false, why: 'no_signed_cloud_api' });
      composes.push({ kind: 'gateway', compose: x.gatewayCompose, ok: images.every((i) => i.ok), images });
    }
    if (!seen.has(`m${x.modelCompose}|${x.manager?.digest}`)) {
      seen.add(`m${x.modelCompose}|${x.manager?.digest}`);
      const images = [];
      if (x.model) {
        images.push(...(await review(x.model)));
        if (!images.some((i) => i.ok && i.commit && i.image.startsWith(`${MODEL_PROXY_REPO}@`))) images.push({ image: MODEL_PROXY_REPO, ok: false, why: 'no_signed_model_proxy' });
        if (x.preLaunch && !SNP_PRE_LAUNCH_READ.includes(x.preLaunch)) images.push({ svc: 'pre_launch_script', image: `sha256:${x.preLaunch}`, ok: false, why: 'script_not_read' });
      } else if (!x.manager || x.manager.repo !== COMPOSE_MANAGER_REPO) images.push({ image: x.manager ? `${x.manager.repo}@${x.manager.digest}` : null, ok: false, why: 'compose_manager_image' });
      else images.push({ svc: 'compose-manager', image: `${x.manager.repo}@${x.manager.digest}`, ...(await prove(x.manager.repo, x.manager.digest)) });
      composes.push({ kind: 'model', compose: x.modelCompose, ok: images.every((i) => i.ok), images });
    }
  }
  return { ok: composes.length > 0 && composes.every((c) => c.ok), composes };
}

