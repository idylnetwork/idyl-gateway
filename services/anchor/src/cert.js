// TLS identity of the attested channel (R-G3.6): a P-256 key kept on the CVM's encrypted volume and a self-signed
// X.509 v3 certificate over it, built with node:crypto alone (no openssl CLI in the image). Nobody trusts the
// certificate's signer: each side pins the peer's SPKI, which the peer's TDX quote binds (src/attested.js).
// Adapted from spike S2.5 (on a real CVM).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const len = (n) => (n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]));
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
};
const seq = (...p) => tlv(0x30, ...p);
const oid = (hex) => tlv(0x06, Buffer.from(hex, 'hex'));
const time = (d) => tlv(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
const name = (cn) => seq(tlv(0x31, seq(oid('550403'), tlv(0x0c, Buffer.from(cn)))));
const ECDSA_SHA256 = seq(oid('2a8648ce3d040302'));

/** PEM certificate for `keyPem` (PKCS#8 P-256): subject = issuer = CN=cn, valid from now - 1 h for `days` days. */
export function selfSignedCert(keyPem, cn, days = 3650) {
  const key = crypto.createPrivateKey(keyPem);
  const spki = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40; // positive, and the top byte never 0: minimal DER INTEGER (OpenSSL refuses a padded one)
  const now = Date.now();
  const tbs = seq(tlv(0xa0, tlv(0x02, Buffer.from([2]))), tlv(0x02, serial), ECDSA_SHA256, name(cn), seq(time(new Date(now - 3_600_000)), time(new Date(now + days * 86_400_000))), name(cn), spki);
  const sig = crypto.sign('sha256', tbs, { key, dsaEncoding: 'der' });
  const der = seq(tbs, ECDSA_SHA256, tlv(0x03, Buffer.from([0]), sig));
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
}

/** A fresh in-memory identity (tests, development). */
export function newTlsIdentity(cn = 'idyl-anchor') {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { key, cert: selfSignedCert(key, cn) };
}

/**
 * The anchor's TLS identity on its encrypted volume (`dir` must be on it, as R-G2 for the gateway): the key is
 * created once inside the CVM and never leaves it; the certificate is re-made when missing or not over the key.
 */
export function loadOrCreateTlsIdentity(dir, cn = 'idyl-anchor') {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(dir, 'anchor-tls-key.pem');
  const certPath = path.join(dir, 'anchor-tls-cert.pem');
  if (!fs.existsSync(keyPath)) {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    fs.writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  }
  const key = fs.readFileSync(keyPath, 'utf8');
  let cert = fs.existsSync(certPath) ? fs.readFileSync(certPath, 'utf8') : null;
  const keySpki = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
  const usable = (pem) => {
    try {
      return new crypto.X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' }).equals(keySpki);
    } catch {
      return false; // unparsable (e.g. an early build's non-minimal serial): made again, never a permanent stop
    }
  };
  if (!cert || !usable(cert)) {
    cert = selfSignedCert(key, cn);
    fs.writeFileSync(certPath, cert, { mode: 0o600 });
  }
  return { key, cert };
}
