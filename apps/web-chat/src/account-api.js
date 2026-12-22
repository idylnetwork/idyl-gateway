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
import { modelName } from './model-info.js';

const DAY = 24 * 3600 * 1000;
export const SUMMARY_DAYS = 7;
export const USAGE_PAGE = 25;
const NO_ANSWER = new Set(['draining', 'bad_envelope', 'bad_frame', 'cut', 'reverify', 'envelope_expired', 'internal', 'anchor_unavailable']);

export const SIGN_OUT_WAIT = 10_000;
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
    const { offerings } = await gateway.op('catalog', {});
    models = new Map(offerings.map((o) => [o.id, modelName(o)]));
    return offerings;
  }

  const account = async () => {
    const a = await op('account');
    return { account_id: a.account_id, balance_micro: a.balance_usd_micro, sign_in_methods: a.login_methods, request_balance_url: betaMailUrl(a.account_id) };
  };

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
    return {
      requests: rows.map((e) => ({
        id: e.request_id, at: e.finished_at, model: models?.get(e.offering) ?? e.offering ?? 'Unknown model', tokens_in: e.tokens_in, tokens_out: e.tokens_out,
        charge_micro: e.charge, outcome: e.outcome, refund_pending: e.refund_pending,
      })),
      cursor: next,
    };
  }

  return Object.freeze({
    /** { account_id, balance_micro, sign_in_methods: ['wallet'|'email'|'google'|'passkey'], request_balance_url } */
    getAccount: run(async () => ok(await account())),

    /**
     * Home: { account, recent: [request] (at most 5), older (more may exist before what was read), summary: { days, requests, charge_micro, complete } }.
     * complete false: more requests in these days than were read, so show the figures as "at least".
     */
    getHome: run(async () => {
      const [a, u] = await Promise.all([account(), usage({ limit: 100 })]);
      const since = now() - SUMMARY_DAYS * DAY;
      const rows = u.requests.filter((r) => r.at >= since);
      return ok({
        account: a, recent: u.requests.slice(0, 5), older: u.cursor !== null,
        summary: { days: SUMMARY_DAYS, requests: rows.length, charge_micro: rows.reduce((n, r) => n + r.charge_micro, 0), complete: !u.cursor || u.cursor.finished_at <= since },
      });
    }),

    /**
     * { models: [{ id, model, tier, price_in_micro, price_out_micro (per 1M tokens), context_window|null,
     *   efforts: [level], default_max_tokens, available }], offerings } (offerings: the catalog as the chat uses it)
     */
    listModels: run(async () => {
      const offerings = await catalog();
      return ok({
        models: offerings.map((o) => ({
          id: o.id, model: o.model, tier: o.tier, price_in_micro: o.price_in, price_out_micro: o.price_out, context_window: o.context_window ?? null,
          efforts: o.reasoning_efforts ?? [], default_max_tokens: o.default_max_tokens, available: o.available,
        })),
        offerings,
      }, offerings);
    }),

    /**
     * { requests: [{ id, at, model, tokens_in, tokens_out, charge_micro, outcome: 'settled'|'unverified'|'refused'|
     *   'restart', refund_pending }], cursor }: pass cursor back for older ones, null = no more.
     * 'empty' with a cursor: nothing in the days read so far, older ones may exist.
     */
    getUsage: run(async (o) => { const u = await usage(o); return ok(u, u.requests); }),

    /** { account, credits: [{ amount_micro, at }], more } */
    getBilling: run(async () => {
      const [a, c] = await Promise.all([account(), op('credits.list')]);
      return ok({ account: a, credits: c.credits.map((x) => ({ amount_micro: x.amount, at: x.at })), more: c.more });
    }),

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
