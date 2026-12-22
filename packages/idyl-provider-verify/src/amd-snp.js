// AMD SEV-SNP attestation reports of EPYC "Turin" machines, verified offline with node:crypto only (no network; the
// caller brings the two AMD-signed objects). Tinfoil's machines go through Tinfoil's own verifier (tinfoil.js); this one
// is for a bare report, as NEAR's dstack machines give it (near-snp.js). Layouts: AMD SEV-SNP Firmware ABI (56860)
// ATTESTATION_REPORT v5, AMD "VCEK Certificate and KDS Interface Specification" (57230).
//
// verifySnpReport({ report, vcek, crl, at }) checks, fail closed:
//   1. the pinned AMD root (ARK-Turin) and signing CA (SEV-Turin): whole certificates, pinned below;
//   2. AMD's CRL (signed by the ARK, in force at `at`, complete): neither the signing CA nor the root is revoked. AMD
//      publishes no revocation of single chips: an old or leaked chip key is only stopped by the minimum TCB;
//   3. the VCEK (the chip's key for one TCB): issued and signed by the signing CA, valid at `at`, P-384, and its AMD
//      extensions name this report's chip id and exactly its REPORTED_TCB;
//   4. the report: v5, an EPYC 9005 C1 stepping, VMPL 0, signed by an unmasked VCEK (not a VLEK), reserved bytes zero,
//      debug and migration off, guest policy consistent with the platform, ECDSA P-384 signature over bytes 0-0x29f.
// What it returns is proven by AMD. The TCB VERDICT is not here: G4 (g4.js) compares reported, committed and launch
// TCB with the signed minimum (amd_sev_snp of the TCB policy, R-G6) and refuses when there is none.
import crypto from 'node:crypto';
import { parseSnpReport } from '../../idyl-protocol/src/tcb.js';
import { CheckFailed } from './errors.js';

const fail = (reason) => {
  throw new CheckFailed('cpu', reason);
};
const SKEW_MS = 60_000;
const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');

// AMD's Turin chain as served by AMD's KDS (https://kdsintf.amd.com/vcek/v1/Turin/cert_chain, checked 2026-12-20: the
// same bytes from two mirrors and in NEAR's SDK 0.5.0). Valid 2023-05-15 → 2048-05-15.
export const AMD_ARK_TURIN_PEM = `-----BEGIN CERTIFICATE-----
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
zpacMwFusA==
-----END CERTIFICATE-----`;
export const AMD_ASK_TURIN_PEM = `-----BEGIN CERTIFICATE-----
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
-----END CERTIFICATE-----`;
export const AMD_ARK_TURIN_SHA256 = '1f084161a44bb6d93778a904877d4819cafa5d05ef4193b2ded9dd9c73dd3f6a';
export const AMD_ASK_TURIN_SHA256 = '5b77ef5fe7a7a004fd9032668fba9d0fda22f88c4442069a479636a6ae3b3185';

