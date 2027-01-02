// The console's API keys page: create (the key is shown once), name, monthly limit, last use, revoke, and how to use one.
// Markup only, like account-view.js, which gives the shared pieces in `ui`.
import { h, fmtMicro } from './dom.js';
import { OPEN_KEYS } from './text.js';

const DOCS = 'https://idylnetwork.com/docs.html#api';
const PQ_DOCS = 'https://idylnetwork.com/docs.html#api-post-quantum-encryption';
const LOCAL = 'http://127.0.0.1:8790/v1';
const LIMIT_HELP = 'In US dollars, for example 20 or 2.50. Leave it empty for no limit.';
const START_BROKER = [
  'git clone https://github.com/idylnetwork/idyl-gateway',
  'cd idyl-gateway',
  'npm ci --prefix packages/idyl-verify/src/quote',
  'npm ci --prefix packages/idyl-provider-verify',
  'node packages/idyl-broker/bin/idyl-broker.js',
].join('\n');

/** "2.50" → 2500000; '' → null (no limit); anything else → undefined. */
export function limitOf(text) {
  const t = String(text).trim().replace(/^\$/, '');
  if (t === '') return null;
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(t)) return undefined;
  const micro = Math.round(Number(t) * 1_000_000);
  return micro > 0 ? micro : undefined;
}
const dollars = (micro) => (micro === null ? '' : (micro / 1_000_000).toFixed(2).replace(/\.00$/, ''));

export const curlExample = (base) => [
  `curl ${base}/chat/completions \\`,
  '  -H "Authorization: Bearer $IDYL_API_KEY" \\',
  '  -H "Content-Type: application/json" \\',
  '  -d \'{"model": "MODEL_ID", "max_tokens": 500, "messages": [{"role": "user", "content": "Hello"}]}\'',
].join('\n');

