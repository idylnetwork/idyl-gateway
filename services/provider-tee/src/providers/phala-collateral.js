// Intel DCAP collateral for a TDX quote, fetched from Phala's PCCS over hybrid post-quantum TLS (I8). A port of
// @phala/dcap-qvl 0.7.5 getCollateral (src/collateral.js), which uses the global fetch (classical TLS) and is
// therefore not used as is. Intel's own PCS (api.trustedservices.intel.com) and its CRL host do not accept a
// hybrid-only handshake (tested 2026-12-15), so there is no fallback to them: the root CA CRL comes from the PCCS too,
// and any failure fails the check closed.
//
// Only certification-data type 5 (PCK certificate chain inside the quote, what dstack quotes carry) is supported;
// the encrypted-PPID types would need a PCK lookup and are refused.
import { pqGet, serviceUnreachable } from '../pq-transport.js';
import { CheckFailed } from '../errors.js';
import { loadQvl } from '../../../../packages/idyl-provider-verify/src/dcap-qvl.js';

export const PHALA_PCCS_URL = 'https://pccs.phala.network';

const header = (headers, name) => {
  const v = headers[name.toLowerCase()];
  if (typeof v !== 'string' || v.length === 0) throw new CheckFailed('cpu', 'collateral_header');
  return decodeURIComponent(v);
};

/**
 * fetchCollateral(quoteBytes, { get, pccsUrl, qvl }) → dcap-qvl collateral object (JSON-serialisable: arrays of
 * numbers for the binary parts, strings for chains and JSON). Throws CheckFailed('cpu', ...).
 */
export async function fetchCollateral(quoteBytes, { get = pqGet, pccsUrl = PHALA_PCCS_URL, qvl = loadQvl() } = {}) {
  let quote;
  try {
    quote = qvl.Quote.parse(Buffer.from(quoteBytes));
  } catch {
    throw new CheckFailed('cpu', 'quote_parse');
  }
  if (quote.innerCertType() !== qvl.constants.PCK_ID_PCK_CERT_CHAIN) throw new CheckFailed('cpu', 'quote_cert_type');
  const pckChain = Buffer.from(quote.rawCertChain()).toString('utf8');
  let fmspc;
  let ca;
  try {
    const certs = qvl.utils.extractCerts(Buffer.from(pckChain));
    fmspc = Buffer.from(qvl.utils.getFmspc(qvl.utils.getIntelExtension(certs[0]))).toString('hex').toUpperCase();
    ca = qvl.utils.getCertIssuer(certs[0]).includes(qvl.constants.PLATFORM_ISSUER) ? qvl.constants.PLATFORM_ISSUER_ID : qvl.constants.PROCESSOR_ISSUER_ID;
  } catch {
    throw new CheckFailed('cpu', 'pck_chain');
  }
  const tee = quote.header.isSgx() ? 'sgx' : 'tdx';
  const base = pccsUrl.replace(/\/$/, '');
  const fetchOne = async (path) => {
    try {
      return await get(`${base}/${path}`, { max: 4 * 1024 * 1024 });
    } catch (e) {
      // only "the service is not answering" (connect, timeouts, 5xx, 429) reads as unavailable; a refused hybrid TLS group,
      // a pin or an oversize document is a failure of its own (never answered from a cached result)
      throw new CheckFailed('cpu', serviceUnreachable(e) || /^http_(5\d\d|429)$/.test(String(e?.code ?? '')) ? 'collateral_unavailable' : 'collateral_fetch');
    }
  };
  const pckCrl = await fetchOne(`sgx/certification/v4/pckcrl?ca=${ca}&encoding=der`);
  const tcb = await fetchOne(`${tee}/certification/v4/tcb?fmspc=${fmspc}`);
  const qe = await fetchOne(`${tee}/certification/v4/qe/identity?update=standard`);
  const root = await fetchOne('sgx/certification/v4/rootcacrl');
  let tcbJson;
  let qeJson;
  let tcbChain;
  try {
    tcbJson = JSON.parse(tcb.bytes.toString('utf8'));
    qeJson = JSON.parse(qe.bytes.toString('utf8'));
    try {
      tcbChain = header(tcb.headers, 'SGX-TCB-Info-Issuer-Chain');
    } catch {
      tcbChain = header(tcb.headers, 'TCB-Info-Issuer-Chain');
    }
  } catch (e) {
    if (e instanceof CheckFailed) throw e;
    throw new CheckFailed('cpu', 'collateral_format');
  }
  const rootHex = root.bytes.toString('utf8').trim();
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(rootHex)) throw new CheckFailed('cpu', 'collateral_format'); // PCCS serves it hex-encoded
  return {
    pck_crl_issuer_chain: header(pckCrl.headers, 'SGX-PCK-CRL-Issuer-Chain'),
    root_ca_crl: Array.from(Buffer.from(rootHex, 'hex')),
    pck_crl: Array.from(pckCrl.bytes),
    tcb_info_issuer_chain: tcbChain,
    tcb_info: JSON.stringify(tcbJson.tcbInfo),
    tcb_info_signature: Array.from(Buffer.from(String(tcbJson.signature), 'hex')),
    qe_identity_issuer_chain: header(qe.headers, 'SGX-Enclave-Identity-Issuer-Chain'),
    qe_identity: JSON.stringify(qeJson.enclaveIdentity),
    qe_identity_signature: Array.from(Buffer.from(String(qeJson.signature), 'hex')),
    pck_certificate_chain: pckChain,
  };
}
