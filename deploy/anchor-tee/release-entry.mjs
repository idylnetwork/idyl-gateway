#!/usr/bin/env node
// Anchor CVM release (R-G3.6: "the anchor is a release-list entry too"; pilot: anchor on the gateway's host, policy
// 2026-12-15). The same pattern as the gateway (deploy/gateway-tee/release-entry.mjs): a canonical compose rendered
// from the image digest and checked byte for byte, a canonical app-compose, and the entry the signing tool takes, with
// role `anchor`.
//   node deploy/anchor-tee/release-entry.mjs --image-digest sha256:<manifest digest from build-image.mjs --dockerfile
//        deploy/anchor-tee/Dockerfile> [--os dstack-0.6.7/tdx.small] [--kms phala] [--app-id <40 hex>] [--write-app-compose <file>]
// The anchor takes no secrets: allowed_envs is empty and its env is the literal IDYL_ENV=production only.
import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { IMAGE_REGISTRY, imageDigestOf } from '../../services/gateway-tee/src/env.js';
import { appCompose, canonicalJson, composeHash, knownKeyProviderIds, APP_ID_PLACEHOLDER } from '../gateway-tee/release-entry.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const ANCHOR_IMAGE_REPO = `${IMAGE_REGISTRY}/idyl-anchor-tee`;
export const ANCHOR_PLACEHOLDER_DIGEST = `sha256:${'0'.repeat(64)}`;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** The anchor CVM's dstack app settings (app-settings.json without `_comment` keys must equal this). */
export const ANCHOR_APP_SETTINGS = Object.freeze({
  public_logs: false,
  public_sysinfo: false,
  kms_enabled: true,
  gateway_enabled: true,
  public_tcbinfo: false,
  port_policy: { restrict_mode: true, ports: [{ port: 8090, pp: false }, { port: 8443, pp: false }] },
});

/** THE anchor compose for an image digest. deploy/anchor-tee/docker-compose.yml is this with the placeholder digest. */
export function renderAnchorCompose({ image_digest } = {}) {
  if (typeof image_digest !== 'string' || !DIGEST_RE.test(image_digest)) throw new TypeError('renderAnchorCompose: image_digest sha256:<64 hex>');
  return [
    '# IDYL anchor enclave, dstack app compose. Measured: its hash is the anchor entry\'s compose hash',
    '# (R-G3.6). GENERATED: this file is deploy/anchor-tee/release-entry.mjs renderAnchorCompose() with the placeholder',
    '# digest, and check-release.mjs --role anchor accepts only that rendering, byte for byte; never edit it alone.',
    '# Env: the literal IDYL_ENV=production only (never ${IDYL_ENV}: the ledger\'s guard then refuses plain mode). No secrets.',
    'services:',
    '  anchor:',
    `    image: ${ANCHOR_IMAGE_REPO}@${image_digest}`,
    '    restart: "no"',
    '    ports:',
    '      - "8443:8443"',
    '    volumes:',
    '      - /var/run/dstack.sock:/var/run/dstack.sock',
    '      - anchor-data:/data',
    '    environment:',
    '      - IDYL_ENV=production',
    '    ulimits:',
    '      core: 0',
    '    mem_limit: 1g',
    '    memswap_limit: 1g',
    '    stop_grace_period: 30s',
    'volumes:',
    '  anchor-data:',
    '',
  ].join('\n');
}

/** The image digest of an anchor compose's one image line (strict), or null. */
export function anchorComposeDigest(text) {
  if (typeof text !== 'string') return null;
  const all = [...text.matchAll(/^ {4}image: ([^\n]*)$/gm)];
  return all.length === 1 ? imageDigestOf(all[0][1], ANCHOR_IMAGE_REPO) : null;
}

const settingsOf = (s) => (s && typeof s === 'object' && !Array.isArray(s) ? Object.fromEntries(Object.entries(s).filter(([k]) => !k.startsWith('_'))) : null);

/** The compose must be renderAnchorCompose() of its own digest, byte for byte; the app settings exactly ANCHOR_APP_SETTINGS. */
export function checkAnchorCompose(composeText, appSettings) {
  const problems = [];
  const digest = anchorComposeDigest(composeText);
  if (!digest) problems.push('anchor_compose_not_canonical: no single pinned image line');
  else if (composeText !== renderAnchorCompose({ image_digest: digest })) {
    const a = composeText.split('\n');
    const b = renderAnchorCompose({ image_digest: digest }).split('\n');
    let i = 0;
    while (i < Math.max(a.length, b.length) && a[i] === b[i]) i++;
    problems.push(`anchor_compose_not_canonical: line ${i + 1} differs`);
  }
  if (canonicalJson(settingsOf(appSettings)) !== canonicalJson(ANCHOR_APP_SETTINGS)) problems.push('anchor_app_settings_not_canonical: app-settings.json must equal ANCHOR_APP_SETTINGS (comments aside)');
  return problems;
}

