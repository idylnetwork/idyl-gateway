// G0 quote verifier wiring (spike S3): adapts src/quote/dcap.js (createDcapQuoteVerifier, real Intel TDX DCAP
// verification via @phala/dcap-qvl) to the quoteVerifier(quoteHex, { collateral }) shape createClient takes.
// Collateral: the gateway-bundled collateral from the attestation response when present, else the caller's
// fallbackCollateralSource (e.g. pccsCollateralSource from dcap.js). Neither → refused (g0_quote): fail closed.
// @phala/dcap-qvl is loaded only when a quote is verified (npm ci in src/quote).
import { createDcapQuoteVerifier, QuoteError } from './quote/dcap.js';

// qvl: the DCAP library module to use (default: loaded from src/quote/node_modules); the web chat passes its browser
// build of the same version.
export function dcapQuoteVerifier({ now = Date.now, fallbackCollateralSource, qvl } = {}) {
  // at (ms): judge the quote and collateral at that time (a stored boot re-proved later, L3); default: now.
  return async (quoteHex, { collateral = null, at = null } = {}) => {
    const collateralSource = collateral ? async () => collateral : fallbackCollateralSource;
    if (typeof collateralSource !== 'function') throw new QuoteError('dcap: no collateral (none bundled, no fallback source)');
    return createDcapQuoteVerifier({ collateralSource, now: Number.isSafeInteger(at) ? at : now, qvl }).verify(quoteHex);
  };
}
