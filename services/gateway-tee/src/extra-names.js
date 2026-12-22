// The gateway's DNS names, from the measured config.
//   tls.domain  the name it must have. Without an own DNS name it is the host's own address of this app, written as
//               "<app_id>-8443s.<base domain>": the app id exists only once the CVM is deployed, after the config is
//               measured, so boot fills it in from the CVM's own event log (as G0 reads it), never from outside.
//   tls.also    optional: more names of the same gateway, each certified by itself (below).
// Each name of tls.also gets
// its own ACME certificate over the same TLS key once its DNS records exist. So an own name can start to work any time
// after launch with no new release: same app, same key (tls_spki), same accounts. A name with no records is only a
// failed ACME order every RETRY_MS; a client that asks for it meanwhile gets the main certificate.
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { checkDomain, certNames } from './x509.js';
import { certMatchesKey } from './tee.js';
import { createCertManager } from './acme.js';

/** Let's Encrypt allows 5 failed validations per name and account an hour; one an hour stays far below it. */
export const RETRY_MS = 3_600_000;
export const MAX_EXTRA_NAMES = 4;
/** The main certificate's order goes first (it registers the ACME account both use). */
export const FIRST_MS = 60_000;

export const APP_HOST_PREFIX = '<app_id>-8443s.';

/** tls.domain with this app's id filled in; throws on a bad name. Any other use of "<" fails the DNS check. */
export function mainName(tls, appId) {
  const d = tls?.domain;
  if (typeof d !== 'string' || !d.startsWith(APP_HOST_PREFIX)) return checkDomain(d);
  if (!/^[0-9a-f]{40}$/.test(appId ?? '')) throw new Error('tls.domain: no app id');
  return checkDomain(`${appId}-8443s.${d.slice(APP_HOST_PREFIX.length)}`);
}

/** tls.also as a list of names; throws on anything but up to 4 different DNS names other than tls.domain. */
export function extraNames(tls) {
  const also = tls?.also ?? [];
  if (!Array.isArray(also) || also.length > MAX_EXTRA_NAMES) throw new Error(`tls.also: a list of up to ${MAX_EXTRA_NAMES} DNS names`);
  for (const n of also) checkDomain(n);
  if (new Set([...also, tls.domain]).size !== also.length + 1) throw new Error('tls.also: each name once, and never tls.domain');
  return [...also];
}

/**
 * The name people open the web chat at, which its wallet sign-in message must carry (the page signs only for its own
 * location.host): the first own name when the measured config has one, else the main name.
 */
export const webName = (tls, appId) => extraNames(tls)[0] ?? mainName(tls, appId);

/**
 * One certificate manager per extra name. clientFor(name) → ACME client (one per name: a client holds one order's
 * nonce). → { certs: Map name → PEM to start the server with, start(setCert(name, pem)), stop(), health() }.
 */
export function createExtraCerts({ names, tlsDir, tlsKeyPem, clientFor, log, retryMs = RETRY_MS, firstMs = FIRST_MS }) {
  const fileOf = (n) => `cert-${n}.pem`;
  const certs = new Map();
  for (const n of names) {
    const p = join(tlsDir, fileOf(n));
    if (!existsSync(p)) continue;
    const pem = readFileSync(p, 'utf8');
    try {
      if (certMatchesKey(pem, tlsKeyPem) && certNames(pem, n)) certs.set(n, pem);
    } catch {} // unreadable: ordered again
  }
  let managers = [];
  let timer = null;
  return {
    certs,
    start(setCert) {
      managers = names.map((n) =>
        createCertManager({
          domain: n,
          tlsDir,
          certFile: fileOf(n),
          tlsKeyPem,
          client: clientFor(n),
          onCert: (pem) => {
            certs.set(n, pem);
            setCert(n, pem);
          },
          log,
          retryMs,
        }),
      );
      timer = setTimeout(() => managers.forEach((m) => m.start()), firstMs);
      timer.unref?.();
    },
    stop: () => {
      clearTimeout(timer);
      for (const m of managers) m.stop();
    },
    /** health tls.also: one { name, ca_issued, expires_at } per name (the names are public: measured config). */
    health: () =>
      names.map((name) => {
        try {
          const leaf = certs.get(name).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)[0];
          const x = new X509Certificate(leaf);
          return { name, ca_issued: x.issuer !== x.subject, expires_at: x.validToDate.getTime() };
        } catch {
          return { name, ca_issued: false, expires_at: null };
        }
      }),
  };
}
