// How often people meet an error, as counts (R-E1 to R-E4, R-E6, 2026-12-29).
//
// One row: the kind of error, the model, where (app, web chat, API), the app's version and system, how often, and how many different
// accounts. Every word comes from a fixed list, anything else is `other`: a program can send any text as a model's name. Never a text,
// a name, an address or an account: which accounts a row met is known only in this memory, and only their number leaves it.
//
// Off until the operator switches it on (R-E5a); while it is off nothing is counted and nothing is kept.
// A day (UTC) is kept until the day after the last count that came for it is over. The operator's server fetches the counts with the
// admin op `errors` and keeps them by day; a restart begins at nought, under another `started_at`.
import { P, ERR } from './protocol.js';
import { CHAT_REFUSALS } from './observe.js';

const DAY = 86_400_000;
export const WHERE = Object.freeze(['app', 'web', 'api', 'other']);
/** What an op is about when it is not a chat. */
const OF_OP = Object.freeze({ image: 'pictures', transcribe: 'dictation', captcha: 'captcha', search: 'web-search', 'page.read': 'web-pages' });
export const MODELS_BESIDE = Object.freeze([...Object.values(OF_OP), 'none', 'other']);
/** What the gateway sees itself (R-E3): its refusals, why a provider refused, what ended an answer, an answer without a valid proof. */
export const GATEWAY_KINDS = Object.freeze([...new Set([...Object.values(ERR), ...CHAT_REFUSALS, 'model_not_found', 'proof_invalid', 'proof_missing', 'other'])]);
export const ERROR_KINDS = Object.freeze([...new Set([...GATEWAY_KINDS, ...P.ERROR_REPORT.KINDS])]);
const KNOWN = new Set(ERROR_KINDS);

/** Bounds of the memory: past them a row is counted without its model, version and system, and an account is no longer told apart. */
export const ERROR_COUNTS_MAX = Object.freeze({ ROWS: 5_000, ACCOUNTS: 200_000 });

const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

/**
 * @param {object} o
 * @param {object} o.ledger            keeps the operator's switch (anchored)
 * @param {(id) => boolean} o.offers   whether the catalog has this offering
 */
export function createErrorCounts({ ledger, offers, now = Date.now, max = ERROR_COUNTS_MAX }) {
  const startedAt = now();
  const days = new Map(); // 'YYYY-MM-DD' → { last: the day of its last count, rows: Map(key → row), accounts }
  const reported = new Map(); // account → when its app's last report was taken
  const isOn = () => ledger.errorCounts?.()?.on === true;

  function tidy(t) {
    const yesterday = dayOf(t - DAY);
    for (const [day, d] of days) if (d.last < yesterday) days.delete(day);
    for (const [account, at] of reported) if (t - at >= P.ERROR_REPORT.EVERY_MS) reported.delete(account);
  }

  function add(day, words, times, account) {
    const t = now();
    let d = days.get(day);
    if (!d) {
      tidy(t);
      days.set(day, (d = { last: dayOf(t), rows: new Map(), accounts: 0 }));
    }
    d.last = dayOf(t);
    let row = d.rows.get(words.join(' '));
    if (!row) {
      if (d.rows.size >= max.ROWS) words = [words[0], 'other', words[2], 'other', 'other'];
      const key = words.join(' ');
      row = d.rows.get(key);
      if (!row) d.rows.set(key, (row = { words, times: 0, accounts: new Set() }));
    }
    row.times += times;
    if (account && d.accounts < max.ACCOUNTS && !row.accounts.has(account)) {
      row.accounts.add(account);
      d.accounts++;
    }
  }

  const modelOf = (op, offering) => (op === undefined || op === 'chat' ? (typeof offering === 'string' && offers(offering) ? offering : 'other') : OF_OP[op] ?? 'none');

  return {
    isOn,
    /** R-E3: one error the gateway saw. op, offering: what was asked for; client: what the request says of its app. */
    saw({ kind, op, offering, where, client = null, account = null }) {
      if (!isOn()) return;
      const words = [KNOWN.has(kind) ? kind : 'other', modelOf(op, offering), WHERE.includes(where) ? where : 'other', P.appVersionOf(client?.version), P.appSystemOf(client?.system)];
      add(dayOf(now()), words, 1, account);
    },
    /** R-E4: an app's own counts of one day (op `errors.report`) → the op's result. */
    report(account, p) {
      if (!isOn()) return { taken: false };
      const t = now();
      const at = Date.parse(p.day);
      // a clock a little ahead of ours is no reason to lose the counts
      if (!Number.isFinite(at) || dayOf(at) !== p.day || at > t + DAY || at < Date.parse(dayOf(t)) - P.ERROR_REPORT.DAYS_MAX * DAY) return { taken: false };
      const last = reported.get(account);
      if (last !== undefined && t - last < P.ERROR_REPORT.EVERY_MS) return { taken: false, next_in_ms: P.ERROR_REPORT.EVERY_MS - Math.max(0, t - last) };
      tidy(t);
      reported.set(account, t);
      for (const c of p.counts) add(p.day, [P.errorKindOf(c.kind), MODELS_BESIDE.includes(c.model) ? c.model : modelOf('chat', c.model), 'app', P.appVersionOf(p.version), P.appSystemOf(p.system)], c.times, account);
      return { taken: true, next_in_ms: P.ERROR_REPORT.EVERY_MS };
    },
    /** The admin op `errors`: the counts of every day still kept, or the switch. */
    async admin(p = {}) {
      if (p.on !== undefined) {
        await ledger.setErrorCounts({ on: p.on });
        if (!isOn()) {
          days.clear();
          reported.clear();
        }
      }
      tidy(now());
      return {
        on: isOn(), started_at: startedAt,
        days: [...days].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, d]) => ({
          day,
          rows: [...d.rows.values()].map((r) => ({ kind: r.words[0], model: r.words[1], where: r.words[2], version: r.words[3], system: r.words[4], times: r.times, accounts: r.accounts.size })),
        })),
      };
    },
  };
}
