// Intel collateral for the gateway's own quote, bundled in GET /v1/attestation (idyl-protocol's `collateral` field, S3
// option (a)) so Desktop verifies the quote offline. Intel signs every part, so the gateway can serve it stale (within
// Intel's validity window, and the signed TCB policy sets a minimum TCB evaluation number) but never forge it.
// Zero dependencies: the PCK chain is read from the quote (dstack quotes carry it: certification data type 5),
// FMSPC and CA type from the PCK leaf, the rest from a PCCS. Output = @phala/dcap-qvl's collateral object (what
// idyl-verify's quote verifier takes), with pck_certificate_chain null: the quote's own chain is used, so one bundle
// serves every VM of the same platform type.
// Spike S2 checks this against a real quote in a Phala CVM.
import { X509Certificate } from 'node:crypto';

/** Phala's PCCS, fixed here, never from env (R-G5). Fetched with Node's default TLS (not forced hybrid): the data is
 * public and Intel-signed, so transport confidentiality is not needed; the client verifies every signature. */
export const PCCS_URL = 'https://pccs.phala.network';
const ROOT_CA_CRL_URL = 'https://certificates.trustedservices.intel.com/IntelSGXRootCA.der';
const FETCH_TIMEOUT_MS = 30_000; // one deadline for the whole fetch sequence
const REQUEST_WAIT_MS = 2_000; // an attestation request waits at most this long for a first bundle
const RETRY_AFTER_FAILURE_MS = 60_000;
const MAX_RESPONSE = 256 * 1024; // real CRLs and TCB info are a few kB; bounds the JSON this adds to every attestation
const REFRESH_MS = 60 * 60_000; // re-fetch hourly; Intel's TCB info is valid ~30 days, so a failed refresh keeps the last one
const FMSPC_OID = Buffer.from('060a2a864886f84d010d0104', 'hex'); // OID 1.2.840.113741.1.13.1.4, then OCTET STRING(6)

/**
 * The PEM PCK chain inside a TDX quote (v4 or v5). Throws on any other layout: the gateway then bundles nothing.
 * v4: header(48) ‖ TD report(584) ‖ u32 sigLen ‖ sig(64) ‖ attKey(64) ‖ u16 certType=6 ‖ u32 size ‖ QE report(384) ‖
 *     QE sig(64) ‖ u16 authLen ‖ auth ‖ u16 certType=5 ‖ u32 size ‖ PEM chain.  v5: header ‖ u16 bodyType ‖ u32 bodySize ‖ body.
 */
export function pckChainOfQuote(q) {
  const need = (o, n) => {
    if (o + n > q.length) throw new Error('quote: truncated');
  };
  need(0, 48);
  const version = q.readUInt16LE(0);
  let o = 48;
  if (version === 4) o += 584;
  else if (version === 5) {
    need(o, 6);
    o += 6 + q.readUInt32LE(o + 2);
  } else throw new Error('quote: unsupported version');
  need(o, 4 + 128 + 6);
  o += 4 + 128;
  if (q.readUInt16LE(o) !== 6) throw new Error('quote: certification data is not a QE report');
  o += 6 + 384 + 64;
  need(o, 2);
  o += 2 + q.readUInt16LE(o);
  need(o, 6);
  if (q.readUInt16LE(o) !== 5) throw new Error('quote: no PCK chain in the quote');
  const size = q.readUInt32LE(o + 2);
  need(o + 6, size);
  return q.subarray(o + 6, o + 6 + size).toString('utf8');
}

/** FMSPC (hex, upper case as PCCS expects) and CA type ('platform' | 'processor') of the PCK leaf certificate. */
export function fmspcAndCa(pemChain) {
  const m = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(pemChain);
  if (!m) throw new Error('pck chain: no certificate');
  const leaf = new X509Certificate(m[0]);
  const der = leaf.raw;
  const i = der.indexOf(FMSPC_OID);
  if (i < 0 || der[i + FMSPC_OID.length] !== 0x04 || der[i + FMSPC_OID.length + 1] !== 6) throw new Error('pck: no FMSPC');
  const fmspc = der.subarray(i + FMSPC_OID.length + 2, i + FMSPC_OID.length + 8).toString('hex').toUpperCase();
  const ca = leaf.issuer.includes('Intel SGX PCK Platform CA') ? 'platform' : 'processor';
  return { fmspc, ca };
}

async function readCapped(res) {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > MAX_RESPONSE) throw new Error('pccs: response too large');
  if (!res.body?.getReader) {
    const b = Buffer.from(await res.arrayBuffer());
    if (b.length > MAX_RESPONSE) throw new Error('pccs: response too large');
    return b;
  }
  const reader = res.body.getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > MAX_RESPONSE) {
      reader.cancel().catch(() => {});
      throw new Error('pccs: response too large');
    }
    parts.push(value);
  }
  return Buffer.concat(parts);
}

async function get(url, fetchImpl, signal) {
  const res = await fetchImpl(url, { signal });
  const buf = await readCapped(res);
  if (res.status !== 200) throw new Error(`pccs: ${new URL(url).pathname} ${res.status}`);
  return { buf, header: (n) => { const v = res.headers.get(n); if (!v) throw new Error(`pccs: no ${n}`); return decodeURIComponent(v); } };
}

