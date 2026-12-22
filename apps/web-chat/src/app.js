// The web chat's window: sign-in, conversations, the composer, answers with their label and evidence, and the
// "Verify this page" panel. DOM nodes only (no innerHTML anywhere; the page's CSP has Trusted Types with no policy, so
// a string can never become HTML). Answers render with Desktop's Markdown renderer (markdown.js, a byte-identical
// copy). Session: this tab's memory and sessionStorage only (gone when the tab closes); never a cookie.
import { createWebGateway } from './gateway.js';
import { createChat, CAP_CHOICES, DEFAULT_CAP, NO_LIMIT, effortsOf } from './chat.js';
import { openHistory, memoryHistory, titleOf } from './history.js';
import { wallets, walletSignIn } from './wallet.js';
import { markdownEl, streamInto } from './markdown.js';
import * as T from './text.js';

const SVG = 'http://www.w3.org/2000/svg';
const SESSION_KEY = 'idyl.web.session';

// ---- small DOM helpers ------------------------------------------------------------------------------------------
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false && c !== '') el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
function mark(size = 26) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 64 64');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG, 'path');
  p.setAttribute('d', 'M42 16.68 A20 20 0 1 1 22 16.68');
  p.setAttribute('fill', 'none');
  p.setAttribute('stroke', 'currentColor');
  p.setAttribute('stroke-width', '5');
  p.setAttribute('stroke-linecap', 'round');
  const c = document.createElementNS(SVG, 'circle');
  c.setAttribute('cx', '32');
  c.setAttribute('cy', '13');
  c.setAttribute('r', '5');
  c.setAttribute('class', 'sun');
  svg.append(p, c);
  return svg;
}
const $ = (sel) => document.querySelector(sel);

/** Micro-USD as dollars: at least two decimals, up to six. */
export function fmtMicro(micro) {
  if (!Number.isFinite(micro)) return '—';
  const n = Math.round(micro);
  const abs = Math.abs(n);
  let frac = String(abs % 1_000_000).padStart(6, '0').replace(/0+$/, '');
  if (frac.length < 2) frac = frac.padEnd(2, '0');
  return `${n < 0 ? '-' : ''}$${Math.floor(abs / 1_000_000).toLocaleString('en-US')}.${frac}`;
}
const short = (v, n = 10) => (typeof v === 'string' && v.length > n * 2 ? `${v.slice(0, n)}…${v.slice(-6)}` : String(v ?? '—'));
const capText = (c) => (c === NO_LIMIT ? 'No limit' : `${fmtMicro(c)} cap`);

// Desktop's Markdown renderer reaches these through globalThis.idyl: a link opens only after the user saw the full
// address, in a new tab with no opener; copy goes to the clipboard.
globalThis.idyl = Object.freeze({
  pilotOpenUrl: (url) => { if (globalThis.confirm(`Open this link in a new tab?\n\n${url}`)) globalThis.open(url, '_blank', 'noopener,noreferrer'); },
  copy: (text) => globalThis.navigator.clipboard?.writeText(String(text)),
});

// ---- state ------------------------------------------------------------------------------------------------------
const state = {
  gateway: null, gw: { state: 'checking', code: null, record: null },
  session: null, account: null, offerings: [], methods: ['wallet'],
  history: null, convs: [], conv: null, pref: { offering: null, effort: null, cap: DEFAULT_CAP }, abort: null,
};

function loadSession() {
  try {
    const s = JSON.parse(globalThis.sessionStorage.getItem(SESSION_KEY) || 'null');
    if (s && typeof s.session === 'string' && Number.isSafeInteger(s.expires_at) && s.expires_at > Date.now()) return s;
  } catch { /* none */ }
  return null;
}
function saveSession(s) {
  state.session = s;
  try { if (s) globalThis.sessionStorage.setItem(SESSION_KEY, JSON.stringify(s)); else globalThis.sessionStorage.removeItem(SESSION_KEY); } catch { /* memory only */ }
}
const credential = () => (state.session && state.session.expires_at > Date.now() ? { kind: 'session', value: state.session.session } : null);

// ---- boot -------------------------------------------------------------------------------------------------------
export async function start({ config, root = document.body }) {
  state.gateway = createWebGateway({ config });
  state.stored = await openHistory();
  state.history = keepHistory() ? state.stored : memoryHistory();
  state.session = loadSession();
  state.chat = createChat({ gateway: state.gateway, credential, balance: () => state.account?.balance_usd_micro ?? null });
  root.replaceChildren(shell(config));
  if (await removeServiceWorkers()) return; // reloading without the worker
  await verifyGateway();
}

