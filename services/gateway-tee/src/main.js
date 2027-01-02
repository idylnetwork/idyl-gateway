// Requirement labels in comments (R-G8, G4, I14, section N, ...) are explained in GLOSSARY.md at the repository root.
// Boot of the gateway enclave in the CVM.
//
// Order: R-G5 env check → measured config (baked into the image, so it is part of the measured compose) →
// running release from the quote's event log (G7) → per-boot keys (R-G2) → TLS key on the encrypted disk (R-G2) →
// provider modules (provider-tee) → ledger (it applies R-G3.4: serves only with the current epoch and the
// anchor's version) → hybrid-only TLS server (R-G4), metrics on the internal listener (R-G10).
// Any failure refuses boot (fail closed). SIGTERM = planned restart: Draining first (section 4); the process
// exits only after the ledger's drain reports no reservation held.
//
// Paths are constants, not env (R-G5). DATA_DIR must be the CVM's encrypted volume (deploy/gateway-tee).

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { validateEnv, providerPricesOf, adminTokenSha256, BootRefused, probePoolsOf, probeKeyMissing, billingKeyOf, tinfoilBilling, checkTeeMode, checkTeeProxy, checkDataWritable, adminListenOf, CAPTCHA_SECRET_NAME, SEARCH_SECRET_NAME, PICTURES_SECRET_NAME, OWN_PORT, ownPortOpen } from './env.js';
import { providerStateStore } from './provider-state.js';
import { acceptedArchive } from './accepted-archive.js';
import { recoveryOps, readVmBootId, SNAPSHOT_SINK_DIR } from './recovery.js';
import { openWithRetry, maintenanceApp } from './maintenance.js';
import { keyIdOf } from '../../provider-tee/src/key-pool.js';
import { createAdmin, providerOps, sightOp, loadAbuseReportKeys } from './admin.js';
import { releaseListStore } from './release-lists.js';
import { usageFetchStreak } from './usage-streak.js';
import { healthOf, admittedFields } from './health.js';
import { createPhalaRule } from './phala-rule.js';
import { createNearRule } from './near-rule.js';
import { createReplayStore } from './replay-store.js';
import { createRouteSpeed } from './route-speed.js';
import { firstChatsPerDay } from './first-chat.js';
import { REPLAY_CACHE_MAX_BYTES, EVIDENCE_STORE_MAX_BYTES, OWN_REFUSALS_MAX } from './constants.js';

const REPLAY_DISK_ENTRIES = Math.floor(REPLAY_CACHE_MAX_BYTES / 5500);
import { createBootKeys, P } from './protocol.js';
import { ANCHOR_TLS_DIR, loadOrCreateAnchorIdentity, createAnchorClient, productionVerifiers, releasesFrom, broughtList, dcapVerifierFrom, publishWithAnchor, offerToAnchor } from './anchor-wiring.js';
import { loadCatalog, bootPriceCheck, routePreferenceOf } from './routing.js';
import { routeSpeedsOf } from './fast.js';
import { createGateway } from './gateway.js';
import { bootPictures, createPictures } from './pictures.js';
import { createPicturesOpen, picturesOpenOf } from './pictures-open.js';
import { createPictureService } from './picture-service.js';
import { createStudio, NO_STUDIO, studioOf } from './studio.js';
import { createStudioService } from './studio-service.js';
import { bootDictation, createDictation } from './dictation.js';
import { createSearch } from './search.js';
import { createReader, ownNames } from './reader.js';
import { captchaOf, createCaptcha } from './captcha.js';
import { mailerOf } from './mailer.js';
import { googleVerifierOf } from './google.js';
import { topupOf } from './topup/index.js';
import { topupConfigProblem } from './topup/config.js';
import { createLogger, createCounters } from './observe.js';
import { loadOrCreateTlsKey, spkiOfCert, tlsSpkiSha256, certMatchesKey, dstackQuoter, releaseOf } from './tee.js';
import { bootCodeCheck, APP_ROOT } from './code-hash.js';
import { loadWebFiles, createWebHandler } from './web.js';
import { createHandler, createTlsServer, createMetricsServer, createAdminHandler, createAdminTlsServer } from './server.js';
import { selfSignedCert, certNames } from './x509.js';
import { createAcmeClient, createCertManager, loadOrCreateKey, writeDurable } from './acme.js';
import { mainName, extraNames, webName, createExtraCerts } from './extra-names.js';
import { plainApiOf, createPlainApi } from './plain-api.js';
import { termsVersionOf } from './terms.js';
import { openProviderOf } from './open.js';
import { createOwnPort } from './own-port.js';
import { APP_KEY_PATH, connectNext } from './handover-channel.js';
import { createTap } from './handover-files.js';
import { createTaker } from './handover-take.js';
import { createGiver } from './handover-give.js';
import { OWN_PORT_ONLY, checkRoutes, isNew, readAhead, routesUp, takeOver } from './handover-boot.js';

const STARTED_AT = Date.now(); // health: alert counters restart from 0 with the process

/** A stored signed list, or null when absent or unreadable (then every check fails closed). */
function readStoredList(path, onBad) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    onBad();
    return null;
  }
}

// provider-tee's loadAcceptedList reasons → admin result codes (admin.js ADMIN_LIST_CODES).
const ACCEPTED_REASON = { no_release_key: 'no_release_keys', signature: 'list_signature', expired: 'list_expired', malformed: 'list_malformed', version: 'list_version', version_conflict: 'list_version' };

