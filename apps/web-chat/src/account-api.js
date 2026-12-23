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
import { refusalText, betaMailUrl } from './text.js';
import { modelName, speedOf } from './model-info.js';

const DAY = 24 * 3600 * 1000;
export const SUMMARY_DAYS = 7;
export const USAGE_PAGE = 25;
/** The networks' state is asked for again after this long. */
const TOPUP_TTL = 30_000;
const NO_ANSWER = new Set(['topup_unavailable', 'draining', 'bad_envelope', 'bad_frame', 'cut', 'reverify', 'envelope_expired', 'internal', 'anchor_unavailable']);

export const SIGN_OUT_WAIT = 10_000;

/** The catalog's offerings as the Models page shows them (listModels). */
export const modelsOf = (offerings) => offerings.map((o) => ({
  id: o.id, model: o.model, tier: o.tier, price_in_micro: o.price_in, price_cached_micro: o.price_cached ?? null, tps: speedOf(o), price_out_micro: o.price_out, context_window: o.context_window ?? null,
  efforts: o.reasoning_efforts ?? [], default_max_tokens: o.default_max_tokens, available: o.available, unavailable_reason: o.unavailable_reason ?? null,
}));
/** The gateway takes one history read per account at a time: waits before asking again (another tab may be reading). */
const USAGE_RETRY_MS = [250, 500, 1000, 2000, 4000];
/** One read that gets no answer gives up after this long, so it never holds the reads after it. */
const USAGE_WAIT_MS = 30_000;

