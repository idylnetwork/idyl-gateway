// The account console's screens: markup only. Data and refusals come from account-api.js, looks from
// styles/account.css (classes ac-*). Each screen: "Loading…", then its content, or the message with "Try again".
import { h, fmtMicro, scoreBadge } from './dom.js';
import { createTopupView } from './topup-view.js';
import { CAP_CHOICES, DEFAULT_CAP, NO_LIMIT } from './chat.js';
import { modelsOf } from './account-api.js';
import * as T from './text.js';
import { keysScreen } from './keys-view.js';
import { INDEX_NAME, SPEED_NOTE, contextText, groupModels, modelName, speedText } from './model-info.js';

export const SECTIONS = Object.freeze([
  { id: 'home', name: 'Home' }, { id: 'chat', name: 'Chat' }, { id: 'models', name: 'Models', detail: { id: 'keys', name: 'API keys' } },
  { id: 'limits', name: 'Limits' }, { id: 'billing', name: 'Billing', detail: { id: 'activity', name: 'Activity' } }, { id: 'settings', name: 'Settings' },
]);
/** The section an address #part names; Home for none or an unknown one. */
const named = (hash) => { const id = String(hash || '').replace(/^#/, ''); return SECTIONS.find((s) => s.id === id || (s.detail && id === s.id + '/' + s.detail.id)); };
export const isSection = (hash) => Boolean(named(hash));
export const sectionOf = (hash) => named(hash)?.id ?? 'home';

const METHOD = { wallet: 'Solana wallet', email: 'Email', google: 'Google', passkey: 'Passkey' };
const OUTCOME = { settled: 'Answered', unverified: 'Answered, unverified', refused: 'Refused', restart: 'Interrupted' };
const when = (ms) => new Date(ms).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
const num = (n) => n.toLocaleString('en-US');
const duration = (ms) => (ms % 60_000 === 0 && ms > 60_000 ? `${ms / 60_000} minutes` : `${ms / 1000} seconds`);

const card = (title, ...body) => h('section', { class: 'ac-card' }, h('h2', {}, title), ...body);
const note = (...text) => h('p', { class: 'muted' }, ...text);
const facts = (rows) => h('dl', { class: 'ac-facts' }, rows.map(([k, v]) => h('div', {}, h('dt', { text: k }), h('dd', {}, v))));
/** A table that turns into labelled rows on a narrow screen (data-label, account.css). */
const table = (caption, heads, rows) => h('table', { class: 'ac-table' },
  h('caption', { class: 'sr', text: caption }),
  h('thead', {}, h('tr', {}, heads.map((t) => h('th', { scope: 'col', text: t })))),
  h('tbody', {}, rows.map((cells) => h('tr', {}, cells.map((c, i) => h('td', { dataset: { label: heads[i] } }, h('span', {}, c)))))));

function copyButton(text) {
  const b = h('button', { type: 'button', class: 'btn-ghost btn-sm', text: 'Copy' });
  b.addEventListener('click', async () => {
    try {
      await globalThis.navigator.clipboard.writeText(text);
      b.textContent = 'Copied';
    } catch {
      b.textContent = 'Select and copy by hand';
    }
    setTimeout(() => { b.textContent = 'Copy'; }, 2000);
  });
  return b;
}

/** The name the API takes for a model; a click copies it. */
function apiId(id) {
  const state = h('span', { class: 'ac-id-copy', role: 'status', text: 'Copy' });
  const b = h('button', { type: 'button', class: 'ac-id', 'aria-label': 'Copy the API model ID ' + id }, h('code', { text: id }), state);
  b.addEventListener('click', async () => {
    try {
      await globalThis.navigator.clipboard.writeText(id);
      state.textContent = 'Copied';
    } catch {
      state.textContent = 'Select and copy by hand';
    }
    setTimeout(() => { state.textContent = 'Copy'; }, 2000);
  });
  return b;
}

// The decorative linework is independent of usage. Only chargeChart draws data.
function graphic(viewBox, label) {
  const node = (tag, attrs) => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };
  const svg = node('svg', label ? { viewBox, role: 'img', 'aria-label': label } : { viewBox, 'aria-hidden': true });
  return { svg, node };
}

function horizon() {
  const { svg, node } = graphic('0 0 400 200');
  svg.setAttribute('class', 'ac-horizon');
  svg.setAttribute('preserveAspectRatio', 'xMaxYMid meet'); // to the card's edge, however wide it is
  svg.append(node('circle', { cx: 282, cy: 61, r: 15, fill: 'currentColor' }));
  for (let i = 0; i < 36; i++) {
    const y = 3 * i;
    svg.append(node('path', {
      d: `M0 ${125 + y} C110 ${225 + y} 205 ${74 - y} 263 ${103 + y} S370 ${145 - y} 415 ${72 + y}`,
      fill: 'none', stroke: 'currentColor', 'stroke-width': .75, opacity: .67 - i * .015,
      'stroke-dasharray': i % 4 ? '1 2' : 'none',
    }));
  }
  return svg;
}

function chargeChart(requests) {
  if (!requests.length) return null;
  const rows = requests.slice(0, 25).reverse();
  const total = rows.reduce((n, row) => n + row.charge_micro, 0);
  const label = rows.length === 1 ? 'Latest request' : 'Latest ' + rows.length + ' requests';
  const { svg, node } = graphic('0 0 500 88', 'Charge per request, oldest to newest. Exact values are listed below.');
  const max = Math.max(1, ...rows.map((r) => r.charge_micro));
  for (const y of [6, 46, 86]) svg.append(node('path', { d: 'M0 ' + y + 'h500', stroke: 'var(--line)' }));
  const step = 500 / rows.length;
  const width = Math.min(28, step * .68);
  rows.forEach((r, i) => {
    const height = 80 * r.charge_micro / max;
    const bar = node('rect', { x: (i + .5) * step - width / 2, y: 86 - height, width, height, rx: 2, fill: 'currentColor' });
    const title = node('title', {});
    title.textContent = [when(r.at), r.model, fmtMicro(r.charge_micro)].join(' · ');
    bar.append(title);
    svg.append(bar);
  });
  return h('section', { class: 'ac-chart ac-card' },
    h('div', {}, h('h2', { text: label }), h('p', { class: 'ac-big tnum', text: fmtMicro(total) }), note('Total charged')),
    h('figure', {}, svg, h('figcaption', {}, 'Charge per request', h('span', { text: 'Newest →' }))));
}

const EFFORT = { none: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
/** ['low', 'high', 'max'] → "Low to Max", every level in its tooltip. */
function effortRange(levels) {
  if (!levels.length) return h('span', { class: 'muted', dataset: { tip: 'This model uses its own default.' }, text: 'Fixed' });
  const names = levels.map((l) => (levels.length === 2 && levels[0] === 'none' && l !== 'none' ? 'On' : EFFORT[l] ?? l));
  return h('span', { dataset: { tip: names.join(', ') }, text: names.length === 1 ? names[0] : names[0] + (names.length === 2 ? ' or ' : ' to ') + names.at(-1) });
}

function catalogView(models, useModel, onCatalog) {
  const search = h('input', { type: 'search', placeholder: 'Search models', 'aria-label': 'Search models' });
  const available = h('input', { type: 'checkbox' });
  const results = h('div', { class: 'ac-groups' });
  const refresh = () => {
    const q = search.value.trim().toLowerCase();
    const list = models.filter((m) => (!available.checked || m.available) &&
      [m.model, m.id, m.tier].some((value) => value?.toLowerCase().includes(q)));
    results.replaceChildren(...(list.length ? groupModels(list).map((g) => h('section', { class: 'ac-results', dataset: { group: g.key } },
      h('div', { class: 'ac-group' }, h('h2', { text: g.title }), note(g.note)),
      table(g.title + ' models', ['Model', 'Input', 'Cached', 'Output', 'Speed', 'Context', 'Reasoning effort', 'Status', 'Use'], g.items.map((m) => [
        h('span', { class: 'ac-model' }, h('span', { text: modelName(m) }), scoreBadge(m), apiId(m.id)),
        fmtMicro(m.price_in_micro), m.price_cached_micro === null ? h('span', { dataset: { tip: 'No cached price: all input costs the input price' }, text: '—' }) : fmtMicro(m.price_cached_micro), fmtMicro(m.price_out_micro),
        m.tps ? h('span', { dataset: { tip: SPEED_NOTE }, text: speedText(m.tps) }) : '—',
        m.context_window ? h('span', { dataset: { tip: num(m.context_window) + ' tokens, input and output together' }, text: contextText(m.context_window) }) : '—',
        effortRange(m.efforts),
        m.available ? h('span', { class: 'ac-ok', text: 'Available' }) : h('span', { class: 'ac-off', text: T.unavailableText(m) }),
        m.available ? h('button', { type: 'button', class: 'btn-ghost btn-sm', 'aria-label': 'Chat with ' + modelName(m), onclick: () => useModel(m.id), text: 'Chat' }) : '—',
      ])))) : [h('p', { class: 'ac-results ac-empty', role: 'status', text: 'No matching models. Try another name or change the filter.' })]));
  };
  search.addEventListener('input', refresh);
  available.addEventListener('change', refresh);
  refresh();
  onCatalog((list) => { models = list; refresh(); }); // new prices, the filters kept
  return [
    note('Prices are per 1 million tokens. Cached is input that repeats the start of a recent request, such as the earlier part of a long chat. A price can change when a provider goes down, is too busy or comes back; a message already sent keeps its price. The number beside a model is its intelligence score (' + INDEX_NAME + '): higher is better. The line under a name is the model ID for the API; a click copies it.'),
    h('div', { class: 'ac-filters' }, search, h('label', {}, available, 'Available only')),
    results,
  ];
}

/**
 * createAccountView({ api, actions, gatewayState }) → { show(section, box), leave() }
 *   actions: signOut (the button), signedOut(text) (the sign-in is over already), openVerify, setAccount(account op result), setTopup(funds can be added with crypto now), setOfferings(list), useModel(id), keepHistory(),
 *            setKeepHistory(on, checkbox), deleteAllConversations
 */
export function createAccountView({ api, actions, gatewayState }) {
  let turn = 0; // a slow answer for a section already left is dropped

  const signedOut = (r) => r.state === 'refused' && r.code === 'auth_failed';
  const problem = (r, retry) => h('div', { class: 'ac-problem', role: 'alert' },
    h('p', { text: r.message }),
    retry ? h('button', { type: 'button', class: 'btn-ghost btn-sm', onclick: retry, text: 'Try again' }) : null);
  const setAccount = (a) => actions.setAccount({ account_id: a.account_id, balance_usd_micro: a.balance_micro, login_methods: a.sign_in_methods });

  /** Show one section: title and "Loading…" at once, then what load() gives. */
  async function show(section, box) {
    // Activity and API availability are detail views within Billing and Models.
    const parent = SECTIONS.find((s) => s.id === section);
    const { detail } = parent;
    const page = detail && location.hash === '#' + section + '/' + detail.id ? detail : parent;
    const { id, name } = page;
    if (page === detail) {
      document.title = name + ' · IDYL';
      document.querySelector('#sections [aria-current]')?.removeAttribute('aria-current');
      document.querySelector('#sections [data-section="' + id + '"]')?.setAttribute('aria-current', 'page');
    }
    const mine = ++turn;
    const { load, render } = screens[id];
    const body = h('div', { class: 'ac-body', 'aria-busy': 'true' }, h('p', { class: 'muted', role: 'status', text: 'Loading…' }));
    box.replaceChildren(h('header', { class: 'ac-head' },
      h('h1', { class: 'ac-title', text: name }),
      id === 'home' ? h('a', { class: 'btn-ghost btn-sm', href: '#chat', text: 'Open chat →' }) : null), body);
    box.dataset.section = id;
    box.scrollTop = 0;
    const again = () => { if (mine === turn) show(section, box); };
    const r = await load();
    if (mine !== turn) return;
    if (signedOut(r)) return actions.signedOut();
    body.removeAttribute('aria-busy');
    body.replaceChildren(...(r.data ? render(r.data, again).filter(Boolean) : [problem(r, again)]));
  }
  /** Leaving: whatever is on screen is gone. */
  function leave() {
    turn++;
    document.querySelector('#view-account')?.replaceChildren();
  }

  const usageTable = (rows) => table('Requests and charges', ['When', 'Model', 'Tokens in / out', 'Result', 'Charged'], rows.map((r) => [
    when(r.at), r.api_key_id ? h('span', {}, r.model, h('small', { class: 'ac-cached muted', text: `API key: ${r.key_name}` })) : r.model, h('span', {}, `${num(r.tokens_in)} / ${num(r.tokens_out)}`, r.tokens_cached > 0 ? h('small', { class: 'ac-cached muted', text: `${num(r.tokens_cached)} cached` }) : null),
    h('span', { class: r.outcome === 'settled' ? 'ac-ok' : 'ac-warn', text: OUTCOME[r.outcome] ?? r.outcome }), `${fmtMicro(r.charge_micro)}${r.refund_pending ? ' (may be reduced)' : ''}`,
  ]));
  /** `add`: how balance is added: null = by email request (no crypto top-ups here), 'link' = to Billing, 'here' = in the card below. */
  const balanceCard = (a, add = null) => h('section', { class: 'ac-card ac-balance' }, horizon(),
    h('h2', { text: 'Available balance' }),
    h('p', { class: 'ac-big tnum', text: a.owed_micro ? `−${fmtMicro(a.owed_micro)}` : fmtMicro(a.balance_micro) }),
    a.owed_micro ? h('p', { class: 'tu-note', role: 'status', text: `A payment that had been credited early did not arrive after all and was taken back. Paid requests work again once you add more than ${fmtMicro(a.owed_micro)}.` }) : null,
    add === 'link' ? h('a', { class: 'btn-gold btn-sm', href: '#billing', text: 'Add funds →' })
      : add === 'here' ? null
        : [h('a', { class: 'btn-gold btn-sm', href: a.request_balance_url, text: 'Request balance ↗' }), note('Beta credit is available by email request.')]);
  const addedCard = (credits, more, folded) => (folded
    ? (...body) => h('details', { class: 'ac-card tu-folded' }, h('summary', { text: 'Everything added to your balance' }), note('The payments above and any beta credit, in dollars.'), ...body)
    : (...body) => card('Balance added', ...body))(credits.length ? table('Balance added', ['When', 'Amount'], credits.map((c) => [when(c.at), fmtMicro(c.amount_micro) + (!c.taken_back_micro ? '' : c.taken_back_micro >= c.amount_micro ? ' (taken back)' : ` (${fmtMicro(c.taken_back_micro)} taken back)`)])) : note('Nothing added yet.'),
    more ? note('Only the newest are shown.') : null);

  /** Billing's history: its own loading, empty, error and "Show older". */
  function usageList(firstPage) {
    const list = h('div', { id: 'usage' }, h('p', { class: 'muted', role: 'status', text: 'Loading…' }));
    const rows = [];
    const mine = turn;
    async function more(cursor, page) {
      const r = page ? { data: page } : await api.getUsage({ cursor });
      if (mine !== turn) return;
      if (signedOut(r)) return actions.signedOut();
      const shown = rows.concat(r.data?.requests ?? []);
      const table0 = shown.length ? usageTable(shown) : null;
      if (!r.data) return list.replaceChildren(...[table0, problem(r, () => more(cursor))].filter(Boolean));
      rows.push(...r.data.requests);
      const older = r.data.cursor;
      list.replaceChildren(...[
        table0 ?? note(older ? 'No requests in the latest days.' : 'No requests yet.'),
        older ? h('button', { type: 'button', class: 'btn-ghost btn-sm', onclick: (ev) => { ev.target.disabled = true; more(older); }, text: 'Show older' }) : null,
      ].filter(Boolean));
    }
    more(null, firstPage);
    return list;
  }

  function endAll() {
    const out = h('div');
    const btn = h('button', { type: 'button', id: 'sign-out-all', class: 'btn-ghost btn-sm', text: 'Sign out everywhere' });
    btn.addEventListener('click', async () => {
      if (!globalThis.confirm('Sign out everywhere? Every app and browser signed in to this account, this one too, has to sign in again.')) return;
      btn.disabled = true;
      const r = await api.signOutEverywhere();
      if (r.data) return actions.signedOut(T.SIGNED_OUT);
      if (signedOut(r)) return actions.signedOut();
      btn.disabled = false;
      out.replaceChildren(problem(r));
    });
    return [btn, out];
  }

  let showCatalog = () => {}; // the open Models page's own update
  const screens = {
    home: {
      load: () => api.getHome(),
      render: ({ account: a, topup, recent, older, summary: s }) => {
        actions.setTopup(topup);
        setAccount(a);
        const least = s.complete ? '' : 'at least ';
        return [
          h('div', { class: 'ac-overview' }, balanceCard(a, topup ? 'link' : null),
            card(h('span', { class: 'ac-heading' }, 'Last ' + s.days + ' days', h('a', { href: '#billing/activity', text: 'Activity →' })),
              facts([['Requests', least + num(s.requests)], ['Charged', least + fmtMicro(s.charge_micro)]]))),
          card(h('span', { class: 'ac-heading' }, 'Recent requests', h('a', { href: '#billing/activity', text: 'View all →' })),
            recent.length ? usageTable(recent) : h('div', { class: 'ac-empty' },
              h('strong', { text: older ? 'No requests in the latest days.' : 'No requests yet.' }),
              note('Your model, token counts and charges will appear here.'),
              h('a', { href: '#chat', text: 'Start a chat →' }))),
          h('div', { class: 'ac-account' }, h('span', { class: 'muted', text: 'Account ID' }),
            h('span', { class: 'mono', text: a.account_id }), copyButton(a.account_id),
            h('a', { href: T.DESKTOP_URL, target: '_blank', rel: 'noopener noreferrer', text: 'Get IDYL Desktop ↗' })),
        ];
      },
    },
    models: {
      load: () => api.listModels(),
      render: ({ models, offerings }) => {
        actions.setOfferings(offerings);
        return models.length ? catalogView(models, actions.useModel, (fn) => { showCatalog = fn; }) : [note('No models are offered right now.')];
      },
    },
    activity: {
      load: () => api.getUsage(),
      render: (page) => [chargeChart(page.requests), card('Request history', note('Token counts and charges are shown without your messages or replies.'), usageList(page))],
    },
    keys: {
      load: () => api.listKeys(),
      render: (d, refresh) => {
        const mine = turn;
        // for the page's own later calls: true when it was left meanwhile, or the sign-in is over
        const guard = (r) => mine !== turn || (signedOut(r) && (actions.signedOut(), true));
        return keysScreen({ api, ui: { card, note, table, copyButton, when, problem, guard } }, d, refresh);
      },
    },
    limits: {
      load: () => api.getLimits(),
      render: (l) => [
        card('Requests', facts([
          ['Requests per minute', num(l.requests_per_minute)], ['Account operations per minute', num(l.account_ops_per_minute)], ['Requests at the same time', num(l.concurrent_requests)],
          ['Longest wait for the first word', duration(l.first_token_timeout_ms)], ['Longest answer', duration(l.total_timeout_ms)],
          ['Largest request', `${num(l.max_request_bytes / (1024 * 1024))} MB`],
        ]), note(`For the whole account: this page, IDYL Desktop and all API keys together.${l.api_keys_requests_per_minute ? ` API keys can use up to ${num(l.api_keys_requests_per_minute)} of the requests a minute and ${num(l.api_keys_concurrent_requests)} at the same time, so there is always room for you.` : ''}`)),
        card('Spending', facts([
          ['Cap of a new web chat', fmtMicro(DEFAULT_CAP)],
          ['Caps to choose from', CAP_CHOICES.map((c) => (c === NO_LIMIT ? 'no limit' : fmtMicro(c))).join(', ')],
          ['Whole account', 'Never more than your balance'],
        ]), note('Change a conversation’s cap below the message box in Chat, and a key’s monthly limit under API keys.')),
        card('Account', facts([['Active API keys', `up to ${num(l.active_api_keys)}`], ['A sign-in lasts', `up to ${num(Math.round(l.session_ttl_ms / 86_400_000))} days`]])),
      ],
    },
    billing: {
      load: () => api.getBilling(),
      render: ({ account: a, credits, more, topup }, again) => {
        actions.setTopup(topup.enabled && topup.up);
        setAccount(a);
        const mine = turn;
        const add = topup.enabled && topup.up ? 'here' : null;
        let balance = balanceCard(a, add);
        let added = addedCard(credits, more, add === 'here');
        const crypto = createTopupView({
          api, terms: a.terms, table, again, alive: () => mine === turn, signedOut: () => actions.signedOut(),
          onCredited: async () => {
            const r = await api.getBilling();
            if (mine !== turn || !r.data) return;
            setAccount(r.data.account);
            const fresh = [balanceCard(r.data.account, add), addedCard(r.data.credits, r.data.more, add === 'here')];
            fresh[1].open = added.open;
            balance.replaceWith(fresh[0]);
            added.replaceWith(fresh[1]);
            [balance, added] = fresh;
          },
        });
        return [
          balance,
          ...crypto.cards(topup),
          added,
          card('Charges', note('Each row shows a request and its cost. IDYL keeps no prompt or answer.'), usageList()),
        ];
      },
    },
    settings: {
      load: () => api.getSettings(),
      render: ({ account: a, sessions, more }) => {
        setAccount(a);
        const verified = gatewayState().state === 'verified';
        return [
          card('Sign-in', facts([['Sign-in method', a.sign_in_methods.map((m) => METHOD[m] ?? m).join(', ')], ['Account ID', h('span', { class: 'mono', text: a.account_id })]]),
            note(T.RECOVERY_NOTICE), h('button', { type: 'button', id: 'sign-out', class: 'btn-ghost btn-sm', onclick: actions.signOut, text: 'Sign out' })),
          card('Active sign-ins', table('Active sign-ins', ['Signed in', 'Ends', 'Where'], sessions.map((s) => [when(s.signed_in_at), when(s.expires_at), s.current ? 'This tab' : 'Another sign-in'])),
            note(more ? 'Only the newest are shown. ' : null, 'IDYL does not record the device or address of a sign-in. “Sign out” ends the one of this tab; “Sign out everywhere” ends all of them at once.'), endAll()),
          card('This browser',
            h('label', { class: 'wc-keep' }, h('input', { type: 'checkbox', id: 'keep-history', checked: actions.keepHistory(), onchange: (e) => actions.setKeepHistory(e.target.checked, e.target) }), ' Keep conversations in this browser'),
            note(T.HISTORY_NOTE), h('button', { type: 'button', class: 'wc-link', onclick: actions.deleteAllConversations, text: 'Delete all conversations' })),
          card('Gateway check', h('p', { text: verified ? 'This page verified IDYL’s gateway before sending anything.' : 'The gateway is not verified.' }),
            h('button', { type: 'button', class: 'btn-ghost btn-sm', onclick: actions.openVerify, text: 'What this page checks' })),
        ];
      },
    },
  };

  return { show, leave, setCatalog: (offerings) => showCatalog(modelsOf(offerings)) };
}