// This page never registers a service worker (its CSP allows no worker). One found here was registered by other code
// served on this address (a swapped page could install one to outlive the swap): remove it, say so, and reload when
// it served this very load.
async function removeServiceWorkers() {
  let regs = [];
  let controlled = false;
  try {
    const sw = globalThis.navigator?.serviceWorker;
    if (!sw) return false;
    controlled = !!sw.controller;
    regs = await sw.getRegistrations();
  } catch { return false; }
  const FLAG = 'idyl.web.sw-removed';
  let removedBefore = null;
  try { removedBefore = globalThis.sessionStorage.getItem(FLAG); } catch { /* none */ }
  const show = () => { const el = $('#sw-alert'); el.textContent = T.SW_WARNING; el.hidden = false; };
  if (!regs.length && !controlled) {
    if (removedBefore) show(); // removed just before the reload below
    return false;
  }
  await Promise.all(regs.map((r) => r.unregister().catch(() => false)));
  show();
  if (controlled && removedBefore !== 'reloaded') {
    try { globalThis.sessionStorage.setItem(FLAG, 'reloaded'); } catch { return false; } // no flag: never loop
    globalThis.location.reload();
    return true;
  }
  return false;
}

// ---- history setting --------------------------------------------------------------------------------------------
const KEEP_KEY = 'idyl.web.keep-history';
function keepHistory() {
  try { return globalThis.localStorage.getItem(KEEP_KEY) !== 'off'; } catch { return true; }
}
async function setKeepHistory(on, box) {
  if (on === keepHistory()) return;
  const id = state.session?.account_id;
  if (!on) {
    if (!globalThis.confirm('Stop keeping conversations in this browser? Every conversation kept here is deleted now; new ones last until you close this tab.')) { box.checked = true; return; }
    const mem = memoryHistory();
    for (const c of id ? await state.stored.list(id) : []) await mem.put(c);
    await state.stored.clear();
    state.history = mem;
    try { globalThis.localStorage.setItem(KEEP_KEY, 'off'); } catch { /* this tab only */ }
  } else {
    for (const c of id ? await state.history.list(id) : []) await state.stored.put(c);
    state.history = state.stored;
    try { globalThis.localStorage.removeItem(KEEP_KEY); } catch { /* this tab only */ }
  }
  if (id) state.convs = await state.history.list(id);
  renderSide();
}

async function verifyGateway() {
  setGw({ state: 'checking' });
  try {
    const record = await state.gateway.verify();
    setGw({ state: 'verified', record });
  } catch (e) {
    setGw({ state: 'failed', code: e?.code || 'unknown' });
    return;
  }
  try {
    const [cat, methods] = await Promise.all([state.gateway.op('catalog', {}), state.gateway.op('login.methods', {}).catch(() => null)]);
    state.offerings = (cat?.offerings || []).filter((o) => o.available);
    if (methods?.methods) state.methods = methods.methods;
  } catch { state.offerings = []; }
  if (!state.pref.offering || !state.offerings.some((o) => o.id === state.pref.offering)) state.pref.offering = state.offerings[0]?.id ?? null;
  if (credential()) await afterSignIn();
  else renderSignIn();
}

async function afterSignIn(created = false) {
  try {
    state.account = await state.gateway.op('account', {}, { credential: credential() });
  } catch (e) {
    if (e?.code === 'auth_failed') { saveSession(null); return renderSignIn(); }
    state.account = null;
  }
  state.convs = await state.history.list(state.session.account_id);
  $('#signin').hidden = true;
  $('#app').hidden = false;
  if (created) notice(T.RECOVERY_NOTICE);
  renderTop();
  renderSide();
  openConv(state.convs[0]?.id ?? null);
}

