// R-G5 Measured build: env carries secrets only, under a fixed list of names; the gateway validates each at
// boot and takes no behaviour from env (no URLs, log levels, flags, runtime options).
//
// Boot is refused (fail closed) when the environment holds any name outside SECRET_NAMES and the fixed names
// the container runtime and the base image set themselves (SYSTEM_NAMES), or when a secret has a bad shape.
// Error messages carry names only, never values.

import { createHash } from 'node:crypto';
import { existsSync, statSync, openSync, writeSync, fsyncSync, closeSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isIP } from 'node:net';

/**
 * Provider key pools (R-P4: more than one key per provider), entered by a human as CVM secrets. Comma-separated.
 * Names are internal (policy 2026-12-14: no provider names in public docs; this is code, not docs). OUTSIDE: the provider
 * without a TEE (grade open, open.js).
 */
export const PROVIDER_SECRET_NAMES = Object.freeze(['IDYL_PROVIDER_KEYS_TINFOIL', 'IDYL_PROVIDER_KEYS_NEARAI', 'IDYL_PROVIDER_KEYS_PHALA', 'IDYL_PROVIDER_KEYS_OUTSIDE']);

/**
 * The admin endpoint's token (admin.js), entered by a human as a CVM secret. Unset or '' → the endpoint is off.
 * At least 32 characters of [A-Za-z0-9._-] (e.g. 32 random bytes in base64url); only its SHA-256 is kept.
 */
export const ADMIN_SECRET_NAME = 'IDYL_ADMIN_TOKEN';
const ADMIN_TOKEN_RE = /^[A-Za-z0-9._\-]{32,512}$/;

/**
 * provider-tee: a separate key per provider for probes and measurements (never a pool key: a probe's bill must never
 * be matched to a user's request), and Tinfoil's admin key for its billing export (R-B4 b). Comma-separated / one.
 */
export const PROBE_SECRET_NAMES = Object.freeze(['IDYL_PROBE_KEYS_TINFOIL', 'IDYL_PROBE_KEYS_NEARAI', 'IDYL_PROBE_KEYS_PHALA', 'IDYL_PROBE_KEYS_OUTSIDE']);
export const BILLING_SECRET_NAMES = Object.freeze(['IDYL_BILLING_KEY_TINFOIL']);

/** O4: the alert webhook (alert-sink.js): `<https URL>` or `<https URL> <chat_id>`; unset or '' → off. Validated at boot; the operator's cron check sends (alerts.mjs). */
export const ALERT_SECRET_NAME = 'IDYL_ALERT_WEBHOOK';

/**
 * R-C1 (policy 2026-12-16 "Publish exactly what verification needs"): what each route costs IDYL lives only in this
 * encrypted CVM secret (and IDYL's private release tooling), never in code or the measured config. JSON, one line: a
 * map of route id to { in_usd_micro_per_m, out_usd_micro_per_m, cached_in_usd_micro_per_m? } (micro-USD per 1M tokens, the catalog's unit).
 * What is sold by the piece stands there too, out_usd_micro_per_m for one: the route ids of pictures and dictation, `captcha:<kind>`, `search`
 * (one that found something). Without it a piece is not in the free allowance (first-chat.js). An offering of the open way to draw
 * (pictures-open.js) stands there with both: out_usd_micro_per_m for one as a rule, in_usd_micro_per_m for the most one can cost.
 * Required: missing → boot_refused provider_prices_missing, malformed → provider_prices_bad (providerPricesOf). The
 * values are commercial: never logged, never in health or an error message.
 */
export const PRICES_SECRET_NAME = 'IDYL_PROVIDER_PRICES';

/** The mail service's API key for email sign-in codes (mailer.js); unset or '' is fine while `login.email` is false. */
export const MAIL_SECRET_NAME = 'IDYL_MAIL_KEY';

/** Crypto top-ups: the payment service's API secret (topup/client.js); unset or '' → top-ups are off, whatever the config says. */
export const TOPUP_SECRET_NAME = 'IDYL_TOPUP_KEY';

