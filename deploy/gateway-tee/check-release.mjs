#!/usr/bin/env node
// Release gate (R-G5) for the gateway and the anchor CVM. Each refusal is one line starting with a named code.
//   node deploy/gateway-tee/check-release.mjs [--role gateway|anchor] [--compose <rendered compose>]
//        [--app-compose <app-compose.json>] [--config <measured config>] [--gateway-config <file>] [--prices <file>]
//        [--rehearsal]
// gateway (default): the compose must be env.js renderCompose() of its digest, byte for byte, the
//   placeholder digest is refused, so only a compose rendered by the release step can ship; --app-compose: the final
//   measured app-compose must equal release-entry.mjs canonicalAppCompose of its digest, and its bytes canonicalJson of
//   that object (reviews 58, 59); the measured config (default config/gateway.json) must be ready to serve (C4,
//   checkGatewayConfig below).
// --prices <file> (gateway, required): IDYL's PRIVATE cost-price file, the same JSON as the IDYL_PROVIDER_PRICES CVM
//   secret (route id -> { in_usd_micro_per_m, out_usd_micro_per_m, cached_in_usd_micro_per_m? }; env.js parseProviderPrices). It lives outside the
//   repository (private release tooling, policy 2026-12-16) and is never committed or printed. With it, R-C1 is
//   checked as main.js boots: every catalog route priced, no route sold below its cost. Without it the gate
//   refuses (prices_missing); --rehearsal skips that check and says so.
// anchor: the same for deploy/anchor-tee (renderAnchorCompose, canonicalAnchorAppCompose, config/anchor.json), and
//   the anchor's release keys must equal the gateway config's (--gateway-config, default config/gateway.json).
// The committed files carry placeholders (digest, keys, anchor_url, tls.domain), so both roles refuse them by design.
// --rehearsal: DEV ONLY, for a local rehearsal (anchor in a sibling container, no DNS). It skips
//   only the anchor_url and tls.domain checks (and R-C1 when --prices is absent), prints what it skipped, says "NOT A RELEASE" and exits 3 (never 0);
//   every other check still refuses (exit 1). Refused (exit 2) with --app-compose or --role anchor.
import { readFileSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkCompose, composeDigest, composeCodeSha256, parseProviderPrices } from '../../services/gateway-tee/src/env.js';
import { mailerConfigProblem } from '../../services/gateway-tee/src/mailer.js';
import { topupConfigProblem, isSmallOrder } from '../../services/gateway-tee/src/topup/config.js';
import { googleConfigProblem } from '../../services/gateway-tee/src/google.js';
import { mainName, extraNames } from '../../services/gateway-tee/src/extra-names.js';
import { plainApiOf } from '../../services/gateway-tee/src/plain-api.js';
import { termsVersionOf } from '../../services/gateway-tee/src/terms.js';
import { openProviderOf } from '../../services/gateway-tee/src/open.js';

/** tls.domain as main.js resolves it at boot (a stand-in app id for the host's own address), or null when refused. */
const domainOf = (tls) => {
  try {
    return mainName(tls, '0'.repeat(40));
  } catch {
    return null;
  }
};

const here = dirname(fileURLToPath(import.meta.url));
const ZERO = '0'.repeat(64);

const RESERVED_LABELS = ['invalid', 'example', 'test', 'localhost', 'local', 'internal', 'onion', 'localdomain'];

/**
 * Not a real deployment DNS name: empty, any IP literal (IPv4, or bracketed IPv6: a CVM is reached by name through the
 * dstack gateway, and private, link-local or metadata addresses must never be measured), a reserved name (RFC 2606,
 * RFC 6761, RFC 8375 home.arpa, RFC 7686 onion, .internal, .localdomain) or a single label.
 */
export function isPlaceholderHost(host) {
  if (typeof host !== 'string' || !host) return true;
  if (host.startsWith('[') || isIP(host) !== 0) return true;
  const h = host.toLowerCase().replace(/\.$/, '');
  if (/^[0-9.]+$/.test(h)) return true; // numeric forms URL parsing would turn into an IPv4 address
  const labels = h.split('.');
  if (labels.length < 2) return true;
  if (labels.some((l) => RESERVED_LABELS.includes(l))) return true;
  if (/(^|\.)example\.(com|net|org)$/.test(h) || /(^|\.)home\.arpa$/.test(h) || h.endsWith('.arpa')) return true;
  return false;
}