/** dcap-qvl's collateral object for one FMSPC (same fields and encodings as its getCollateralForFmspc). */
export async function fetchCollateral({ fmspc, ca, pccsUrl = PCCS_URL, fetchImpl = fetch, signal = AbortSignal.timeout(FETCH_TIMEOUT_MS) }) {
  if (!/^[0-9A-F]{12}$/.test(fmspc) || !['platform', 'processor'].includes(ca)) throw new Error('collateral: bad fmspc or ca');
  const base = `${pccsUrl}`;
  const pck = await get(`${base}/sgx/certification/v4/pckcrl?ca=${ca}&encoding=der`, fetchImpl, signal);
  const tcb = await get(`${base}/tdx/certification/v4/tcb?fmspc=${fmspc}`, fetchImpl, signal);
  const qe = await get(`${base}/tdx/certification/v4/qe/identity?update=standard`, fetchImpl, signal);
  let rootCrl;
  try {
    rootCrl = Buffer.from((await get(`${base}/sgx/certification/v4/rootcacrl`, fetchImpl, signal)).buf.toString('utf8').trim(), 'hex'); // PCCS: hex text
  } catch {
    rootCrl = null;
  }
  if (!rootCrl?.length) rootCrl = (await get(ROOT_CA_CRL_URL, fetchImpl, signal)).buf;
  let tcbChain;
  try {
    tcbChain = tcb.header('SGX-TCB-Info-Issuer-Chain');
  } catch {
    tcbChain = tcb.header('TCB-Info-Issuer-Chain');
  }
  const tcbJson = JSON.parse(tcb.buf.toString('utf8'));
  const qeJson = JSON.parse(qe.buf.toString('utf8'));
  if (!tcbJson?.tcbInfo || typeof tcbJson.signature !== 'string' || !qeJson?.enclaveIdentity || typeof qeJson.signature !== 'string') throw new Error('pccs: malformed');
  return {
    pck_crl_issuer_chain: pck.header('SGX-PCK-CRL-Issuer-Chain'),
    root_ca_crl: [...rootCrl],
    pck_crl: [...pck.buf],
    tcb_info_issuer_chain: tcbChain,
    tcb_info: JSON.stringify(tcbJson.tcbInfo),
    tcb_info_signature: [...Buffer.from(tcbJson.signature, 'hex')],
    qe_identity_issuer_chain: qe.header('SGX-Enclave-Identity-Issuer-Chain'),
    qe_identity: JSON.stringify(qeJson.enclaveIdentity),
    qe_identity_signature: [...Buffer.from(qeJson.signature, 'hex')],
    pck_certificate_chain: null,
  };
}

/**
 * collateralCache({ fetchImpl, now }) → async (quoteHex) => collateral | null. One cached bundle per FMSPC/CA,
 * refreshed hourly in the background; a failed refresh keeps the previous bundle (the client checks its validity
 * window) and is not retried for a minute. Without a bundle a request waits at most REQUEST_WAIT_MS, then gets null
 * and the client uses its own source (idyl-verify: dcapQuoteVerifier fallbackCollateralSource) or refuses. Never throws: a
 * collateral problem must not take /v1/attestation down or slow it (review).
 */
export function collateralCache({ fetchImpl = fetch, now = Date.now, pccsUrl = PCCS_URL, waitMs = REQUEST_WAIT_MS } = {}) {
  const cache = new Map(); // `${fmspc}/${ca}` → { at, value, pending, failedAt }
  let lastChain = null;
  let lastId = null;
  return async function collateralFor(quoteHex) {
    let key;
    let id;
    try {
      const chain = pckChainOfQuote(Buffer.from(quoteHex, 'hex'));
      if (chain !== lastChain) {
        lastId = fmspcAndCa(chain); // X.509 parse once per PCK chain, not per request
        lastChain = chain;
      }
      id = lastId;
      key = `${id.fmspc}/${id.ca}`;
    } catch {
      return null;
    }
    let e = cache.get(key);
    if (!e) {
      if (cache.size >= 16) return null; // a gateway has one platform type; bound the map anyway
      e = { at: 0, value: null, pending: null, failedAt: -Infinity };
      cache.set(key, e);
    }
    const t = now();
    const fresh = e.value && t - e.at < REFRESH_MS;
    if (!fresh && !e.pending && t - e.failedAt >= RETRY_AFTER_FAILURE_MS) {
      e.pending = fetchCollateral({ ...id, pccsUrl, fetchImpl, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
        .then((v) => {
          e.value = v;
          e.at = now();
        })
        .catch(() => {
          e.failedAt = now();
        })
        .finally(() => {
          e.pending = null;
        });
    }
    if (!e.value && e.pending) {
      let timer;
      await Promise.race([e.pending, new Promise((r) => (timer = setTimeout(r, waitMs)))]);
      clearTimeout(timer);
    }
    return e.value;
  };
}