// ---- DER (strict enough for AMD's certificates; node:crypto has no CRL or extension API) ----
function tlv(b, off, bad) {
  if (off + 2 > b.length) fail(bad);
  let len = b[off + 1];
  let hdr = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 3 || off + 2 + n > b.length) fail(bad);
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + b[off + 2 + i];
    hdr = 2 + n;
    if (len < 0x80 || (n > 1 && b[off + 2] === 0)) fail(bad); // DER: shortest form only
  }
  const start = off + hdr;
  if (start + len > b.length) fail(bad);
  return { tag: b[off], raw: b.subarray(off, start + len), val: b.subarray(start, start + len), end: start + len };
}
function kids(val, bad) {
  const out = [];
  for (let o = 0; o < val.length; ) {
    const c = tlv(val, o, bad);
    out.push(c);
    o = c.end;
  }
  return out;
}
/** The single DER element that fills `b`, as its children. */
function seq(b, bad) {
  const t = tlv(b, 0, bad);
  if (t.tag !== 0x30 || t.end !== b.length) fail(bad);
  return kids(t.val, bad);
}
function timeOf(t, bad) {
  const s = t?.val.toString('latin1') ?? '';
  let m;
  let ms = NaN;
  if (t?.tag === 0x17 && (m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s))) ms = Date.UTC((+m[1] < 50 ? 2000 : 1900) + +m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  else if (t?.tag === 0x18 && (m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s))) ms = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  if (!Number.isFinite(ms)) fail(bad);
  return ms;
}
/** Extensions (SEQUENCE OF) → Map(oid hex → { critical, value }). A duplicate is refused. */
function extensionsOf(list, bad) {
  const out = new Map();
  for (const x of list) {
    const p = x.tag === 0x30 ? kids(x.val, bad) : [];
    const critical = p.length === 3;
    if (p[0]?.tag !== 0x06 || (critical && !(p[1].tag === 0x01 && p[1].val.length === 1)) || p.at(-1).tag !== 0x04 || p.length < 2 || p.length > 3) fail(bad);
    const oid = p[0].val.toString('hex');
    if (out.has(oid)) fail(bad);
    out.set(oid, { critical: critical && p[1].val[0] !== 0, value: p.at(-1).val });
  }
  return out;
}

// RSASSA-PSS with SHA-384, MGF1-SHA-384 and a 48-byte salt: the only algorithm AMD signs certificates and CRLs with. The
// two encodings seen: without and with the (default) trailer field.
const PSS_CORE = '06092a864886f70d01010a30LLa00f300d06096086480165030402020500a11c301a06092a864886f70d010108300d06096086480165030402020500a203020130';
const PSS_ALGS = [Buffer.from(`3041${PSS_CORE.replace('LL', '34')}`, 'hex'), Buffer.from(`3046${PSS_CORE.replace('LL', '39')}a303020101`, 'hex')];
const isPss = (t) => PSS_ALGS.some((a) => a.equals(t.raw));
/** SEQUENCE { tbs, algorithm, signature } signed by `spki` (RSA-PSS as above) → the tbs's children. */
function signedBy(der, spki, badFormat, badSignature) {
  const [tbs, alg, sig, ...rest] = seq(der, badFormat);
  if (rest.length || tbs?.tag !== 0x30 || !alg || !isPss(alg) || sig?.tag !== 0x03 || sig.val[0] !== 0) fail(badFormat);
  let ok = false;
  try {
    const key = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    ok = key.asymmetricKeyType === 'rsa' && crypto.verify('sha384', tbs.raw, { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 48 }, sig.val.subarray(1));
  } catch {
    ok = false;
  }
  if (!ok) fail(badSignature);
  return kids(tbs.val, badFormat);
}
/** The fields of a v3 certificate's tbs. */
function certFields(f, bad) {
  if (f.length !== 8 || f[0].tag !== 0xa0 || f[0].val.toString('hex') !== '020102' || f[1].tag !== 0x02 || !isPss(f[2]) || f[3].tag !== 0x30 || f[4].tag !== 0x30 || f[5].tag !== 0x30 || f[6].tag !== 0x30 || f[7].tag !== 0xa3) fail(bad);
  const [nb, na, ...more] = kids(f[4].val, bad);
  if (more.length) fail(bad);
  return { serial: f[1].val.toString('hex'), issuer: f[3].raw, notBefore: timeOf(nb, bad), notAfter: timeOf(na, bad), subject: f[5].raw, spki: f[6].raw, ext: extensionsOf(seq(f[7].val, bad), bad) };
}

