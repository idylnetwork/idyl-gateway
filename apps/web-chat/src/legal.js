// How a customer accepts IDYL's terms: a sentence at sign-in, and one tick before the first deposit address. All of it
// is off while config.js has TERMS_VERSION null. This browser only remembers not to ask again (account → version); that
// is no record of the acceptance, which only IDYL's side could keep.
import * as config from '../config.js';
import { h } from './dom.js';

const KEY = 'idyl.web.terms';
const SITE = 'https://idylnetwork.com';
const VERSION = config.TERMS_VERSION ?? null;
const page = (path, text) => h('a', { href: `${SITE}/${path}`, target: '_blank', rel: 'noopener noreferrer', text });

const read = () => { try { return JSON.parse(globalThis.localStorage.getItem(KEY)) ?? {}; } catch { return {}; } };
let here = {}; // for a browser that keeps nothing: this page load only
const agreed = (account) => ({ ...read(), ...here })[account] === VERSION;
function remember(account) {
  here = { ...here, [account]: VERSION };
  try { globalThis.localStorage.setItem(KEY, JSON.stringify({ ...read(), [account]: VERSION })); } catch { /* this load only */ }
}

/** Above the sign-in buttons; null while off. */
export const signInTerms = () => (VERSION ? h('p', { class: 'wc-terms' }, 'By signing in you agree to the ', page('terms', 'Terms of Service'), ' and the ', page('acceptable-use', 'Acceptable Use Policy'), '. The ', page('privacy', 'Privacy Policy'), ' explains what we keep.') : null);

/** At the end of Billing; null while off. */
export const withdrawLink = () => (VERSION ? h('p', { class: 'muted' }, page('refunds', 'Withdraw from contract here')) : null);

/** What stands in place of a deposit address until the account has agreed; null when there is nothing (more) to ask. */
export function topupTerms(account, onAgreed) {
  if (!VERSION || agreed(account)) return null;
  const go = h('button', { type: 'submit', class: 'btn-gold', id: 'tu-agree', disabled: true, text: 'Show my address' });
  const tick = h('input', { type: 'checkbox', id: 'tu-terms', autocomplete: 'off', onchange: () => { go.disabled = !tick.checked; } });
  return h('form', { class: 'tu-agree', onsubmit: (e) => { e.preventDefault(); if (!tick.checked) return; remember(account); onAgreed(); } },
    h('div', { class: 'tu-tick' }, tick, h('p', {}, h('label', { for: 'tu-terms' }, 'I agree to the ', page('terms', 'Terms of Service'), ' and the ', page('refunds', 'Refund Rules'), '. Start the service at once: if I withdraw within 14 days, I pay for what I have used by then.'))),
    go, h('p', { class: 'muted', text: 'A payment on a blockchain can’t be reversed.' }));
}
