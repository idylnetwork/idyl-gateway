// The account console's data layer: one function per action, no DOM, no wording beyond the refusal texts. A screen
// calls these and shows what comes back; a restyle never needs to touch this file.
//
// Every function resolves (never throws) to one of:
//   { state: 'ok',      data }                 done, or something to show
//   { state: 'empty',   data }                 worked, and there is nothing yet (same data shape, empty list)
//   { state: 'refused', code, message }        the gateway answered no; code 'auth_failed' = signed out
//   { state: 'error',   code, message }        no answer (gateway not verified, unreachable, restarting): offer "Try again"
// Loading = the promise is still pending. `message` is plain English, ready to show.
// Money is integer USD micro-units (1_000_000 = $1), times are ms since 1970, both as the gateway gives them.
import { PICTURE_ROW, refusalText } from './text.js';
import { modelName } from './model-info.js';

export const USAGE_PAGE = 25;
/** The networks' state is asked for again after this long. */
const TOPUP_TTL = 30_000;
const NO_ANSWER = new Set(['topup_unavailable', 'draining', 'bad_envelope', 'bad_frame', 'cut', 'reverify', 'envelope_expired', 'internal', 'anchor_unavailable']);

/** How long a payment is looked for more often. */
const EXPECTED_MS = 30 * 60_000;
const UNDERWAY = new Set(['seen', 'confirming', 'processing', 'queued', 'checking']);
/** topup.networks in one word (getTopup). */
export const topupWord = (t) => (t.enabled && t.up ? (t.paused ? 'paused' : true) : false);

export const SIGN_OUT_WAIT = 10_000;

/** What the account's requests cost, as the gateway counted it: { charged_micro, requests|null, recent: { days, requests, charged_micro }|null }; null from a gateway that does not say. Never added up here. */
const usageOf = (u) => (u ? { charged_micro: u.charged, requests: u.requests, recent: u.recent && { days: u.recent.days, requests: u.recent.requests, charged_micro: u.recent.charged } } : null);

/** Same header data whether it came from Chat, Home, Billing or Settings. */
export const headerAccount = (a) => ({
  account_id: a.account_id, balance_usd_micro: a.balance_micro, owed_micro: a.owed_micro,
  login_methods: a.sign_in_methods, open_consent: a.open_consent, trial: a.trial,
});

/** The catalog's offerings as the Models page shows them (listModels). */
export const modelsOf = (offerings) => offerings.map((o) => ({
  id: o.id, model: o.model, tier: o.tier, price_in_micro: o.price_in, price_cached_micro: o.price_cached ?? null, price_out_micro: o.price_out, context_window: o.context_window ?? null,
  efforts: o.reasoning_efforts ?? [], default_max_tokens: o.default_max_tokens, min_grade: o.min_grade ?? null, available: o.available, unavailable_reason: o.unavailable_reason ?? null, ...(o.sees ? { sees: o.sees } : {}),
}));
/** The gateway takes one history read per account at a time: waits before asking again (another tab may be reading). */
const USAGE_RETRY_MS = [250, 500, 1000, 2000, 4000];
/** One read that gets no answer gives up after this long, so it never holds the reads after it. */
const USAGE_WAIT_MS = 30_000;

// Receipts remain readable after a model leaves the live catalog.
function studioLabel(offering) {
  const name=offering?.replace(/[.](480p|720p|1080p|4k)$/,' · $1')
    .replace('seedance-2-0','seedance-2.0').replace('z-image-exp0622','Z-Image exp0622').replace(/-([a-z0-9])/g,(_,c)=>' '+c.toUpperCase())
    .replace('happywan','HappyWan').replace(/^./,c=>c.toUpperCase());
  return 'Studio · '+(name||'Generation');
}