/** The captcha service's API key (captcha.js): one key of ours for every customer. Unset or '' → captchas are off, whatever the config says. */
export const SEARCH_SECRET_NAME = 'IDYL_SEARCH_KEY';
export const CAPTCHA_SECRET_NAME = 'IDYL_CAPTCHA_KEY';

/** The key of the service that draws for the open way (picture-service.js). Unset or '' → there is no open way, whatever the config says. */
export const PICTURES_SECRET_NAME = 'IDYL_PICTURES_KEY';

export const SECRET_NAMES = Object.freeze([...PROVIDER_SECRET_NAMES, ADMIN_SECRET_NAME, ...PROBE_SECRET_NAMES, ...BILLING_SECRET_NAMES, ALERT_SECRET_NAME, PRICES_SECRET_NAME, MAIL_SECRET_NAME, TOPUP_SECRET_NAME, CAPTCHA_SECRET_NAME, SEARCH_SECRET_NAME, PICTURES_SECRET_NAME]);

/**
 * The one non-secret env value, set LITERALLY in the measured compose (`- IDYL_ENV=production`, never `${IDYL_ENV}`: a
 * `${…}` value is an unmeasured CVM secret the operator controls). The ledger's anchor guard (services/ledger) refuses
 * the plain anchor when it is production (R-G3.6); renderCompose writes the literal line and checkCompose accepts
 * nothing else.
 */
export const MODE_NAME = 'IDYL_ENV';

/**
 * Files that exist only inside a TEE guest: the same list as the ledger's TEE_MARKERS (services/ledger
 * anchor-client.js; import it from there once merged). Defence in depth beside the ledger's anchor guard.
 */
export const DSTACK_SOCKET = '/var/run/dstack.sock';
/** True only for a unix socket at p (not a directory or file of that name). */
export function isSocketPath(p, stat = statSync) {
  try {
    return stat(p).isSocket();
  } catch {
    return false;
  }
}
/**
 * A *.sock TEE marker is present when it is a socket, or when it cannot be checked (any stat error other
 * than ENOENT, e.g. EACCES): fail closed, so a marker we may not read never makes a TEE look like a laptop. Only for
 * the marker check; production's own dstack check still needs a real socket (isSocketPath).
 */
export function socketMarkerPresent(p, stat = statSync) {
  try {
    return stat(p).isSocket();
  } catch (e) {
    return e?.code !== 'ENOENT';
  }
}
export const TEE_MARKERS = Object.freeze(['/var/run/dstack.sock', '/var/run/tappd.sock', '/dev/tdx_guest', '/sys/kernel/config/tsm/report']);

/**
 * Refuses boot inside a TEE (any marker present) unless IDYL_ENV is exactly `production`, so a CVM can never run with
 * development settings (the ledger's guard would then allow the plain anchor). And IDYL_ENV=production needs the dstack
 * socket (the measured compose mounts it). Local dev, soak and tests (no marker, IDYL_ENV not production) boot. Names
 * only.
 */
export function checkTeeMode(env, { markers = TEE_MARKERS, exists = existsSync, isSocket = isSocketPath, socketMarker = isSocket === isSocketPath ? socketMarkerPresent : isSocket, dstackSocket = DSTACK_SOCKET } = {}) {
  // a *.sock marker counts only as a socket (docker creates a DIRECTORY at a missing bind source path);
  // or when it cannot be checked (stat error other than ENOENT: fail closed, socketMarkerPresent)
  const present = (m) => (m.endsWith('.sock') ? socketMarker(m) : exists(m));
  if (markers.some(present) && env[MODE_NAME] !== 'production') throw new BootRefused('tee_without_production: a TEE marker is present and IDYL_ENV is not production');
  // the other way round: production means the measured compose, which always mounts the dstack socket
  if (env[MODE_NAME] === 'production' && !isSocket(dstackSocket)) throw new BootRefused('production_without_dstack: IDYL_ENV is production and the dstack socket is missing');
}