/** The page's cards. ui: { card, note, table, copyButton, when, problem, openModels (there are models that are not private), guard(result) → true when the page moved on or signed out } */
export function keysScreen({ api, ui }, data, refresh) {
  const { card, note, table, copyButton, when, problem, guard } = ui;
  const code = (text) => h('div', { class: 'ac-code' }, h('pre', { tabindex: 0 }, h('code', { text })), copyButton(text));
  const field = (id, label, attrs, help) => h('div', { class: 'ac-field' }, h('label', { for: id, text: label }), h('input', { id, type: 'text', autocomplete: 'off', ...attrs }), help ? h('small', { class: 'muted', id: `${id}-help`, text: help }) : null);

  /** A name and a limit; `send(name, limit)` answers with the API's result, `done(result)` shows it. */
  function keyForm({ id, name = '', limit = null, action, send, done, cancel }) {
    const out = h('div', { role: 'alert' });
    const go = h('button', { type: 'submit', class: 'btn-gold btn-sm', text: action });
    const names = field(`${id}-name`, 'Name', { maxlength: 64, required: true, value: name, placeholder: 'For example: my laptop' });
    const limits = field(`${id}-limit`, 'Monthly limit (optional)', { inputmode: 'decimal', maxlength: 12, value: dollars(limit), placeholder: 'No limit', 'aria-describedby': `${id}-limit-help` }, LIMIT_HELP);
    async function submit(ev) {
      ev.preventDefault();
      const label = names.querySelector('input').value.trim();
      const max = limitOf(limits.querySelector('input').value);
      if (!label || go.disabled) return;
      if (max === undefined) return out.replaceChildren(note(LIMIT_HELP));
      go.disabled = true;
      out.replaceChildren();
      const r = await send(label, max);
      if (guard(r)) return;
      go.disabled = false;
      if (!r.data) return out.replaceChildren(problem(r));
      done(r.data);
    }
    return h('form', { class: 'ac-form', id, onsubmit: submit }, names, limits,
      h('div', { class: 'ac-actions' }, go, cancel ? h('button', { type: 'button', class: 'btn-ghost btn-sm', onclick: cancel, text: 'Cancel' }) : null), out);
  }

  function create(d) {
    if (d.active >= d.max_active) return card('Create a key', note(`You have ${d.active} active keys, the most an account can have. Revoke one to create another.`));
    const form = () => card('Create a key', keyForm({
      id: 'new-key', action: 'Create key', send: api.createKey,
      done: (k) => {
        const title = h('h2', { tabindex: -1, text: 'Copy your key now' });
        box.replaceChildren(title, h('p', { text: 'You see it only this once. IDYL keeps a fingerprint of it, not the key. Anyone who has the key can spend your balance, so store it like a password.' }),
          h('div', { class: 'ac-newkey', dataset: { hold: '' } }, code(k.key)),
          h('button', { type: 'button', class: 'btn-gold btn-sm', onclick: () => { box.replaceChildren(...form().childNodes); refresh(); }, text: 'I have saved it' }));
        title.focus();
      },
    }));
    const box = form();
    return box;
  }

  function list(d) {
    // looked up when used: a row drawn later stands beside the first ones
    const error = () => document.querySelector('#key-error');
    const edit = () => document.querySelector('#key-edit');
    async function revoke(k, btn) {
      if (!globalThis.confirm(`Revoke “${k.label}”? Programs that use this key stop working at once. You can’t undo this.`)) return;
      btn.disabled = true;
      const r = await api.revokeKey(k.id);
      if (guard(r)) return;
      if (r.data) return refresh((now) => ({ ...now, active: now.active - 1, keys: now.keys.map((x) => (x.id === k.id ? { ...x, revoked: true } : x)) }));
      btn.disabled = false;
      error().replaceChildren(problem(r));
    }
    const change = (k) => {
      edit().replaceChildren(h('h3', { text: `Change “${k.label}”` }), keyForm({
        id: 'edit-key', name: k.label, limit: k.limit_micro, action: 'Save', send: (label, limit) => api.updateKey(k.id, label, limit),
        done: ({ label, limit_micro }) => { edit().replaceChildren(); refresh((now) => ({ ...now, keys: now.keys.map((x) => (x.id === k.id ? { ...x, label, limit_micro } : x)) })); }, cancel: () => edit().replaceChildren(),
      }));
      edit().querySelector('input').focus();
    };
    const active = d.keys.filter((k) => !k.revoked);
    const revoked = d.keys.filter((k) => k.revoked);
    const spent = (k) => `${fmtMicro(k.spent_micro)}${k.limit_micro === null ? '' : ` of ${fmtMicro(k.limit_micro)}`}`;
    return card('Your keys', h('div', { id: 'key-error' }),
      active.length ? table('Your API keys', ['Name', 'Created', 'Last used', 'Spent this month', 'Actions'], active.map((k) => [
        k.label, when(k.created_at), k.last_used_at ? when(k.last_used_at) : 'Never', h('span', { class: k.limit_micro !== null && k.spent_micro >= k.limit_micro ? 'ac-warn' : '', text: spent(k) }),
        h('span', { class: 'ac-actions' },
          h('button', { type: 'button', class: 'btn-ghost btn-sm', 'aria-label': `Change ${k.label}`, dataset: { key: k.id, limit: k.limit_micro ?? '' }, onclick: () => change(k), text: 'Change' }),
          h('button', { type: 'button', class: 'btn-ghost btn-sm', 'aria-label': `Revoke ${k.label}`, dataset: { key: k.id }, onclick: (ev) => revoke(k, ev.target), text: 'Revoke' })),
      ])) : note('You have no active keys.'),
      h('div', { id: 'key-edit' }),
      active.length ? note('A new month starts on the first day at 00:00 UTC.') : h('div', { hidden: true }),
      revoked.length ? h('details', { class: 'ac-revoked' }, h('summary', { text: `Revoked keys (${revoked.length})` }), table('Revoked API keys', ['Name', 'Created', 'Last used'], revoked.map((k) => [k.label, when(k.created_at), k.last_used_at ? when(k.last_used_at) : 'Never']))) : h('div', { hidden: true }));
  }

  const direct = (url) => card('Direct API',
    h('p', { text: 'Works at once with any OpenAI library or tool: change the address and the key. IDYL’s gateway enclave opens your request; people at IDYL can’t.' }),
    h('p', { class: 'ac-warn' }, 'Is it post-quantum? Only if your program supports it. Otherwise the connection uses ordinary HTTPS encryption (X25519). Each answer tells you which one was used, in the header ', h('code', { text: 'x-idyl-key-exchange' }), '. The encrypted API’s connection to IDYL is always post-quantum. ', h('a', { href: PQ_DOCS, target: '_blank', rel: 'noopener noreferrer', text: 'How to check and switch ↗' })),
    code(url), code(curlExample(url)));
  const encrypted = () => card('Encrypted API',
    h('p', { text: 'For your most sensitive work. A small program on your computer checks IDYL’s gateway enclave before it sends anything, and encrypts every request to it. Your tools talk to that program.' }),
    note('Needs git and a current Node.js 22 or 24.'), code(START_BROKER), note('Then use this address, with the same key:'), code(LOCAL));

  return [
    note('Use your balance from your own programs. One key per program makes it easy to see and stop each one.'),
    ui.openModels ? note(OPEN_KEYS) : null,
    create(data),
    list(data),
    data.api_url ? direct(data.api_url) : null,
    encrypted(),
    h('p', {}, h('a', { href: '#models', text: 'Model IDs and prices →' }), ' ', h('a', { href: DOCS, target: '_blank', rel: 'noopener noreferrer', text: 'API documentation ↗' })),
  ];
}
