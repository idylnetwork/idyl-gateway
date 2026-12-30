// R-G3.6: the gateway's side of the ledger's mutually attested anchor channel (services/anchor/src/attested.js).
//   - The gateway's anchor client identity (TLS key + self-signed certificate; the SPKI its quote binds) lives on the
//     encrypted volume and is reused across restarts: the anchor then keeps that SPKI "known" for 24 h past each
//     session, so a flood of fresh keys cannot starve its re-hello (ledger). Written once, 0600, tmp + fsync + rename;
//     unreadable or inconsistent files refuse boot (never silently replaced: a new key would need a fresh hello).
//   - The anchor client: the ledger's attestedAnchor with idyl-verify's DCAP quote verifier and releaseListFrom over
//     the signed release list the gateway holds. the ledger's plain httpAnchor only where its guard allows it (outside
//     a TEE, IDYL_ENV unset, development, dev or test) and only for an http:// URL: local development, the soak and the
//     tests.
//   - Every release list the gateway accepts is offered to the anchor (the ledger: lists live about a day; the offer
//     also bootstraps an anchor that holds none). An offer failure never undoes the gateway's own acceptance: it
//     alerts.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createPrivateKey, createPublicKey, generateKeyPairSync, X509Certificate } from 'node:crypto';
import { join } from 'node:path';
import { writeDurable } from './acme.js';
import { BootRefused } from './env.js';

export const ANCHOR_TLS_DIR = 'anchor-tls';
const KEY_FILE = 'client-key.pem';
const CERT_FILE = 'client-cert.pem';

/**
 * The anchor client identity in `dir` (on /data): { key, cert } PEM. Created on first boot (P-256, as the ledger's own
 * identities), reused after. Any unreadable key, unreadable certificate, a certificate not over the key, or a
 * certificate without its key refuses boot (BootRefused anchor_tls_corrupt).
 */