/**
 * K8 (off by default): the measured config's `admin: { port, host? }` moves the admin endpoint off the public port to
 * `port`, bound to `host` (default 0.0.0.0 inside the container). The port is never published in the compose (which is
 * canonical: renderCompose publishes 8443 only) and is not in the app-compose port policy (APP_SETTINGS: dstack's
 * gateway forwards only those ports), so it is reachable only from inside the CVM's network. Absent → null (admin on
 * the public port, as before). Any other shape refuses boot (names only).
 * → { port, host } | null
 */
export function adminListenOf(config, { reserved = [8443, 9100] } = {}) {
  const a = config?.admin;
  if (a === undefined) return null;
  const policy = [...APP_SETTINGS.port_policy.ports.map((p) => p.port), OWN_PORT]; // this machine listens on OWN_PORT, forwarded or not
  const ok =
    a !== null && typeof a === 'object' && !Array.isArray(a) &&
    Object.keys(a).every((k) => k === 'port' || k === 'host') &&
    Number.isSafeInteger(a.port) && a.port >= 1024 && a.port <= 65535 &&
    !reserved.includes(a.port) && !policy.includes(a.port) &&
    (a.host === undefined || (typeof a.host === 'string' && isIP(a.host) !== 0));
  if (!ok) throw new BootRefused('admin: { port: 1024-65535, not the gateway, metrics or a port-policy port; host?: an IP address }');
  return { port: a.port, host: a.host ?? '0.0.0.0' };
}

/**
 * Inside a TEE (a marker present, as checkTeeMode) the measured config must say proxy_protocol: true. The
 * measured app-compose's port policy sends PROXY v2 on 8443 (APP_SETTINGS), so without it every client address would be
 * the dstack gateway's and per-address login limits would lump all users together. Names only.
 */
export function checkTeeProxy(config, { markers = TEE_MARKERS, exists = existsSync, socketMarker = socketMarkerPresent } = {}) {
  const present = (m) => (m.endsWith('.sock') ? socketMarker(m) : exists(m));
  if (markers.some(present) && config?.proxy_protocol !== true) throw new BootRefused('tee_without_proxy_protocol: a TEE marker is present and the measured config does not set proxy_protocol: true');
}

/**
 * The data directory must be writable by this process (a volume created by an older image is root's
 * and stays so). Writes, syncs and removes a probe file; any failure refuses boot as data_not_writable.
 */
