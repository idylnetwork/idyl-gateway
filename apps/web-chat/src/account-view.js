// The account console's screens: markup only. Data and refusals come from account-api.js, looks from
// styles/account.css (classes ac-*). Each screen: what it showed last, then only what is different; "Loading…" when nothing is
// known yet, and the message with "Try again".
import { h, fmtMicro, fmtBalance, fmtOwed, scoreBadge, copyValue, partHead } from './dom.js';
import { createTopupView } from './topup-view.js';
import { SIMPLE_TASK, simpleTierHint, simpleName } from './picker.js';
import { trialHas, trialStatus } from './trial.js';
import { CAP_CHOICES, DEFAULT_CAP, NO_LIMIT } from './chat.js';
import { headerAccount, modelsOf, topupWord } from './account-api.js';
import { dictationState } from './dictation.js';
import * as T from './text.js';
import { keysScreen } from './keys-view.js';
import { redrawn, redrawnIn } from './patch.js';
import { INDEX_NAME, SECTIONS as PARTS, OPEN_YES, contextText, groupModels, isOpen, modelName } from './model-info.js';

export const SECTIONS = Object.freeze([
  { id: 'home', name: 'Home' }, { id: 'chat', name: 'Chat' }, { id: 'models', name: 'Models', detail: { id: 'keys', name: 'API keys' } },
  { id: 'limits', name: 'Limits' }, { id: 'billing', name: 'Billing', detail: { id: 'activity', name: 'Activity' } }, { id: 'settings', name: 'Settings' },
]);
/** The section an address #part names; Home for none or an unknown one. */
const named = (hash) => { const id = String(hash || '').replace(/^#/, ''); return SECTIONS.find((s) => s.id === id || (s.detail && id === s.id + '/' + s.detail.id)); };
export const isSection = (hash) => Boolean(named(hash));
export const sectionOf = (hash) => named(hash)?.id ?? 'home';

/** An open section asks again after this long: a key revoked or a charge made elsewhere does not stand for long. */
const OPEN_EVERY = 60_000;
/** Holds the place of something that is not there. */
const none = () => h('div', { hidden: true });
const METHOD = { wallet: 'Solana wallet', email: 'Email', google: 'Google', passkey: 'Passkey' };
const OUTCOME = { settled: 'Answered', unverified: 'Answered, unverified', refused: 'Refused', restart: 'Interrupted' };
const when = (ms) => (Number.isNaN(new Date(ms).getTime()) ? '' : new Date(ms).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }));
const num = (n) => n.toLocaleString('en-US');
const duration = (ms) => (ms % 60_000 === 0 && ms > 60_000 ? `${ms / 60_000} minutes` : `${ms / 1000} seconds`);

const card = (title, ...body) => h('section', { class: 'ac-card' }, h('h2', {}, title), ...body);
const note = (...text) => h('p', { class: 'muted' }, ...text);
/** R12, R-K3: who serves this page, and the way to more. In Settings and in "What this page checks". */
export const codeLabel = () => [T.WEB_LABEL, ' ', h('a', { href: T.DESKTOP_URL, target: '_blank', rel: 'noopener noreferrer', text: 'Get IDYL Desktop' })];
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