/**
 * anchor_url: the raw string is what main.js reads (startsWith('https://') picks the attested anchor), so the raw
 * string itself must be https, without spaces, and already in the URL's normal form (url === new URL(url).href); no
 * userinfo, query or fragment; a real host name. anchor_url_bad for the form, anchor_url_placeholder for the host.
 */
export function anchorUrlProblem(url) {
  if (typeof url !== 'string' || !/^https:\/\/\S+$/.test(url)) return 'anchor_url_bad: anchor_url must be a raw https:// URL with no spaces (plain http is development only)';
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'anchor_url_bad: anchor_url is not a URL';
  }
  if (u.username || u.password) return 'anchor_url_bad: anchor_url must not carry userinfo';
  if (u.search || u.hash) return 'anchor_url_bad: anchor_url must not carry a query or fragment';
  if (isPlaceholderHost(u.hostname)) return `anchor_url_placeholder: ${u.hostname.slice(0, 80)} is a placeholder or an IP literal (set the anchor CVM's DNS name)`;
  if (!domainOf({ domain: u.hostname })) return 'anchor_url_bad: the host is not a plain lower-case DNS name (no trailing dot, no underscore)';
  if (url !== u.href) return `anchor_url_bad: write anchor_url in its normal form ${u.href.slice(0, 120)}`;
  return null;
}

/**
 * release_keys in idyl-protocol's JSON form ({ alg, ed25519, ml_dsa_65 }; P.parsePublicKey), on purpose: verifyList
 * now also takes a release-key.mjs public file ({ alg, pem, mlDsa65, fingerprint }), but other key readers (provider-tee's
 * AcceptedList, the ledger's anchor) may not, so the gate keeps requiring the converted form.
 * 1 <= release_threshold <= the number of distinct keys (fingerprints). prefix '' or 'anchor_'.
 */
function releaseKeyProblems(P, keys, threshold, prefix) {
  if (!Array.isArray(keys) || keys.length === 0) return [];
  const problems = [];
  const fps = new Set();
  keys.forEach((k, i) => {
    try {
      fps.add(P.parsePublicKey(k).fingerprint);
    } catch {
      const file = k && typeof k === 'object' && typeof k.pem === 'string' && typeof k.mlDsa65 === 'string';
      problems.push(`${prefix}release_key_bad: release_keys[${i}] is not idyl-protocol's key form { alg, ed25519, ml_dsa_65 }${file ? ' (a release-key.mjs public file: convert it with fromReleaseKeyJson, `k.ed25519 ? k : fromReleaseKeyJson(k)`)' : ''}`);
    }
  });
  const t = threshold ?? 1;
  if (!Number.isInteger(t) || t < 1 || t > fps.size) problems.push(`${prefix}release_threshold_bad: release_threshold must be an integer from 1 to the number of distinct release keys`);
  return problems;
}

/**
 * R-C1 at the gate, as main.js boots: D must accept the config's routes (createProviderApi), and the prices from the
 * private file (parseProviderPrices, the secret's own parser) price every catalog route; the provider module's own provider_price, if it
 * still returns one, is ignored. No problem line ever carries a price.
 */
async function catalogCostProblems(config, prices) {
  const { loadCatalog, unpricedRoutes } = await import('../../services/gateway-tee/src/routing.js');
  const { createProviderApi } = await import('../../services/provider-tee/index.js');
  let dRoutes;
  try {
    dRoutes = await createProviderApi({ routes: config.routes }).routes();
  } catch {
    return ['routes_bad: provider-tee refuses the config\'s routes (provider, upstream_model, id = <provider>:<upstream_model>, no duplicate, reasoning_effort true only where the provider module forwards it)'];
  }
  const list = [...(dRoutes instanceof Map ? dRoutes.values() : dRoutes)];
  let catalog;
  try {
    catalog = loadCatalog(config.catalog, { routeCosts: prices, knownRoutes: new Map(list.map((r) => [r.id, r])) }); // R-O2, R-B0
  } catch (e) {
    return [`catalog_bad: ${String(e.message).slice(0, 160)}`];
  }
  return [
    ...unpricedRoutes(config.catalog, prices).map((u) => `route_price_missing: offering ${u.offering.slice(0, 80)} route ${u.route.slice(0, 80)} has no price in the --prices file (main.js refuses boot)`),
    ...catalog.belowCost.map((id) => `offering_below_cost: offering ${id.slice(0, 80)} sells a route below its cost (R-C1)`),
    ...catalog.cachedBelowCost.map((id) => `cached_price_below_cost: offering ${id.slice(0, 80)} sells cached input below its cost, or its route has no cached_in_usd_micro_per_m in the --prices file (R-C1)`),
  ];
}

