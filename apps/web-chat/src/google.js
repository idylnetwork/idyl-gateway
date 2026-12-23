// Sign-in with Google, by a plain visit to Google's own page and back: no Google script ever runs here, no popup, no
// third-party cookie. Google is asked for "openid" only, so it hears that this person signs in to IDYL and the answer
// names no email or name. The gateway makes the nonce for a secret `k` that stays in this tab (login.google.challenge);
// Google puts it in the ID token and posts the token to the gateway's /signin/google, never into an address; that page
// hands it to this tab if `state` is the one kept here (google-return.js). The gateway then checks the token, the nonce
// and `k` in one sealed request (login.google.verify). Each attempt is taken out of the tab before it is used.
const KEY = 'idyl.web.google';
const CLIENT_ID = /^[0-9]{6,20}-[a-z0-9]{8,64}\.apps\.googleusercontent\.com$/;
const RETURN_PATH = '/signin/google';
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const random = () => globalThis.crypto.getRandomValues(new Uint8Array(32));
const problem = (why) => Object.assign(new Error(why), { google: why });

const read = () => { try { return JSON.parse(globalThis.sessionStorage.getItem(KEY)); } catch { return null; } };
const write = (v) => globalThis.sessionStorage.setItem(KEY, JSON.stringify(v));
const drop = () => { try { globalThis.sessionStorage.removeItem(KEY); } catch { /* nothing kept */ } };

/** Google knows one address of this page (config.js GOOGLE.home); on any other it would refuse the way back. */
export const googleOffered = (config, methods, clientId, origin = globalThis.location.origin) => Boolean(config.GOOGLE) && methods.includes('google') && CLIENT_ID.test(clientId ?? '') && origin === config.GOOGLE.home;

/** Leaves for Google. `terms`: the Terms version whose sentence stood above the button. Throws with .google or .code. */
export async function goToGoogle({ gateway, config, clientId, terms, go = (url) => globalThis.location.assign(url) }) {
  const k = random();
  const binding = hex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', k)));
  const { nonce, expires_at: until } = await gateway.op('login.google.challenge', { binding });
  const state = hex(random());
  try { write({ k: hex(k), state, terms, until }); } catch { throw problem('storage'); }
  go(`${config.GOOGLE.authorize}?${new URLSearchParams({ client_id: clientId, response_type: 'id_token', response_mode: 'form_post', scope: 'openid', redirect_uri: `${config.GOOGLE.home}${RETURN_PATH}`, nonce, state, prompt: 'select_account' })}`);
}

/** On the page Google posts to: keep its answer if this tab asked for it. `answer`: { state, token | error }. */
export function keepAnswer({ state, token, error }) {
  const asked = read();
  try {
    if (!asked?.state) write({ lost: true });
    else if (state === asked.state) write({ ...asked, token, error });
  } catch { /* the chat page says that it was not finished */ }
}

/** What came of the visit, once: null (there was none) | { token, k, terms } | { why }, a key of text.js GOOGLE_TEXT. */
export function takeAnswer(now = Date.now()) {
  const a = read();
  drop();
  if (!a) return null;
  if (a.lost) return { why: 'lost' };
  if (a.error) return { why: a.error === 'access_denied' ? 'cancelled' : 'refused' };
  if (!a.token) return { why: 'unfinished' };
  if (!(a.until > now)) return { why: 'late' };
  return { token: a.token, k: a.k, terms: a.terms };
}