function chargeChart(requests, usageName) {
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
    title.textContent = [when(r.at), usageName(r), fmtMicro(r.charge_micro)].join(' · ');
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

/** Same groups and consent flow as Chat. Only the button, never the visible name, identifies a route. */
function simpleCatalog(models, actions) {
  const groups = groupModels(models.filter(simpleName));
  return [
    h('div', { class: 'ac-filters' },
      h('button', { type: 'button', class: 'btn-ghost btn-sm', dataset: { showPro: '' }, onclick: actions.showPro, text: 'Switch to Pro' }),
      note('See all models, their names and token prices.')),
    groups.length ? h('div', { class: 'ac-groups' }, groups.map((g, i) => [
      groups[i - 1]?.section !== g.section ? partHead(g.section, { role: 'heading', 'aria-level': 2 }, true) : null,
      h('section', { class: 'ac-results', dataset: { group: g.key } },
        h('div', { class: 'ac-group' }, h('h2', { text: g.title }), note(simpleTierHint(g.key))),
        table(`${PARTS[g.section].title}: ${g.title} models`, ['Model', 'Good for', 'Status', 'Use'], g.items.map((m) => [
          h('span', { class: 'ac-model ac-alias', text: simpleName(m) }), SIMPLE_TASK[simpleName(m)],
          m.available ? h('span', { class: 'ac-ok', text: 'Available' }) : h('span', { class: 'ac-off', text: T.unavailableText(m) }),
          m.available ? h('button', { type: 'button', class: 'btn-ghost btn-sm', 'aria-label': `Chat with ${simpleName(m)}, ${PARTS[g.section].title}, ${g.title}`, dataset: { offering: m.id }, onclick: () => actions.useModel(m.id), text: 'Chat' }) : '—',
        ]))),
    ])) : note('No Simple models are available right now.'),
  ];
}

/** dictation(): dictationState(), or null. */
function catalogView(models, useModel, dictation) {
  const search = h('input', { type: 'search', placeholder: 'Search models', 'aria-label': 'Search models' });
  const available = h('input', { type: 'checkbox' });
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const list = models.filter((m) => (!available.checked || m.available) &&
      [m.model, m.id, m.tier].some((value) => value?.toLowerCase().includes(q)));
    const inParts = models.some(isOpen); // else there is one kind, and nothing to tell apart
    const tip = (g) => (inParts ? { dataset: { tip: PARTS[g.section].tip } } : {});
    return h('div', { class: 'ac-groups' }, list.length ? groupModels(list).map((g, i, all) => [inParts && all[i - 1]?.section !== g.section ? partHead(g.section, { role: 'heading', 'aria-level': 2 }) : null, h('section', { class: 'ac-results', dataset: { group: g.key } },
      h('div', { class: 'ac-group' }, h('h2', { text: g.title }), g.note ? note(g.note) : null),
      table(`${inParts ? `${PARTS[g.section].title}: ` : ''}${g.title} models`, ['Model', 'Input', 'Cached', 'Output', 'Context', 'Reasoning effort', 'Status', 'Use'], g.items.map((m) => [
        h('span', { class: 'ac-model' }, h('span', { text: modelName(m), ...tip(g) }), scoreBadge(m), copyValue(m.id)),
        fmtMicro(m.price_in_micro), m.price_cached_micro === null ? h('span', { dataset: { tip: 'No cached price: all input costs the input price' }, text: '—' }) : fmtMicro(m.price_cached_micro), fmtMicro(m.price_out_micro),
        m.context_window ? h('span', { dataset: { tip: num(m.context_window) + ' tokens, input and output together' }, text: contextText(m.context_window) }) : '—',
        effortRange(m.efforts),
        m.available ? h('span', { class: 'ac-ok', text: 'Available' }) : h('span', { class: 'ac-off', text: T.unavailableText(m) }),
        m.available ? h('button', { type: 'button', class: 'btn-ghost btn-sm', 'aria-label': 'Chat with ' + modelName(m), dataset: { offering: m.id }, onclick: () => useModel(m.id), text: 'Chat' }) : '—',
      ])))]) : h('p', { class: 'ac-results ac-empty', role: 'status', text: 'No matching models. Try another name or change the filter.' }));
  };
  const spoken = h('p', { id: 'dictation-price', class: 'muted' });
  const priced = () => { const d = dictation(); spoken.hidden = !d?.available; spoken.textContent = d?.available ? T.DICTATION_PRICE(d.line) : ''; };
  priced();
  const results = redrawn(draw());
  const refresh = () => { priced(); results.update(draw()); };
  search.addEventListener('input', refresh);
  available.addEventListener('change', refresh);
  const nodes = [
    note('Prices are per 1 million tokens. Cached is input that repeats the start of a recent request, such as the earlier part of a long chat. A price can change when a provider goes down, is too busy or comes back; a message already sent keeps its price. The number beside a model is its intelligence score (' + INDEX_NAME + '): higher is better. The line under a name is the model ID for the API; a click copies it.'),
    spoken,
    h('div', { class: 'ac-filters' }, search, h('label', {}, available, 'Available only')),
    results.el,
  ];
  return { nodes, update: (d) => { models = d.models; refresh(); } }; // new prices, the filters kept
}