// ---- shell ------------------------------------------------------------------------------------------------------
function shell(config) {
  const sim = state.gateway.simulated || config.SIMULATED === true;
  return h('div', { class: 'wc' },
    sim ? h('div', { class: 'wc-sim', role: 'alert', text: T.SIMULATED_BADGE }) : null,
    h('div', { id: 'sw-alert', class: 'wc-sim', role: 'alert', hidden: true }),
    h('div', { id: 'signin', class: 'wc-signin' }),
    h('div', { id: 'app', class: 'wc-app', hidden: true },
      h('aside', { class: 'wc-side', 'aria-label': 'Conversations' },
        h('div', { class: 'wc-brand' }, mark(24), h('span', { class: 'wc-word', text: 'IDYL' }), h('span', { class: 'tag beta', text: T.BETA_BADGE })),
        h('button', { class: 'wc-new', type: 'button', onclick: () => openConv(null), text: 'New chat' }),
        h('nav', { id: 'convs', class: 'wc-convs' }),
        h('div', { class: 'wc-side-foot' },
          h('label', { class: 'wc-keep' },
            h('input', { type: 'checkbox', id: 'keep-history', checked: keepHistory(), onchange: (e) => setKeepHistory(e.target.checked, e.target) }),
            ' Keep conversations in this browser'),
          h('p', { text: T.HISTORY_NOTE }),
          h('button', { type: 'button', class: 'wc-link', onclick: deleteAll, text: 'Delete all conversations' }))),
      h('main', { class: 'wc-main' },
        h('header', { id: 'top', class: 'wc-top' }),
        h('div', { id: 'notice', class: 'wc-notice', hidden: true, role: 'status' }),
        h('section', { id: 'thread', class: 'wc-thread', 'aria-live': 'polite' }),
        composer(),
        h('p', { class: 'wc-label' }, T.WEB_LABEL, ' ', h('a', { href: 'https://idylnetwork.com/download.html', target: '_blank', rel: 'noopener noreferrer', text: 'Get IDYL Desktop' })))),
    verifyDialog());
}

function gwChip() {
  const g = state.gw;
  const text = g.state === 'verified' ? 'Gateway verified' : g.state === 'checking' ? 'Checking IDYL’s gateway…' : 'Gateway not verified';
  return h('button', { type: 'button', class: `wc-gw is-${g.state}`, onclick: openVerify, title: 'What this page checks' }, h('span', { class: 'dot' + (g.state === 'verified' ? '' : g.state === 'checking' ? ' warn' : ' off') }), text);
}

function setGw(g) {
  state.gw = { state: g.state, code: g.code ?? null, record: g.record ?? state.gw.record };
  for (const el of document.querySelectorAll('[data-gw]')) el.replaceChildren(gwChip());
  if (g.state === 'failed') renderSignIn();
  renderVerifyBody();
}

function renderTop() {
  const a = state.account;
  $('#top').replaceChildren(
    h('div', { dataset: { gw: '' } }, gwChip()),
    h('div', { class: 'wc-top-right' },
      h('span', { class: 'wc-balance', title: 'Your balance' }, 'Balance ', h('strong', { class: 'tnum', text: a ? fmtMicro(a.balance_usd_micro) : '—' })),
      a && a.balance_usd_micro === 0 ? h('a', { class: 'btn-gold btn-sm', href: T.betaMailUrl(a.account_id), text: 'Request beta access' }) : null,
      h('details', { class: 'wc-acct' },
        h('summary', { text: 'Account' }),
        h('div', { class: 'wc-menu' },
          h('p', { class: 'mono', text: `Account ID: ${a?.account_id ?? state.session?.account_id ?? '—'}` }),
          a ? h('a', { href: T.betaMailUrl(a.account_id), text: 'Request beta access' }) : null,
          h('button', { type: 'button', onclick: refreshAccount, text: 'Refresh balance' }),
          h('button', { type: 'button', onclick: signOut, text: 'Sign out' })))));
}

async function refreshAccount() {
  try { state.account = await state.gateway.op('account', {}, { credential: credential() }); } catch (e) { if (e?.code === 'auth_failed') return signOut(); }
  renderTop();
}

function signOut() {
  state.abort?.abort(); // an answer still coming in belongs to the account that leaves
  saveSession(null);
  state.account = null;
  state.conv = null;
  $('#app').hidden = true;
  renderSignIn();
}

