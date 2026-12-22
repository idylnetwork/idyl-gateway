// The Node modules idyl-verify imports for its Node-only parts (file store, TLS transport): absent in the browser.
// The page's import map points node:fs/promises, node:path, node:tls and node:http here. The web chat never calls
// them (it passes its own store and fetch transport); any use throws.
const no = (name) => () => { throw new Error(`${name} is not available in the browser`); };
const handler = { get: (_t, k) => (k === 'then' ? undefined : no(String(k))) };
export default new Proxy({}, handler);