/** THE anchor app-compose.json object for an image digest and a KMS key provider: no secrets (allowed_envs []). */
export function canonicalAnchorAppCompose({ imageDigest, keyProviderId }) {
  return appCompose({ composeYaml: renderAnchorCompose({ image_digest: imageDigest }), settings: ANCHOR_APP_SETTINGS, keyProviderId, allowedEnvs: [] });
}

/** A FINAL anchor app-compose object equals canonicalAnchorAppCompose of its digest (and a known KMS). */
export function checkAnchorAppCompose(o, { keyProviderIds = knownKeyProviderIds() } = {}) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return ['anchor_app_compose_not_canonical: not an object'];
  const digest = anchorComposeDigest(o.docker_compose_file);
  if (!digest) return ['anchor_app_compose_not_canonical: docker_compose_file has no single pinned image line'];
  const problems = checkAnchorCompose(o.docker_compose_file, ANCHOR_APP_SETTINGS);
  if (!keyProviderIds.includes(o.key_provider_id)) problems.push('anchor_app_compose_not_canonical: key_provider_id is not a known KMS');
  const want = canonicalAnchorAppCompose({ imageDigest: digest, keyProviderId: o.key_provider_id });
  if (canonicalJson(o) !== canonicalJson(want)) {
    const keys = [...new Set([...Object.keys(o), ...Object.keys(want)])].sort();
    problems.push(`anchor_app_compose_not_canonical: ${keys.filter((k) => canonicalJson(o[k] ?? null) !== canonicalJson(want[k] ?? null) || Object.hasOwn(o, k) !== Object.hasOwn(want, k)).join(', ')}`);
  }
  return problems;
}

/** The release-list entry (idyl-protocol ReleaseEntry, role `anchor`) for a canonical anchor app-compose text. */
export function anchorEntry({ appComposeText, os, kms, appId = APP_ID_PLACEHOLDER }) {
  return { role: 'anchor', name: '', mrtd: os.mrtd, rtmr0: os.rtmr0, rtmr1: os.rtmr1, rtmr2: os.rtmr2, compose_hash: composeHash(appComposeText), app_id: appId, kms_id: kms.kms_id };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
  const digest = opt('--image-digest');
  if (!DIGEST_RE.test(digest ?? '') || digest === ANCHOR_PLACEHOLDER_DIGEST) {
    console.error('usage: release-entry.mjs --image-digest sha256:<64 hex> [--os dstack-0.6.7/tdx.small] [--kms phala] [--app-id <40 hex>] [--write-app-compose <file>]');
    process.exit(2);
  }
  const osm = JSON.parse(readFileSync(join(here, '../gateway-tee/os-measurements.json'), 'utf8'));
  const osName = opt('--os', 'dstack-0.6.7/tdx.small');
  const kms = osm.kms?.[opt('--kms', 'phala')];
  const m = osm[osName];
  if (!m || !kms) throw new Error('unknown --os or --kms (deploy/gateway-tee/os-measurements.json)');
  const appId = opt('--app-id', APP_ID_PLACEHOLDER);
  if (!/^[0-9a-f]{40}$/.test(appId)) throw new Error('--app-id: 40 hex');
  const committed = checkAnchorCompose(readFileSync(join(here, 'docker-compose.yml'), 'utf8'), JSON.parse(readFileSync(join(here, 'app-settings.json'), 'utf8')));
  if (committed.length) throw new Error(`refused: ${committed.join('; ')}`);
  const obj = canonicalAnchorAppCompose({ imageDigest: digest, keyProviderId: kms.key_provider_id });
  const refused = checkAnchorAppCompose(obj);
  if (refused.length) throw new Error(`refused: ${refused.join('; ')}`);
  const ac = canonicalJson(obj);
  if (args.includes('--write-app-compose')) writeFileSync(opt('--write-app-compose'), ac);
  const entry = anchorEntry({ appComposeText: ac, os: m, kms, appId });
  entry.name = `idyl-anchor-tee-${(await import('../../packages/idyl-protocol/src/index.js')).releaseHash(entry).slice(0, 12)}`;
  console.log(JSON.stringify({ os_image: osName, os_image_hash: m.os_image_hash, image: digest, app_id_is_placeholder: appId === APP_ID_PLACEHOLDER, entry }, null, 2));
}