export function checkDataWritable(dir) {
  const probe = join(dir, `.write-probe-${process.pid}`);
  try {
    const fd = openSync(probe, 'w', 0o600);
    try {
      writeSync(fd, 'ok');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    unlinkSync(probe);
  } catch {
    throw new BootRefused('data_not_writable: the data volume is not writable by the app user');
  }
}

/** Set by Docker and by the node base image; carry no secret and are never read by the gateway. */
export const SYSTEM_NAMES = Object.freeze(['PATH', 'HOME', 'HOSTNAME', 'NODE_VERSION', 'YARN_VERSION', 'TERM']);
/** The C library keeps memory for fewer threads apart, literally in the compose like the mode (2026-12-31): no other value. */
export const ARENAS = Object.freeze({ name: 'MALLOC_ARENA_MAX', value: '2' });

const KEY_RE = /^[A-Za-z0-9._\-]{16,512}$/;

export class BootRefused extends Error {
  constructor(reason, names = []) {
    super(`boot refused: ${reason}${names.length ? ': ' + names.join(',') : ''}`);
    this.code = 'boot_refused';
    this.reason = reason;
    this.names = names;
  }
}

/** Returns { provider: [key, ...] } for the providers whose secret is present. Throws BootRefused. */
export function validateEnv(env) {
  const unknown = Object.keys(env).filter((n) => !SECRET_NAMES.includes(n) && !SYSTEM_NAMES.includes(n) && n !== MODE_NAME && !(n === ARENAS.name && env[n] === ARENAS.value));
  if (unknown.length) throw new BootRefused('unknown env', unknown.sort());
  const pools = {};
  const bad = [];
  for (const name of PROVIDER_SECRET_NAMES) {
    if (!(name in env) || env[name] === '') continue; // compose passes '' for a secret left unset: that provider is off
    const keys = String(env[name]).split(',');
    if (keys.length === 0 || !keys.every((k) => KEY_RE.test(k)) || new Set(keys).size !== keys.length) bad.push(name);
    else pools[name.slice('IDYL_PROVIDER_KEYS_'.length).toLowerCase()] = keys;
  }
  const admin = env[ADMIN_SECRET_NAME];
  if (admin !== undefined && admin !== '' && !ADMIN_TOKEN_RE.test(String(admin))) bad.push(ADMIN_SECRET_NAME);
  const poolKeys = new Set(Object.values(pools).flat());
  for (const name of PROBE_SECRET_NAMES) {
    if (!(name in env) || env[name] === '') continue;
    const keys = String(env[name]).split(',');
    if (!keys.every((k) => KEY_RE.test(k)) || new Set(keys).size !== keys.length || keys.some((k) => poolKeys.has(k))) bad.push(name); // never a pool key (provider-tee)
  }
  for (const name of [...BILLING_SECRET_NAMES, MAIL_SECRET_NAME, TOPUP_SECRET_NAME, CAPTCHA_SECRET_NAME, SEARCH_SECRET_NAME, PICTURES_SECRET_NAME]) if (name in env && env[name] !== '' && !KEY_RE.test(String(env[name]))) bad.push(name);
  if (!alertWebhookOk(env[ALERT_SECRET_NAME])) bad.push(ALERT_SECRET_NAME);
  if (bad.length) throw new BootRefused('bad secret', bad);
  return pools;
}

const CHAT_ID_RE = /^(-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/;
/**
 * O4: the one parser of the alert webhook secret (env.js validateEnv and alert-sink.js): `<https URL>` or
 * `<https URL> <chat_id>` → { url, chatId } | null (unset or ''). Throws Error('bad') otherwise (boot names the secret only).
 */
export function parseAlertWebhook(value) {
  if (value === undefined || value === null || value === '') return null;
  const parts = String(value).trim().split(/\s+/);
  if (parts.length > 2 || String(value).length > 1024) throw new Error('bad');
  let u;
  try {
    u = new URL(parts[0]);
  } catch {
    throw new Error('bad');
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.hash) throw new Error('bad');
  if (parts[1] !== undefined && !CHAT_ID_RE.test(parts[1])) throw new Error('bad');
  return { url: u.href, chatId: parts[1] ?? null };
}
const alertWebhookOk = (v) => {
  try {
    parseAlertWebhook(v);
    return true;
  } catch {
    return false;
  }
};

const PRICE_KEYS = ['in_usd_micro_per_m', 'out_usd_micro_per_m'];
const CACHED_PRICE_KEY = 'cached_in_usd_micro_per_m';
const ROUTE_ID_RE = /^[\x21-\x7e]{1,200}$/;
/**
 * The one parser of IDYL_PROVIDER_PRICES (main.js and check-release.mjs --prices): JSON object of route id →
 * { in_usd_micro_per_m, out_usd_micro_per_m, cached_in_usd_micro_per_m? } (exactly these keys, safe integers > 0: a 0 is a placeholder, never a cost;
 * cached at most in; without it the provider bills cached input as input), at most 64 KiB and 1000 routes.
 * → Map(route id → frozen { price_in, price_out, price_cached }) (routing.js loadCatalog's routeCosts). Throws Error('bad') with no
 * detail otherwise: no part of the value ever reaches a message.
 */
export function parseProviderPrices(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 65536) throw new Error('bad');
  let o;
  try {
    o = JSON.parse(value);
  } catch {
    throw new Error('bad');
  }
  const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!plain(o)) throw new Error('bad');
  const ids = Object.keys(o);
  if (ids.length === 0 || ids.length > 1000) throw new Error('bad');
  const out = new Map();
  for (const id of ids) {
    const p = o[id];
    if (!ROUTE_ID_RE.test(id) || !plain(p)) throw new Error('bad');
    const keys = Object.keys(p);
    const want = keys.includes(CACHED_PRICE_KEY) ? [...PRICE_KEYS, CACHED_PRICE_KEY] : PRICE_KEYS;
    if (keys.length !== want.length || !want.every((k) => keys.includes(k) && Number.isSafeInteger(p[k]) && p[k] > 0)) throw new Error('bad');
    const cached = p[CACHED_PRICE_KEY] ?? p.in_usd_micro_per_m;
    if (cached > p.in_usd_micro_per_m) throw new Error('bad');
    out.set(id, Object.freeze({ price_in: p.in_usd_micro_per_m, price_out: p.out_usd_micro_per_m, price_cached: cached }));
  }
  return out;
}

