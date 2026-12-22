// Intel DCAP collateral for NEAR's TDX quotes, the offline part: which collateral a quote needs (tee:fmspc:ca) and
// its JSON-safe form inside the provider evidence. The collateral is Intel-signed: whoever holds it can verify it, so
// the gateway stores the collateral it used in the provider evidence (keyed by tee:fmspc:ca), and the client's
// re-check (R-K2) verifies the same quote with the same collateral at the gateway's checked_at time without any
// network (dcap-qvl refuses collateral issued after `now`, so collateral fetched later could not judge an older
// check). Fetching it (Phala's PCCS over hybrid TLS) is the gateway's job: services/provider-tee near-collateral.js.
// Only quotes carrying their PCK certificate chain (cert type 5, what dstack produces) are supported; any other
// certification data → failure (fail closed).
import { CheckFailed } from './errors.js';
import { loadQvl } from './dcap-qvl.js';

const fail = (reason) => {
  throw new CheckFailed('cpu', reason);
};
/** Where a quote's collateral lives: { key: 'tdx:<FMSPC>:<ca>', fmspc, ca, tee }. Throws CheckFailed('cpu'). */
export function collateralKeyOf(quoteBytes, qvl = loadQvl()) {
  let quote;
  let certs;
  try {
    quote = qvl.Quote.parse(quoteBytes);
    if (quote.innerCertType() !== qvl.constants.PCK_ID_PCK_CERT_CHAIN) fail('quote_cert_type');
    certs = qvl.utils.extractCerts(Buffer.from(quote.rawCertChain()));
  } catch (e) {
    if (e instanceof CheckFailed) throw e;
    fail('quote_parse');
  }
  if (!certs?.length) fail('quote_no_pck_chain');
  let fmspc;
  let issuer;
  try {
    fmspc = Buffer.from(qvl.utils.getFmspc(qvl.utils.getIntelExtension(certs[0]))).toString('hex').toUpperCase();
    issuer = qvl.utils.getCertIssuer(certs[0]);
  } catch {
    fail('quote_pck_cert');
  }
  const ca = String(issuer).includes(qvl.constants.PLATFORM_ISSUER) ? qvl.constants.PLATFORM_ISSUER_ID : qvl.constants.PROCESSOR_ISSUER_ID;
  const tee = quote.header.isSgx() ? 'sgx' : 'tdx';
  return { key: `${tee}:${fmspc}:${ca}`, fmspc, ca, tee };
}

/** Collateral object (dcap-qvl shape) → JSON-safe form for the evidence (byte arrays as hex). */
export function serializeCollateral(c) {
  const hexOf = (a) => Buffer.from(a).toString('hex');
  return {
    pck_crl_issuer_chain: c.pck_crl_issuer_chain,
    root_ca_crl: hexOf(c.root_ca_crl),
    pck_crl: hexOf(c.pck_crl),
    tcb_info_issuer_chain: c.tcb_info_issuer_chain,
    tcb_info: c.tcb_info,
    tcb_info_signature: hexOf(c.tcb_info_signature),
    qe_identity_issuer_chain: c.qe_identity_issuer_chain,
    qe_identity: c.qe_identity,
    qe_identity_signature: hexOf(c.qe_identity_signature),
  };
}

/** Inverse of serializeCollateral (pck_certificate_chain null: dcap-qvl then takes the chain from the quote). */
export function deserializeCollateral(s) {
  const arr = (h) => {
    if (typeof h !== 'string' || h.length % 2 || !/^[0-9a-f]*$/.test(h)) fail('collateral_format');
    return Array.from(Buffer.from(h, 'hex'));
  };
  if (!s || typeof s !== 'object') fail('collateral_missing');
  for (const k of ['pck_crl_issuer_chain', 'tcb_info_issuer_chain', 'tcb_info', 'qe_identity_issuer_chain', 'qe_identity']) {
    if (typeof s[k] !== 'string') fail('collateral_format');
  }
  return {
    pck_crl_issuer_chain: s.pck_crl_issuer_chain,
    root_ca_crl: arr(s.root_ca_crl),
    pck_crl: arr(s.pck_crl),
    tcb_info_issuer_chain: s.tcb_info_issuer_chain,
    tcb_info: s.tcb_info,
    tcb_info_signature: arr(s.tcb_info_signature),
    qe_identity_issuer_chain: s.qe_identity_issuer_chain,
    qe_identity: s.qe_identity,
    qe_identity_signature: arr(s.qe_identity_signature),
    pck_certificate_chain: null,
  };
}

