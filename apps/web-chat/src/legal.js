// How a customer accepts IDYL's terms: a sentence at sign-in, and one tick before the first deposit address. The gateway
// says which version is in force (login.methods, account) and keeps the acceptances with the account (terms.accept);
// none in force = none of this is shown. What is asked follows from the gateway's record alone: one it lost (a restore
// from an older copy) is made again.
import { h } from './dom.js';

const SAID = 'idyl.web.terms-signin'; // account → the version whose sentence was in view when it signed in here
const SITE = 'https://idylnetwork.com';
const page = (path, text) => h('a', { href: `${SITE}/${path}`, target: '_blank', rel: 'noopener noreferrer', text });

let here = {}; // for a browser that keeps nothing: this page load only
const said = () => { try { return { ...JSON.parse(globalThis.localStorage.getItem(SAID)), ...here }; } catch { return here; } };

/** Someone just signed in with the sentence for this version above the buttons (null: there was none). */
export function signedInUnderTerms(account, version) {
  if (!version) return;
  here = { ...here, [account]: version };
  try { globalThis.localStorage.setItem(SAID, JSON.stringify(said())); } catch { /* this load only */ }
}
/** `terms`: the account's, as the gateway has them now. Tells it of a sign-in under them that it has no record of; without an answer again at the next start. */
export async function recordSignIn(account, terms, acceptTerms) {
  if (terms && !terms.sign_in && said()[account] === terms.version) await acceptTerms(terms.version, 'sign_in');
}

/** Above the sign-in buttons; null while no Terms are in force. */
export const signInTerms = (version) => (version ? h('p', { class: 'wc-terms' }, 'By signing in you agree to the ', page('terms', 'Terms of Service'), ' and the ', page('acceptable-use', 'Acceptable Use Policy'), '. The ', page('privacy', 'Privacy Policy'), ' explains what we keep.') : null);

/**
 * What stands in place of a deposit address until the account has agreed and the gateway has it on record; null when
 * there is nothing (more) to ask. `terms`: the account's, as the gateway has them. `ended(r)`: true when the answer says that the sign-in is over (then the page leaves).
 * `onNewer()`: other Terms are in force by now; true when the page went on with those. `changed`: say so above the tick.
 */
export function topupTerms(terms, { acceptTerms, ended, onAgreed, onNewer, changed = false }) {
  if (!terms || terms.top_up) return null;
  const problem = h('p', { class: 'wc-err', role: 'alert', hidden: true });
  const go = h('button', { type: 'submit', class: 'btn-gold', id: 'tu-agree', disabled: true, text: 'Show my address' });
  const tick = h('input', { type: 'checkbox', id: 'tu-terms', autocomplete: 'off', onchange: () => { go.disabled = !tick.checked; } });
  return h('form', { class: 'tu-agree', onsubmit: async (e) => {
    e.preventDefault();
    if (!tick.checked || go.disabled) return;
    go.disabled = tick.disabled = true;
    problem.hidden = true;
    const r = await acceptTerms(terms.version, 'top_up');
    if (ended(r)) return;
    if (r.state === 'ok') return onAgreed();
    if (r.code === 'terms_not_current' && await onNewer()) return;
    tick.disabled = false;
    go.disabled = !tick.checked;
    problem.textContent = r.message;
    problem.hidden = false;
  } },
    changed ? h('p', { role: 'status', text: 'The Terms have just changed. Open them again before you agree.' }) : null,
    h('div', { class: 'tu-tick' }, tick, h('p', {}, h('label', { for: 'tu-terms' }, 'I agree to the ', page('terms', 'Terms of Service'), ' and the ', page('refunds', 'Refund Rules'), '. Payments are final and not refundable, except where the law requires it. Start the service at once: if the law lets me withdraw, I pay for what I have used by then, and I lose that right once the service has been fully provided.'))),
    go, problem, h('p', { class: 'muted', text: 'A payment on a blockchain can’t be reversed.' }));
}
