// @phala/dcap-qvl (pinned 0.7.5, pure JavaScript Intel DCAP quote verification) from this package's node_modules,
// loaded once. Only its offline parts are used (Quote.parse, verify with caller-supplied collateral); its
// getCollateral (global fetch, classical TLS) is never called here.
import { createRequire } from 'node:module';

let qvlCache = null;
export function loadQvl() {
  qvlCache ??= createRequire(import.meta.url)('@phala/dcap-qvl');
  return qvlCache;
}