/**
 * createAccountView({ api, actions, gatewayState }) → { show(section, box), leave(), forget() (signed out), changed(balance?, owed?) (after an answer), setCatalog(offerings) }
 *   actions: signOut (the button), signedOut(text, everywhere) (the sign-in is over already), signInKept() (for this browser, not this tab only), openVerify, setAccount(account op result), setTopup(api.getTopup's word), setOfferings(list), offerings() (the list the chat has), simpleModels(), showPro(), useModel(id), openTaken() (the yes to models that are not private was taken back), keepHistory(),
 *            setKeepHistory(on, checkbox), deleteAllConversations
 */
export function createAccountView({ api, actions, gatewayState }) {
  let turn = 0; // a slow answer for a section already left is not drawn
  let who = 0; // counts the accounts: an answer to the one before is dropped
  let changes = 0; // counts what may have changed the balance, the charges or the keys; an answer asked for before is not the last word
  let open = null; // the section on screen: { id, refresh, redraw, onCatalog? }
  /** What each section showed last, for this account only and only in memory: { data, at, old }; old: known to have changed since. */
  const kept = new Map();

  const signedOut = (r) => r.state === 'refused' && r.code === 'auth_failed';
  const problem = (r, retry) => h('div', { class: 'ac-problem', role: 'alert' },
    h('p', { text: r.message }),
    retry ? h('button', { type: 'button', class: 'btn-ghost btn-sm', onclick: retry, text: 'Try again' }) : null);
  const setAccount = (a) => actions.setAccount(headerAccount(a));

  /** A fresh answer: kept for the next visit, and the account in it for every section and the top line. */
  function take(id, data, from) {
    if (from !== changes && kept.has(id)) return; // asked before the last change: asked again
    kept.set(id, { data, at: Date.now(), old: from !== changes });
    if (from !== changes) return;
    screens[id].took?.(data);
    if (!data.account) return;
    for (const k of kept.values()) if (k.data.account) k.data = { ...k.data, account: data.account };
    setAccount(data.account);
  }

  /** Something was charged, credited or changed. `balance`: the new one, when it is known; `owed`: what is owed with it. */
  function changed(balance = null, owed = 0) {
    changes++;
    api.changed();
    for (const [id, k] of kept) {
      if (id === 'models' || id === 'limits') continue;
      k.old = true;
      if (balance !== null && k.data.account) k.data = { ...k.data, account: { ...k.data.account, balance_micro: balance, owed_micro: owed } };
    }
    open?.refresh();
  }

  /** Show one section: at once with what it showed last, then what the gateway says now; "Loading…" only when nothing is known. */
  function show(section, box) {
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
    const screen = screens[id];
    if (screen.seed && !kept.has(id)) { const data = screen.seed(); if (data) kept.set(id, { data, at: Date.now(), old: false }); }
    const fresh = h('p', { class: 'ac-fresh muted' });
    const say = (...what) => fresh.replaceChildren(...what);
    const body = h('div', { class: 'ac-body' });
    box.replaceChildren(h('header', { class: 'ac-head' },
      h('h1', { class: 'ac-title', text: name }), fresh,
      id === 'home' ? h('a', { class: 'btn-ghost btn-sm', href: '#chat', text: 'Open chat →' }) : null), body);
    box.dataset.section = id;
    delete box.dataset.fresh;
    box.scrollTop = 0;

    let update = null;
    function draw(data) {
      if (update) return update(data);
      const drawn = screen.render(data, refresh); // its nodes, or { nodes, update } when it draws new data itself
      body.removeAttribute('aria-busy');
      if (!Array.isArray(drawn)) {
        body.replaceChildren(...drawn.nodes.filter(Boolean));
        update = drawn.update;
        return;
      }
      const redraw = redrawnIn(body, drawn.filter(Boolean));
      update = (d) => {
        const next = screen.render(d, refresh);
        if (Array.isArray(next)) return redraw(next.filter(Boolean));
        update = null;
        draw(d);
      };
    }
    let reading = null;
    let again = false;
    /** Asks again; `change(data)`: what is known to be different already. */
    function refresh(change) {
      if (mine !== turn) return;
      if (typeof change === 'function' && kept.has(id)) {
        changes++;
        api.changed();
        const k = kept.get(id);
        Object.assign(k, { data: change(k.data), old: true });
      }
      if (kept.has(id)) draw(kept.get(id).data);
      if (reading) { again = true; return; }
      reading = (async () => { do { again = false; await read(); } while (again && mine === turn); })().finally(() => { reading = null; });
    }
    async function read() {
      const [from, account, had] = [changes, who, kept.get(id)];
      const slow = had ? setTimeout(() => { if (mine === turn) say('Updating…'); }, had.old ? 0 : 400) : null;
      const r = await screen.load();
      clearTimeout(slow);
      if (account !== who) return;
      if (r.data) take(id, r.data, from);
      if (mine !== turn) return;
      if (signedOut(r)) return actions.signedOut();
      box.dataset.fresh = '';
      if (r.data) {
        draw(kept.get(id).data);
        if (from !== changes) again = true;
        else say();
      } else if (kept.has(id)) {
        say(h('span', { role: 'status', text: `Not updated since ${new Date(kept.get(id).at).toLocaleTimeString('en-US', { timeStyle: 'short' })}.` }), ' ', h('button', { type: 'button', class: 'wc-link', onclick: () => refresh(), text: 'Try again' }));
      } else {
        body.removeAttribute('aria-busy');
        body.replaceChildren(problem(r, () => { loading(); refresh(); }));
      }
    }
    function loading() {
      body.setAttribute('aria-busy', 'true');
      body.replaceChildren(h('p', { class: 'muted', role: 'status', text: 'Loading…' }));
    }
    open = { id, refresh, redraw: () => draw(kept.get(id).data) };
    if (!kept.has(id)) loading();
    refresh();
  }
  setInterval(() => { if (!document.hidden) open?.refresh(); }, OPEN_EVERY);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) open?.refresh(); });

  /** Leaving: whatever is on screen is gone. */
  function leave() {
    turn++;
    open = null;
    document.querySelector('#view-account')?.replaceChildren();
  }
  /** Signed out: what was known of the account is gone too. */
  function forget() {
    who++;
    kept.clear();
    usageNow = null;
    api.forget();
    leave();
  }

  const pieces = (n, one, many) => `${num(n)} ${n === 1 ? one : many}`;
  // Activity may include an old model or an API request. Keep the records intact for Pro.
  const usageName = (r) => {
    if (!actions.simpleModels?.()) return r.model;
    if (r.images != null) return r.images ? 'Pictures' : r.model; // none came: which way it was asked for
    if (r.searches != null) return 'Web search';
    if (r.dictations) return 'Dictation';
    const match = actions.offerings().find((o) => o.id === r.model || modelName(o) === r.model);
    return simpleName(match) ?? 'Pro model';
  };
  const usageTable = (rows) => table('Requests and charges', ['When', 'Model', 'Tokens in / out', 'Result', 'Charged'], rows.map((r) => [
    when(r.at), r.api_key_id ? h('span', {}, usageName(r), h('small', { class: 'ac-cached muted', text: `API key: ${r.key_name}` })) : usageName(r), r.searches != null ? pieces(r.searches, 'search', 'searches') : r.images != null ? pieces(r.images, 'picture', 'pictures') : r.dictations ? pieces(r.dictations, 'dictation', 'dictations') : h('span', {}, `${num(r.tokens_in)} / ${num(r.tokens_out)}`, r.tokens_cached > 0 ? h('small', { class: 'ac-cached muted', text: `${num(r.tokens_cached)} cached` }) : null),
    h('span', { class: r.outcome === 'settled' ? 'ac-ok' : 'ac-warn', text: r.no_picture ? 'Answered in words' : OUTCOME[r.outcome] ?? r.outcome }), `${fmtMicro(r.charge_micro)}${r.refund_pending ? ' (may be reduced)' : ''}`,
  ]));
  /** `add`: how balance is added: 'link' = in Billing, 'paused' = there, but it is credited later, 'here' = in the card below, null = not now. */
  const balanceCard = (a, add = null) => h('section', { class: `ac-card ac-balance${add === 'link' || add === 'here' ? '' : ' has-note'}` }, horizon(),
    h('h2', { text: 'Available balance' }),
    h('p', { class: 'ac-big tnum', text: fmtBalance(a.owed_micro ? -a.owed_micro : a.balance_micro) }),
    a.trial ? note(h('a', { href: '#chat', text: trialStatus(a.trial) + ' →' })) : null,
    a.owed_micro ? h('p', { class: 'tu-note', role: 'status', text: `A payment that had been credited early did not arrive after all and was taken back. Paid requests work again once you add more than ${fmtOwed(a.owed_micro)}.` }) : null,
    add === 'link' ? h('a', { class: 'btn-gold btn-sm', href: '#billing', text: 'Top up →' })
      : add === 'paused' ? note(T.CREDIT_PAUSED, ' ', h('a', { href: '#billing', text: 'Billing →' }))
      : add === 'here' ? null
        : note(T.TOPUP_AWAY));
  const addedCard = (credits, more, folded) => (folded
    ? (...body) => h('details', { class: 'ac-card tu-folded' }, h('summary', { text: 'Everything added to your balance' }), note('The payments above and any credit from IDYL, in dollars.'), ...body)
    : (...body) => card('Balance added', ...body))(credits.length ? table('Balance added', ['When', 'Amount'], credits.map((c) => [when(c.at), fmtMicro(c.amount_micro) + (c.bonus ? ' bonus' : '') + (!c.taken_back_micro ? '' : c.taken_back_micro >= c.amount_micro ? ' (taken back)' : ` (${fmtMicro(c.taken_back_micro)} taken back)`)])) : note('Nothing added yet.'),
    more ? note('Only the newest are shown.') : null);

  /** The exact totals the gateway gave with the account, in a sentence; nothing from one that does not say. */
  const inAll = (u) => (u.requests === null ? `${fmtMicro(u.charged_micro)} charged in total.` : `In total ${num(u.requests)} ${u.requests === 1 ? 'request' : 'requests'}, ${fmtMicro(u.charged_micro)} charged.`);
  const totals = (a, more = '') => (a?.usage ? h('p', { class: 'ac-totals' }, h('strong', { class: 'tnum', text: inAll(a.usage) }), h('span', { class: 'muted', text: ` ${T.TOTALS_NOTE}${more}` })) : none());
  /** Home's card: the last days, and in total. */
  const usageCard = ({ usage: u }) => {
    const r = u?.recent;
    const link = h('a', { href: '#billing/activity', text: 'Activity →' });
    if (!u) return card(h('span', { class: 'ac-heading' }, 'Activity', link), note('Every request and its cost is listed there.'));
    return card(h('span', { class: 'ac-heading' }, r ? `Last ${r.days} days` : 'In total', link),
      facts(r ? [['Requests', num(r.requests)], ['Charged', fmtMicro(r.charged_micro)]] : [...(u.requests === null ? [] : [['Requests', num(u.requests)]]), ['Charged', fmtMicro(u.charged_micro)]]),
      r ? totals({ usage: u }, ' Days are in UTC.') : note(T.TOTALS_NOTE));
  };

  /** The history of requests: { el, got(answer) }. A newer first page goes on top of what is shown, older pages stay; its own loading, empty, error and "Show older". */
  function usageList(page) {
    const mine = turn;
    let rows = [];
    let older = null;
    let trouble = null; // { r, retry }
    let loaded = false;
    const nodes = () => h('div', { id: 'usage' },
      rows.length ? usageTable(rows) : loaded ? note(older ? 'No requests in the latest days.' : 'No requests yet.') : trouble ? null : h('p', { class: 'muted', role: 'status', text: 'Loading…' }),
      trouble ? problem(trouble.r, trouble.retry) : null,
      older && !trouble ? h('button', { type: 'button', class: 'btn-ghost btn-sm', onclick: (ev) => { ev.target.disabled = true; more(); }, text: 'Show older' }) : null);
    const took = (p) => {
      const ids = new Set(p.requests.map((r) => r.id));
      if (rows.some((r) => ids.has(r.id))) rows = [...p.requests, ...rows.filter((r) => !ids.has(r.id))];
      else [rows, older] = [p.requests, p.cursor];
      loaded = true;
    };
    async function more() {
      const r = await api.getUsage({ cursor: older });
      if (mine !== turn) return;
      if (signedOut(r)) return actions.signedOut();
      trouble = r.data ? null : { r, retry: more };
      if (r.data) {
        rows = rows.concat(r.data.requests);
        older = r.data.cursor;
      }
      list.update(nodes());
      const b = list.el.querySelector(':scope > button');
      if (b) b.disabled = false;
    }
    if (page) took(page);
    const list = redrawn(nodes());
    return {
      get el() { return list.el; },
      got(r) {
        if (mine !== turn) return;
        if (signedOut(r)) return actions.signedOut();
        if (r.data) took(r.data);
        trouble = r.data ? null : { r, retry: () => readUsage() };
        list.update(nodes());
      },
    };
  }
  let usageNow = null; // the last answer, until the next question
  let onUsage = () => {};
  /** The newest requests for Billing, asked together with the rest of it; kept as Activity's too. */
  async function readUsage() {
    const [from, account] = [changes, who];
    usageNow = null;
    const r = await api.getUsage();
    if (account !== who) return;
    if (r.data) take('activity', r.data, from);
    usageNow = r;
    onUsage(r);
  }

  function endAll() {
    const out = h('div');
    const btn = h('button', { type: 'button', id: 'sign-out-all', class: 'btn-ghost btn-sm', text: 'Sign out everywhere' });
    btn.addEventListener('click', async () => {
      if (!globalThis.confirm('Sign out everywhere? Every app and browser signed in to this account, this one too, has to sign in again.')) return;
      btn.disabled = true;
      const account = who;
      const r = await api.signOutEverywhere();
      if (account !== who) return; // that account left this tab meanwhile: another one is not signed out for it
      if (r.data) return actions.signedOut(T.SIGNED_OUT, true);
      if (signedOut(r)) return actions.signedOut();
      btn.disabled = false;
      out.replaceChildren(problem(r));
    });
    return [btn, out];
  }

  const screens = {
    home: {
      load: () => api.getHome(),
      took: ({ topup }) => actions.setTopup(topup),
      render: ({ account: a, topup, recent, older }) => [
        h('div', { class: 'ac-overview' }, balanceCard(a, topup === 'paused' ? 'paused' : topup ? 'link' : null),
          usageCard(a)),
        card(h('span', { class: 'ac-heading' }, 'Recent requests', h('a', { href: '#billing/activity', text: 'View all →' })),
          recent.length ? usageTable(recent) : h('div', { class: 'ac-empty' },
            h('strong', { text: older ? 'No requests in the latest days.' : 'No requests yet.' }),
            note('Your model, token counts and charges will appear here.'),
            h('a', { href: '#chat', text: 'Start a chat →' }))),
        h('div', { class: 'ac-account' }, h('span', { class: 'muted', text: 'Account ID' }),
          copyValue(a.account_id),
          h('a', { href: T.DESKTOP_URL, target: '_blank', rel: 'noopener noreferrer', text: 'Get IDYL Desktop ↗' })),
      ],
    },
    models: {
      seed: () => { const offerings = actions.offerings(); return offerings.length ? { models: modelsOf(offerings), offerings } : null; }, // the chat reads the same list
      load: () => api.listModels(),
      took: ({ offerings }) => {
        actions.setOfferings(offerings);
        open?.onCatalog?.(); // Models may have finished loading after the user returned to Billing.
      },
      render: ({ models }) => actions.simpleModels?.() ? simpleCatalog(models, actions) : (models.length ? catalogView(models, actions.useModel, () => dictationState(api.dictation())) : [note('No models are offered right now.')]),
    },
    activity: {
      load: () => api.getUsage(),
      render: (page) => {
        const chart = redrawn(chargeChart(page.requests, usageName) ?? none());
        const list = usageList(page);
        const sum = redrawn(totals(page.account));
        return {
          nodes: [chart.el, card('Request history', note('Token counts and charges are shown without your messages or replies.'), sum.el, list.el)],
          update: (p) => { chart.update(chargeChart(p.requests, usageName) ?? none()); sum.update(totals(p.account)); list.got({ data: p }); },
        };
      },
    },
    keys: {
      load: () => api.listKeys(),
      render: (d, refresh) => {
        const mine = turn;
        // for the page's own later calls: true when it was left meanwhile, or the sign-in is over
        const guard = (r) => mine !== turn || (signedOut(r) && (actions.signedOut(), true));
        return keysScreen({ api, ui: { card, note, table, copyButton, when, problem, guard, openModels: actions.offerings().some(isOpen) } }, d, refresh);
      },
    },
    limits: {
      load: () => api.getLimits(),
      render: (l) => [
        card('Requests', facts([
          ['Requests per minute', num(l.requests_per_minute)], ['Account operations per minute', num(l.account_ops_per_minute)], ['Requests at the same time', num(l.concurrent_requests)],
          ['Longest wait for the first word', duration(l.first_token_timeout_ms)], ...(l.answer_max_tokens ? [['Longest answer', `up to ${num(l.answer_max_tokens)} tokens, no time limit`], ['Ends an answer early', `${duration(l.silence_timeout_ms)} without a word from the model`]] : []), // a gateway before v0.24 says neither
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
      load: () => { readUsage(); return api.getBilling(); }, // together
      took: ({ topup }) => actions.setTopup(topupWord(topup)),
      render: (first, refresh) => {
        const mine = turn;
        let drawn = null; // which cards for adding balance are on screen, and by what answer
        // R-FC6. A catalog can arrive after Billing opens or while someone is entering an amount.
        const updateEstimate = () => {
          const o = actions.offerings().find((o) => o.available && !isOpen(o) && o.tier === 'standard'
            && o.id === o.model + '-standard' && simpleName(o) === 'Everyday');
          drawn.view.setEverydayPrice(o?.price_in, o?.price_out, !actions.simpleModels());
        };
        open.onCatalog = updateEstimate;
        const addCards = ({ account: { terms }, topup }) => {
          const now = JSON.stringify([terms, topup], (k, v) => (k === 'price' ? undefined : v)); // a price moves all the time: the open address reads it itself
          if (drawn?.now === now || (drawn && !drawn.view.idle())) return; // never under somebody's hands
          const me = { now, view: null, cards: null };
          me.view = createTopupView({ api, terms, table, again: refresh, alive: () => mine === turn && drawn === me, signedOut: () => actions.signedOut(), onCredited: () => changed() });
          const before = drawn?.cards;
          drawn = me;
          me.cards = me.view.cards(topup);
          updateEstimate();
          if (!before) return;
          before[0].before(...me.cards);
          for (const c of before) c.remove();
        };
        const addedNow = ({ credits, more, topup }) => addedCard(credits, more, topup.enabled && topup.up); // folded: the payments stand above it
        addCards(first);
        const balance = redrawn(balanceCard(first.account, 'here'));
        const added = redrawn(addedNow(first));
        const sum = redrawn(totals(first.account));
        const list = usageList(kept.get('activity')?.data);
        onUsage = list.got;
        if (usageNow) list.got(usageNow);
        return {
          nodes: [balance.el, ...drawn.cards, added.el, card('Charges', note('Each row shows a request and its cost. IDYL keeps no prompt or answer.'), sum.el, list.el)],
          update: (d) => {
            balance.update(balanceCard(d.account, 'here'));
            sum.update(totals(d.account));
            addCards(d);
            added.update(addedNow(d));
          },
        };
      },
    },
    settings: {
      load: () => api.getSettings(),
      render: ({ account: a, sessions, more }, refresh) => {
        const verified = gatewayState().state === 'verified';
        /** Takes the yes back (R-O4): the next use asks again. */
        async function stopOpen(btn) {
          const mine = turn;
          btn.disabled = true;
          const r = await api.openConsent(null);
          if (r.data) actions.openTaken();
          if (mine !== turn) return;
          if (signedOut(r)) return actions.signedOut();
          if (r.data) return refresh((now) => ({ ...now, account: { ...now.account, open_consent: { ...now.account.open_consent, since: null } } }));
          btn.disabled = false;
          document.querySelector('#open-yes [role=alert]')?.replaceChildren(problem(r));
        }
        /** R-PQ5: the two ways to draw. What best quality means stands under the line: choosing it is the yes to it, for pictures alone (R-PQ7b). */
        function pictureWay() {
          const { now, set } = actions.pictureWay;
          const box = h('select', { id: 'picture-way', 'aria-describedby': 'picture-way-note', onchange: () => set(box.value) }, Object.entries(T.PICTURE_WAYS.of).map(([value, text]) => h('option', { value, selected: value === now(), text })));
          return [h('div', { class: 'ac-way' }, h('label', { for: 'picture-way', text: T.PICTURE_WAYS.title }), h('span', { class: 'wc-sel' }, box)), h('p', { id: 'picture-way-note', class: 'muted', text: T.PICTURE_WAYS.note })];
        }
        return [
          card('Sign-in', facts([['Sign-in method', a.sign_in_methods.map((m) => METHOD[m] ?? m).join(', ')], ['Account ID', copyValue(a.account_id)]]),
            note(T.RECOVERY_NOTICE), h('button', { type: 'button', id: 'sign-out', class: 'btn-ghost btn-sm', onclick: actions.signOut, text: 'Sign out' })),
          card('Active sign-ins', table('Active sign-ins', ['Signed in', 'Ends', 'Where'], sessions.map((s) => [when(s.signed_in_at), when(s.expires_at), s.current ? (actions.signInKept() ? 'This browser' : 'This tab') : 'Another sign-in'])),
            note(more ? 'Only the newest are shown. ' : null, 'IDYL does not record the device or address of a sign-in. ', actions.signInKept() ? '“Sign out” ends the one of this browser, in all its tabs; “Sign out everywhere” ends all of them at once. To keep a sign-in only in its tab, sign out and turn off “Keep me signed in on this browser” before you sign in again. Closing the tab does not end it at the gateway: sign out when you are done.' : '“Sign out” ends the one of this tab; “Sign out everywhere” ends all of them at once. Closing the tab does not end it at the gateway: sign out when you are done.'), endAll()),
          card(T.INSTRUCTIONS.title,
            h('textarea', { id: 'instructions', class: 'ac-instructions', rows: 4, 'aria-label': T.INSTRUCTIONS.title, 'aria-describedby': 'instructions-note', placeholder: T.INSTRUCTIONS.example, oninput: ({ target }) => {
              target.defaultValue = target.value; // kept: nothing half-filled that a redraw must wait for
              document.querySelector('#instructions-error').textContent = actions.setInstructions(target.value) ? '' : T.NOT_SAVED;
            } }, actions.instructions()),
            h('p', { id: 'instructions-error', class: 'ac-off', role: 'alert' }), h('p', { id: 'instructions-note', class: 'muted', text: T.INSTRUCTIONS.note })),
          card('This browser',
            h('label', { class: 'wc-keep' }, h('input', { type: 'checkbox', id: 'keep-history', checked: actions.keepHistory(), onchange: (e) => actions.setKeepHistory(e.target.checked, e.target) }), ' Keep conversations in this browser'),
            note(T.HISTORY_NOTE), h('button', { type: 'button', class: 'wc-link', onclick: actions.deleteAllConversations, text: 'Delete all conversations' }),
            api.images() ? [h('label', { class: 'wc-keep' }, h('input', { type: 'checkbox', id: 'want-pictures', checked: actions.wantPictures(), onchange: (e) => actions.setWantPictures(e.target.checked) }), ' Let models create pictures in Chat'), note(api.imagesOpen?.() ? T.PICTURES_NOTE_WAYS(actions.pictureWay.price(), fmtMicro(api.images().price_image), api.images().per_answer) : T.PICTURES_NOTE(fmtMicro(api.images().price_image), api.images().per_answer)), api.imagesOpen?.() ? pictureWay() : null] : null,
            (api.search() && trialHas(a.trial, 'searches')) || api.pages() ? [h('label', { class: 'wc-keep' }, h('input', { type: 'checkbox', id: 'want-search', checked: actions.wantSearch(), onchange: (e) => actions.setWantSearch(e.target.checked) }), ` ${T.WEB_SWITCH(api.search() && trialHas(a.trial, 'searches'), api.pages())}`), api.search() && trialHas(a.trial, 'searches') ? note(T.SEARCH_NOTE(fmtMicro(api.search().price))) : null, api.pages() ? note(T.READ_NOTE) : null] : null),
          a.open_consent?.since ? h('section', { class: 'ac-card', id: 'open-yes' }, h('h2', { text: OPEN_YES.title }), note(OPEN_YES.given(new Date(a.open_consent.since).toLocaleDateString('en-US', { dateStyle: 'long' }))),
            h('button', { type: 'button', class: 'btn-ghost btn-sm', onclick: (ev) => stopOpen(ev.currentTarget), text: OPEN_YES.takeBack }), h('div', { role: 'alert' })) : null,
          card('Gateway check', h('p', { text: verified ? 'This page verified IDYL’s gateway before sending anything.' : 'The gateway is not verified.' }),
            h('button', { type: 'button', class: 'btn-ghost btn-sm', onclick: actions.openVerify, text: 'What this page checks' }), h('p', { id: 'page-code', class: 'muted' }, codeLabel())),
        ];
      },
    },
  };

  return {
    show, leave, forget, changed,
    /** The catalog as the chat has just read it. */
    setCatalog: (offerings) => {
      kept.set('models', { data: { models: modelsOf(offerings), offerings }, at: Date.now(), old: false });
      if (open?.id === 'models') open.redraw();
      open?.onCatalog?.();
    },
  };
}