const OID = { ski: '551d0e', aki: '551d23', crlNumber: '551d14' };
/** A CA certificate (pinned) → { subject, spki, serial, ski } */
function caOf(der, bad) {
  const c = certFields(kids(seq(der, bad)[0].val, bad), bad);
  const ski = c.ext.get(OID.ski) ? tlv(c.ext.get(OID.ski).value, 0, bad) : null;
  if (ski?.tag !== 0x04) fail(bad);
  return { ...c, ski: ski.val };
}
const derOf = (pem) => Buffer.from(pem.replace(/-----[A-Z ]+-----|\s+/g, ''), 'base64');
let pinned = null;
/** AMD's pinned chain: { ark, ask }. An altered pin throws (a build defect, never a verdict about a machine). */
export function amdTurinRoots() {
  if (!pinned) {
    const ark = derOf(AMD_ARK_TURIN_PEM);
    const ask = derOf(AMD_ASK_TURIN_PEM);
    if (sha256hex(ark) !== AMD_ARK_TURIN_SHA256 || sha256hex(ask) !== AMD_ASK_TURIN_SHA256) throw new Error('provider-verify: pinned AMD chain altered');
    pinned = rootsOf(ark, ask);
  }
  return pinned;
}
/** { ark, ask } from two DER certificates; the ARK must be self-signed and have signed the ASK. */
export function rootsOf(arkDer, askDer) {
  const ark = caOf(arkDer, 'snp_chain');
  const ask = caOf(askDer, 'snp_chain');
  signedBy(arkDer, ark.spki, 'snp_chain', 'snp_chain');
  signedBy(askDer, ark.spki, 'snp_chain', 'snp_chain');
  if (!ark.issuer.equals(ark.subject) || !ask.issuer.equals(ark.subject)) fail('snp_chain');
  return Object.freeze({ ark, ask });
}

/** AMD's CRL (DER), signed by the ARK, in force at `at`, complete, listing neither CA of the chain. */
function checkCrl(der, { ark, ask }, at) {
  const bad = 'snp_crl';
  const f = signedBy(der, ark.spki, bad, 'snp_crl_signature');
  let i = 0;
  if (f[i]?.tag !== 0x02 || f[i++].val.toString('hex') !== '01') fail(bad); // v2
  if (!f[i] || !isPss(f[i++])) fail(bad);
  if (!f[i]?.raw.equals(ark.subject)) fail(bad);
  i++;
  const thisUpdate = timeOf(f[i++], bad);
  const nextUpdate = timeOf(f[i++], bad);
  if (!(thisUpdate <= at + SKEW_MS && at < nextUpdate)) fail('snp_crl_expired');
  if (f[i]?.tag === 0x30) {
    for (const e of kids(f[i].val, bad)) {
      const [serial] = e.tag === 0x30 ? kids(e.val, bad) : [];
      if (serial?.tag !== 0x02) fail(bad);
      const s = serial.val.toString('hex');
      if (s === ask.serial || s === ark.serial) fail('snp_ca_revoked');
    }
    i++;
  }
  // Extensions: the ARK's key identifier and a CRL number, both required. Anything else critical, or a scoped or delta
  // list (issuing distribution point, delta indicator: critical by definition, refused even when not marked), is not
  // the complete list.
  if (f[i]?.tag !== 0xa0 || i !== f.length - 1) fail(bad);
  const ext = extensionsOf(seq(f[i].val, bad), bad);
  const aki = ext.get(OID.aki) ? seq(ext.get(OID.aki).value, bad) : [];
  if (aki[0]?.tag !== 0x80 || !aki[0].val.equals(ark.ski) || !ext.has(OID.crlNumber)) fail(bad);
  for (const [oid, x] of ext) if ((x.critical && oid !== OID.aki && oid !== OID.crlNumber) || oid === '551d1c' || oid === '551d1b') fail(bad);
}

