#!/usr/bin/env node
// Release-list entry for the gateway (R-G1, R-G5): the exact app-compose.json dstack measures, its compose_hash, and
// the entry the signing tool takes ({role, name, mrtd, rtmr0-2, compose_hash, app_id, kms_id}; idyl-protocol lists.js).
//   node deploy/gateway-tee/release-entry.mjs --image-digest sha256:<manifest digest from build-image.mjs>
//        (--code-sha256 <64 hex from build-image.mjs> | --oci <build-image.mjs --out dir>)
//        [--os dstack-0.6.7/tdx.small] [--kms phala] [--app-id <40 hex>] [--write-app-compose <file>]
// The compose's idyl.code_sha256 label is the image's code hash (services/gateway-tee/src/code-hash.js); --oci
// recomputes it from the OCI layout's app layer (and checks the manifest digest), --code-sha256 takes build-image's.
// compose_hash = sha256 of the app-compose JSON with sorted keys and no spaces (how Phala's CLI serialises it;
// checked against the S1/S2 CVM's observed app-compose, test/release-entry.test.js).
// app_id is only known after `phala deploy` (it is derived at creation): until then it is a placeholder and the
// entry must not be signed. Fields Phala fills that app-settings.json does not set are the values the spike CVM
// reported (Phala Cloud, dstack 0.6.7, 2026-12-15). Still to confirm on the first release CVM (GET /Info app_compose)
// before signing: allowed_envs order, pre_launch_script absent under --no-pre-launch-script, port_policy as sent.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderCompose, checkCompose, composeDigest, composeCodeSha256, APP_SETTINGS, SECRET_NAMES } from '../../services/gateway-tee/src/env.js';
import { codeHashOfTar } from '../../services/gateway-tee/src/code-hash.js';

const here = dirname(fileURLToPath(import.meta.url));
export const APP_ID_PLACEHOLDER = '0'.repeat(40);

/** JSON with keys sorted at every level and no whitespace (Python json.dumps(sort_keys, separators=(',',':'),
 *  ensure_ascii=False), which is what dstack/Phala hash). */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}
export const composeHash = (appComposeJson) => createHash('sha256').update(appComposeJson, 'utf8').digest('hex');

/**
 * The init script Phala adds to every CVM it creates or updates since 2026-12-22 (seen on a new empty CVM; without it
 * the compose hash Phala computes is another one). It runs in the measured guest before the containers: it checks a
 * signature on the host's optional .user-config file and replaces that file with {} when the check fails. The gateway
 * neither mounts nor reads that file. Pinned byte for byte: another text is refused here, and a change at Phala stops
 * `upgrade.mjs` before it touches the CVM.
 */
export const HOST_INIT_SCRIPT_SHA256 = '31bdb7e71f97cdfdbb9360976dfc7bc30edfb4cce58cbfe43e9481db6a5dd605';
export function hostInitScript() {
  const text = readFileSync(join(here, 'host-init-script.txt'), 'utf8');
  if (createHash('sha256').update(text, 'utf8').digest('hex') !== HOST_INIT_SCRIPT_SHA256) throw new Error('host-init-script.txt is not the pinned script');
  return text;
}

const PHALA_DEFAULTS = {
  features: ['kms', 'tproxy-net'],
  init_script: [hostInitScript()],
  key_provider: 'kms',
  local_key_provider_enabled: false,
  manifest_version: '3',
  name: '',
  no_instance_id: false,
  runner: 'docker-compose',
  secure_time: false,
  storage_fs: 'zfs',
  tproxy_enabled: true,
};

/** The app-compose object: Phala defaults, then app-settings.json (comments dropped), the compose file, the KMS root,
 *  the allowed (encrypted) env names, and no pre_launch_script (deploy.sh passes --no-pre-launch-script). */