export const CONFIG_PATH = '/app/config/gateway.json';
export const DATA_DIR = '/data';
export const PORT = 8443;
export const METRICS_HOST = '127.0.0.1'; // internal only: the scraper runs in the same CVM [to confirm with S1]
export const METRICS_PORT = 9100;

const log = createLogger();

// G5: an uncaught error must not print a stack (which can hold request text). Count it and exit; a crash is
// handled by R-B4 on the next boot.
process.on('uncaughtException', () => {
  log('internal_error', { phase: 'boot', reason: 'internal' });
  process.exit(70);
});
process.on('unhandledRejection', () => {
  log('internal_error', { phase: 'boot', reason: 'internal' });
  process.exit(70);
});

/** R-G3.6: idyl-verify's DCAP verifier for the anchor's quotes; collateral from its evidence, else the PCCS (collateral.js PCCS_URL). */
async function anchorQuoteVerifier() {
  const D = await import('../../../packages/idyl-verify/src/quote/dcap.js');
  const { PCCS_URL } = await import('./collateral.js');
  return dcapVerifierFrom({ createDcapQuoteVerifier: D.createDcapQuoteVerifier, pccsCollateralSource: () => D.pccsCollateralSource(PCCS_URL) });
}

async function boot() {
  const pools = validateEnv(process.env);
  // R-C1 cost prices: only from the encrypted CVM secret (policy 2026-12-16); missing or malformed refuses boot.
  // Never logged, never in health (commercial).
  const routePrices = providerPricesOf(process.env);
  checkTeeMode(process.env); // in a TEE only with IDYL_ENV=production (the measured compose's literal line)
  checkDataWritable(DATA_DIR); // a root-owned volume from an older image refuses boot by name
  const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  checkTeeProxy(config); // in a TEE the client address comes from PROXY v2 (spike S1)
  const adminListen = adminListenOf(config); // K8: null → admin on the public port, as before
  // R-U1 email sign-in: null (off) unless the measured config turns it on; then a bad setting or a missing key refuses boot
  const mailer = mailerOf(config, process.env, {
    onFail: () => {
      counters.inc('alert', 'mail_send_failed');
      log('alert', { alert: 'mail_send_failed' });
    },
  });
  // Google sign-in (protocol v0.9): null (off) unless the measured config names the client ID; a bad one refuses boot
  const google = googleVerifierOf(config);
  // R-C1 prices live only in IDYL_PROVIDER_PRICES: the old route_costs table or a route's provider_price in the
  // measured config is refused, never silently ignored (policy 2026-12-16: no cost price in the measured config)
  loadCatalog(config.catalog); // the catalog's shape, before anything else (fail closed); priced against routePrices below
  let routePreference;
  let releasedSpeeds;
  try {
    routePreference = routePreferenceOf(config); // route_preference_bad
    releasedSpeeds = routeSpeedsOf(config); // route_speeds_bad
    bootPriceCheck(config, routePrices); // route_costs, route_price_in_config, route_price_missing (routing.js)
  } catch (e) {
    throw new BootRefused(String(e.message).slice(0, 300)); // fixed text and config ids only, never a price
  }
  const topupProblem = topupConfigProblem(config); // crypto top-ups: absent → off; a malformed block refuses boot
  if (topupProblem) throw new BootRefused(topupProblem);
  const quoter = dstackQuoter();
  const info = await quoter.info();
  const { identity, releaseHash } = releaseOf(info); // G7: what this CVM is running, from its own event log
  // Code hash (lesson from the TEST upgrades): the code this process runs must be the code the measured compose names
  // (label idyl.code_sha256), or an old container kept under a newly attested compose would serve; refused by name.
  // A TEST staging compose is the one exception: its code is inline, not an image layer (code-hash.js bootCodeCheck).
  const codeSha256 = bootCodeCheck(info, { root: APP_ROOT, log });
  const ownPort = ownPortOpen(info.app_compose);

  const keys = createBootKeys();
  // The ledger and provider-tee, imported by fixed path; until they exist boot is refused.
  const C = await import('../../ledger/src/index.js');
  const { bootLedger } = await import('./ledger-boot.js');
  const { createProviders, createNearBuilds } = await import('../../provider-tee/index.js');
  if (!config.anchor_url) throw new BootRefused('no anchor_url in the measured config (R-G3)');
  const counters = createCounters();
  // Before the ledger opens: compressing the files blocks for seconds, which no anchor call may be waiting behind.
  const web = webOf(APP_ROOT, counters); // the web chat's files, from the same /app the code hash covers
  const ledgerDir = join(DATA_DIR, 'ledger');
  // R-G1 lists first: the attested anchor checks the anchor's identity against the signed release list (R-G3.6)
  const lists = releaseListStore({ path: join(DATA_DIR, 'release-list.json'), releaseKeys: config.release_keys ?? [], threshold: config.release_threshold ?? 1 });
  const releases = releasesFrom({ C, P, list: lists.current(), releaseKeys: config.release_keys ?? [], threshold: config.release_threshold ?? 1 });
  // R-G3.6: the ledger's attested channel; plain anchor only for an http:// URL its guard allows (never in a TEE)
  const { plainAnchorAllowed } = await import('../../ledger/src/anchor-client.js');
  const machine = loadOrCreateAnchorIdentity(join(DATA_DIR, ANCHOR_TLS_DIR), { selfSignedCert: C.selfSignedCert }); // this machine's own TLS key: to the anchor, and on its own port
  const verifiers = productionVerifiers({ C, P, quoteVerifier: await anchorQuoteVerifier(), releases });
  const { anchor, attested } = createAnchorClient({
    url: config.anchor_url,
    C,
    plainAnchorAllowed,
    identity: machine,
    quoter,
    ...verifiers,
  });
  if (attested) await offerToAnchor({ anchor, doc: lists.current(), counters, log }); // keeps the anchor current; bootstraps one with no list
  const snapshotKey = await quoter.getKey(C.SNAPSHOT_KEY_PATH);
  const sink = new C.FileSink(join(DATA_DIR, SNAPSHOT_SINK_DIR));
  const recovery = (reason, head) => recoveryOps({ dir: ledgerDir, sink, key: snapshotKey, anchor, C, reason, ...(head ? { head } : {}) });
  const publishReleaseList = publishWithAnchor({ lists, releases, anchor, counters, log });
  // R-U7, R-U8: this machine's own port, where the operator and the other machine of a hand-over reach it. A new machine (an
  // empty disk) serves nobody: it waits here for the files of the one that serves now, or for a restore (runbook 8), and only
  // then goes on with its start.
  const { claimedReportData } = await import('../../../packages/idyl-verify/src/quote/dcap.js');
  const peer = { quoter, appId: identity.app_id, appKey: await quoter.getKey(APP_KEY_PATH), claimed: claimedReportData, ...verifiers };
  const taker = createTaker({
    root: DATA_DIR,
    tlsSpki: tlsSpkiSha256(spkiOfCert(machine.cert)),
    ...peer,
    openList: broughtList({ C, P, releases, releaseKeys: config.release_keys ?? [], threshold: config.release_threshold ?? 1, publish: publishReleaseList }),
    fresh: ownPort && isNew(ledgerDir) && config.ledger_genesis !== true,
    log,
  });
  const own = createOwnPort({ identity: machine, taker, keys, quoter, codeSha256, proxyProtocol: config.proxy_protocol === true });
  const openOwnPortOnce = () => own.server.listening || own.server.listen(OWN_PORT, () => log('listening', { port: OWN_PORT }));
  let preview = null;
  const fresh = taker.phase === 'empty';
  const leaveAtOnce = () => process.exit(0); // nothing here is anybody's yet
  if (fresh) {
    process.on('SIGTERM', leaveAtOnce);
    own.use({ releaseList: () => lists.current(), admin: maintenanceApp({ reason: 'no_writer_key', waiting: taker.state, recovery: recovery('no_writer_key'), counters, tokenSha256: adminTokenSha256(process.env), log, publishReleaseList }).admin });
    openOwnPortOnce();
    preview = await taker.first;
  }

  const tls = loadOrCreateTlsKey(join(DATA_DIR, 'tls'));
  // R-G4: the certificate comes from ACME inside the CVM (acme.js, TLS-ALPN-01 on this port). Until the first one
  // is issued the gateway serves a self-signed certificate over the SAME key: tls_spki (G0) is identical, so
  // Desktop and SDK verify as usual; only browsers need the CA certificate.
  let domain;
  let also;
  try {
    domain = mainName(config.tls, identity.app_id);
    also = extraNames(config.tls);
  } catch {
    throw new BootRefused('tls.domain or tls.also in the measured config is not a DNS name'); // printed: fixed text (rehearsal)
  }
  let plain; // the OpenAI-compatible API: null = off
  try {
    plain = plainApiOf(config);
  } catch {
    throw new BootRefused('plain_api in the measured config is not valid');
  }
  let termsVersion; // the Terms in force: null = none
  try {
    termsVersion = termsVersionOf(config);
  } catch {
    throw new BootRefused('terms_version in the measured config is not valid');
  }
  let openProvider; // the provider without a TEE (grade open): null = none
  try {
    openProvider = openProviderOf(config);
  } catch (e) {
    throw new BootRefused(String(e.message).slice(0, 200)); // fixed text only
  }
  if (typeof config.tls?.acme_directory !== 'string' || !config.tls.acme_directory.startsWith('https://')) throw new BootRefused('no ACME directory in the measured config');
  const certPath = join(DATA_DIR, 'tls', 'cert.pem');
  const stored = existsSync(certPath) ? readFileSync(certPath) : null;
  const cert = stored && certMatchesKey(stored, tls.key) && certNames(stored, domain) ? stored : selfSignedCert(tls.key, domain);

  // O4: the gateway pushes no alert itself (alert-sink.js): the operator's cron check reads these counters through
  // health and owns every message; IDYL_ALERT_WEBHOOK is still validated at boot (env.js)
  // provider-tee (G4, R-G7): the AcceptedList is signed by the same release key(s) as the release list; the latest one
  // published (admin publishAcceptedList) is kept on the encrypted volume and loaded at boot. Without keys or a
  // list every provider check fails closed.
  const acceptedPath = join(DATA_DIR, 'accepted-list.json');
  const acceptedLists = acceptedArchive(join(DATA_DIR, 'accepted-lists')); // v0.4 ?version=N
  const { matchTinfoilRecord } = await import('../../ledger/src/index.js');
  const tinfoilAdmin = billingKeyOf(process.env, 'tinfoil');
  const { publicIds, unmapped } = tinfoilBilling(config, pools.tinfoil, keyIdOf);
  if (tinfoilAdmin && unmapped > 0) {
    counters.inc('alert', 'billing_public_ids_missing'); // admin key set, a pool key unmapped: its usage records 'unsupported'
    log('alert', { alert: 'billing_public_ids_missing' });
  }
  // 3 usage-record fetch failures in a row page (usage-streak.js); each one alone warns
  const fetchStreak = usageFetchStreak({
    onPage: () => {
      counters.inc('alert', 'usage_record_fetch_failing');
      log('alert', { alert: 'usage_record_fetch_failing' });
    },
  });
  // a provider with pool keys but no probe key: its half-open routes are probed only by user requests
  const probePools = probePoolsOf(process.env);
  const probeProviders = Object.keys(probePools).filter((p) => probePools[p]?.length > 0);
  // (a provider that serves only pictures or dictation needs none: nothing pages for them)
  const serves = (routes, p) => routes.some((r) => r?.provider === (p === 'nearai' ? 'near' : p));
  const apartOnly = (p) => serves([config.pictures?.route, ...(config.dictation?.routes ?? [])], p) && !serves(config.routes, p);
  for (const _p of probeKeyMissing(pools, probePools).filter((p) => !apartOnly(p))) {
    counters.inc('alert', 'probe_key_missing');
    log('alert', { alert: 'probe_key_missing' }); // G5: the name only; which provider: compare the env secret names
  }
  const nearRule = createNearRule({ dir: DATA_DIR, createNearBuilds, log }); // R-P3 build rule: one for all three
  const phalaRule = createPhalaRule({dir: DATA_DIR});
  const providers = await createProviders({
    pools,
    log, // provider-tee's content-free log events through the G5 logger (observe.js D_LOG_EVENTS; fields only via enums)
    phalaRule,
    // provider-tee: AcceptedList floor, key bans and pool layout on the encrypted volume; malformed → boot refused
    stateStore: providerStateStore(join(DATA_DIR, 'provider-state.json')),
    probePools, // separate probe keys, never pool keys (env.js)
    ...nearRule.options, // R-P3 build rule
    // R-B4 (b): Tinfoil's billing export (admin key: a CVM secret; key public ids: measured config), ledger matcher
    billing: tinfoilAdmin ? { tinfoil: { adminKey: tinfoilAdmin, publicIds, match: matchTinfoilRecord } } : {},
    routes: config.routes,
    openHost: openProvider?.host ?? null,
    releaseKeys: config.release_keys ?? [],
    releaseThreshold: config.release_threshold ?? 1, // R-G7: distinct signers of the AcceptedList (provider-tee)
    acceptedList: readStoredList(acceptedPath, () => log('alert', { alert: 'accepted_list_refused' })),
    onAlert: (what, fields) => {
      counters.inc('alert', what);
      // R-P3: the log names the measurement a release rule admitted (strict shapes, observe.js); any other alert: name only
      log('alert', what === 'measurement_admitted_by_rule' ? { ...admittedFields(fields), alert: what } : { alert: what });
      fetchStreak.onAlert(what);
    },
  });
  const apart = (file) => () => ({
    ...nearRule.options,
    pools,
    log,
    stateStore: providerStateStore(join(DATA_DIR, file)),
    probePools,
    releaseKeys: config.release_keys ?? [],
    releaseThreshold: config.release_threshold ?? 1,
    acceptedList: readStoredList(acceptedPath, () => {}), // said above
  });
  // Pictures: a provider-tee of their own (pictures.js), so that nothing of theirs reaches the text routes
  const pics = await bootPictures({
    config,
    routeCosts: routePrices,
    createProviders,
    options: apart('picture-provider-state.json'),
    alert: (what, fields) => {
      counters.inc('alert', what);
      log('alert', what === 'measurement_admitted_by_rule' ? { ...admittedFields(fields), alert: what } : { alert: what });
    },
  });
  // Dictation: the same, for its two routes (dictation.js)
  const speech = await bootDictation({
    config,
    routeCosts: routePrices,
    createProviders,
    options: apart('dictation-provider-state.json'),
    alert: (what, fields) => {
      counters.inc('alert', what);
      log('alert', what === 'measurement_admitted_by_rule' ? { ...admittedFields(fields), alert: what } : { alert: what });
    },
  });
  // R-C1: a route sold below its cost (IDYL_PROVIDER_PRICES; provider-tee's own provider_price is ignored) is never
  // used (routing.js); a route provider-tee does not know refuses boot
  const dRoutes = await providers.routes();
  let catalog;
  const knownRoutes = new Map([...(dRoutes instanceof Map ? dRoutes.values() : dRoutes)].map((r) => [r.id, r]));
  try {
    catalog = loadCatalog(config.catalog, { routeCosts: routePrices, knownRoutes }); // R-O2, R-B0
  } catch (e) {
    throw new BootRefused(String(e.message).slice(0, 200)); // fixed text and config ids only
  }
  const archiveList = (doc) => {
    try {
      acceptedLists.put(doc); // optional (?version=N): a write failure never stops boot or a publish
    } catch {
      counters.inc('alert', 'accepted_archive_failed');
      log('alert', { alert: 'accepted_archive_failed' });
    }
  };
  if (providers.acceptedList?.()) archiveList(providers.acceptedList()); // the list in force at boot, D-checked
  // Policy (12)/(15): continuous snapshots into a FileSink on the encrypted disk, a sibling of the state dir,
  // sealed with the KMS key of this app identity (dstack GetKey); R-B4 (c): the VM's boot id from the kernel.
  let abuseReportKeys;
  try {
    abuseReportKeys = loadAbuseReportKeys(config.abuse_report_keys); // malformed → boot refused (R-P5)
  } catch (e) {
    throw new BootRefused(e.message);
  }
  const vmBootId = readVmBootId();
  if (!vmBootId) {
    counters.inc('alert', 'vm_boot_id_missing'); // R-B4 (c) never applies on this VM
    log('alert', { alert: 'vm_boot_id_missing' });
  }
  // Captcha (captcha.js): no provider, no check; the service is called by the gateway with the key of the CVM secret.
  // Its offering is known here, so the ledger prices a captcha with the kind's price (R-CP7) as it does a picture.
  const search = createSearch({ key: process.env[SEARCH_SECRET_NAME] });
  if (search && (catalog.has('web-search') || [pics, speech].some((s) => s?.spec?.offering.id === 'web-search') || config.captcha?.offering === 'web-search')) throw new Error('duplicate search offering');
  const reader = config.read_pages === true ? createReader({ own: ownNames(config, domain), closed: config.read_pages_closed ?? [] }) : null; // R-WL1: off unless the measured config says so
  const puzzleSpec = captchaOf(config, routePrices);
  // The open way to draw (pictures-open.js): a service called with the key of its secret, no provider and no check. Its names are told apart from all others there.
  const openSpec = picturesOpenOf(config, routePrices);
  const openWays = (openSpec?.ways ?? []).map((spec) => ({ spec }));
  // Videos (studio.js, ST15): orders at the same service with the same key. Sold only while the operator's switch is on, which is off at first.
  const studioSpec = studioOf(config, routePrices);
  const films = (studioSpec?.offers ?? []).map((spec) => ({ spec }));
  // The ledger refuses to serve (`no_service`): transient reasons are retried (maintenance.js), the others (empty or
  // lost state dir, a disk the anchor does not know, a rollback not approved yet) start maintenance mode: the admin
  // endpoint only, with the recovery ops (runbook 8); nothing else is served.
  let writerKey = null;
  const open = () =>
    bootLedger({
      dir: ledgerDir,
      anchor,
      snapshots: { sink, key: snapshotKey },
      vmBootId,
      catalog: { get: (id) => [pics, speech, search, { spec: puzzleSpec }, ...openWays, ...films].find((x) => x?.spec?.offering.id === id)?.spec.offering ?? catalog.get(id) },
      providers: fetchStreak.wrap(providers), // The ledger's R-B4 (b) usageRecord calls end a fetch-failure streak
      bootId: keys.bootId,
      // Measured config: true only in the first release, so the ledger creates the writer on a fresh anchor (n = 0,
      // no writer). The ledger refuses genesis on any anchor that already has a writer or a version.
      genesis: config.ledger_genesis === true,
      abuseReportKeys, // R-P5: providers' report keys (measured config), checked at boot
      writerKey,
      counters,
      log,
    });
  // R-G8/R-B7 across restarts: recorded outcomes and provider evidence on the encrypted volume (replay-store.js).
  // As many records as memory keeps by bytes (~5.5 KB each: REPLAY_CACHE_MAX_BYTES / 5.5 KB ≈ 48k, ~270 MB, plus one
  // segment), provider evidence as in memory.
  const tap = createTap(); // what is written after a copy for the next machine began (handover-files.js)
  const openStores = () => ({
    replay: tap.over(createReplayStore({ dir: join(DATA_DIR, 'replay'), maxEntries: REPLAY_DISK_ENTRIES, maxEvidenceBytes: EVIDENCE_STORE_MAX_BYTES }), 'replay'),
    // The gateway's own R-P7 refusals in a store of their own: a refusal flood never evicts chat records.
    // Room for every refusal memory keeps (OWN_REFUSALS_MAX) twice over. Their watermarks are memory only (gateway.js:
    // boot keys).
    own: tap.over(createReplayStore({ dir: join(DATA_DIR, 'own-refusals'), maxEntries: 2 * OWN_REFUSALS_MAX, maxEvidenceBytes: 0 }), 'own'),
  });
  const layers = [providers, pics?.providers, speech?.providers];
  let opened;
  let stores;
  let found; // route id → passed
  if (fresh) {
    // R-U7: everything is checked and read before the machine that serves now writes its last version (handover-boot.js)
    found = await checkRoutes(layers, { preview });
    await taker.all;
    stores = openStores();
    for (const k of Object.keys(stores)) stores[k] = readAhead(stores[k]);
    writerKey = C.newWriterKey();
    await anchor.connect?.(writerKey.pub).catch(() => {}); // a hello takes a quote and its check: not in the switch
    opened = await takeOver({ ...(await taker.ready(found)), root: DATA_DIR, dir: ledgerDir, key: snapshotKey, anchor, open, log, counters });
    if (opened.reason) {
      taker.fail(opened.reason); // it never serves; the machine before it goes on (R-U9)
      return opened.refused();
    }
    process.off('SIGTERM', leaveAtOnce);
    for (const [k, pairs] of Object.entries(taker.early(stores))) stores[k].more(pairs);
  } else opened = await openWithRetry(open, { log, counters });
  stores ??= openStores();
  const { replay: replayStore, own: ownStore } = stores;
  if (opened.reason) return maintenance({ own, openOwnPort: openOwnPortOnce, ownOnly: ownPort && OWN_PORT_ONLY.has(opened.reason), reason: opened.reason, recovery: recovery(opened.reason), keys, tls, cert, quoter, config, counters, lists, publishReleaseList, anchor, codeSha256 });
  const { ledger } = opened;
  nearRule.open(ledger, layers);
  await phalaRule.open(ledger, providers);

  // R-C3: per-route speed from real traffic (7 days, content-free counts), kept across restarts on the encrypted disk
  const routeSpeed = createRouteSpeed({ path: join(DATA_DIR, 'route-speed.json') });
  const saveSpeed = () => {
    try {
      routeSpeed.save();
    } catch {
      log('route_speed_save_failed', {});
    }
  };
  setInterval(saveSpeed, 10 * 60_000).unref();
  // Crypto top-ups (R-B8): null unless the measured config names the payment service and its secret is set
  const topup = topupOf(config, process.env, {
    ledger,
    dir: join(DATA_DIR, 'topup'),
    alert: (what) => {
      counters.inc('alert', what);
      log('alert', { alert: what });
    },
  });
  const pictures = pics?.spec ? createPictures({ ...pics, ledger, checked: found }) : null;
  if (openSpec?.off || openSpec?.unused.length) {
    counters.inc('alert', 'pictures_open_off');
    log('alert', { alert: 'pictures_open_off' }); // as pictures_off: said once at boot, never pages
  }
  const drawKey = process.env[PICTURES_SECRET_NAME] || null;
  const picturesOpen = openWays.length ? createPicturesOpen({ spec: openSpec, service: drawKey && createPictureService({ host: openSpec.host, files: openSpec.files, key: drawKey }), ledger }) : null;
  if (studioSpec?.off || studioSpec?.unused.length || (studioSpec && !drawKey)) {
    counters.inc('alert', 'studio_off');
    log('alert', { alert: 'studio_off' }); // as pictures_off
  }
  // With nothing to sell, what was ordered before is still followed (ST15). Without a block there is still something to do while such an order is open: the
  // operator ends it by hand
  const follows = studioSpec !== null && !studioSpec.off;
  const studio = studioSpec || ledger.ordersOpen().length ? createStudio({ spec: follows ? studioSpec : NO_STUDIO, service: follows && drawKey ? createStudioService({ host: studioSpec.host, files: studioSpec.files, key: drawKey }) : null, ledger, pictures: picturesOpen }) : null;
  const dictation = speech?.spec ? createDictation({ ...speech, ledger, checked: found }) : null;
  if (puzzleSpec?.off) {
    counters.inc('alert', 'captcha_off');
    log('alert', { alert: 'captcha_off' }); // as dictation_off, pictures_off: said once at boot, never pages
  }
  const captcha = puzzleSpec && !puzzleSpec.off ? createCaptcha({ spec: puzzleSpec, ledger, key: process.env[CAPTCHA_SECRET_NAME] || null }) : null;
  // Without a mailer login.email.start answers `internal` and creates no code; wallet login works.
  const gateway = createGateway({ knownRoutes, trialCosts: config.first_chat === true ? routePrices : null, trialsPerDay: firstChatsPerDay(config), topup, pictures, picturesOpen, studio, dictation, captcha, search, reader, termsVersion, openConsentVersion: openProvider?.consentVersion ?? null, openConsentOldest: openProvider?.oldestConsent ?? null, keys, release: releaseHash, catalog, ledger, providers, counters, mailer, google, webSigninDomain: webName(config.tls, identity.app_id), replayStore, ownStore, routeSpeed, probeProviders, routePreference, releasedSpeeds, apiUrl: () => (plain && extra.certs.has(plain.name) ? `https://${plain.name}/v1` : null) }); // named to customers once it has its certificate
  // E5: gateway probes of suspect routes on the probe key (gateway-probe.js); stopped by the drain on SIGTERM
  const probeTimer = setInterval(() => {
    try {
      gateway.probeTick().catch(() => {});
      gateway.routeTick().catch(() => {}); // R-C2 (route-choice.js)
      gateway.pictureTick().catch(() => {});
      gateway.dictationTick().catch(() => {});
    } catch {
      /* a probe never takes the process down */
    }
  }, 10_000);
  probeTimer.unref();
  const admin = createAdmin({
    ledger,
    tokenSha256: adminTokenSha256(process.env),
    log,
    extra: {
      // R-B6: the ledger's reconcile over the anchored state AND the record archive (a blocker before real traffic;
      // records older than 15 min leave the state), one row per request; content-free amounts per provider key.
      reconcile: async ({ from, to, bills }) => {
        const report = await ledger.reconcile({ from, to, bills });
        if (report.alerts > 0) {
          counters.inc('alert', 'reconcile_loss'); // R-B6: a provider billed more than we charged; seen by health
          log('alert', { alert: 'reconcile_loss' });
        }
        return report;
      },
      topup: topup?.admin ?? null, // crypto top-ups: holds, release, dismiss
      publishReleaseList, // R-G1 + R-G3.6: stored, then offered to the anchor (anchor-wiring.js)
      pictures: (p) => {
        if (!pictures) throw Object.assign(new Error('no pictures'), { code: 'no_pictures' });
        return pictures.admin(p);
      },
      picturesOpen: (p) => {
        if (!picturesOpen) throw Object.assign(new Error('no open pictures'), { code: 'no_pictures_open' });
        return picturesOpen.admin(p);
      },
      studio: (p) => {
        if (!studio) throw Object.assign(new Error('no studio'), { code: 'no_studio' });
        return studio.admin(p);
      },
      dictation: (p) => {
        if (!dictation) throw Object.assign(new Error('no dictation'), { code: 'no_dictation' });
        return dictation.admin(p);
      },
      captcha: (p) => {
        if (!captcha) throw Object.assign(new Error('no captcha'), { code: 'no_captcha' });
        return captcha.admin(p);
      },
      phalaRule: (p) => phalaRule.admin(p),
      nearRule: (p) => nearRule.admin(p), // R-P3
      errors: (p) => gateway.errorCounts.admin(p), // R-E6
      sight: sightOp(ledger, providers), // pictures as input (R-V15)
      ...providerOps(providers, pics?.spec ? pics : null, speech?.spec ? speech : null), // R-K1 clearReview, E6/R-P4 banKey: provider-tee's calls (admin.js)
      ...recovery(null, () => ({ n: ledger.n, hash: ledger.committedHash })), // export default: the anchored head; recoveryInfo, snapshotList, snapshotExport (the rest refuse: not_in_maintenance)
      door: (p) => gateway.door(p.closed),
      handover: (p) => giver.admin(p), // R-U8
      health: () => healthOf({ gateway, ledger, providers, startedAt: STARTED_AT, releaseList: () => lists.current(), certPem: certs.current() ?? cert, extraCerts: extra.health(), topup: topup?.health() ?? null, picturesOff: pics?.off ?? null, dictationOff: speech?.off ?? null, alsoByRule: [pics?.providers, speech?.providers], nearRule, phalaRule, captchaOff: puzzleSpec?.off ?? null, picturesOpenOff: openSpec?.off ?? null, studioOff: studioSpec?.off ?? null, reader }),
      publishAcceptedList: async (doc) => {
        // a failed write answers internal and the next boot loads the previous stored list (a lower version than
        // the one in memory now): republish after a write error
        const r = providers.loadAcceptedList(doc); // provider-tee checks signature, expiry, version (never lower)
        if (!r.ok) throw Object.assign(new Error('accepted list refused'), { code: ACCEPTED_REASON[r.reason] ?? 'list_malformed' });
        if (!r.unchanged) writeDurable(acceptedPath, JSON.stringify(doc)); // tmp + fsync + rename + dir fsync
        archiveList(doc);
        for (const x of [pics, speech]) x?.providers?.loadAcceptedList(doc); // the same checks; whatever they answer, the text routes have theirs
        await phalaRule.changed();
        return { version: r.version };
      },
    },
  });
  let acmeAccount = null; // { account_url, directory } once the ACME account is known (below)
  const handler = createHandler({
    gateway,
    keys,
    tlsSpki: spkiOfCert(cert),
    quoter,
    releaseList: () => lists.current(),
    acceptedList: () => providers.acceptedList?.() ?? null,
    acceptedVersion: (v) => acceptedLists.get(v),
    admin: adminListen ? null : admin, // K8: on its own port when configured; the public port then answers 404
    codeSha256, // GET /v1/attestation?code=1 (report_data v2)
    web,
    plainApi: plain && { name: plain.name, hybridOnly: plain.hybridOnly, handle: createPlainApi({ gateway }) },
    acmeAccount: () => acmeAccount, // GET /v1/acme-account: for the CAA accounturi record (web chat design)
  });
  // Measured config: true when the app-compose port policy sends PROXY v2 on the gateway port (spike S1).
  const challenges = new Map();
  const acmeClient = () =>
    createAcmeClient({
      directoryUrl: config.tls.acme_directory,
      accountKeyPem: loadOrCreateKey(join(DATA_DIR, 'acme', 'account-key.pem')), // created in the CVM, encrypted disk
      challenges: { set: (d, c) => challenges.set(d, c), clear: (d) => challenges.delete(d) },
    });
  const extra = createExtraCerts({ names: also, tlsDir: join(DATA_DIR, 'tls'), tlsKeyPem: tls.key, clientFor: acmeClient, log });
  const server = createTlsServer({
    key: tls.key,
    cert,
    handler,
    proxyProtocol: config.proxy_protocol === true,
    // only names of the measured config ever have a challenge (the map is filled by the two kinds of manager below)
    acme: { challenge: (sni) => challenges.get(sni) ?? null },
    namedCerts: extra.certs,
    namedGroups: plain ? new Map([[plain.name, plain.groups]]) : null,
    crowded: () => gateway.crowded(),
  });
  server.listen(PORT, () => {
    log('listening', { port: PORT });
    taker.serve({ ledger, takeRecords: gateway.takeRecords });
    opened.listening?.(); // R-U8 (6): now the machine before this one may stop listening
  });
  own.use({ releaseList: () => lists.current(), acceptedList: () => providers.acceptedList?.() ?? null, admin });
  openOwnPortOnce();
  topup?.start();
  studio?.start();
  const adminServer = listenAdmin(adminListen, { admin, key: tls.key, cert });
  const certs = createCertManager({
    domain,
    tlsDir: join(DATA_DIR, 'tls'),
    tlsKeyPem: tls.key,
    client: acmeClient(),
    onCert: (pem) => {
      server.updateCert(pem); // same key: tls_spki unchanged, attestation unaffected
      adminServer?.updateCert(pem);
    },
    log,
  });
  certs.start();
  // The ACME account URL (public; not otherwise observable outside the enclave): asked once at boot (an existing key
  // gets its existing account back), retried hourly until known, so a CAA `accounturi` can name it.
  const accountClient = acmeClient(); // once, here: reading its key must not throw inside the timer
  const learnAccount = () => accountClient.account().then((url) => { acmeAccount = { account_url: url, directory: config.tls.acme_directory }; }, () => setTimeout(learnAccount, 3_600_000).unref());
  learnAccount();
  extra.start((name, pem) => server.updateNamedCert(name, pem));
  const giver = createGiver({
    root: DATA_DIR,
    ledger,
    gateway,
    topup,
    studio,
    tap,
    taker,
    connect: (url) => connectNext(url, { ...peer, releaseList: () => lists.current() }),
    seal: (v) => C.sealVersion(v, snapshotKey),
    routesUp: routesUp(layers),
    stopListening: () => server.stopListening(),
    onMoved: () => { // probes, certificates: the next machine's now
      clearInterval(probeTimer);
      gateway.stopProbes();
      certs.stop();
      extra.stop();
    },
    saveSpeed,
    log,
    alert: (what) => {
      counters.inc('alert', what);
      log('alert', { alert: what });
    },
  });
  const metrics = createMetricsServer(gateway);
  metrics.listen(METRICS_PORT, METRICS_HOST);

  let stopping = false;
  process.on('SIGTERM', async () => {
    if (stopping) return;
    stopping = true;
    // gateway.drain() ends with the ledger's drain, which returns only when no reservation is held and the last
    // checkpoint is anchored (section 4 Draining). Exit only after it: an anchor outage keeps the VM up, never
    // exits with a reservation held (the compose's stop_grace_period is the hard bound, then R-B4 at next boot).
    // R-C3: the route speed bins of this run go to disk before exit (saveSpeed; also when the drain fails)
    clearInterval(probeTimer);
    gateway.stopProbes();
    try {
      // no new credit; one being anchored is finished before the ledger drains, but never at the cost of the drain. No new order
      // of a video either; the drain waits for the number of one that is being sent
      await Promise.race([Promise.all([topup?.stop(), studio?.stop()]), new Promise((r) => setTimeout(r, 30_000))]);
      await gateway.drain();
      saveSpeed();
      anchor.close?.(); // after the drain (its last checkpoint): stops the ledger's background session renewal
      certs.stop();
      extra.stop();
      server.close();
      adminServer?.close();
      metrics.close();
      process.exit(0);
    } catch {
      log('drain_failed', { reason: 'ledger' });
      saveSpeed();
      anchor.close?.();
      process.exit(75);
    }
  });
}

