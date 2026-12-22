#!/usr/bin/env node
// Requirement labels in comments (R-G8, G4, I14, section N, ...) are explained in GLOSSARY.md at the repository root.
// Run the anchor.
//
// Production (R-G3.6): node services/anchor/src/main.js --config <anchor.json>
//   The mutually attested channel (src/attested.js) on TLS with the hybrid group only. Config (measured, in the
//   anchor CVM's compose; no secrets in it):
//   { "mode": "attested", "data_dir": "/data/anchor", "tls_dir": "/data/tls", "host": "0.0.0.0", "port": 8443,
//     "release_keys": [<IDYL release public keys, hybrid JSON form>], "release_threshold": 1,
//     "release_list_file": "/data/anchor/release-list.json",   (signed list; newer ones accepted are written back)
//     "recovery": { "keys": [{ "name", "pub" }], "threshold": 2 },   (R-G3.8)
//     "dstack_socket": "/var/run/dstack.sock", "pccs_url": <optional collateral fallback>, "session_ttl_ms": <opt> }
//   Gateways that attested are remembered in <data_dir>/known-gateways.json (SPKI hashes) for their quote quota.
//   Needs the shared packages in the image: packages/idyl-protocol and packages/idyl-verify (npm ci in src/quote).
//
// Local and development only: node services/anchor/src/main.js <data-dir> <port> <writers-file> [<recovery-file>]
//   Plain HTTP on 127.0.0.1; writers-file: JSON array of allowed writer public keys (hex), the stand-in for the
//   channel. Refused inside a TEE (dstack/tappd socket, /dev/tdx_guest, configfs-tsm) or unless IDYL_ENV is unset/development/dev/test:
//   production must be attested.
//   recovery-file: { keys: [{ name, pub }] of the named humans, threshold } for R-G3.8; without it,
//   recovery is impossible (no keys).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Anchor } from './anchor.js';
import { FileStore } from './store.js';
import { createAnchorServer } from './server.js';
import { plainAnchorAllowed } from '../../ledger/src/anchor-client.js';

const log = (o) => console.error(JSON.stringify(o));
const die = (msg) => {
  console.error(`main.js: ${msg}`);
  process.exit(2);
};
const onAlert = (e) => log({ alert: e.type, ...e });

/** A small JSON file written atomically (temp + rename): the anchor's known gateway SPKIs (attested.js). */
function jsonFileStore(file) {
  return {
    load: () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}),
    save: (obj) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(obj));
      fs.renameSync(`${file}.tmp`, file);
    },
  };
}

function readRecovery(rec) {
  if (rec === undefined) return { keys: [], threshold: 2 };
  if (!rec || !Array.isArray(rec.keys) || !rec.keys.length) die('recovery has no keys');
  return rec;
}

/** Plain mode: never inside a TEE; IDYL_ENV only unset/development/dev/test (R-G3.6: production is attested). */
export const plainModeAllowed = plainAnchorAllowed;

async function attested(configFile) {
  const c = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  if (c.mode !== 'attested') die('config mode must be "attested"');
  for (const k of ['data_dir', 'tls_dir', 'release_list_file']) if (typeof c[k] !== 'string' || !c[k]) die(`config ${k} is required`);
  if (!Number.isSafeInteger(c.port)) die('config port is required');
  if (!Array.isArray(c.release_keys) || !c.release_keys.length) die('config release_keys is required');
  const { attestedChannel, evidenceVerifierFrom, releaseListFrom } = await import('./attested.js');
  const { loadOrCreateTlsIdentity } = await import('./cert.js');
  const { dstackQuoter } = await import('./dstack.js');
  let P, V, D;
  try {
    P = await import(new URL('../../../packages/idyl-protocol/src/index.js', import.meta.url));
    V = await import(new URL('../../../packages/idyl-verify/src/quote-verifier.js', import.meta.url));
    D = c.pccs_url ? await import(new URL('../../../packages/idyl-verify/src/quote/dcap.js', import.meta.url)) : null;
  } catch (e) {
    die(`The packages idyl-protocol and idyl-verify are required in attested mode: ${e.message}`);
  }
  const listFile = c.release_list_file;
  const initial = fs.existsSync(listFile) ? JSON.parse(fs.readFileSync(listFile, 'utf8')) : null;
  const releases = releaseListFrom({
    list: initial,
    releaseKeys: c.release_keys,
    threshold: c.release_threshold ?? 1,
    verifyList: P.verifyList,
    matchRelease: P.matchRelease,
    evalTcb: P.evalTcb,
    onAccept: (doc) => {
      const tmp = `${listFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(doc));
      fs.renameSync(tmp, listFile);
      onAlert({ type: 'release_list_accepted', version: doc.body?.version });
    },
  });
  if (!releases.version()) onAlert({ type: 'no_release_list' }); // every attestation fails closed until one is pushed
  const verifyEvidence = evidenceVerifierFrom({
    quoteVerifier: V.dcapQuoteVerifier(D ? { fallbackCollateralSource: D.pccsCollateralSource(c.pccs_url) } : {}),
    replayRtmr: P.replayRtmr,
    identityFromEventLog: P.identityFromEventLog,
  });
  const tlsId = loadOrCreateTlsIdentity(c.tls_dir);
  const channel = attestedChannel({
    ...tlsId,
    quoter: dstackQuoter(c.dstack_socket ?? '/var/run/dstack.sock'),
    verifyEvidence,
    releaseCheck: (role, id, tcb) => releases.check(role, id, tcb),
    offerReleaseList: (doc) => releases.offer(doc),
    releaseListValid: () => releases.valid(),
    knownGateways: jsonFileStore(path.join(c.data_dir, 'known-gateways.json')), // SPKI hashes only, no secrets
    ...(c.session_ttl_ms ? { sessionTtlMs: c.session_ttl_ms } : {}),
    onAlert,
  });
  const recovery = readRecovery(c.recovery);
  const anchor = new Anchor({ store: new FileStore(c.data_dir), authorizeWriter: channel.authorizeWriter, onAlert, recoveryKeys: recovery.keys, recoveryThreshold: recovery.threshold });
  channel.createServer(anchor).listen(c.port, c.host ?? '0.0.0.0', () => log({ anchor: 'listening', mode: 'attested', port: c.port, tls_spki: channel.tlsSpki, release_list: releases.version() }));
}

function plain([dir, port, writersFile, recoveryFile]) {
  if (!dir || !port || !writersFile) die('usage: main.js --config <anchor.json> | main.js <data-dir> <port> <writers-file> [<recovery-file>] (development)');
  if (!plainModeAllowed()) die('plain HTTP mode is for development only (refused in a TEE or unless IDYL_ENV is unset, development, dev or test); production runs --config with mode "attested" (R-G3.6)');
  const writers = new Set(JSON.parse(fs.readFileSync(writersFile, 'utf8')));
  const recovery = readRecovery(recoveryFile ? JSON.parse(fs.readFileSync(recoveryFile, 'utf8')) : undefined);
  const anchor = new Anchor({ store: new FileStore(dir), authorizeWriter: (pub) => writers.has(pub), onAlert, recoveryKeys: recovery.keys, recoveryThreshold: recovery.threshold });
  onAlert({ type: 'plain_mode_development_only' });
  createAnchorServer(anchor).listen(Number(port), '127.0.0.1', () => log({ anchor: 'listening', mode: 'plain', port: Number(port) }));
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  if (args[0] === '--config') await attested(args[1] ?? die('--config <file>'));
  else plain(args);
}
