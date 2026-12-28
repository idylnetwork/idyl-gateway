// The one maker of script addresses that the web chat's page allows (its policy: trusted-types idyl-files). Loaded before everything else
// of the page, and the policy lets nobody make a second one of that name. Whatever it is asked, it gives the address of our reader of
// files; it makes no HTML and no script.
const READER = new URL('./web-worker.js', import.meta.url).href;
let address = READER; // a browser without trusted types
try {
  address = globalThis.trustedTypes?.createPolicy('idyl-files', { createScriptURL: () => READER }).createScriptURL('') ?? READER;
} catch { /* a policy that allows none: starting the reader then fails, and a file says that it could not be read */ }
export const READER_ADDRESS = address;