// VCEK extensions (57230): 1.3.6.1.4.1.3704.1.x
const AMD = '2b060104019c7801';
const X = { structVersion: `${AMD}01`, product: `${AMD}02`, bl: `${AMD}0301`, tee: `${AMD}0302`, snp: `${AMD}0303`, spl4: `${AMD}0305`, spl5: `${AMD}0306`, spl6: `${AMD}0307`, ucode: `${AMD}0308`, fmc: `${AMD}0309`, hwid: `${AMD}04` };
const P384_SPKI = Buffer.from('3076301006072a8648ce3d020106052b81040022036200', 'hex');
/** The VCEK (DER) for this chip and TCB, under the signing CA → its public key (KeyObject). */
function checkVcek(der, { ask }, { chip, tcb, at }) {
  const bad = 'snp_vcek';
  const c = certFields(signedBy(der, ask.spki, bad, 'snp_vcek_signature'), bad);
  if (!c.issuer.equals(ask.subject) || !c.subject.toString('latin1').endsWith('SEV-VCEK')) fail(bad);
  if (!(c.notBefore <= at + SKEW_MS && at < c.notAfter)) fail('snp_vcek_expired');
  if (Object.keys(X).some((k) => !c.ext.has(X[k])) || [...c.ext].some(([oid, x]) => x.critical || (oid.startsWith(AMD) && !Object.values(X).includes(oid)))) fail(bad);
  const int = (k) => {
    const t = tlv(c.ext.get(X[k]).value, 0, bad);
    const v = t.val;
    if (t.tag !== 0x02 || t.end !== c.ext.get(X[k]).value.length || v.length < 1 || v.length > 2 || (v.length === 2 ? v[0] !== 0 || v[1] < 0x80 : v[0] > 0x7f)) fail(bad);
    return v.at(-1);
  };
  const product = tlv(c.ext.get(X.product).value, 0, bad);
  if (int('structVersion') !== 1 || product.tag !== 0x16 || !/^Turin(-[A-Z][0-9])?$/.test(product.val.toString('latin1'))) fail('snp_vcek_product');
  if (!c.ext.get(X.hwid).value.equals(chip)) fail('snp_vcek_chip');
  const want = { fmc: tcb.fmc_spl, bl: tcb.bl_spl, tee: tcb.tee_spl, snp: tcb.snp_spl, spl4: 0, spl5: 0, spl6: 0, ucode: tcb.ucode_spl };
  if (Object.entries(want).some(([k, v]) => int(k) !== v)) fail('snp_vcek_tcb');
  if (c.spki.length !== 120 || !c.spki.subarray(0, P384_SPKI.length).equals(P384_SPKI) || c.spki[P384_SPKI.length] !== 0x04) fail(bad);
  try {
    return crypto.createPublicKey({ key: c.spki, format: 'der', type: 'spki' });
  } catch {
    return fail(bad);
  }
}

const zero = (b, from, to) => b.subarray(from, to).every((v) => v === 0);
const bit = (v, n) => ((v >> BigInt(n)) & 1n) === 1n;
/**
 * The unauthenticated structure of a Turin report: what selects the VCEK, and every check that needs no key.
 * → { bytes, chip (8 bytes), parsed (parseSnpReport) }. Nothing here is proven until verifySnpReport.
 */