/**
 * The web chat (web.js), read once from the image. Not fail closed at boot: the web chat is an extra client of the
 * same API, and a web file the loader refuses (it is fixed by the image, so the build's tests would have caught it) must
 * not take the API away from Desktop and the SDK. It refuses to serve instead, never serves part: alert web_chat_off
 * (a page), and those paths answer 404. No web chat in the image at all → off, no alert.
 */
function webOf(root, counters) {
  try {
    return createWebHandler(loadWebFiles(root));
  } catch {
    counters.inc('alert', 'web_chat_off');
    log('alert', { alert: 'web_chat_off' }); // G5: the name only; the cause is in the image, reproducible offline
    return null;
  }
}

/**
 * Maintenance mode (maintenance.js): the admin endpoint (recovery ops, health) and nothing else, on the same TLS key
 * and port and on this machine's own port; only there when another machine may be the one that serves. No metrics
 * listener and no ACME renewal here (runbook 8): the boot certificate serves.
 */
function maintenance({ own, openOwnPort, ownOnly, reason, recovery, keys, tls, cert, quoter, config, counters, lists, publishReleaseList, anchor, codeSha256 }) {
  // publishReleaseList stays open here: a fresh volume holds no list, so the attested anchor cannot be verified and the
  // ledger cannot open; the operator publishes the list (stored + offered to the anchor) and restarts (runbook 8)
  const { admin, gateway } = maintenanceApp({ reason, recovery, counters, tokenSha256: adminTokenSha256(process.env), log, publishReleaseList });
  // the stored release list still serves: ops.mjs --g0-release-key runs G0 against it before sending the token
  const adminListen = adminListenOf(config); // K8: checked at boot already
  const handler = createHandler({ gateway, keys, tlsSpki: spkiOfCert(cert), quoter, releaseList: () => lists.current(), acceptedList: () => null, admin: adminListen ? null : admin, codeSha256 });
  own.use({ releaseList: () => lists.current(), admin });
  openOwnPort();
  // R-U7: another machine may be serving; then nobody may be sent to this one
  const server = ownOnly ? null : createTlsServer({ key: tls.key, cert, handler, proxyProtocol: config.proxy_protocol === true });
  const adminServer = listenAdmin(adminListen, { admin, key: tls.key, cert });
  server?.listen(PORT, () => log('listening', { port: PORT })); // the alert maintenance_mode says which mode
  process.on('SIGTERM', () => {
    anchor?.close?.();
    adminServer?.close();
    server?.close();
    process.exit(0);
  });
}

/** K8: the admin endpoint on its own port (env.js adminListenOf), same TLS key and certificate; null when not configured. */
function listenAdmin(where, { admin, key, cert }) {
  if (!where) return null;
  const s = createAdminTlsServer({ key, cert, handler: createAdminHandler(admin) });
  // a host that is not an address of this container (EADDRNOTAVAIL) or a port in use (EADDRINUSE) refuses boot
  s.on('error', () => {
    log('boot_refused', { phase: 'admin_listen' });
    process.exit(78);
  });
  s.listen(where.port, where.host, () => log('listening', { port: where.port }));
  return s;
}

boot().catch((e) => {
  log('boot_refused', { phase: 'boot' });
  // BootRefused messages hold fixed text and env names only (never values), so they may be printed.
  if (e instanceof BootRefused) process.stderr.write(e.message + '\n');
  process.exit(78);
});