/**
 * Sell prices are set by the owners (R1) and committed in the measured config; until then price_in / price_out are
 * null. One line per offering without a price above 0 in both directions, its own or a route's (nothing is free, policy
 * 2026-12-19). price_cached is optional, but never 0 or null.
 */
export function missingSellPrices(config) {
  const set = (v) => Number.isFinite(v) && v > 0;
  return (Array.isArray(config?.catalog) ? config.catalog : [])
    .filter((o) => [o, ...Object.values(o?.route_prices ?? {})].some((p) => !set(p?.price_in) || !set(p?.price_out) || (p.price_cached !== undefined && !set(p.price_cached))))
    .map((o) => `offering_price_missing: offering ${String(o?.id).slice(0, 80)} has no sell price (price_in, price_out in the measured config; the owners set it, never a guess)`);
}

/** The --prices file → { prices } (Map) or { problem } (named code, never the file's content). */
export function readPricesFile(file) {
  if (!file) return { problem: 'prices_missing: --prices <file> is required (IDYL\'s private cost prices, the IDYL_PROVIDER_PRICES value; never in the repository)' };
  let text;
  try {
    text = readFileSync(file, 'utf8').trim();
  } catch {
    return { problem: 'prices_unreadable: the --prices file cannot be read' };
  }
  try {
    return { prices: parseProviderPrices(text) };
  } catch {
    return { problem: 'prices_bad: the --prices file is not a JSON map of route id to { in_usd_micro_per_m, out_usd_micro_per_m, cached_in_usd_micro_per_m? } (env.js parseProviderPrices)' };
  }
}

/** R-C3: every fast offering counts as fast by the speeds of the release (route_speeds), or it would start unavailable. */
export async function fastProblems(config, now = Date.now()) {
  const { createFastCheck, routeSpeedsOf } = await import('../../services/gateway-tee/src/fast.js');
  const { loadCatalog } = await import('../../services/gateway-tee/src/routing.js');
  let released;
  let catalog;
  try {
    released = routeSpeedsOf(config);
    catalog = loadCatalog(config.catalog);
  } catch (e) {
    return String(e?.message).startsWith('route_speeds_bad') ? [e.message] : []; // a bad catalog is named by the other checks
  }
  const fast = createFastCheck({ catalog, measured: () => null, released, now: () => now });
  return [...catalog.values()].filter((o) => o.tier === 'fast' && !o.routes.some((id) => fast.qualifies(o, id))).map((o) => `fast_not_measured: offering ${o.id} has no measured speed (route_speeds, at most 30 days old) that beats its standard offering's usual route`);
}

/**
 * C4: the measured gateway config is ready to serve. Codes: routes_empty, release_keys_empty, catalog_route_unknown,
 * anchor_url_placeholder, tls_domain_placeholder, email_without_mailer, mailer_bad, route_price_in_config, offering_price_missing
 * (R-C1 is then judged only once every offering has its sell price), and R-C1 against
 * `prices` (the parsed --prices file: prices_missing without it, route_price_missing, offering_below_cost, cached_price_below_cost), and route_preference_bad. With
 * { rehearsal: true } the two placeholder address checks, and prices_missing, are returned in `skipped` instead (dev only).
 */