export function readTurinReport(input) {
  const r = Buffer.from(input);
  let p;
  try {
    p = parseSnpReport(r);
  } catch {
    fail('snp_report');
  }
  if (p.version !== 5) fail('snp_report_version');
  // Microcode patch levels are numbered per stepping, so a minimum means something only for a known one: EPYC 9005
  // C1 (1A/02/01). Another stepping needs a review of its minimum first.
  if (!(r[0x188] === 0x1a && r[0x189] === 0x02 && r[0x18a] === 0x01)) fail('snp_cpu_model');
  if (r.readUInt32LE(0x30) !== 0) fail('snp_vmpl');
  if (r.readUInt32LE(0x34) !== 1) fail('snp_signature_algo');
  if (r.readUInt32LE(0x48) > 1) fail('snp_signing_key'); // only AUTHOR_KEY_EN: chip key masked, or a VLEK, is refused
  const chip = r.subarray(0x1a0, 0x1a8);
  if (zero(chip, 0, 8) || !zero(r, 0x1a8, 0x1e0)) fail('snp_chip_id');
  // Reserved areas, and the reserved bytes 4-6 of each TCB_VERSION (current, reported, committed, launch)
  for (const [a, b] of [[0x4c, 0x50], [0x18b, 0x1a0], [0x1eb, 0x1ec], [0x1ef, 0x1f0], [0x208, 0x2a0], [0x2d0, 0x2e8], [0x318, 0x4a0], [0x3c, 0x3f], [0x184, 0x187], [0x1e4, 0x1e7], [0x1f4, 0x1f7]]) if (!zero(r, a, b)) fail('snp_reserved');
  if (bit(p.policy, 19)) fail('snp_debug');
  if (bit(p.policy, 18)) fail('snp_migration');
  const platform = r.readBigUInt64LE(0x40);
  if (p.policy >> 26n !== 0n || !bit(p.policy, 17)) fail('snp_guest_policy');
  // SMT only if the guest allows it; RAPL off and ciphertext hiding on when the guest asks for them
  if ((!bit(p.policy, 16) && bit(platform, 0)) || (bit(p.policy, 23) && !bit(platform, 3)) || (bit(p.policy, 24) && !bit(platform, 4))) fail('snp_platform');
  return { bytes: r, chip, parsed: p };
}

/** The chain, CRL and chip certificate for a report (not its signature) → { key, read }. Throws CheckFailed('cpu'). */
export function verifyAmdCollateral({ report, vcek, crl, at, roots = amdTurinRoots() }) {
  if (!Number.isFinite(at)) fail('snp_time');
  const read = readTurinReport(report);
  for (const ca of [roots.ark, roots.ask]) if (!(ca.notBefore <= at && at < ca.notAfter)) fail('snp_chain');
  checkCrl(Buffer.from(crl), roots, at);
  return { key: checkVcek(Buffer.from(vcek), roots, { chip: read.chip, tcb: read.parsed.reported_tcb, at }), read };
}

/**
 * verifySnpReport({ report, vcek, crl, at, roots? }) → { measurement, host_data, report_data (hex), chip_id,
 *   snp: { family, model, guest_svn, policy, reported_tcb, committed_tcb, launch_tcb } }   (snp: evalSnpTcb's facts)
 * report, vcek, crl: bytes (vcek and crl DER). at: ms. roots: tests only (default: AMD's pinned Turin chain).
 * Throws CheckFailed('cpu', 'snp_*').
 */
export function verifySnpReport({ report, vcek, crl, at, roots = amdTurinRoots() }) {
  const { key, read: { bytes: r, chip, parsed: p } } = verifyAmdCollateral({ report, vcek, crl, at, roots });
  // AMD stores R and S little-endian in 72-byte slots; P-384 uses 48 bytes of each (the rest is checked zero above).
  const sig = Buffer.concat([Buffer.from(r.subarray(0x2a0, 0x2d0)).reverse(), Buffer.from(r.subarray(0x2e8, 0x318)).reverse()]);
  let ok = false;
  try {
    ok = crypto.verify('sha384', r.subarray(0, 0x2a0), { key, dsaEncoding: 'ieee-p1363' }, sig);
  } catch {
    ok = false;
  }
  if (!ok) fail('snp_signature');
  const hex = (a, b) => r.subarray(a, b).toString('hex');
  return {
    report_data: hex(0x50, 0x90),
    measurement: hex(0x90, 0xc0),
    host_data: hex(0xc0, 0xe0),
    chip_id: chip.toString('hex'),
    snp: { family: p.family, model: p.model, guest_svn: p.guest_svn, policy: `0x${p.policy.toString(16)}`, reported_tcb: p.reported_tcb, committed_tcb: p.committed_tcb, launch_tcb: p.launch_tcb },
  };
}