/**
 * R-C1 route cost prices from the IDYL_PROVIDER_PRICES secret (parseProviderPrices). Fail closed in every mode: unset
 * or '' → BootRefused provider_prices_missing; malformed → provider_prices_bad. Messages name the secret only.
 */
export function providerPricesOf(env) {
  const v = env[PRICES_SECRET_NAME];
  if (v === undefined || v === null || v === '') throw new BootRefused(`provider_prices_missing: the ${PRICES_SECRET_NAME} secret is not set (R-C1: every catalog route needs a cost price)`);
  try {
    return parseProviderPrices(String(v));
  } catch {
    throw new BootRefused(`provider_prices_bad: ${PRICES_SECRET_NAME} is not a JSON map of route id to { in_usd_micro_per_m, out_usd_micro_per_m, cached_in_usd_micro_per_m? }`);
  }
}

/** provider-tee's probePools: { provider: [key] } from IDYL_PROBE_KEYS_* (validateEnv checked them). */
export function probePoolsOf(env) {
  const out = {};
  for (const name of PROBE_SECRET_NAMES) if (env[name]) out[name.slice('IDYL_PROBE_KEYS_'.length).toLowerCase()] = String(env[name]).split(',');
  return out;
}

/** Providers that have pool keys but no probe key (boot alert probe_key_missing, a warning). */
export function probeKeyMissing(pools, probePools) {
  return Object.keys(pools ?? {}).filter((p) => (pools[p]?.length ?? 0) > 0 && !((probePools?.[p]?.length ?? 0) > 0));
}

/**
 * Tinfoil billing from the measured config + secrets: { publicIds, unmapped } where unmapped = pool keys whose
 * provider-tee key id (keyIdOf) has no Tinfoil public_id (their usage records answer 'unsupported'). A bad shape →
 * BootRefused.
 */
export function tinfoilBilling(config, poolKeys, keyIdOf) {
  const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if ((config.billing !== undefined && !plain(config.billing)) || (config.billing?.tinfoil !== undefined && !plain(config.billing.tinfoil))) throw new BootRefused('billing: an object of objects');
  const publicIds = config.billing?.tinfoil?.public_ids ?? {};
  if (!plain(publicIds) || !Object.entries(publicIds).every(([k, v]) => /^[0-9a-f]{16}$/.test(k) && typeof v === 'string' && /^[0-9a-f]{64}$/.test(v))) throw new BootRefused('billing.tinfoil.public_ids: D key id (16 hex) -> Tinfoil public_id (64 hex)');
  return { publicIds, unmapped: (poolKeys ?? []).filter((k) => !Object.hasOwn(publicIds, keyIdOf(k))).length };
}

/** Tinfoil's billing-export admin key, or null (validateEnv checked it). */
export const billingKeyOf = (env, provider) => env[`IDYL_BILLING_KEY_${provider.toUpperCase()}`] || null;

/** SHA-256 of the admin token (validated by validateEnv first), or null when none is set: the endpoint is off. */
export function adminTokenSha256(env) {
  const v = env[ADMIN_SECRET_NAME];
  return v === undefined || v === '' ? null : createHash('sha256').update(String(v)).digest();
}

/**
 * THE registry setting: host/org of both published images (gateway and anchor). Everything else derives from it: both
 * composes, the checks and the release tools. Change it only with `node deploy/launch/set-registry.mjs <host/org>`,
 * which also writes the two committed composes again; commit the three files together.
 */