export async function checkGatewayConfig(config, { rehearsal = false, prices = null, pricesProblem = null } = {}) {
  const P = await import('../../packages/idyl-protocol/src/index.js');
  const problems = [];
  const skipped = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) return { problems: ['config_not_object: the measured config is not a JSON object'], skipped };
  const routes = Array.isArray(config.routes) ? config.routes : [];
  if (routes.length === 0) problems.push('routes_empty: the measured config has no routes (D route ids with provider, upstream_model)');
  // Policy 2026-12-16: no cost price in the measured config (main.js refuses boot the same way)
  if (routes.some((r) => r && typeof r === 'object' && Object.hasOwn(r, 'provider_price'))) problems.push('route_price_in_config: a route carries provider_price; cost prices go only in the IDYL_PROVIDER_PRICES secret and the private --prices file');
  if (!Array.isArray(config.release_keys) || config.release_keys.length === 0) problems.push('release_keys_empty: no release public key (K6): every list would be refused and G4 fails closed');
  problems.push(...releaseKeyProblems(P, config.release_keys, config.release_threshold, ''));
  const ids = new Set(routes.map((r) => r?.id));
  for (const o of Array.isArray(config.catalog) ? config.catalog : []) {
    for (const r of Array.isArray(o?.routes) ? o.routes : []) if (!ids.has(r)) problems.push(`catalog_route_unknown: offering ${String(o?.id).slice(0, 80)} names route ${String(r).slice(0, 80)}, not among the config's routes`);
  }
  const placeholder = [];
  const a = anchorUrlProblem(config.anchor_url);
  if (a) placeholder.push(a);
  if (isPlaceholderHost(domainOf(config.tls) ?? config.tls?.domain)) placeholder.push(`tls_domain_placeholder: tls.domain ${String(config.tls?.domain ?? '').slice(0, 80)} is a placeholder (O2: the gateway's DNS name)`);
  // main.js's DNS check runs whatever the placeholder result (and in a rehearsal too): a name main.js refuses
  // never boots, so it is never skipped
  try {
    for (const n of extraNames(config.tls)) if (isPlaceholderHost(n)) placeholder.push(`tls_also_placeholder: tls.also ${n} is a placeholder`);
  } catch (e) {
    problems.push(`tls_also_bad: ${e.message}`);
  }
  try {
    plainApiOf(config);
  } catch (e) {
    problems.push(`plain_api_bad: ${e.message}`);
  }
  try {
    termsVersionOf(config);
  } catch (e) {
    problems.push(`terms_version_bad: ${e.message}`);
  }
  try {
    openProviderOf(config);
  } catch (e) {
    problems.push(`open_provider_bad: ${e.message}`);
  }
  if (!domainOf(config.tls)) problems.push('tls_domain_bad: tls.domain is not a lower-case DNS name, or "<app_id>-8443s.<base domain>", as main.js accepts it (extra-names.js mainName)');
  if (Object.hasOwn(config, 'route_costs')) problems.push('route_costs_present: main.js refuses route_costs (R-C1 prices come from the IDYL_PROVIDER_PRICES secret)');
  if (typeof config.tls?.acme_directory !== 'string' || !config.tls.acme_directory.startsWith('https://')) problems.push('acme_directory_bad: tls.acme_directory must be an https:// URL (main.js refuses boot otherwise)');
  (rehearsal ? skipped : problems).push(...placeholder);
  const mail = mailerConfigProblem(config); // email_without_mailer, mailer_bad
  if (mail) problems.push(mail);
  const google = googleConfigProblem(config); // google_bad
  if (google) problems.push(google);
  const topup = topupConfigProblem(config); // topup_bad
  if (topup) problems.push(topup);
  else if (config.topup) problems.push(...topupValueProblems(config));
  const { picturesConfigProblem, picturesOf } = await import('../../services/gateway-tee/src/pictures.js');
  const pictures = picturesConfigProblem(config); // pictures_bad
  if (pictures) problems.push(pictures);
  else if (config.pictures && prices) {
    const { off, edits_off } = picturesOf(config, prices);
    if (edits_off) problems.push(`pictures_price: ${edits_off} (${config.pictures.route.id}:edit; one changed picture as 1M output units)`);
    if (off) problems.push(`pictures_price: ${off} (${config.pictures.route.id}; one picture as 1M output units)`);
  }
  const { picturesOpenProblem, picturesOpenOf } = await import('../../services/gateway-tee/src/pictures-open.js');
  const openWay = picturesOpenProblem(config); // pictures_open_bad
  if (openWay) problems.push(openWay);
  else if (config.pictures_open && prices) for (const { offering, why } of picturesOpenOf(config, prices).unused) problems.push(`pictures_open_price: ${why} (${offering}; one picture as 1M units: out as a rule, in at the most)`);
  const { studioProblem, studioOf } = await import('../../services/gateway-tee/src/studio.js');
  const films = studioProblem(config); // studio_bad
  if (films) problems.push(films);
  else if (config.studio && prices) for (const { id, why } of studioOf(config, prices).unused) problems.push(`studio_price: ${why} (studio:${id}; one second as 1M output units, what it costs as a rule)`);
  const { dictationConfigProblem, dictationOf } = await import('../../services/gateway-tee/src/dictation.js');
  const dictation = dictationConfigProblem(config); // dictation_bad
  if (dictation) problems.push(dictation);
  else if (config.dictation && prices) {
    const { off, unused = [] } = dictationOf(config, prices);
    if (off) problems.push(`dictation_price: ${off} (every route; one recording as 1M output units)`);
    for (const { id, why } of unused) problems.push(`dictation_price: ${why} (${id}; one recording as 1M output units)`);
  }
  const { captchaConfigProblem, captchaOf } = await import('../../services/gateway-tee/src/captcha.js');
  const puzzle = captchaConfigProblem(config); // captcha_bad
  if (puzzle) problems.push(puzzle);
  else if (config.captcha && prices) {
    const { off, unused = [] } = captchaOf(config, prices);
    if (off) problems.push(`captcha_price: ${off} (every kind; one captcha as 1M output units)`);
    for (const { kind, why } of unused) problems.push(`captcha_price: ${why} (${kind}; one captcha as 1M output units)`);
  }
  try {
    (await import('../../services/gateway-tee/src/routing.js')).routePreferenceOf(config);
  } catch (e) {
    problems.push(e.message); // route_preference_bad
  }
  if (routes.length > 0) problems.push(...(await fastProblems(config)));
  const unsold = missingSellPrices(config);
  problems.push(...unsold);
  const noPrices = pricesProblem ?? (prices ? null : readPricesFile(undefined).problem);
  if (noPrices) (rehearsal && noPrices.startsWith('prices_missing') ? skipped : problems).push(noPrices);
  else if (routes.length > 0 && unsold.length === 0 && !problems.some((p) => p.startsWith('catalog_route_unknown'))) problems.push(...(await catalogCostProblems(config, prices)));
  return { problems, skipped };
}

