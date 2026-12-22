// Intel DCAP collateral for NEAR's TDX quotes, fetched over hybrid post-quantum TLS only (I8). Intel's PCS
// (api.trustedservices.intel.com) refuses a hybrid-only handshake (checked 2026-12-15); Phala's PCCS (pccs.phala.network)
// accepts it, so collateral comes from there. dcap-qvl's own getCollateral() uses the global fetch (classical TLS), so
// this is a small re-implementation of its PCCS path (dcap-qvl 0.7.5 src/collateral.js) over pqFetch:
//   PCK CRL, TCB info, QE identity, root CA CRL (from the PCCS; no fallback to Intel's CRL host, which is classical).
// Only quotes carrying their PCK certificate chain (cert type 5, what dstack produces) are supported; any other
// certification data → failure (fail closed).
//
// The collateral is Intel-signed: whoever holds it can verify it, so the gateway stores the collateral it used in the
// provider evidence (keyed by tee:fmspc:ca), and the client's re-check (R-K2) verifies the same quote with the same
// collateral at the gateway's checked_at time without any network (dcap-qvl refuses collateral issued after `now`,
// so collateral fetched later could not judge an older check). The offline part (collateralKeyOf, serializeCollateral,
// deserializeCollateral) is packages/idyl-provider-verify/src/near-collateral.js.
//
// AMD SEV-SNP machines: the chip's certificate (VCEK) and AMD's CRL, both AMD-signed. AMD's own KDS
// (kdsintf.amd.com) refuses a hybrid-only handshake (checked 2026-12-20); the same PCCS mirrors it under /vcek/v1. They
// are kept in the evidence the same way and verified in packages/idyl-provider-verify/src/near-snp.js.
import { pqFetch, serviceUnreachable } from '../pq-transport.js';
import { CheckFailed } from '../errors.js';

export const PCCS_URL = 'https://pccs.phala.network';
const CACHE_TTL_MS = 60 * 60_000;
const FETCH_TIMEOUT_MS = 30_000;

const fail = (reason) => {
  throw new CheckFailed('cpu', reason);
};

/**
 * createPccsCollateral({ fetch, base, now }) → { forKey(keyInfo) → serialized collateral }
 *   keyInfo: collateralKeyOf (Intel) or snpCollateralKeyOf (AMD, tee 'snp' → { vcek, crl }, DER as hex)
 * Fetches over hybrid TLS and caches per key for an hour (collateral changes rarely; dcap-qvl checks its validity).
 */
export function createPccsCollateral({ fetch = pqFetch, base = PCCS_URL, now = Date.now } = {}) {
  const cache = new Map(); // key → { at, value }
  async function get(url, header) {
    let r;
    try {
      r = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    } catch (e) {
      fail(serviceUnreachable(e) ? 'collateral_unreachable' : 'collateral_fetch');
    }
    if (!r.ok) {
      await r.arrayBuffer().catch(() => {});
      fail(`collateral_http_${r.status}`);
    }
    const bytes = Buffer.from(await r.arrayBuffer());
    let chain = null;
    if (header) {
      for (const h of [].concat(header)) {
        const v = r.headers.get(h);
        if (v) {
          chain = decodeURIComponent(v);
          break;
        }
      }
      if (!chain) fail('collateral_header');
    }
    return { bytes, chain };
  }
  const cached = (key) => {
    const hit = cache.get(key);
    return hit && now() - hit.at < CACHE_TTL_MS ? hit.value : null;
  };
  const passes = (check, value) => {
    try {
      check(value, now());
      return true;
    } catch {
      return false;
    }
  };
  async function amd({ key, vcekPath, crlPath, check }) {
    const fetchCrl = async () => (await get(`${base}${crlPath}`)).bytes.toString('hex');
    const kept = cached(crlPath);
    const vcek = (await get(`${base}${vcekPath}`)).bytes.toString('hex');
    let value = { vcek, crl: kept ?? (await fetchCrl()) };
    // verified before it is kept: a mirror's bad answer fails this check only, not an hour of them
    if (!kept) check(value, now());
    else if (!passes(check, value)) {
      value = { vcek, crl: await fetchCrl() }; // a kept CRL can end inside its hour: once more with a fresh one
      check(value, now());
    }
    if (value.crl !== kept) cache.set(crlPath, { at: now(), value: value.crl });
    for (const [k, v] of cache) if (now() - v.at >= CACHE_TTL_MS) cache.delete(k); // one entry per chip: keep it small
    cache.set(key, { at: now(), value });
    return value;
  }
  return {
    async forKey(k) {
      const { key, fmspc, ca, tee } = k;
      const hit = cached(key);
      if (hit && (tee !== 'snp' || passes(k.check, hit))) return hit;
      if (tee === 'snp') return amd(k);
      const mk = (t, path) => `${base}/${t}/certification/v4/${path}`;
      const pckCrl = await get(mk('sgx', `pckcrl?ca=${ca}&encoding=der`), 'SGX-PCK-CRL-Issuer-Chain');
      const tcb = await get(mk(tee, `tcb?fmspc=${fmspc}`), ['SGX-TCB-Info-Issuer-Chain', 'TCB-Info-Issuer-Chain']);
      const qe = await get(mk(tee, 'qe/identity?update=standard'), 'SGX-Enclave-Identity-Issuer-Chain');
      const root = await get(mk('sgx', 'rootcacrl'));
      let tcbJson;
      let qeJson;
      try {
        tcbJson = JSON.parse(tcb.bytes.toString('utf8'));
        qeJson = JSON.parse(qe.bytes.toString('utf8'));
      } catch {
        fail('collateral_json');
      }
      const rootHex = root.bytes.toString('utf8').trim(); // the PCCS answers the root CA CRL hex-encoded
      if (!/^[0-9a-fA-F]+$/.test(rootHex) || rootHex.length % 2) fail('collateral_root_crl');
      const value = {
        pck_crl_issuer_chain: pckCrl.chain,
        root_ca_crl: rootHex.toLowerCase(),
        pck_crl: pckCrl.bytes.toString('hex'),
        tcb_info_issuer_chain: tcb.chain,
        tcb_info: JSON.stringify(tcbJson.tcbInfo),
        tcb_info_signature: String(tcbJson.signature ?? '').toLowerCase(),
        qe_identity_issuer_chain: qe.chain,
        qe_identity: JSON.stringify(qeJson.enclaveIdentity),
        qe_identity_signature: String(qeJson.signature ?? '').toLowerCase(),
      };
      cache.set(key, { at: now(), value });
      return value;
    },
  };
}
