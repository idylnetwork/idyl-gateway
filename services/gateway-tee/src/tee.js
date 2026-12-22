// TEE glue: the TLS key on the encrypted disk (R-G2), hybrid-only TLS (R-G4, I8), quotes (G0's input).
//
// Checked by spike S2 in a Phala Cloud CVM (dstack OS 0.6.7, 2026-12-15): the guest-agent calls below work as
// written and the client's G0 accepted the result. Locally the simulated quoter is used: idyl-protocol's FAKE quote,
// which a real client's quote verifier refuses (S3).

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPairSync, X509Certificate, createPublicKey, createHash } from 'node:crypto';
import http from 'node:http';
import { P, attestationBody, reportDataOf } from './protocol.js';
import { collateralCache } from './collateral.js';
import { BootRefused, composeCodeSha256 } from './env.js';

/**
 * R-G4 / I8: the only TLS groups the gateway offers. Hybrid ML-KEM-768 + X25519 (OpenSSL 3.5 name). A client
 * that offers only classical groups fails the handshake.
 */
export const TLS_GROUPS = P.HYBRID_TLS_GROUPS.join(':');
export const TLS_MIN_VERSION = 'TLSv1.3';

/**
 * R-G2: the TLS key is generated inside the CVM once and kept on its encrypted disk (one public certificate
 * across boots). `dir` must be on the CVM's encrypted volume. The certificate comes from the ACME step inside
 * the CVM (spike S1); without it the gateway does not serve.
 */
export function loadOrCreateTlsKey(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyPath = join(dir, 'tls-key.pem');
  if (!existsSync(keyPath)) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  }
  chmodSync(keyPath, 0o600);
  return { keyPath, key: readFileSync(keyPath) };
}

/** SPKI (DER) of a PEM certificate: what G0 binds in report_data and Desktop pins (R-G4). */
export function spkiOfCert(certPem) {
  return new X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' });
}

/** The certificate must carry the key on disk, or the gateway would bind one SPKI and serve another. */
export function certMatchesKey(certPem, keyPem) {
  const a = spkiOfCert(certPem);
  const b = createPublicKey(keyPem).export({ type: 'spki', format: 'der' });
  return a.equals(b);
}

// --------------------------------------------------------------------------------------------------------
// Quoters: { simulated, getQuote(reportData: Buffer(64)) → { quote: hex, event_log: [] },
//            info() → { app_compose, event_log, os: { mrtd, rtmr0, rtmr1, rtmr2 } } }
// The release identity (G0, G7) comes from these through idyl-protocol's identityFromEventLog and releaseHash.

function unixJson(socketPath, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request(
      { socketPath, path, method: data ? 'POST' : 'GET', headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {} },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error(`dstack ${path}: ${res.statusCode}`));
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new Error(`dstack ${path}: bad json`));
          }
        });
      },
    );
    req.on('error', () => reject(new Error(`dstack ${path}: unreachable`)));
    req.setTimeout(10_000, () => req.destroy());
    if (data) req.write(data);
    req.end();
  });
}

const lowerHex = (v) => String(v ?? '').toLowerCase();
const parseLog = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

/**
 * dstack guest agent over its unix socket (dstack OS 0.6.7 on Phala Cloud, spike S2: POST /GetQuote and GET /Info
 * as below). All hex lowercased (idyl-protocol: matchRelease). `collateral(quoteHex)`: Intel collateral bundled in
 * /v1/attestation (collateral.js); null when unavailable.
 */
