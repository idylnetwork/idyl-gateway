// node:module for the browser: dcap.js loads the DCAP library with createRequire only when none is passed in. The web
// chat always passes the vendored one, so this throws if ever reached.
export function createRequire() {
  return () => { throw new Error('require is not available in the browser'); };
}
export default { createRequire };
