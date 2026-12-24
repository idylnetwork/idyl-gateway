// Where this browser keeps a sign-in: { session, expires_at, account_id }, the gateway's token as it gave it.
//
// "Keep me signed in on this browser" (on unless turned off): localStorage, so it is there after the tab or the browser
// was closed and in every tab, until the gateway ends it. Off: sessionStorage, this tab only, gone with it. Never a cookie:
// the token travels only inside the encrypted request.
// What that means: a script of another site can read neither, and this page runs only scripts of its own address (its
// CSP). A script that did run on this address could use the sign-in in both cases while the page is open; kept, it finds
// it later too. IndexedDB with a key that cannot be exported would not change that: such a script can use the key as the
// page does, and the gateway takes the token itself. Somebody who uses the same browser profile is signed in while it is
// kept: hence the choice, and "Sign out" ends the sign-in on the gateway and in every tab.
const KEY = 'idyl.web.session';
const PREF = 'idyl.web.keep-signin';
const TELL = 'idyl.web.sign-in';

/** What the gateway's tokens and account IDs look like: printable, neither empty nor endless. */
const TOKEN = { test: (v) => typeof v === 'string' && /^[\x21-\x7e]{1,512}$/.test(v) };

const browser = () => globalThis.localStorage;
const tab = () => globalThis.sessionStorage;

function read(store) {
  try {
    const s = JSON.parse(store().getItem(KEY) || 'null');
    if (!s) return null;
    if (TOKEN.test(s.session) && TOKEN.test(s.account_id) && Number.isSafeInteger(s.expires_at) && s.expires_at > Date.now()) return s;
    store().removeItem(KEY); // over, or not a sign-in: nothing of it stays
  } catch { /* no storage, or not ours */ }
  return null;
}
function write(store, s) {
  try { store().setItem(KEY, JSON.stringify(s)); return true; } catch { return false; }
}
function remove(store) {
  try { store().removeItem(KEY); } catch { /* nothing kept */ }
}

export function keepSignIn() {
  try { return browser().getItem(PREF) !== 'off'; } catch { return false; }
}
export function setKeepSignIn(on) {
  try { if (on) browser().removeItem(PREF); else browser().setItem(PREF, 'off'); } catch { /* then it is this tab only */ }
}

/** Keeps a new sign-in; → the page's own record of it, `tab: true` when it is this tab's alone. */
export function saveSession({ session, expires_at, account_id }) {
  const s = { session, expires_at, account_id };
  remove(tab);
  if (keepSignIn() && write(browser, s)) return s;
  return bindToTab(s);
}

/** Makes a sign-in this tab's own (another account is kept for the browser now, or it is not to be kept). */
export function bindToTab(s) {
  s.tab = true;
  write(tab, s);
  return s;
}

/** The sign-in to go on with, or null. This tab's own comes before the browser's. */
export function loadSession() {
  const own = read(tab);
  if (!own) return read(browser);
  // without `tab`: from a version of this page that had no choice; nobody asked for it to be kept longer than the tab
  return own.tab ? own : bindToTab(own);
}

/** Can this browser keep anything at all? (All site data may be blocked.) */
export function canKeep() {
  try { browser().getItem(PREF); return true; } catch { return false; }
}

/** Is this kept sign-in still the browser's? 'other': another one took its place. */
export function stillKept(s) {
  const kept = read(browser);
  return kept ? (kept.session === s.session ? 'yes' : 'other') : 'no';
}

/** Forgets a sign-in here; one that another account has kept since stays. */
export function dropSession(s) {
  remove(tab);
  if (s && read(browser)?.session === s.session) remove(browser);
}

/**
 * The other tabs. onChange(): the kept sign-in changed; onEnded({ account_id, expires_at }): that sign-in ended, or with
 * expires_at null every one of that account. → ended(s, everywhere), which tells them.
 */
export function followTabs({ onChange, onEnded }) {
  globalThis.addEventListener('storage', (ev) => { if (ev.key === KEY || ev.key === null) onChange(); });
  let line = null;
  try {
    line = new BroadcastChannel(TELL);
    line.addEventListener('message', ({ data }) => { if (typeof data?.account_id === 'string') onEnded(data); });
  } catch { /* the storage event says it for kept ones */ }
  return (s, everywhere = false) => line?.postMessage({ account_id: s.account_id, expires_at: everywhere ? null : s.expires_at });
}
