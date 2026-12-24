// Where Google sends the web chat's visitor back (docs: the web chat's google.js). Google puts its answer in the body
// of a POST (response_mode=form_post), so the ID token is never in an address, a history entry or a referrer. This
// route only passes it to the tab: a fixed page with the answer in attributes and one script from the image
// (google-return.js), which keeps it only if this tab asked for it (a random `state`). Nothing is checked, kept or
// logged here; the token signs nobody in without the secret that tab holds, and the gateway checks it in the sealed
// login.google.verify. So who posts here does not matter, and the sender's Origin is not relied on (it can be "null").
import { WEB_HEADERS, WEB_HOME, cspOf } from './web.js';

export const GOOGLE_RETURN_PATH = '/signin/google';
export const GOOGLE_RETURN_MAX_BYTES = 8 * 1024;
const SCRIPT = `${WEB_HOME}src/google-return.js`;
// Strict shapes, so nothing here needs escaping; anything else is left out and the page says the sign-in was lost.
const SHAPES = { state: /^[0-9a-f]{64}$/, id_token: /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, error: /^[a-z_]{1,64}$/ };
const MAX_TOKEN_CHARS = 4096; // as login.google.verify

/** Google's form body → { state, id_token } | { state, error } | {}. */
export function googleAnswerOf(body) {
  const form = new URLSearchParams(body.toString('utf8'));
  const one = (name) => { const all = form.getAll(name); return all.length === 1 && SHAPES[name].test(all[0]) ? all[0] : null; };
  const [state, token, error] = [one('state'), one('id_token'), one('error')];
  if (!state || Boolean(token) === Boolean(error) || (token && token.length > MAX_TOKEN_CHARS)) return {};
  return token ? { state, id_token: token } : { state, error };
}

export function googleReturnPage(answer) {
  const data = Object.entries(answer).map(([k, v]) => ` data-${k === 'id_token' ? 'token' : k}="${v}"`).join('');
  // Looks like the web chat's own first screen (its index.html), which follows at once: no bare page in between.
  const css = ['fonts', 'idyl', 'web-chat'].map((f) => `<link rel="stylesheet" href="${WEB_HOME}styles/${f}.css">`).join('');
  return `<!doctype html><html lang="en"${data}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark"><title>IDYL</title><link rel="icon" href="${WEB_HOME}mark.svg" type="image/svg+xml">${css}<script type="module" src="${SCRIPT}"></script></head><body><div class="wc wc-boot"><div class="wc-signin"><div class="wc-connect"><div><span class="wc-gw is-checking" role="status"><span class="dot warn"></span>Signing you in…</span></div><p class="wc-late"><a class="wc-link" href="${WEB_HOME}">Taking too long? Back to IDYL</a></p></div></div></div></body></html>`;
}

/** (req, res, readBody) for GOOGLE_RETURN_PATH. `readBody(req, limit)` → Buffer | null (server.js). */
export async function googleReturn(req, res, readBody) {
  if (req.method !== 'POST') {
    // Reloaded or opened by hand, or a crafted link made Google answer in the address (#id_token=…): a browser carries
    // that part along a redirect unless the new address has one of its own, hence the empty "#".
    res.writeHead(302, { location: `${WEB_HOME}#`, 'content-length': 0, ...WEB_HEADERS });
    return void res.end();
  }
  const form = /^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] ?? '');
  const body = form ? await readBody(req, GOOGLE_RETURN_MAX_BYTES) : null;
  if (form && !body) return; // too long or gone: the connection is closed already
  const page = Buffer.from(googleReturnPage(body ? googleAnswerOf(body) : {}));
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': page.length, ...WEB_HEADERS, 'cache-control': 'no-store', 'content-security-policy': cspOf() });
  res.end(page);
}
