// Minimal DER/X.509 builders for the gateway's own TLS key (R-G2, R-G4), node:crypto only (the image has no openssl):
//   selfSignedCert(keyPem, domain)        bootstrap certificate over the TLS key until ACME issues one (same SPKI,
//                                          so G0's tls_spki and Desktop's pin do not change when the CA cert arrives)
//   csrDer(keyPem, domain)                PKCS#10 request for ACME finalize (CN + SAN = domain)
//   tlsAlpnChallengeCert(domain, keyAuth) RFC 8737 TLS-ALPN-01 certificate (fresh throwaway key; acmeIdentifier
//                                          extension = SHA-256 of the key authorization, critical)
// Only P-256 keys, ecdsa-with-SHA256.
import { createPrivateKey, createPublicKey, sign, randomBytes, createHash, generateKeyPairSync, X509Certificate } from 'node:crypto';

const len = (n) => (n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]));
export const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  if (body.length > 0xffff) throw new Error('der: too long');
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
};
const seq = (...p) => tlv(0x30, ...p);
const set = (...p) => tlv(0x31, ...p);
const oid = (hex) => tlv(0x06, Buffer.from(hex, 'hex'));
const octets = (b) => tlv(0x04, b);
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
const utc = (d) => tlv(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
// CN only when it fits X.520's 64-character bound; the SAN always carries the name (CAs use the SAN).
const name = (cn) => (cn.length <= 64 ? seq(set(seq(oid('550403'), tlv(0x0c, Buffer.from(cn))))) : seq());
const ECDSA_SHA256 = seq(oid('2a8648ce3d040302'));
const OID_SAN = '551d11';
const OID_BASIC_CONSTRAINTS = '551d13';
const OID_ACME_IDENTIFIER = '2b0601050507011f'; // 1.3.6.1.5.5.7.1.31 (RFC 8737)
const OID_EXTENSION_REQUEST = '2a864886f70d01090e'; // 1.2.840.113549.1.9.14

const DNS_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
/** A lower-case DNS name with at least two labels; no wildcards, no IP literals. */
export function checkDomain(d) {
  if (typeof d !== 'string' || !DNS_RE.test(d)) throw new Error('x509: bad domain');
  return d;
}

// RFC 5280 4.2.1.6: SAN critical when the subject is empty (no CN for names over 64 characters).
const san = (domain) => seq(oid(OID_SAN), ...(domain.length > 64 ? [bool(true)] : []), octets(seq(tlv(0x82, Buffer.from(domain)))));
function p256(keyPem) {
  const key = createPrivateKey(keyPem);
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('x509: P-256 key required');
  return { key, spki: createPublicKey(key).export({ type: 'spki', format: 'der' }) };
}
const pem = (label, der) => `-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;

function certificate(keyPem, domain, extensions, days) {
  const { key, spki } = p256(keyPem);
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  serial[0] |= 0x01;
  const now = Date.now();
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, serial),
    ECDSA_SHA256,
    name(domain),
    seq(utc(new Date(now - 3_600_000)), utc(new Date(now + days * 86_400_000))),
    name(domain),
    spki,
    tlv(0xa3, seq(...extensions)),
  );
  const sig = sign('sha256', tbs, { key, dsaEncoding: 'der' });
  return pem('CERTIFICATE', seq(tbs, ECDSA_SHA256, tlv(0x03, Buffer.from([0]), sig)));
}

/** Self-signed leaf over the gateway's TLS key (bootstrap until ACME; same SPKI). */
export function selfSignedCert(keyPem, domain, days = 90) {
  checkDomain(domain);
  return certificate(keyPem, domain, [san(domain), seq(oid(OID_BASIC_CONSTRAINTS), bool(true), octets(seq()))], days);
}

/** PKCS#10 CSR (DER) for `domain`, signed with the TLS key: the ACME certificate carries the same SPKI (R-G2). */
export function csrDer(keyPem, domain) {
  checkDomain(domain);
  const { key, spki } = p256(keyPem);
  const extReq = seq(oid(OID_EXTENSION_REQUEST), set(seq(san(domain))));
  const info = seq(tlv(0x02, Buffer.from([0])), name(domain), spki, tlv(0xa0, extReq));
  const sig = sign('sha256', info, { key, dsaEncoding: 'der' });
  return seq(info, ECDSA_SHA256, tlv(0x03, Buffer.from([0]), sig));
}

/** RFC 8737 challenge certificate: { key, cert } PEM, fresh key (never the TLS key). */
export function tlsAlpnChallengeCert(domain, keyAuthorization) {
  checkDomain(domain);
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const digest = createHash('sha256').update(keyAuthorization, 'utf8').digest();
  const acmeId = seq(oid(OID_ACME_IDENTIFIER), bool(true), octets(octets(digest)));
  return { key, cert: certificate(key, domain, [san(domain), acmeId], 7) };
}

/** True when the first certificate of `pem` names `domain` in its SAN. */
export function certNames(pem, domain) {
  try {
    const leaf = String(pem).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)[0];
    return String(new X509Certificate(leaf).subjectAltName ?? '').split(', ').includes(`DNS:${domain}`);
  } catch {
    return false;
  }
}