export function loadOrCreateAnchorIdentity(dir, { selfSignedCert, cn = 'idyl-gateway' }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyPath = join(dir, KEY_FILE);
  const certPath = join(dir, CERT_FILE);
  const corrupt = (what) => new BootRefused(`anchor_tls_corrupt: ${what}`);
  if (!existsSync(keyPath)) {
    if (existsSync(certPath)) throw corrupt('certificate without its key');
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
    writeDurable(keyPath, key);
    writeDurable(certPath, selfSignedCert(key, cn));
  }
  let key;
  let spki;
  try {
    key = readFileSync(keyPath, 'utf8');
    spki = createPublicKey(createPrivateKey(key)).export({ type: 'spki', format: 'der' });
  } catch {
    throw corrupt('key unreadable');
  }
  if (!existsSync(certPath)) writeDurable(certPath, selfSignedCert(key, cn)); // a crash between the two writes
  let cert;
  try {
    cert = readFileSync(certPath, 'utf8');
    if (!new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' }).equals(spki)) throw new Error('not over the key');
  } catch {
    throw corrupt('certificate unreadable or not over the key');
  }
  return { key, cert };
}

/** idyl-verify's DCAP verifier in G0's call shape: the evidence's bundled collateral, else the PCCS (network, in the CVM). */
export function dcapVerifierFrom({ createDcapQuoteVerifier, pccsCollateralSource, now }) {
  return (quoteHex, { collateral = null } = {}) =>
    createDcapQuoteVerifier({ collateralSource: collateral ? async () => collateral : pccsCollateralSource(), ...(now ? { now } : {}) }).verify(quoteHex);
}

/**
 * The anchor client for `url`. Plain (the ledger's httpAnchor) only for an http:// URL where its guard allows it;
 * otherwise The ledger's attestedAnchor, which refuses a non-https URL (boot refused). → { anchor, attested }
 *   ledger: services/ledger/src/index.js; guard: anchor-client.js plainAnchorAllowed
 *   verifyEvidence, releaseCheck: production ones from productionVerifiers(); tests inject the ledger's fakes
 */
export function createAnchorClient({ url, env = process.env, markers = [], C, plainAnchorAllowed, identity, quoter, verifyEvidence, releaseCheck }) {
  if (typeof url !== 'string' || !url) throw new BootRefused('no anchor_url in the measured config (R-G3)');
  if (url.startsWith('http://')) {
    if (!plainAnchorAllowed(env, markers)) throw new BootRefused('anchor_plain_refused: an http:// anchor_url outside development (R-G3.6: use the attested https anchor)');
    return { anchor: C.httpAnchor(url, { env, markers }), attested: false };
  }
  try {
    return { anchor: C.attestedAnchor(url, { key: identity.key, cert: identity.cert, quoter, verifyEvidence, releaseCheck }), attested: true };
  } catch {
    throw new BootRefused('anchor_config: attestedAnchor refused the anchor_url or the TLS identity');
  }
}

/** Production verifiers: evidenceVerifierFrom over idyl-verify's DCAP verifier and idyl-verify's replay; releaseListFrom's check. */
export function productionVerifiers({ C, P, quoteVerifier, releases }) {
  return {
    verifyEvidence: C.evidenceVerifierFrom({ quoteVerifier, replayRtmr: P.replayRtmr, identityFromEventLog: P.identityFromEventLog }),
    releaseCheck: (role, id, tcb) => releases.check(role, id, tcb),
  };
}

/** The ledger's releaseListFrom over the gateway's measured release keys, starting from the stored list. */
export function releasesFrom({ C, P, list, releaseKeys, threshold }) {
  return C.releaseListFrom({ list, releaseKeys, threshold, verifyList: P.verifyList, matchRelease: P.matchRelease, evalTcb: P.evalTcb });
}

/**
 * The admin publishReleaseList with the anchor kept current: the gateway's own store decides (release-lists.js), then
 * The ledger's checker and the anchor get the same document. The anchor's answer never changes the admin result; a
 * failure alerts `anchor_release_list_offer_failed` (content-free) and the next publish (or boot) offers again.
 */
export function publishWithAnchor({ lists, releases, anchor, counters, log }) {
  return async (doc) => {
    const r = lists.publish(doc); // throws the admin list codes
    // the ledger's checker refusing a list the gateway took (e.g. same version, other body) is a warning,
    // content-free
    let checked;
    try {
      checked = releases?.offer(doc);
    } catch {
      checked = { ok: false }; // a throw never turns an accepted publish into an admin error
    }
    if (checked && checked.ok === false) {
      counters?.inc('alert', 'release_list_checker_refused');
      log?.('alert', { alert: 'release_list_checker_refused' });
    }
    await offerToAnchor({ anchor, doc, counters, log });
    return r;
  };
}

/**
 * A release list that another machine brought (R-U8): looked at here only, neither kept nor passed on. The newer one of the two decides who
 * is listed. → (doc | null) → { check(role, identity, tcb), take() }; take() publishes it, for when everything else of that machine
 * was accepted. A list that does not verify is refused.
 */
export function broughtList({ C, P, releases, releaseKeys, threshold, publish }) {
  return (doc) => {
    const mine = { check: releases.check, take: async () => {} };
    if (!doc) return mine;
    const brought = releasesFrom({ C, P, list: doc, releaseKeys, threshold });
    if (!brought.valid()) throw Object.assign(new Error('release list'), { code: 'list_refused' });
    if (brought.version() <= releases.version()) return mine;
    return {
      check: brought.check,
      take: async () => {
        try {
          await publish(doc);
        } catch (e) {
          if (e?.code !== 'list_version') throw e; // a newer one came meanwhile
        }
      },
    };
  };
}

/** Offer `doc` to the anchor when it supports it (the attested client); never throws. → true when accepted. */
export async function offerToAnchor({ anchor, doc, counters, log }) {
  if (!doc || typeof anchor?.offerReleaseList !== 'function') return false;
  try {
    await anchor.offerReleaseList(doc);
    return true;
  } catch {
    counters?.inc('alert', 'anchor_release_list_offer_failed');
    log?.('alert', { alert: 'anchor_release_list_offer_failed' });
    return false;
  }
}