/** The first day the Terms for crypto payments could be in force: before it they were drafts. */
const TERMS_SINCE = '2026-12-23';
/** Not a key somebody made: a point of small order, few different bytes, or bytes that count up or down. */
export function isMadeUpKey(hex) {
  const b = Buffer.from(hex, 'hex');
  const step = (b[1] - b[0]) & 255;
  return isSmallOrder(hex) || new Set(b).size < 16 || b.every((x, i) => i === 0 || ((x - b[i - 1]) & 255) === step);
}
/** What boot cannot tell from the right values of crypto top-ups, but no release has. */
function topupValueProblems({ topup: t, terms_version: terms }) {
  const bad = (what) => `topup_value_bad: ${what}`;
  const host = new URL(t.url).hostname;
  return [
    ...(isPlaceholderHost(host) || !domainOf({ domain: host }) ? [bad(`url: ${host.slice(0, 80)} is a placeholder, an address or no plain DNS name`)] : []),
    ...(/^ck_[0-9a-f]{16}$/.test(t.key_id) ? [] : [bad('key_id: the service makes ck_ and 16 hex')]), // never its text: a secret pasted here by mistake must not be printed
    ...[['answer_key', t.answer_key], ...t.manifest_keys.map((k, i) => [`manifest_keys[${i}]`, k.key])].filter(([, k]) => isMadeUpKey(k)).map(([n]) => bad(`${n}: a made-up key`)),
    ...(/^\d{4}-/.test(terms ?? '') && terms < TERMS_SINCE ? [`terms_version_bad: ${terms} is before ${TERMS_SINCE}: no Terms for crypto payments were in force then`] : []),
  ];
}

