// Client-side re-check of provider evidence (R-K2) moved to packages/idyl-provider-verify (pure, no network,
// Electron-safe). Re-exported here so existing importers (`@idyl/provider-tee/recheck`, idyl-verify's tests) keep
// working. NVIDIA's JWKS is now a required input (no fetch fallback): absent → { ok: false, reason: 'jwks_missing' }.
export { createProviderVerifiers } from '../../../packages/idyl-provider-verify/src/recheck.js';