export const IMAGE_REGISTRY = 'ghcr.io/idylnetwork';
export const COMPOSE_IMAGE_REPO = `${IMAGE_REGISTRY}/idyl-gateway-tee`;
/** The digest of `<repo>@sha256:<64 hex>` for exactly this repo, or null (shared with deploy/anchor-tee/release-entry.mjs). */
export function imageDigestOf(ref, repo) {
  if (typeof ref !== 'string' || !ref.startsWith(`${repo}@`)) return null;
  const d = ref.slice(repo.length + 1);
  return /^sha256:[0-9a-f]{64}$/.test(d) ? d : null;
}
export const PLACEHOLDER_DIGEST = `sha256:${'0'.repeat(64)}`;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
/** code-hash.js PLACEHOLDER_CODE_SHA256 (the committed compose's label; check-release refuses it). */
export const PLACEHOLDER_CODE_SHA256 = '0'.repeat(64);
const CODE_RE = /^[0-9a-f]{64}$/;

/**
 * The port of this one machine (own-port.js, R-U7, R-U8): two machines of the app may run side by side while one hands over
 * to the next, and 8443 is the gateway's. Here the operator and the other machine reach a certain one.
 */
export const OWN_PORT = 8444;
/**
 * Whether anybody outside reaches OWN_PORT: the measured app-compose says which ports the hosting forwards. On a machine whose
 * ports were not changed with the release, everything stays where it was before there was this port: also a machine that
 * cannot serve is reached at the public one.
 */
export function ownPortOpen(appCompose) {
  const p = JSON.parse(appCompose).port_policy;
  return p?.restrict_mode !== true || p.ports.some((x) => x.port === OWN_PORT);
}

/**
 * R-G5 / R-G3.6: the ONE allowed measured compose. Its only parameter is the pinned image digest; the env
 * is the literals `- IDYL_ENV=production` and `- MALLOC_ARENA_MAX=2` plus `${NAME}` references to SECRET_NAMES in that order (allowed_envs); the
 * dstack socket is mounted; the service keys are image, restart, ports, volumes, environment, ulimits, mem_limit,
 * memswap_limit (= mem_limit: no swap), stop_grace_period, labels. deploy/gateway-tee/docker-compose.yml is this text
 * with PLACEHOLDER_DIGEST and PLACEHOLDER_CODE_SHA256 (a test checks it byte for byte); the release step renders it
 * with the built digest and the image's code hash (build-image.mjs code_sha256).
 * Label idyl.code_sha256 (lesson from the TEST upgrades): the image's code hash (code-hash.js). Measured with the rest;
 * a new code changes the service definition, so docker compose recreates the container on an in-place upgrade, and
 * main.js refuses to boot when the code it runs is not the one named here (code_mismatch).
 */
export function renderCompose({ image_digest, code_sha256 = PLACEHOLDER_CODE_SHA256 } = {}) {
  if (typeof image_digest !== 'string' || !DIGEST_RE.test(image_digest)) throw new TypeError('renderCompose: image_digest sha256:<64 hex>');
  if (typeof code_sha256 !== 'string' || !CODE_RE.test(code_sha256)) throw new TypeError('renderCompose: code_sha256 <64 lowercase hex>');
  return [
    '# IDYL gateway enclave, dstack app compose. Measured: its hash is the release\'s compose hash',
    '# (R-G1). GENERATED: this file is services/gateway-tee/src/env.js renderCompose() with the placeholder digest, and',
    '# checkCompose accepts only that rendering, byte for byte; change renderCompose, never this file alone.',
    '# The release step renders it with the digest of the image it built (reproducible build: Dockerfile). Env: the',
    '# literal IDYL_ENV=production (never ${IDYL_ENV}: the ledger\'s guard refuses the unattested plain anchor, R-G3.6) and the',
    '# secrets as ${NAME} references (env.js SECRET_NAMES); their values are CVM secrets entered by a human, never here.',
    'services:',
    '  gateway:',
    `    image: ${COMPOSE_IMAGE_REPO}@${image_digest}`,
    '    labels:',
    `      idyl.code_sha256: "${code_sha256}"`,
    '    restart: "no"',
    '    ports:',
    '      - "8443:8443"',
    `      - "${OWN_PORT}:${OWN_PORT}"`,
    '    volumes:',
    '      - /var/run/dstack.sock:/var/run/dstack.sock',
    '      - gateway-data:/data',
    '    environment:',
    `      - ${MODE_NAME}=production`,
    `      - ${ARENAS.name}=${ARENAS.value}`,
    ...SECRET_NAMES.map((n) => `      - ${n}=\${${n}}`),
    '    ulimits:',
    '      core: 0',
    '    mem_limit: 3g',
    '    memswap_limit: 3g',
    '    stop_grace_period: 14m',
    'volumes:',
    '  gateway-data:',
    '',
  ].join('\n');
}