export function appCompose({ composeYaml, settings, keyProviderId, allowedEnvs, preLaunchScript }) {
  const s = Object.fromEntries(Object.entries(settings).filter(([k]) => !k.startsWith('_')));
  const o = { ...PHALA_DEFAULTS, ...s, allowed_envs: allowedEnvs, docker_compose_file: composeYaml, key_provider_id: keyProviderId };
  if (preLaunchScript !== undefined) o.pre_launch_script = preLaunchScript;
  return o;
}

/** KMS key provider ids this release may name (os-measurements.json `kms`), the only input besides the digest. */
export function knownKeyProviderIds() {
  const osm = JSON.parse(readFileSync(join(here, 'os-measurements.json'), 'utf8'));
  return Object.values(osm.kms ?? {}).map((k) => k.key_provider_id);
}

/**
 * THE app-compose.json for an image digest, its code hash and a KMS key provider. Everything else is fixed:
 * Phala's defaults, env.js APP_SETTINGS, the canonical compose (renderCompose), allowed_envs = SECRET_NAMES in order,
 * and no pre_launch_script.
 */
export function canonicalAppCompose({ imageDigest, codeSha256, keyProviderId }) {
  return appCompose({ composeYaml: renderCompose({ image_digest: imageDigest, code_sha256: codeSha256 }), settings: APP_SETTINGS, keyProviderId, allowedEnvs: [...SECRET_NAMES] });
}

/**
 * The code hash of an OCI layout written by build-image.mjs: its one manifest (index.json), whose digest must be
 * `imageDigest`, and the last layer (the app layer, uncompressed tar), hashed as main.js hashes /app at boot.
 */
export function codeSha256OfOci(dir, imageDigest) {
  const sha = (b) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
  const blob = (d) => {
    const b = readFileSync(join(dir, 'blobs', 'sha256', d.slice(7)));
    if (sha(b) !== d) throw new Error(`oci: blob ${d} does not match its digest`);
    return b;
  };
  const idx = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
  if (idx.manifests?.length !== 1 || idx.manifests[0].digest !== imageDigest) throw new Error('oci: index.json must hold exactly the --image-digest manifest');
  const man = JSON.parse(blob(imageDigest));
  const app = man.layers?.at(-1);
  if (app?.mediaType !== 'application/vnd.oci.image.layer.v1.tar') throw new Error('oci: the last layer is not an uncompressed app layer');
  return codeHashOfTar(blob(app.digest));
}

/**
 * Checks a FINAL app-compose object (what is hashed and deployed): its compose is canonical, its
 * key_provider_id is a known KMS, and the whole object equals canonicalAppCompose of that digest under canonicalJson
 * (no extra key such as pre_launch_script, init_script, runner, key_provider, features, secure_time...). Returns a list
 * of problems; empty = ok.
 */
export function checkAppCompose(o, { keyProviderIds = knownKeyProviderIds() } = {}) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return ['app_compose_not_canonical: not an object'];
  const digest = composeDigest(o.docker_compose_file);
  if (!digest) return ['app_compose_not_canonical: docker_compose_file has no single pinned image line'];
  const code = composeCodeSha256(o.docker_compose_file);
  if (!code) return ['app_compose_not_canonical: docker_compose_file has no single idyl.code_sha256 label'];
  const problems = checkCompose(o.docker_compose_file, APP_SETTINGS);
  if (!keyProviderIds.includes(o.key_provider_id)) problems.push('app_compose_not_canonical: key_provider_id is not a known KMS');
  const want = canonicalAppCompose({ imageDigest: digest, codeSha256: code, keyProviderId: o.key_provider_id });
  if (canonicalJson(o) !== canonicalJson(want)) {
    const keys = [...new Set([...Object.keys(o), ...Object.keys(want)])].sort();
    const diff = keys.filter((k) => canonicalJson(o[k] ?? null) !== canonicalJson(want[k] ?? null) || Object.hasOwn(o, k) !== Object.hasOwn(want, k));
    problems.push(`app_compose_not_canonical: ${diff.join(', ')}`);
  }
  return problems;
}