// ---- sign-in ----------------------------------------------------------------------------------------------------
function renderSignIn(status = null, isError = false) {
  const box = $('#signin');
  if (!box) return;
  $('#app').hidden = true;
  box.hidden = false;
  const g = state.gw;
  const head = h('div', { class: 'wc-si-head' }, mark(40), h('h1', { class: 'wc-si-title' }, 'IDYL ', h('em', { text: 'web chat' })), h('span', { class: 'tag beta', text: T.BETA_BADGE }));
  if (g.state !== 'verified') {
    box.replaceChildren(h('div', { class: 'wc-si-card card' }, head,
      h('div', { dataset: { gw: '' } }, gwChip()),
      g.state === 'failed' ? h('p', { class: 'wc-err', role: 'alert' }, T.gatewayCheckText(g.code), ' Nothing was sent.') : h('p', { class: 'muted', text: 'Checking the gateway’s hardware proof before anything is sent…' }),
      g.state === 'failed' ? h('button', { type: 'button', class: 'btn-ghost', onclick: verifyGateway, text: 'Check again' }) : null,
      h('p', { class: 'wc-si-label', text: T.WEB_LABEL })));
    return;
  }
  const list = wallets();
  const body = [];
  if (state.methods.includes('wallet')) {
    body.push(h('h2', { class: 'wc-si-h', text: 'Sign in with a Solana wallet' }));
    if (list.length) body.push(h('div', { class: 'wc-si-wallets' }, list.map((w) => h('button', { type: 'button', class: 'btn-gold', onclick: (ev) => signInWallet(w, ev.currentTarget), text: `Sign in with ${w.name}` }))));
    else body.push(h('p', { class: 'muted', text: 'No Solana wallet was found in this browser. Open this page in the browser that has your wallet’s extension.' }));
    body.push(h('p', { class: 'wc-fine', text: T.WALLET_NOTE }));
  }
  if (state.methods.includes('email')) body.push(emailForm());
  box.replaceChildren(h('div', { class: 'wc-si-card card' }, head,
    h('div', { dataset: { gw: '' } }, gwChip()),
    h('p', { class: 'wc-si-lede', text: 'Same account and balance as IDYL Desktop. Your messages are encrypted in this browser to IDYL’s verified gateway.' }),
    ...body,
    status ? h('p', { class: isError ? 'wc-err' : 'muted', role: isError ? 'alert' : 'status', text: status }) : null,
    h('p', { class: 'wc-si-label' }, T.WEB_LABEL, ' ', h('button', { type: 'button', class: 'wc-link', onclick: openVerify, text: 'What this page checks' }))));
}

async function signInWallet(w, btn) {
  if (btn) btn.disabled = true;
  try {
    const s = await walletSignIn(state.gateway, w.wallet);
    saveSession({ session: s.session, expires_at: s.expires_at, account_id: s.account_id });
    await afterSignIn(s.created === true);
  } catch (e) {
    renderSignIn(e?.code ? T.refusalText(e.code) : e?.message && !/^[a-z_]+$/.test(e.message) ? e.message : 'The wallet did not sign. Try again.', true);
  }
}

function emailForm() {
  const email = h('input', { type: 'email', required: true, autocomplete: 'email', placeholder: 'you@example.com', 'aria-label': 'Email address' });
  const code = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', placeholder: 'Code', 'aria-label': 'Code from the email', hidden: true });
  const go = h('button', { type: 'submit', class: 'btn-ghost', text: 'Email me a code' });
  let sent = false;
  return h('form', { class: 'wc-si-email', onsubmit: async (ev) => {
    ev.preventDefault();
    go.disabled = true;
    try {
      if (!sent) {
        await state.gateway.op('login.email.start', { email: email.value.trim() });
        sent = true;
        code.hidden = false;
        email.readOnly = true;
        go.textContent = 'Sign in';
        code.focus();
      } else {
        const s = await state.gateway.op('login.email.verify', { email: email.value.trim(), code: code.value.trim() });
        saveSession({ session: s.session, expires_at: s.expires_at, account_id: s.account_id });
        await afterSignIn(s.created === true);
      }
    } catch (e) {
      renderSignIn(T.refusalText(e?.code), true);
    } finally { go.disabled = false; }
  } }, h('h2', { class: 'wc-si-h', text: 'Or with email' }), email, code, go);
}

// ---- conversations ----------------------------------------------------------------------------------------------
function renderSide() {
  $('#convs').replaceChildren(...state.convs.map((c) => h('button', { type: 'button', class: `wc-conv${state.conv?.id === c.id ? ' is-on' : ''}`, onclick: () => openConv(c.id), title: c.title, text: c.title })));
}