/** The anchor's measured config (attested mode) is ready, and pins the gateway's release keys. */
export async function checkAnchorConfig(anchor, gatewayConfig) {
  const P = await import('../../packages/idyl-protocol/src/index.js');
  const problems = [];
  if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) return ['anchor_config_bad: not a JSON object'];
  if (anchor.mode !== 'attested') problems.push('anchor_config_bad: mode must be "attested" (R-G3.6)');
  if (anchor.port !== 8443) problems.push('anchor_config_bad: port must be 8443 (the port in the anchor compose and port policy)');
  if (anchor.dstack_socket !== '/var/run/dstack.sock') problems.push('anchor_config_bad: dstack_socket must be /var/run/dstack.sock (the compose mount)');
  for (const k of ['data_dir', 'tls_dir', 'release_list_file']) if (typeof anchor[k] !== 'string' || !anchor[k].startsWith('/data/')) problems.push(`anchor_config_bad: ${k} must be under /data (the encrypted volume)`);
  if (!Array.isArray(anchor.release_keys) || anchor.release_keys.length === 0) problems.push('anchor_release_keys_empty: no release public key (K6): the anchor refuses to start');
  problems.push(...releaseKeyProblems(P, anchor.release_keys, anchor.release_threshold, 'anchor_'));
  if (!Array.isArray(anchor.recovery?.keys) || anchor.recovery.keys.length === 0) problems.push('anchor_recovery_keys_empty: no named humans\' recovery keys (R-G3.8): recovery would be impossible');
  else {
    // stricter than the anchor on purpose: its recoveryKeys check (services/anchor/src/anchor.js: pub 64 hex, name
    // printable ASCII 1-64) plus a required integer recovery.threshold (the anchor defaults it) and no bare-string keys
    anchor.recovery.keys.forEach((k, i) => {
      if (typeof k?.name !== 'string' || !/^[\x20-\x7e]{1,64}$/.test(k.name) || typeof k?.pub !== 'string' || !/^[0-9a-f]{64}$/.test(k.pub)) problems.push(`anchor_recovery_key_bad: recovery.keys[${i}] needs a name (printable ASCII, 1-64) and pub as 64 lower-case hex (ed25519)`);
    });
    const distinct = new Set(anchor.recovery.keys.map((k) => k?.pub)).size;
    const t = anchor.recovery.threshold;
    if (!Number.isInteger(t) || t < 1 || t > distinct) problems.push('anchor_recovery_threshold_bad: recovery.threshold must be an integer from 1 to the number of distinct recovery keys');
  }
  const canon = (v) => JSON.stringify(v ?? null);
  if (gatewayConfig && (canon(anchor.release_keys) !== canon(gatewayConfig.release_keys) || (anchor.release_threshold ?? 1) !== (gatewayConfig.release_threshold ?? 1))) problems.push('anchor_release_keys_differ: the anchor and the gateway must pin the same release keys and threshold');
  return problems;
}

async function appComposeProblems(file, role) {
  const problems = [];
  const text = readFileSync(file, 'utf8');
  let o = null;
  try {
    o = JSON.parse(text);
  } catch {
    problems.push(`${role === 'anchor' ? 'anchor_' : ''}app_compose_not_canonical: not JSON`);
  }
  if (o === null) return problems;
  const { canonicalJson, canonicalAppCompose, checkAppCompose } = await import('./release-entry.mjs');
  if (role === 'anchor') {
    const A = await import('../anchor-tee/release-entry.mjs');
    problems.push(...A.checkAnchorAppCompose(o));
    const digest = A.anchorComposeDigest(o?.docker_compose_file);
    if (digest && text !== canonicalJson(A.canonicalAnchorAppCompose({ imageDigest: digest, keyProviderId: o.key_provider_id }))) problems.push('anchor_app_compose_not_canonical: bytes differ from canonicalJson (duplicate keys, whitespace or key order)');
  } else {
    const { composeDigest, composeCodeSha256, PLACEHOLDER_CODE_SHA256 } = await import('../../services/gateway-tee/src/env.js');
    problems.push(...checkAppCompose(o));
    // JSON.parse keeps the last of duplicate keys, so the object alone is not enough: the measured bytes must
    // be exactly the canonical text of the canonical object (what release.mjs writes)
    const digest = composeDigest(o?.docker_compose_file);
    const code = composeCodeSha256(o?.docker_compose_file);
    if (code === PLACEHOLDER_CODE_SHA256) problems.push('code_sha256_placeholder: the app-compose label idyl.code_sha256 is the placeholder (release.mjs sets the built image\'s)');
    if (digest && code && text !== canonicalJson(canonicalAppCompose({ imageDigest: digest, codeSha256: code, keyProviderId: o.key_provider_id }))) problems.push('app_compose_not_canonical: bytes differ from canonicalJson (duplicate keys, whitespace or key order)');
  }
  return problems;
}