export function dstackQuoter(socketPath = '/var/run/dstack.sock', { collateral = collateralCache() } = {}) {
  return {
    simulated: false,
    collateral,
    async getQuote(rd) {
      const r = await unixJson(socketPath, '/GetQuote', { report_data: rd.toString('hex') });
      return { quote: lowerHex(r.quote), event_log: parseLog(r.event_log) };
    },
    /**
     * dstack GetKey: a key derived by the KMS for this app identity and `path` (same app, any VM → same key; another
     * app → another key). Used for the ledger's snapshot key (SNAPSHOT_KEY_PATH). The agent returns a 32-byte secp256k1
     * private key in hex [unverified on 0.6.7: spike S2 checked GetQuote and Info only]; anything else refuses boot (BootRefused).
     */
    async getKey(path) {
      // the boot depends on it: no key (no KMS, an old guest agent) refuses boot rather than run without snapshots
      let r;
      try {
        r = await unixJson(socketPath, '/GetKey', { path, purpose: 'idyl' });
      } catch {
        throw new BootRefused('dstack GetKey failed');
      }
      const k = typeof r?.key === 'string' && /^(0x)?[0-9a-fA-F]{64}$/.test(r.key) ? Buffer.from(r.key.replace(/^0x/, ''), 'hex') : null;
      if (!k) throw new BootRefused('dstack GetKey failed: not a 32-byte key');
      return k;
    },
    async info() {
      const r = await unixJson(socketPath, '/Info');
      const t = typeof r.tcb_info === 'string' ? JSON.parse(r.tcb_info) : r.tcb_info ?? {};
      return {
        app_compose: t.app_compose ?? r.app_compose ?? null,
        event_log: parseLog(t.event_log ?? []),
        os: { mrtd: lowerHex(t.mrtd), rtmr0: lowerHex(t.rtmr0), rtmr1: lowerHex(t.rtmr1), rtmr2: lowerHex(t.rtmr2) },
      };
    },
  };
}

/**
 * Development and tests only: idyl-protocol's FAKE quote (P.makeFakeQuote) over a given OS and event log. A real
 * client's quote verifier refuses it (S3); idyl-verify's tests accept it through parseFakeQuote.
 */
export function simulatedQuoter({ os, events, appCompose, tcb = { status: 'UpToDate', advisory_ids: [] } }) {
  let label = null;
  try { label = composeCodeSha256(JSON.parse(appCompose)?.docker_compose_file ?? ''); } catch { /* not JSON: no label */ }
  return {
    simulated: true,
    // the code hash the simulated compose names (label idyl.code_sha256), or null: a test gateway built on this quoter
    // without its own codeSha256 reports it on ?code=1 (server.js), as a real gateway reports its hashed /app
    simulatedCodeSha256: label,
    async getQuote(rd) {
      return { quote: P.makeFakeQuote({ ...os, rtmr3: P.replayRtmr(events, 3), report_data: rd.toString('hex'), ...tcb }), event_log: events };
    },
    async info() {
      return { app_compose: appCompose, event_log: events, os };
    },
    /** Development and tests: a fixed key per path (never a real KMS key). */
    async getKey(path) {
      return createHash('sha256').update(`idyl-simulated-kms:${path}`).digest();
    },
  };
}

/** The running release (G7): idyl-protocol's release hash over the OS measurements and the event log's app identity. */
export function releaseOf(info) {
  const id = { ...info.os, ...P.identityFromEventLog(info.event_log) };
  return { identity: id, releaseHash: P.releaseHash(id) };
}

/** sha256 of the served certificate's DER SPKI, hex (idyl-protocol: attestation tls_spki; R-G4, I8). */
export function tlsSpkiSha256(spkiDer) {
  return createHash('sha256').update(spkiDer).digest('hex');
}

/**
 * GET /v1/attestation?nonce= body (idyl-protocol's AttestationResponse). report_data binds keys, TLS SPKI and nonce
 * (G0). withCode (?code=1, once idyl-protocol's v2 ships): the body also carries code_sha256, the hash of the code this
 * process runs (code-hash.js, computed at boot), and report_data is the v2 preimage that binds it (protocol.js
 * reportDataOf).
 */
export async function attestation({ keys, tlsSpki, quoter, nonce = null, codeSha256 = null, withCode = false }) {
  if (withCode && !codeSha256) throw new Error('attestation: no code hash');
  const code = withCode ? codeSha256 : null;
  const spki = tlsSpkiSha256(tlsSpki);
  const rd = reportDataOf({ keys, tlsSpkiSha256: spki, nonce, codeSha256: code });
  const [{ quote, event_log }, info] = await Promise.all([quoter.getQuote(rd), quoter.info()]);
  const collateral = quoter.collateral ? await quoter.collateral(quote) : null;
  return attestationBody({ keys, tlsSpkiSha256: spki, quote, eventLog: event_log, appCompose: info.app_compose, nonce, collateral, codeSha256: code });
}