async function openConv(id) {
  if (state.abort) return notice('An answer is still coming in. Stop it first.');
  state.conv = id ? await state.history.get(id) : null;
  if (state.conv) {
    state.pref.offering = state.offerings.some((o) => o.id === state.conv.offering) ? state.conv.offering : state.pref.offering;
    state.pref.effort = state.conv.effort ?? state.pref.effort;
  }
  renderSide();
  renderThread();
  renderComposer();
}

function newConv(text) {
  const now = Date.now();
  return { id: globalThis.crypto.randomUUID(), accountId: state.session.account_id, title: titleOf(text), createdAt: now, updatedAt: now, offering: state.pref.offering, effort: state.pref.effort, capMicro: state.pref.cap, messages: [] };
}

async function save(conv) {
  conv.updatedAt = Date.now();
  await state.history.put(conv);
  state.convs = await state.history.list(state.session.account_id);
  renderSide();
}

async function deleteAll() {
  if (!globalThis.confirm('Delete every conversation kept in this browser? This cannot be undone.')) return;
  await state.history.clear();
  state.convs = [];
  openConv(null);
}

// ---- thread -----------------------------------------------------------------------------------------------------
function renderThread() {
  const t = $('#thread');
  const conv = state.conv;
  if (!conv || !conv.messages.length) {
    t.replaceChildren(h('div', { class: 'wc-empty' },
      h('h2', { class: 'wc-empty-title' }, 'Private chat, ', h('em', { text: 'sealed' }), ' to a verified gateway.'),
      h('p', { class: 'muted', text: T.EMPTY_TEXT }),
      h('div', { class: 'wc-examples' }, T.EXAMPLE_PROMPTS.map((p) => h('button', { type: 'button', class: 'wc-example', onclick: () => { const ta = $('#prompt'); ta.value = p; ta.focus(); }, text: p })))));
    return;
  }
  t.replaceChildren(...conv.messages.map(messageEl));
  t.scrollTop = t.scrollHeight;
}

function messageEl(m) {
  if (m.role === 'user') return h('div', { class: 'chat-msg is-user', dataset: { id: m.id } }, h('div', { class: 'chat-text', text: m.content }));
  const cls = ['chat-msg', 'is-assistant', m.pending ? 'is-pending' : '', m.label ? `is-${m.label}` : '', m.error ? 'is-error' : ''].join(' ');
  const body = m.content ? markdownEl(document, m.content) : h('div', { class: 'chat-text' });
  const foot = [];
  if (m.pending) foot.push(h('span', { class: 'wc-pending', text: 'Answering…' }));
  if (m.label) foot.push(h('span', { class: `wc-badge is-${m.label}`, title: [T.LABEL_TITLE[m.label], T.PROOF_TEXT[m.proof]].filter(Boolean).join(' '), text: T.LABEL_TEXT[m.label] }));
  if (Number.isSafeInteger(m.charge)) foot.push(h('span', { class: 'wc-charge tnum', text: `Charged ${fmtMicro(m.charge)}` }));
  if (m.evidence) foot.push(evidenceEl(m));
  const err = m.error && m.error !== 'stopped' ? h('p', { class: 'wc-err', role: 'alert' }, m.sentNothing ? `${T.refusalText(m.error)} Nothing was sent.` : T.refusalText(m.error)) : m.error === 'stopped' ? h('p', { class: 'muted', text: 'Stopped.' }) : null;
  return h('div', { class: cls, dataset: { id: m.id } }, body, err, foot.length ? h('div', { class: 'wc-foot' }, foot) : null);
}

function evidenceEl(m) {
  const b = m.evidence.bundle?.body || {};
  const g = m.evidence.gateway || {};
  const rows = [
    ['Request', b.request_id], ['Answer hash', b.answer_hash], ['Request hash', b.request_hash],
    ['Enclave key', b.enclave_key], ['Provider attestation hash', b.provider_attestation_hash], ['Proof', b.proof],
    ['Checked by the gateway at', Number.isSafeInteger(b.checked_at) ? new Date(b.checked_at).toISOString() : null],
    ['Accepted list version', b.accepted_list_version], ['Gateway release', g.release_hash], ['Gateway boot', g.boot_id],
    ['Gateway verified in this browser at', Number.isSafeInteger(g.verified_at) ? new Date(g.verified_at).toISOString() : null],
  ].filter(([, v]) => v !== undefined && v !== null);
  return h('details', { class: 'wc-evidence' },
    h('summary', { text: 'Evidence' }),
    h('p', { class: 'wc-fine', text: 'Signed by the verified gateway’s evidence key for this request and this exact answer; this page checked the signature and both hashes before showing the label.' }),
    h('dl', {}, rows.map(([k, v]) => [h('dt', { text: k }), h('dd', { class: 'mono', text: String(v) })])),
    h('p', { class: 'wc-fine', text: m.evidence.providerEvidence ? 'The provider’s attestation is kept with this answer in this browser; this browser does not re-check its hardware chain (Desktop does).' : 'The provider’s attestation is identified by its hash above; this browser does not re-check its hardware chain (Desktop does).' }),
    h('button', { type: 'button', class: 'wc-link', onclick: () => download(`idyl-evidence-${b.request_id || 'answer'}.json`, m.evidence), text: 'Save evidence as a file' }));
}

