// ACME (RFC 8555) inside the CVM, TLS-ALPN-01 (RFC 8737) only: the challenge is answered on the gateway's own TLS
// port, which dstack forwards raw (`<app_id>-8443s.<base>` or a custom domain pointed at it; spike S1). HTTP-01
// would need plain port 80 into the CVM and DNS-01 an API token: neither is available (R-G4, R-G5).
//   - The certificate is for the gateway's TLS key (generated in the CVM, kept on the encrypted disk, R-G2), so its
//     SPKI never changes across renewals and G0/Desktop pins stay valid.
//   - The ACME account key is generated in the CVM and kept on the encrypted disk too; it never leaves it.
//   - Directory URL and domain come from the measured config (R-G5), never env.
// No request content exists here; logs carry fixed reason codes only (G5).
import https from 'node:https';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync, openSync, closeSync, fsyncSync, fchmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { csrDer, tlsAlpnChallengeCert, checkDomain } from './x509.js';

export const ACME_TLS_ALPN = 'acme-tls/1';
const MAX_BODY = 256 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
export const RENEW_BEFORE_MS = 30 * 86_400_000; // renew when fewer than 30 days remain (LE certs: 90 days)

const b64u = (b) => Buffer.from(b).toString('base64url');

/** node:https request → { status, headers, body }. `ca` only for tests (Pebble's own root). */
export function httpsRequest({ ca } = {}) {
  return (method, url, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const u = new URL(url);
      if (u.protocol !== 'https:') return reject(new Error('acme: https only'));
      const req = https.request(u, { method, headers: { 'user-agent': 'idyl-gateway-acme', ...headers }, ca, timeout: REQUEST_TIMEOUT_MS }, (res) => {
        const parts = [];
        let n = 0;
        res.on('data', (c) => {
          n += c.length;
          if (n > MAX_BODY) req.destroy(new Error('acme: response too large'));
          else parts.push(c);
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('acme: timeout')));
      const total = setTimeout(() => req.destroy(new Error('acme: timeout')), REQUEST_TIMEOUT_MS); // whole exchange
      req.on('close', () => clearTimeout(total));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
}

/** Write `data` to `path` (0600) so a crash leaves either the old file or the whole new one. */
export function writeDurable(path, data) {
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  const d = openSync(dirname(path), 'r');
  try {
    fsyncSync(d);
  } finally {
    closeSync(d);
  }
}

/** Load or create a P-256 key file (0600) on the encrypted volume. */
export function loadOrCreateKey(path) {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  if (!existsSync(path)) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    writeDurable(path, privateKey.export({ type: 'pkcs8', format: 'pem' })); // tmp + fsync + rename: never a partial key
  }
  chmodSync(path, 0o600);
  return readFileSync(path, 'utf8');
}

function jwkOf(keyPem) {
  const { crv, kty, x, y } = createPublicKey(createPrivateKey(keyPem)).export({ format: 'jwk' });
  return { crv, kty, x, y };
}
export const thumbprint = (jwk) => b64u(createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest());

/**
 * One ACME client. challenges: { set(domain, {key, cert}), clear(domain) }, the TLS server's TLS-ALPN-01 hook.
 * obtain(domain, tlsKeyPem) → PEM chain for tlsKeyPem. Throws Error with a fixed `code` on failure.
 */
export function createAcmeClient({ directoryUrl, accountKeyPem, challenges, request = httpsRequest(), pollMs = 2_000, maxPolls = 60 }) {
  const key = createPrivateKey(accountKeyPem);
  const jwk = jwkOf(accountKeyPem);
  let dir = null;
  let nonce = null;
  let kid = null;
  const fail = (code) => Object.assign(new Error(`acme: ${code}`), { code });

  async function directory() {
    if (!dir) {
      const r = await request('GET', directoryUrl);
      if (r.status !== 200) throw fail('directory');
      dir = JSON.parse(r.body.toString('utf8'));
      for (const k of ['newNonce', 'newAccount', 'newOrder']) if (typeof dir[k] !== 'string') throw fail('directory');
    }
    return dir;
  }
  async function freshNonce() {
    const r = await request('HEAD', (await directory()).newNonce);
    if (!r.headers['replay-nonce']) throw fail('nonce');
    return r.headers['replay-nonce'];
  }
  async function post(url, payload, { useJwk = false, retry = true } = {}) {
    const protectedHeader = { alg: 'ES256', nonce: nonce ?? (await freshNonce()), url, ...(useJwk ? { jwk } : { kid }) };
    nonce = null;
    const p = b64u(JSON.stringify(protectedHeader));
    const pl = payload === null ? '' : b64u(JSON.stringify(payload)); // null = POST-as-GET
    const signature = b64u(sign('sha256', Buffer.from(`${p}.${pl}`), { key, dsaEncoding: 'ieee-p1363' }));
    const r = await request('POST', url, { headers: { 'content-type': 'application/jose+json' }, body: JSON.stringify({ protected: p, payload: pl, signature }) });
    if (r.headers['replay-nonce']) nonce = r.headers['replay-nonce'];
    let json = null;
    const ct = String(r.headers['content-type'] ?? '');
    if (ct.includes('json')) {
      try {
        json = JSON.parse(r.body.toString('utf8'));
      } catch {
        json = null;
      }
    }
    if (r.status === 400 && json?.type === 'urn:ietf:params:acme:error:badNonce' && retry) return post(url, payload, { useJwk, retry: false });
    if (json?.type === 'urn:ietf:params:acme:error:accountDoesNotExist') kid = null; // next obtain() registers again
    return { ...r, json };
  }
  async function account() {
    if (kid) return kid;
    const r = await post((await directory()).newAccount, { termsOfServiceAgreed: true }, { useJwk: true });
    if (r.status !== 200 && r.status !== 201) throw fail('account');
    kid = r.headers.location;
    if (!kid) throw fail('account');
    return kid;
  }
  async function poll(url, until) {
    for (let i = 0; i < maxPolls; i++) {
      const r = await post(url, null);
      if (r.status !== 200 || !r.json) throw fail('poll');
      if (until.includes(r.json.status)) return r.json;
      if (r.json.status === 'invalid') throw fail('invalid');
      const ra = Number(r.headers['retry-after']);
      await new Promise((res) => setTimeout(res, Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60_000) : pollMs));
    }
    throw fail('timeout');
  }

  async function obtain(domain, tlsKeyPem) {
    checkDomain(domain);
    await account();
    const o = await post((await directory()).newOrder, { identifiers: [{ type: 'dns', value: domain }] });
    if (o.status !== 201 || !o.json) throw fail('order');
    const orderUrl = o.headers.location;
    if (typeof orderUrl !== 'string' || !orderUrl.startsWith('https://')) throw fail('order');
    let order = o.json;
    for (const authzUrl of order.authorizations ?? []) {
      const a = await post(authzUrl, null);
      if (a.status !== 200 || !a.json) throw fail('authz');
      if (a.json.status === 'valid') continue;
      const ch = (a.json.challenges ?? []).find((c) => c.type === 'tls-alpn-01');
      if (!ch || typeof ch.token !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(ch.token)) throw fail('no_tls_alpn');
      challenges.set(domain, tlsAlpnChallengeCert(domain, `${ch.token}.${thumbprint(jwk)}`));
      try {
        const r = await post(ch.url, {});
        if (r.status !== 200) throw fail('challenge');
        await poll(authzUrl, ['valid']);
      } finally {
        challenges.clear(domain);
      }
    }
    const f = await post(order.finalize, { csr: b64u(csrDer(tlsKeyPem, domain)) });
    if (f.status !== 200 || !f.json) throw fail('finalize');
    order = f.json.status === 'valid' ? f.json : await poll(orderUrl, ['valid']);
    if (typeof order.certificate !== 'string') throw fail('certificate');
    const c = await post(order.certificate, null);
    if (c.status !== 200) throw fail('download');
    const chain = c.body.toString('utf8');
    const leaf = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(chain)?.[0];
    if (!leaf) throw fail('download');
    const x = new X509Certificate(leaf);
    const want = createPublicKey(createPrivateKey(tlsKeyPem)).export({ type: 'spki', format: 'der' });
    if (!x.publicKey.export({ type: 'spki', format: 'der' }).equals(want)) throw fail('wrong_key');
    if (!String(x.subjectAltName ?? '').split(', ').includes(`DNS:${domain}`)) throw fail('wrong_name');
    return chain;
  }
  return { obtain, account };
}

/** ms until `certPem` expires (negative when expired); null when it does not parse. */
export function msLeft(certPem, now = Date.now()) {
  try {
    return new X509Certificate(certPem).validToDate.getTime() - now;
  } catch {
    return null;
  }
}

/**
 * Keeps the certificate at <tlsDir>/<certFile> current. ensure() obtains one when the stored file is missing, not for
 * this key, self-signed, or within RENEW_BEFORE_MS of expiry; writes it atomically (0600), then onCert(pem).
 * start() runs ensure() now and every checkEveryMs; failures are retried at the next check (logged as a code).
 */
export function createCertManager({ domain, tlsDir, certFile = 'cert.pem', tlsKeyPem, client, onCert, log = () => {}, now = Date.now, checkEveryMs = 6 * 3_600_000, retryMs = 15 * 60_000 }) {
  const certPath = join(tlsDir, certFile);
  let timer = null;
  let running = false;
  let stopped = false;
  function current() {
    if (!existsSync(certPath)) return null;
    return readFileSync(certPath, 'utf8');
  }
  function needs(pem) {
    if (!pem) return true;
    try {
      const x = new X509Certificate(pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)[0]);
      if (x.issuer === x.subject && x.verify(x.publicKey)) return true; // bootstrap self-signed
      const want = createPublicKey(createPrivateKey(tlsKeyPem)).export({ type: 'spki', format: 'der' });
      if (!x.publicKey.export({ type: 'spki', format: 'der' }).equals(want)) return true;
      if (!String(x.subjectAltName ?? '').split(', ').includes(`DNS:${domain}`)) return true; // domain changed (review)
      return x.validToDate.getTime() - now() < RENEW_BEFORE_MS;
    } catch {
      return true;
    }
  }
  async function ensure({ force = false } = {}) {
    if (!force && !needs(current())) return false;
    const chain = await client.obtain(domain, tlsKeyPem);
    if (stopped) return false; // stop() while the order ran: do not install anything
    writeDurable(certPath, chain);
    onCert(chain);
    log('acme', { reason: 'issued' });
    return true;
  }
  function schedule(ms) {
    if (stopped) return;
    timer = setTimeout(run, ms);
    timer.unref?.();
  }
  async function run() {
    try {
      await ensure();
      schedule(checkEveryMs);
    } catch (e) {
      log('acme', { reason: typeof e?.code === 'string' && e.code.length < 32 ? e.code : 'error' });
      schedule(retryMs);
    }
  }
  return {
    ensure,
    needs: () => needs(current()),
    current,
    start: () => {
      if (running) return;
      running = true;
      run();
    },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