/**
 * The dstack app settings of the measured app-compose, the only accepted ones (deploy/gateway-tee/
 * app-settings.json without its `_comment` keys must equal this; release-entry.mjs builds app-compose.json from it).
 * Spike S1/S2: port 8443 with PROXY v2 (config proxy_protocol), 8090 for the guest agent. OWN_PORT the same way (R-U8).
 */
export const APP_SETTINGS = Object.freeze({
  public_logs: false,
  public_sysinfo: false,
  kms_enabled: true,
  gateway_enabled: true,
  public_tcbinfo: false,
  port_policy: { restrict_mode: true, ports: [{ port: 8090, pp: false }, { port: 8443, pp: true }, { port: OWN_PORT, pp: true }] },
});

/** Sorted keys at every level, no whitespace (release-entry.mjs canonicalJson, the bytes dstack hashes). */
const canonical = (v) =>
  Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v);

/** The app settings without `_comment` keys equal APP_SETTINGS exactly (no extra key, no other value). */
export function appSettingsCanonical(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false;
  return canonical(Object.fromEntries(Object.entries(settings).filter(([k]) => !k.startsWith('_')))) === canonical(APP_SETTINGS);
}

/** The image digest of a compose's one image line (strict), or null. */
export function composeDigest(text) {
  if (typeof text !== 'string') return null;
  const all = [...text.matchAll(/^ {4}image: ([^\n]*)$/gm)];
  return all.length === 1 ? imageDigestOf(all[0][1], COMPOSE_IMAGE_REPO) : null;
}

/** The code hash of a compose's one idyl.code_sha256 label (strict, code-hash.js codeLabelOf), or null. */
export function composeCodeSha256(text) {
  if (typeof text !== 'string') return null;
  const all = [...text.matchAll(/^ {6}idyl\.code_sha256: "([^"\n]*)"$/gm)];
  return all.length === 1 && CODE_RE.test(all[0][1]) ? all[0][1] : null;
}

/**
 * R-G5 checks on the deployment description: the compose must be renderCompose() of its own digest, byte for byte
 * (LF only, no BOM, trailing newline): `compose_not_canonical` with the first differing line otherwise. No YAML is
 * interpreted here, so no YAML trick (escapes, documents, quoted keys, anchors) can carry anything the rendering does
 * not. Plus the dstack app settings: exactly APP_SETTINGS. Returns a list of problems; empty = ok.
 */
export function checkCompose(composeText, appSettings) {
  const problems = [];
  const digest = composeDigest(composeText);
  const code = composeCodeSha256(composeText);
  if (!digest) problems.push('compose_not_canonical: no single pinned image line');
  else if (!code) problems.push('compose_not_canonical: no single idyl.code_sha256 label');
  else {
    const want = renderCompose({ image_digest: digest, code_sha256: code });
    if (composeText !== want) {
      const a = composeText.split('\n');
      const b = want.split('\n');
      let i = 0;
      while (i < Math.max(a.length, b.length) && a[i] === b[i]) i++;
      problems.push(`compose_not_canonical: line ${i + 1} differs`);
    }
  }
  if (!appSettingsCanonical(appSettings)) problems.push('app_settings_not_canonical: app-settings.json must equal env.js APP_SETTINGS (comments aside)');
  return problems;
}