function download(name, obj) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function notice(text) {
  const n = $('#notice');
  if (!n) return;
  n.hidden = !text;
  n.replaceChildren(text ? h('span', { text }) : '', text ? h('button', { type: 'button', class: 'wc-link', onclick: () => notice(null), text: 'Dismiss' }) : '');
}

// ---- composer ---------------------------------------------------------------------------------------------------
function composer() {
  return h('form', { id: 'composer', class: 'wc-composer', onsubmit: (ev) => { ev.preventDefault(); send(); } },
    h('textarea', { id: 'prompt', rows: 2, placeholder: 'Message IDYL', 'aria-label': 'Message', onkeydown: (ev) => { if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); send(); } } }),
    h('div', { class: 'wc-controls' },
      h('label', { class: 'wc-sel' }, h('span', { class: 'sr', text: 'Model' }), h('select', { id: 'model', onchange: (ev) => { state.pref.offering = ev.target.value; renderComposer(); } })),
      h('label', { class: 'wc-sel', id: 'effort-wrap' }, h('span', { class: 'sr', text: 'Reasoning effort' }), h('select', { id: 'effort', onchange: (ev) => { state.pref.effort = ev.target.value || null; } })),
      h('label', { class: 'wc-sel' }, h('span', { class: 'sr', text: 'Spending cap for this conversation' }), h('select', { id: 'cap', onchange: (ev) => setCap(ev.target.value) })),
      h('span', { id: 'spent', class: 'wc-spent tnum' }),
      h('button', { id: 'send', type: 'submit', class: 'btn-gold btn-sm', text: 'Send' })));
}

function renderComposer() {
  const model = $('#model');
  if (!model) return;
  model.replaceChildren(...(state.offerings.length ? state.offerings.map((o) => h('option', { value: o.id, selected: o.id === state.pref.offering, text: `${o.model}${o.tier && o.tier !== 'standard' ? ` · ${o.tier}` : ''} · ${fmtMicro(o.price_out)}/M out` })) : [h('option', { value: '', text: 'No models available' })]));
  const off = state.offerings.find((o) => o.id === state.pref.offering);
  const levels = effortsOf(off);
  $('#effort-wrap').hidden = levels.length === 0;
  $('#effort').replaceChildren(h('option', { value: '', text: 'Effort: auto' }), ...levels.map((l) => h('option', { value: l, selected: l === state.pref.effort, text: `Effort: ${l}` })));
  const cap = state.conv?.capMicro ?? state.pref.cap;
  $('#cap').replaceChildren(...CAP_CHOICES.map((c) => h('option', { value: String(c), selected: c === cap, text: capText(c) })));
  const spent = (state.conv?.spentBefore || 0) + (state.conv?.taskSpent || 0);
  $('#spent').textContent = state.conv ? `Spent ${fmtMicro(spent)}` : '';
  const busy = Boolean(state.abort);
  const btn = $('#send');
  btn.textContent = busy ? 'Stop' : 'Send';
  btn.type = busy ? 'button' : 'submit';
  btn.onclick = busy ? () => state.abort?.abort() : null;
}

async function setCap(v) {
  const cap = v === NO_LIMIT ? NO_LIMIT : Number(v);
  if (cap === NO_LIMIT && !globalThis.confirm('No limit: this conversation may then spend up to your whole balance. Continue?')) return renderComposer();
  if (state.conv) {
    state.conv.capMicro = cap;
    await save(state.conv);
  } else state.pref.cap = cap;
  renderComposer();
}