export function createAccountApi({ gateway, credential, now = Date.now, signOutWait = SIGN_OUT_WAIT, usageWait = USAGE_WAIT_MS, wait = (ms) => new Promise((r) => { setTimeout(r, ms); }) }) {
  const op = async (name, payload = {}, signal) => {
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

  let models = null; // offering id → model name, for the history rows
  async function catalog() {
    const cred = credential(); // the prices of the routes this account may use
    const { offerings } = await gateway.op('catalog', {}, cred ? { credential: cred } : {});
    models = new Map(offerings.map((o) => [o.id, modelName(o)]));
    return offerings;
  }

  const account = async () => {
    const a = await op('account');
    return { account_id: a.account_id, balance_micro: a.balance_usd_micro, owed_micro: a.owed_usd_micro ?? 0, sign_in_methods: a.login_methods, request_balance_url: betaMailUrl(a.account_id), terms: a.terms ?? null };
  };

  /**
   * Crypto top-ups: { enabled, up, networks } as the gateway says now. A gateway that has none, or is older than this
   * page, gives enabled false: the page then shows its "Request balance" flow. Never throws but when signed out.
   */
  let topup = null;
  async function topupState() {
    if (topup?.value.up && now() - topup.at < TOPUP_TTL) return topup.value; // away: asked again each time, so "Try again" does
    try {
      topup = { at: now(), value: await op('topup.networks') };
      return topup.value;
    } catch (e) {
      if (e?.code === 'auth_failed') throw e;
      if (e?.code === 'unknown_op') return { enabled: false, up: false, networks: [] };
      // no answer: what was known stays on screen as unavailable; nothing known: as if off
      return { enabled: topup?.value.enabled ?? false, up: false, networks: [] };
    }
  }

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
  let reading = Promise.resolve();
  const usagePage = (payload) => {
    const read = reading.then(async () => {
      for (let i = 0; ; i++) {
        try {
          return await answered((signal) => op('usage.list', payload, signal));
        } catch (e) {
          if (e?.code !== 'rate_limited' || i >= USAGE_RETRY_MS.length) throw e;
          await wait(USAGE_RETRY_MS[i]);
        }
      }
    });
    reading = read.catch(() => {});
    return read;
  };

  /** API key id → its name, for the history's rows. */
  const names = new Map();
  let limits = null; // the gateway's fixed numbers, read once: every op counts toward the account's limit
  async function keys() {
    const r = await op('keys.list');
    for (const k of r.keys) names.set(k.id, k.label);
    return r.keys;
  }
  const keyOf = (k) => ({ id: k.id, label: k.label, created_at: k.created_at, revoked: k.revoked, last_used_at: k.last_used_at, limit_micro: k.limit, spent_micro: k.spent });

  /** Finished requests, newest first. A short page from the gateway (it stops at a day's end) is filled up here. */
  async function usage({ limit = USAGE_PAGE, cursor = null } = {}) {
    if (!models) await catalog().catch(() => { models = null; });
    const rows = [];
    let next = cursor;
    for (let i = 0; i < 5; i++) {
      const r = await usagePage({ limit: limit - rows.length, ...(next ? { before: next } : {}) });
      rows.push(...r.entries);
      next = r.next;
      if (!next || rows.length >= limit) break;
    }
    if (rows.some((e) => e.api_key_id && !names.has(e.api_key_id))) await keys().catch(() => {}); // only the names are missing then
    return {
      requests: rows.map((e) => ({
        id: e.request_id, at: e.finished_at, model: models?.get(e.offering) ?? e.offering ?? 'Unknown model', tokens_in: e.tokens_in, tokens_cached: e.tokens_cached ?? 0, tokens_out: e.tokens_out,
        charge_micro: e.charge, outcome: e.outcome, refund_pending: e.refund_pending, api_key_id: e.api_key_id ?? null, ...(e.api_key_id ? { key_name: names.get(e.api_key_id) ?? e.api_key_id.slice(0, 8) } : {}),
      })),
      cursor: next,
    };
  }

  return Object.freeze({
    /** { account_id, balance_micro, owed_micro (below zero by this much: a deposit was taken back), sign_in_methods: ['wallet'|'email'|'google'|'passkey'], request_balance_url,
     *  terms: { version, sign_in, top_up } (the Terms in force and whether the gateway has this account's acceptance at each place) | null (none in force) } */
    getAccount: run(async () => ok(await account())),

    /**
     * Home: { account, topup (balance can be added with crypto now), recent: [request] (at most 5), older (more may exist before what was read), summary: { days, requests, charge_micro, complete } }.
     * complete false: more requests in these days than were read, so show the figures as "at least".
     */
    getHome: run(async () => {
      const [a, u, t] = await Promise.all([account(), usage({ limit: 100 }), topupState()]);
      const since = now() - SUMMARY_DAYS * DAY;
      const rows = u.requests.filter((r) => r.at >= since);
      return ok({
        account: a, topup: t.enabled && t.up, recent: u.requests.slice(0, 5), older: u.cursor !== null,
        summary: { days: SUMMARY_DAYS, requests: rows.length, charge_micro: rows.reduce((n, r) => n + r.charge_micro, 0), complete: !u.cursor || u.cursor.finished_at <= since },
      });
    }),

    /** { keys: [{ id, label, created_at, revoked, last_used_at|null, limit_micro|null, spent_micro (this month) }], active, max_active, api_url|null }, newest first */
    listKeys: run(async () => {
      const [list, l] = await Promise.all([keys(), limits ?? op('limits')]);
      limits = l;
      return ok({ keys: list.map(keyOf).sort((a, b) => b.created_at - a.created_at), active: list.filter((k) => !k.revoked).length, max_active: l.active_api_keys, api_url: l.api_url ?? null });
    }),
    /** { id, label, created_at, key }: `key` is given this once; keep it only while it is on screen. limit: micro-USD a month, null = none. */
    createKey: run(async (label, limit = null) => ok(await op('keys.create', { label: String(label).trim(), limit }))),
    updateKey: run(async (id, label, limit) => ok(keyOf(await op('keys.update', { key_id: id, label: String(label).trim(), limit })))),
    /** { id, revoked: true }: requests with the key are refused from now on. */
    revokeKey: run(async (id) => ok(await op('keys.revoke', { key_id: id }))),

    /**
     * { models: [{ id, model, tier, price_in_micro, price_cached_micro (null when the model has
     *   none of its own), price_out_micro (per 1M tokens), tps|null (measured tokens per second), context_window|null,
     *   efforts: [level], default_max_tokens, available, unavailable_reason|null }], offerings } (offerings: the catalog as the chat uses it)
     */
    listModels: run(async () => {
      const offerings = await catalog();
      return ok({ models: modelsOf(offerings), offerings }, offerings);
    }),

    /**
     * { requests: [{ id, at, model, tokens_in, tokens_cached (of tokens_in), tokens_out, charge_micro, outcome: 'settled'|'unverified'|'refused'|
     *   'restart', refund_pending }], cursor }: pass cursor back for older ones, null = no more.
     * 'empty' with a cursor: nothing in the days read so far, older ones may exist.
     */
    getUsage: run(async (o) => { const u = await usage(o); return ok(u, u.requests); }),

    /** { account, credits: [{ amount_micro, at, taken_back_micro }], more, topup: { enabled, up, networks } } */
    getBilling: run(async () => {
      const [a, c, t] = await Promise.all([account(), op('credits.list'), topupState()]);
      return ok({ account: a, credits: c.credits.map((x) => ({ amount_micro: x.amount, at: x.at, taken_back_micro: x.taken_back ?? 0 })), more: c.more, topup: t });
    }),
    /** { network, family, address, credit_tiers }: this account's own address, checked by the gateway. */
    getTopupAddress: run(async (network) => ok(await op('topup.address', { network }))),
    /** { deposits: [topup.deposits row], next }, newest first; 'empty' when there is none. */
    getDeposits: run(async ({ cursor = null } = {}) => { const d = await op('topup.deposits', cursor ? { cursor } : {}); return ok(d, d.deposits); }),
    /** { version, where, accepted_at }: the gateway keeps that this account accepted the Terms; where: 'sign_in' | 'top_up'. */
    acceptTerms: run(async (version, where) => ok(await op('terms.accept', { version, where }))),
    /** { blockhash, last_valid_block_height } for a wallet transfer; refused when the gateway has none to give. */
    getTransferParams: run(async (network) => ok(await op('topup.transfer', { network }))),

    /**
     * What the gateway enforces for this account: { requests_per_minute, concurrent_requests, account_ops_per_minute,
     *   first_token_timeout_ms, total_timeout_ms, max_request_bytes, session_ttl_ms }
     */
    getLimits: run(async () => ok(await op('limits'))),

    /** { account, sessions: [{ signed_in_at, expires_at, current }], more } */
    getSettings: run(async () => {
      const [a, s] = await Promise.all([account(), op('sessions.list')]);
      return ok({ account: a, sessions: s.sessions, more: s.more });
    }),
    /**
     * Sign out: end this tab's sign-in on the gateway. { ended: true }; anything else = not confirmed, it may still be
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
    /** Sign out everywhere, this tab too: { ended } (how many sign-ins ended). Then forget the session here. */
    signOutEverywhere: run(async () => ok(await op('sessions.end_all'))),
  });
}