export function createAccountApi({ gateway, credential, now = Date.now, signOutWait = SIGN_OUT_WAIT, usageWait = USAGE_WAIT_MS, wait = (ms) => new Promise((r) => { setTimeout(r, ms); }), ready = async () => {}, onBalance = () => {} }) {
  const op = async (name, payload = {}, signal) => {
    await ready(); // nothing before the gateway is verified
    const cred = credential();
    if (!cred) throw Object.assign(new Error('signed out'), { code: 'auth_failed' });
    return gateway.op(name, payload, { credential: cred, ...(signal ? { signal } : {}) });
  };
  const ok = (data, list) => ({ state: list && list.length === 0 ? 'empty' : 'ok', data });
  const run = (fn) => async (...args) => {
    try {
      return await fn(...args);
    } catch (e) {
      const code = typeof e?.code === 'string' ? e.code : 'unknown';
      return { state: code === 'unknown' || code.startsWith('g0_') || NO_ANSWER.has(code) ? 'error' : 'refused', code, message: code === 'unknown' ? 'IDYL could not be reached. Try again.' : refusalText(code) };
    }
  };

  /**
   * What is remembered of this account, in memory only. forget() starts a new one, and an answer that comes later still
   * writes into the old. models: offering id → its name, for the history's rows; names: API key id → its name;
   * limits: the gateway's fixed numbers, read once, as every op counts toward the account's limit; asked: reads on their way.
   */
  const fresh = () => ({ models: null, topup: null, names: new Map(), limits: null, deposits: null, expected: 0, reading: Promise.resolve(), asked: new Map() });
  let mem = fresh();
  /** One read for all who ask for the same at the same time. */
  const shared = (key, fn) => {
    const { asked } = mem;
    if (!asked.has(key)) {
      const p = fn().finally(() => { if (asked.get(key) === p) asked.delete(key); });
      asked.set(key, p);
    }
    return asked.get(key);
  };

  const catalog = () => shared(`catalog ${credential()?.value ?? ''}`, async () => {
    const m = mem;
    await ready();
    const cred = credential(); // the prices of the routes this account may use
    const { offerings, images, images_open: imagesOpen, dictation, search, pages } = await gateway.op('catalog', {}, cred ? { credential: cred } : {});
    m.models = new Map(offerings.map((o) => [o.id, modelName(o)]));
    m.images = images ?? null;
    m.imagesOpen = (images && imagesOpen) ?? null;
    m.dictation = dictation ?? null;
    m.search = search ?? null;
    m.pages = pages === true;
    if (images) m.models.set(images.offering, PICTURE_ROW.private);
    for (const x of imagesOpen ?? []) m.models.set(x.offering, PICTURE_ROW.best);
    return offerings;
  });

  const account = () => shared('account', async () => {
    const m = mem;
    const a = await answered((signal) => op('account', {}, signal)).catch((e) => { if (m === mem && e?.code !== 'auth_failed') onBalance(false); throw e; });
    if (m === mem) onBalance(true);
    return { account_id: a.account_id, balance_micro: a.balance_usd_micro, owed_micro: a.owed_usd_micro ?? 0, sign_in_methods: a.login_methods, terms: a.terms ?? null, open_consent: a.open_consent ?? null, ...(a.trial && { trial: a.trial }), usage: usageOf(a.usage) };
  });

  /**
   * Crypto top-ups: { enabled, up, networks } as the gateway says now. A gateway that has none, or is older than this
   * page, gives enabled false: the page then says that top-ups are away. Never throws but when signed out.
   */
  const topupState = () => shared('topup', async () => {
    const m = mem;
    if (m.topup?.value.up && now() - m.topup.at < TOPUP_TTL) return m.topup.value; // away: asked again each time, so "Try again" does
    try {
      m.topup = { at: now(), value: await op('topup.networks') };
      return m.topup.value;
    } catch (e) {
      if (e?.code === 'auth_failed') throw e;
      if (e?.code === 'unknown_op') return { enabled: false, up: false, networks: [] };
      // no answer: what was known stays on screen as unavailable; nothing known: as if off
      return { enabled: m.topup?.value.enabled ?? false, up: false, networks: [] };
    }
  });

  /** fn's answer, or an error after usageWait; the request itself is stopped too. */
  const answered = async (fn) => {
    const stop = new AbortController();
    let timer;
    try {
      return await Promise.race([fn(stop.signal), new Promise((_, no) => {
        timer = setTimeout(() => { no(new Error('no answer')); stop.abort(); }, usageWait);
      })]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** usage.list, one at a time in this tab (Home may still be reading when Billing opens), asked again while refused. */
  const usagePage = (payload) => {
    const m = mem;
    const read = m.reading.then(async () => {
      for (let i = 0; ; i++) {
        try {
          return await answered((signal) => op('usage.list', payload, signal));
        } catch (e) {
          if (e?.code !== 'rate_limited' || i >= USAGE_RETRY_MS.length) throw e;
          await wait(USAGE_RETRY_MS[i]);
        }
      }
    });
    m.reading = read.catch(() => {});
    return read;
  };

  async function keys() {
    const { names } = mem;
    const r = await op('keys.list');
    for (const k of r.keys) names.set(k.id, k.label);
    return r.keys;
  }
  const keyOf = (k) => ({ id: k.id, label: k.label, created_at: k.created_at, revoked: k.revoked, last_used_at: k.last_used_at, limit_micro: k.limit, spent_micro: k.spent });

  /** Finished requests, newest first. A short page from the gateway (it stops at a day's end) is filled up here. */
  async function usage({ limit = USAGE_PAGE, cursor = null } = {}) {
    const m = mem;
    const known = m.models ? null : catalog().catch(() => {}); // together with the first page
    const rows = [];
    let next = cursor;
    for (let i = 0; i < 5; i++) {
      const r = await usagePage({ limit: limit - rows.length, ...(next ? { before: next } : {}) });
      rows.push(...r.entries);
      next = r.next;
      if (!next || rows.length >= limit) break;
    }
    await known;
    const ofStudio = (e) => /^(?:seedream|z-image)-/.test(e.offering);
    const pictureRow = (e) => (e.no_picture ? { model: ofStudio(e) ? studioLabel(e.offering) + ', no picture' : PICTURE_ROW.none, no_picture: true, images: 0 } : e.images ? { model: m.models?.get(e.offering) ?? (ofStudio(e) ? studioLabel(e.offering) : PICTURE_ROW.other), images: e.images }
      : [m.images, ...(m.imagesOpen ?? [])].some((x) => x?.offering === e.offering) ? { images: 0 } : {}); // asked for, and none came
    if (rows.some((e) => e.api_key_id && !m.names.has(e.api_key_id))) await keys().catch(() => {}); // only the names are missing then
    return {
      requests: rows.map((e) => ({
        id: e.request_id, at: e.finished_at, model: m.models?.get(e.offering) ?? e.offering ?? 'Unknown model', tokens_in: e.tokens_in, tokens_cached: e.tokens_cached ?? 0, tokens_out: e.tokens_out,
        ...(e.studio_jobs ? { model: studioLabel(e.offering), studio_jobs: e.studio_jobs } : {}),
        ...pictureRow(e), ...(e.offering === 'web-search' ? { model: 'Web search', searches: e.searches ?? 0 } : {}), ...(e.dictations ? { model: 'Dictation', dictations: e.dictations } : {}), charge_micro: e.charge, outcome: e.outcome, refund_pending: e.refund_pending, api_key_id: e.api_key_id ?? null, ...(e.api_key_id ? { key_name: m.names.get(e.api_key_id) ?? e.api_key_id.slice(0, 8) } : {}),
      })),
      cursor: next,
    };
  }

  return Object.freeze({
    /** Signed out: nothing of the account stays. */
    forget: () => { mem = fresh(); },
    /** The balance, the charges or the keys changed: a read on its way is not shared any more. */
    changed: () => { mem.asked = new Map(); },
    /** The offerings as the gateway gives them; throws. */
    catalog,
    /** The catalog's `images` as last read, or null: pictures are switched off. */
    images: () => mem.images ?? null,
    /** The catalog's `images_open`, best first (R-PQ1), or null: there is one way to draw. */
    imagesOpen: () => mem.imagesOpen ?? null,
    /** The catalog's `dictation` as last read, or null: switched off, or a gateway without it. */
    dictation: () => mem.dictation ?? null,
    /** The catalog's `search` as last read (R-WS1), or null: the same. */
    search: () => mem.search ?? null,
    /** The gateway reads web pages (R-WL1), as last read. */
    pages: () => mem.pages === true,
    /** The newest payments as last read, or null. */
    lastDeposits: () => mem.deposits,
    /** A payment may arrive any moment: an address was opened, or one is on its way (for half an hour after the last sign of it). */
    paymentExpected: () => mem.expected > now(),
    paymentArrived: () => { mem.expected = 0; },
    /** Can balance be added with crypto now? false, true, or 'paused': payments wait to be credited. */
    getTopup: run(async () => ok(topupWord(await topupState()))),
    /** topup.networks itself, at most TOPUP_TTL old, or asked for now: the coins' prices while an address is open, and what is left of a day in IDYL's own token. */
    getNetworks: run(async ({ now: anew = false } = {}) => { if (anew && mem.topup) mem.topup.at = -Infinity; return ok(await topupState()); }),
    /** { account_id, balance_micro, owed_micro (below zero by this much: a deposit was taken back), sign_in_methods: ['wallet'|'email'|'google'|'passkey'],
     *  terms: { version, sign_in, top_up } (the Terms in force and whether the gateway has this account's acceptance at each place) | null (none in force),
     *  open_consent: { version, since } (the warning about models that are not private; since when the yes stands, null = ask) | null (no such models) } */
    getAccount: run(async () => ok(await account())),

    /**
     * Home: { account (its `usage`: the exact totals), topup (as getTopup), recent: [request] (at most 5), older (more may exist before what was read) }.
     */
    getHome: run(async () => {
      const [a, u, t] = await Promise.all([account(), usage({ limit: 5 }), topupState()]);
      return ok({ account: a, topup: topupWord(t), recent: u.requests, older: u.cursor !== null });
    }),

    /** { keys: [{ id, label, created_at, revoked, last_used_at|null, limit_micro|null, spent_micro (this month) }], active, max_active, api_url|null }, newest first */
    listKeys: run(async () => {
      const m = mem;
      const [list, l] = await Promise.all([keys(), m.limits ?? op('limits')]);
      m.limits = l;
      return ok({ keys: list.map(keyOf).sort((a, b) => b.created_at - a.created_at), active: list.filter((k) => !k.revoked).length, max_active: l.active_api_keys, api_url: l.api_url ?? null });
    }),
    /** { id, label, created_at, key }: `key` is given this once; keep it only while it is on screen. limit: micro-USD a month, null = none. */
    createKey: run(async (label, limit = null) => ok(await op('keys.create', { label: String(label).trim(), limit }))),
    updateKey: run(async (id, label, limit) => ok(keyOf(await op('keys.update', { key_id: id, label: String(label).trim(), limit })))),
    /** { id, revoked: true }: requests with the key are refused from now on. */
    revokeKey: run(async (id) => ok(await op('keys.revoke', { key_id: id }))),

    /**
     * { models: [{ id, model, tier, price_in_micro, price_cached_micro (null when the model has
     *   none of its own), price_out_micro (per 1M tokens), context_window|null,
     *   efforts: [level], default_max_tokens, min_grade ('open' = not private)|null, available, unavailable_reason|null }], offerings } (offerings: the catalog as the chat uses it)
     */
    listModels: run(async () => {
      const offerings = await catalog();
      return ok({ models: modelsOf(offerings), offerings }, offerings);
    }),

    /**
     * { requests: [{ id, at, model, tokens_in, tokens_cached (of tokens_in), tokens_out, charge_micro, outcome: 'settled'|'unverified'|'refused'|
     *   'restart', refund_pending }], cursor }: pass cursor back for older ones, null = no more.
     * The first page (no cursor given) also has `account`, with the exact totals, unless that could not be read.
     * 'empty' with a cursor: nothing in the days read so far, older ones may exist.
     */
    getUsage: run(async (o) => {
      if (o?.cursor) { const u = await usage(o); return ok(u, u.requests); }
      const [u, a] = await Promise.all([usage(o), account().catch(() => null)]);
      return ok({ ...u, ...(a ? { account: a } : {}) }, u.requests);
    }),

    /** { account, credits: [{ amount_micro, at, taken_back_micro, bonus }], more, topup: { enabled, up, networks } } */
    getBilling: run(async () => {
      const [a, c, t] = await Promise.all([account(), op('credits.list'), topupState()]);
      return ok({ account: a, credits: c.credits.map((x) => ({ amount_micro: x.amount, at: x.at, taken_back_micro: x.taken_back ?? 0, bonus: x.bonus === true })), more: c.more, topup: t });
    }),
    /** { network, family, address, credit_tiers }: this account's own address, checked by the gateway. */
    getTopupAddress: run(async (network) => { const m = mem; const a = await op('topup.address', { network }); m.expected = now() + EXPECTED_MS; return ok(a); }),
    /** { deposits: [topup.deposits row], next }, newest first; 'empty' when there is none. */
    getDeposits: run(async ({ cursor = null } = {}) => { const m = mem; const d = await op('topup.deposits', cursor ? { cursor } : {}); if (!cursor) m.deposits = d; if (d.deposits.some((x) => UNDERWAY.has(x.status))) m.expected = now() + EXPECTED_MS; return ok(d, d.deposits); }),
    /** { version, where, accepted_at }: the gateway keeps that this account accepted the Terms; where: 'sign_in' | 'top_up'. */
    acceptTerms: run(async (version, where) => ok(await op('terms.accept', { version, where }))),

    /** { version, since }: the account's yes to models that are not private, kept by the gateway for every device and API key (R-O4). version null takes it back. */
    openConsent: run(async (version) => { const r = await op('open.consent', { version }); mem.asked = new Map(); return ok({ version: r.version, since: r.since }); }),

    /**
     * What the gateway enforces for this account: { requests_per_minute, concurrent_requests, account_ops_per_minute,
     *   first_token_timeout_ms, silence_timeout_ms, answer_max_tokens, max_request_bytes, session_ttl_ms }
     */
    getLimits: run(async () => ok(await op('limits'))),

    /** { account, sessions: [{ signed_in_at, expires_at, current }], more } */
    getSettings: run(async () => {
      const [a, s] = await Promise.all([account(), op('sessions.list')]);
      return ok({ account: a, sessions: s.sessions, more: s.more });
    }),
    /**
     * Sign out: end this sign-in on the gateway. { ended: true }; anything else = not confirmed, it may still be
     * valid there. Takes the sign-in at the call, so the page can forget it at once; answers within SIGN_OUT_WAIT.
     */
    signOut: run(async () => {
      const cred = credential();
      if (!cred) return ok({ ended: true });
      const stop = new AbortController();
      let timer;
      const late = new Promise((_, no) => { timer = setTimeout(() => { stop.abort(); no(Object.assign(new Error('no answer'), { code: 'g0_unreachable' })); }, signOutWait); });
      try {
        return ok(await Promise.race([gateway.op('session.end', {}, { credential: cred, signal: stop.signal }), late]));
      } finally { clearTimeout(timer); }
    }),
    /** Sign out everywhere, here too: { ended } (how many sign-ins ended). Then forget the session here. */
    signOutEverywhere: run(async () => ok(await op('sessions.end_all'))),
  });
}