/** Env names the compose takes from the encrypted env (${NAME}, comment lines ignored), in first-use order. Phala's
 *  CLI sets allowed_envs from the encrypted env file given to `phala deploy -e`; keep that file in this order. The
 *  spike ran without secrets (allowed_envs []), so this order is the one claim here not yet checked on a CVM: the
 *  first deploy compares this compose_hash with the one the CVM reports (GET /Info) before the entry is signed. */
export const envNamesOf = (yaml) =>
  [...new Set(yaml.split('\n').filter((l) => !l.trimStart().startsWith('#')).flatMap((l) => [...l.matchAll(/\$\{([A-Z0-9_]+)\}/g)].map((m) => m[1])))];

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
  const digest = opt('--image-digest');
  if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? '') || /^sha256:0{64}$/.test(digest)) {
    console.error('usage: release-entry.mjs --image-digest sha256:<64 hex> (--code-sha256 <64 hex> | --oci <dir>) [--os dstack-0.6.7/tdx.small] [--kms phala] [--app-id <40 hex>]');
    process.exit(2);
  }
  const fromOci = args.includes('--oci') ? codeSha256OfOci(opt('--oci'), digest) : null;
  const code = fromOci ?? opt('--code-sha256');
  if (!/^[0-9a-f]{64}$/.test(code ?? '') || /^0{64}$/.test(code)) {
    console.error('release-entry.mjs: --code-sha256 <64 hex> (build-image.mjs code_sha256) or --oci <dir> is required');
    process.exit(2);
  }
  if (fromOci && args.includes('--code-sha256') && opt('--code-sha256') !== fromOci) throw new Error('--code-sha256 differs from the OCI layout\'s app layer');
  const os = JSON.parse(readFileSync(join(here, 'os-measurements.json'), 'utf8'));
  const osName = opt('--os', 'dstack-0.6.7/tdx.small');
  const kms = os.kms?.[opt('--kms', 'phala')];
  const m = os[osName];
  if (!m || !kms) throw new Error('unknown --os or --kms (os-measurements.json)');
  const appId = opt('--app-id', APP_ID_PLACEHOLDER);
  if (!/^[0-9a-f]{40}$/.test(appId)) throw new Error('--app-id: 40 hex');
  // the committed files must be the canonical ones; the app-compose is rendered, never substituted
  const committed = checkCompose(readFileSync(join(here, 'docker-compose.yml'), 'utf8'), JSON.parse(readFileSync(join(here, 'app-settings.json'), 'utf8')));
  if (committed.length) throw new Error(`refused: ${committed.join('; ')}`);
  // The digest must come from a COMPLETE build-image.mjs run (complete: true); a --skip-missing build is dev only.
  const obj = canonicalAppCompose({ imageDigest: digest, codeSha256: code, keyProviderId: kms.key_provider_id });
  const refused = checkAppCompose(obj);
  if (refused.length) throw new Error(`refused: ${refused.join('; ')}`);
  const ac = canonicalJson(obj);
  if (args.includes('--write-app-compose')) writeFileSync(opt('--write-app-compose'), ac);
  const entry = { role: 'gateway', name: '', mrtd: m.mrtd, rtmr0: m.rtmr0, rtmr1: m.rtmr1, rtmr2: m.rtmr2, compose_hash: composeHash(ac), app_id: appId, kms_id: kms.kms_id };
  entry.name = `idyl-gateway-tee-${(await import('../../packages/idyl-protocol/src/index.js')).releaseHash(entry).slice(0, 12)}`; // as release.mjs entryName
  console.log(JSON.stringify({ os_image: osName, os_image_hash: m.os_image_hash, image: digest, code_sha256: code, app_id_is_placeholder: appId === APP_ID_PLACEHOLDER, entry }, null, 2));
}