/** The whole gate. Returns { problems, skipped }; problems empty = ok. */
export async function checkRelease({ role = 'gateway', compose, appCompose, config, gatewayConfig, prices, rehearsal = false } = {}) {
  // the rehearsal relaxes the gateway config only; never with a final app-compose or for the anchor
  if (rehearsal && (role !== 'gateway' || appCompose !== undefined)) return { problems: ['rehearsal_not_allowed: --rehearsal is for the gateway config of the local rehearsal only, never with --app-compose or --role anchor'], skipped: [], refusedUsage: true };
  const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
  const problems = [];
  let skipped = [];
  const gwConfigFile = role === 'anchor' ? gatewayConfig ?? join(here, 'config/gateway.json') : config ?? join(here, 'config/gateway.json');
  if (role === 'anchor') {
    const dir = join(here, '../anchor-tee');
    const { checkAnchorCompose } = await import('../anchor-tee/release-entry.mjs');
    const text = readFileSync(compose ?? join(dir, 'docker-compose.yml'), 'utf8');
    problems.push(...checkAnchorCompose(text, readJson(join(dir, 'app-settings.json'))));
    if (text.includes(ZERO)) problems.push('image_digest_placeholder: anchor compose image digest is the placeholder');
    if (readFileSync(join(dir, 'Dockerfile'), 'utf8').includes(ZERO)) problems.push('base_digest_placeholder: anchor Dockerfile base digest is the placeholder');
    if (appCompose !== undefined) problems.push(...(appCompose ? await appComposeProblems(appCompose, 'anchor') : ['app_compose_missing: --app-compose needs a file path']));
    problems.push(...(await checkAnchorConfig(readJson(config ?? join(dir, 'config/anchor.json')), readJson(gwConfigFile))));
  } else if (role === 'gateway') {
    const text = readFileSync(compose ?? join(here, 'docker-compose.yml'), 'utf8');
    problems.push(...checkCompose(text, readJson(join(here, 'app-settings.json'))));
    if (composeDigest(text) === `sha256:${ZERO}` || (!composeDigest(text) && text.includes(ZERO))) problems.push('image_digest_placeholder: compose image digest is the placeholder');
    if (composeCodeSha256(text) === ZERO) problems.push('code_sha256_placeholder: compose label idyl.code_sha256 is the placeholder (release.mjs renders the built image\'s)');
    if (readFileSync(join(here, 'Dockerfile'), 'utf8').includes(ZERO)) problems.push('base_digest_placeholder: Dockerfile base digest is the placeholder');
    if (appCompose !== undefined) problems.push(...(appCompose ? await appComposeProblems(appCompose, 'gateway') : ['app_compose_missing: --app-compose needs a file path']));
    const p = readPricesFile(prices);
    const c = await checkGatewayConfig(readJson(gwConfigFile), { rehearsal, prices: p.prices ?? null, pricesProblem: p.problem ?? null });
    problems.push(...c.problems);
    skipped = c.skipped;
  } else problems.push('role_unknown: --role gateway|anchor');
  return { problems, skipped };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
  const rehearsal = args.includes('--rehearsal');
  const role = opt('--role') ?? 'gateway';
  const { problems, skipped, refusedUsage } = await checkRelease({ role, compose: opt('--compose'), appCompose: args.includes('--app-compose') ? (opt('--app-compose') && !opt('--app-compose').startsWith('--') ? opt('--app-compose') : '') : undefined, config: opt('--config'), gatewayConfig: opt('--gateway-config'), prices: args.includes('--prices') ? (opt('--prices') && !opt('--prices').startsWith('--') ? opt('--prices') : '') : undefined, rehearsal });
  if (problems.length) {
    console.error(`release refused (${role}):\n- ` + problems.join('\n- '));
    process.exit(refusedUsage ? 2 : 1);
  }
  if (rehearsal) {
    console.log(`REHEARSAL ONLY, NOT A RELEASE (${role}): skipped\n- ${skipped.join('\n- ') || '(nothing)'}`);
    process.exit(3); // never 0, so no script can take a rehearsal for a passed release
  }
  console.log(`${role} release ok`);
}