async function send() {
  if (state.abort) return;
  const ta = $('#prompt');
  const text = ta.value.trim();
  if (!text) return;
  if (state.gw.state !== 'verified') return notice(T.gatewayCheckText(state.gw.code));
  const off = state.offerings.find((o) => o.id === state.pref.offering);
  if (!off) return notice('Pick a model first.');
  const conv = state.conv ?? newConv(text);
  state.conv = conv;
  conv.offering = off.id;
  conv.effort = state.pref.effort;
  ta.value = '';
  const session = state.session;
  state.abort = new AbortController();
  renderComposer();
  const pending = state.chat.send({
    conv, offering: off, text, effort: state.pref.effort, signal: state.abort.signal,
    onDelta: (_d, reply) => {
      const el = document.querySelector(`[data-id="${reply.id}"]`);
      const target = el?.querySelector('.chat-text');
      if (target) { if (!target.classList.contains('is-md')) target.classList.add('is-md'); streamInto(target, reply.content); }
      const t = $('#thread');
      if (t && t.scrollHeight - t.scrollTop - t.clientHeight < 160) t.scrollTop = t.scrollHeight;
    },
  });
  renderThread();
  let reply;
  try {
    reply = await pending;
  } catch (e) {
    notice(e?.message || 'The message could not be sent.');
  }
  state.abort = null;
  if (state.session !== session) { // signed out meanwhile: keep the text in its own history, touch nothing on screen
    await state.history.put(conv);
    return renderComposer();
  }
  if (reply?.error === 'auth_failed') {
    await state.history.put(conv);
    return signOut();
  }
  if (Number.isSafeInteger(reply?.balanceAfter) && state.account) state.account.balance_usd_micro = reply.balanceAfter;
  await save(conv);
  renderThread();
  renderComposer();
  renderTop();
}

// ---- verify panel -----------------------------------------------------------------------------------------------
function verifyDialog() {
  return h('dialog', { id: 'verify', class: 'wc-verify', 'aria-labelledby': 'verify-title' },
    h('div', { class: 'wc-verify-head' }, h('h2', { id: 'verify-title', text: T.VERIFY_TEXT.title }), h('button', { type: 'button', class: 'wc-link', onclick: () => $('#verify').close(), text: 'Close' })),
    h('div', { id: 'verify-body' }));
}

function renderVerifyBody() {
  const body = $('#verify-body');
  if (!body) return;
  const g = state.gw;
  const r = g.record;
  const rows = r ? [['Release', r.release_hash], ['Release list version', r.list_version], ['Gateway boot', r.boot_id], ['Encryption key id', r.key_id], ['TLS key (SHA-256 of its public key)', r.tls_spki], ['Checked at', new Date(r.verified_at).toISOString()]] : [];
  body.replaceChildren(
    h('p', { class: `wc-verify-state is-${g.state}`, text: g.state === 'verified' ? 'This page verified IDYL’s gateway.' : g.state === 'checking' ? 'Checking IDYL’s gateway…' : `${T.gatewayCheckText(g.code)} Nothing was sent.` }),
    rows.length ? h('dl', { class: 'wc-verify-facts' }, rows.map(([k, v]) => [h('dt', { text: k }), h('dd', { class: 'mono', text: String(v) })])) : null,
    h('h3', { text: 'Checked in this browser' }), h('ul', {}, T.VERIFY_TEXT.checked.map((t) => h('li', { text: t }))),
    h('h3', { text: 'What a browser cannot check' }), h('ul', {}, T.VERIFY_TEXT.cannot.map((t) => h('li', { text: t }))),
    h('h3', { text: T.VERIFY_TEXT.howTitle }), h('ul', {}, T.VERIFY_TEXT.how.map((t) => h('li', { text: t }))),
    h('p', {}, h('a', { href: 'https://github.com/idylnetwork/idyl-gateway', target: '_blank', rel: 'noopener noreferrer', text: 'Public source' }), ' · ', h('a', { href: '/v1/web-manifest', target: '_blank', rel: 'noopener noreferrer', text: 'This page’s files and hashes' }), ' · ', h('a', { href: 'https://idylnetwork.com/download.html', target: '_blank', rel: 'noopener noreferrer', text: 'IDYL Desktop' })));
}

function openVerify() {
  renderVerifyBody();
  const d = $('#verify');
  if (d && !d.open) d.showModal();
}

export const _test = { fmtMicro, short };
