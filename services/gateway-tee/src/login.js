// login.* ops (R-U1 any login method signs in; R-U2), anonymous: no credential. The ledger owns the
// methods, the codes, the nonces and the sessions; this module adds the gateway's own rate limits (memory only,
// section 2.2 "rate-limit counters") and the delivery of an email code, and maps the ledger's answers to the
// protocol v0 result shapes (packages/idyl-protocol/src/ops.js RESULTS).
//
// Content rule (G5): an email address, wallet address, code, challenge, signature or session never reaches a log
// line, a counter or an Error message. The client's network address is used only as a rate-limit key, grouped
// (address.js) and hashed with a per-boot salt, so no raw address is kept even in memory.

import { createHash, randomBytes } from 'node:crypto';
import { ERR } from './protocol.js';
import { addressKey } from './address.js';
import { normalizeEmail } from '../../ledger/src/accounts.js';
import { RateLimiter } from './ratelimit.js';
import { LOGIN_PER_PEER_PER_MINUTE, LOGIN_PER_WIDE_GROUP_PER_MINUTE, LOGIN_PER_ADDRESS_PER_MINUTE, LOGIN_PER_MINUTE, MAILER_CALL_MAX_MS } from './constants.js';

/** LedgerError codes from login calls → protocol error codes. Anything else: auth_failed. */
const LOGIN_LEDGER = Object.freeze({
  unauthenticated: ERR.AUTH,
  suspended: ERR.SUSPENDED,
  bad_request: ERR.BAD_REQUEST,
  rate_limited: ERR.RATE_LIMITED,
  fenced: ERR.ANCHOR,
  halted: ERR.ANCHOR,
  no_service: ERR.ANCHOR,
  anchor_unavailable: ERR.ANCHOR,
  draining: ERR.ANCHOR,
  closed: ERR.ANCHOR, // the ledger is shutting down: retry later
});

class Refusal {
  constructor(code) {
    this.code = code;
  }
}

/** A login op's address (what the per-address limit counts): the email, lower-cased, or the wallet address. */
function loginAddress(op, payload) {
  if (op.startsWith('login.email.')) return `e:${String(payload.email).trim().toLowerCase()}`;
  return `w:${payload.chain}:${payload.address}`;
}

/** U3: the share of LOGIN_PER_MINUTE kept for client groups with no first login step in the last minute. */
export const LOGIN_FRESH_RESERVE = 0.1;
const LOGIN_WINDOW_MS = 60_000;
/** U3: the overall ceiling of second steps (verify), apart from the fair budget of first steps. */
export const LOGIN_VERIFY_PER_MINUTE = 1200;
/** U3: first login steps (they create a challenge or a code); the fair budget is charged only for these. */
export const LOGIN_FIRST_STEPS = Object.freeze(['login.wallet.challenge', 'login.email.start']);

/**
 * U3 (user-side attack review, proposed): the overall login budget, LOGIN_PER_MINUTE first
 * steps (challenge, start) in any sliding minute, per wide client group (the IPv6 /48, the IPv4 address):
 *   - the last LOGIN_FRESH_RESERVE (10%) is kept: once the shared part (90%) of the minute is used, a wide group with no
 *     first step in that minute (a fresh user) still gets in, up to the full budget;
 *   - beyond the shared part, a group that already started is refused above its fair share, LOGIN_PER_MINUTE divided
 *     by the groups active in the minute (600/n, refuse only above it); at or below it, it may use only the first
 *     half of the reserve, so the other half stays for fresh groups (an addition to the proposal: without it the
 *     last groups of a flood, each below 600/n, take the whole reserve; to be confirmed separately).
 *   - second steps (verify) pass while the minute holds fewer than LOGIN_PER_MINUTE first steps and are not counted
 *     here: a fresh user whose challenge came from the reserve is not refused its verify while the minute stays below
 *     LOGIN_PER_MINUTE first steps (it can be, at the ~90-group lockout cost below); verifies are bounded by the
 *     per-peer and per-address limits, the ledger's single-use challenge or code, and their own overall bucket
 *     (LOGIN_VERIFY_PER_MINUTE, createLogin).
 * This raises the cost of locking fresh users out to about 90 IPv4 addresses or 90 IPv6 /48s, each within its own
 * limits, in the same minute (each fresh group takes from the reserve too); it does not prevent it. The total never
 * passes LOGIN_PER_MINUTE first steps. Only admitted steps count (a refusal spends nothing). The clock is made
 * monotonic (a step back never re-opens the window). Memory: at most LOGIN_PER_MINUTE entries in the minute.
 * `take(group, { first })` → true when admitted (and, for a first step, counted).
 */
export function createFairLoginBudget({ now = Date.now, limit = LOGIN_PER_MINUTE, reserve = LOGIN_FRESH_RESERVE, windowMs = LOGIN_WINDOW_MS } = {}) {
  const shared = Math.floor(limit * (1 - reserve));
  const halfReserveAt = limit - Math.ceil((limit - shared) / 2);
  const log = []; // [time, group] of admitted first steps, oldest first
  let head = 0;
  let last = -Infinity;
  const count = new Map(); // group → admitted first steps in the window
  const prune = (t) => {
    while (head < log.length && log[head][0] <= t - windowMs) {
      const g = log[head++][1];
      const n = count.get(g) - 1;
      if (n > 0) count.set(g, n);
      else count.delete(g);
    }
    if (head > 1024 && head * 2 > log.length) log.splice(0, head), (head = 0);
  };
  return {
    take(group, { first = true } = {}) {
      const t = (last = Math.max(now(), last));
      prune(t);
      const total = log.length - head;
      if (total >= limit) return false;
      if (!first) return true; // verify: the hard cap only, not counted
      const mine = count.get(group) ?? 0;
      if (total >= shared && mine > 0) {
        const fair = limit / Math.max(1, count.size); // The ledger: 600 / active groups
        if (mine + 1 > fair || total >= halfReserveAt) return false; // this step would take it above its share
      }
      log.push([t, group]);
      count.set(group, mine + 1);
      return true;
    },
    get size() {
      return log.length - head;
    },
  };
}

/**
 * @param {object} o
 * @param {object} o.ledger   the ledger (ledger.login.*)
 * @param {object|null} o.mailer  { sendLoginCode({ to, code }) → Promise }: delivers an email code. None → email
 *                             login answers `internal` (no code is created).
 * @param {Function} [o.now]
 * @param {object} [o.timing] { mailer } ms, tests only
 */
export function createLogin({ ledger, mailer = null, now = Date.now, timing = {} }) {
  const salt = randomBytes(32);
  const h = (...parts) => {
    const x = createHash('sha256').update(salt);
    for (const p of parts) x.update(`${p}\n`);
    return x.digest('hex');
  };
  const perPeer = RateLimiter.perMinute(LOGIN_PER_PEER_PER_MINUTE, LOGIN_PER_PEER_PER_MINUTE, { now });
  const perWide = RateLimiter.perMinute(LOGIN_PER_WIDE_GROUP_PER_MINUTE, LOGIN_PER_WIDE_GROUP_PER_MINUTE, { now });
  const perAddress = RateLimiter.perMinute(LOGIN_PER_ADDRESS_PER_MINUTE, LOGIN_PER_ADDRESS_PER_MINUTE, { now });
  const overall = createFairLoginBudget({ now });
  const verifies = RateLimiter.perMinute(LOGIN_VERIFY_PER_MINUTE, LOGIN_VERIFY_PER_MINUTE, { now }); // U3: verify's own ceiling
  const mailerMs = timing.mailer ?? MAILER_CALL_MAX_MS;

  /**
   * The gateway's limits, checked before the ledger sees the op. Returns an error code or null. Abuse bounds of
   * the gateway (no rule id in the system logic; values [to set]):
   *   - per client address group (IPv4 address, IPv6 /64) and per wider group (IPv6 /48: one site's addresses);
   *   - per login address (email or wallet) AND client group, so nobody can lock another person's login by
   *     spending that address's budget from elsewhere (the ledger keeps its own per-email budget);
   *   - overall, spent last: attempts refused by the caller's own limits do not use it up for others. U3
   *     (proposal, to be confirmed): first steps only, per wide group; 10% kept for groups with no first step in the
   *     last minute; beyond the shared 90% groups above their fair share are refused (createFairLoginBudget).
   */
  function limit(op, payload, peer) {
    const group = addressKey(peer ?? 'invalid');
    const wide = group.startsWith('6:') ? group.split(':').slice(0, 4).join(':') : group; // "6:a:b:c" = /48
    if (!perPeer.take(h('p', group)).ok) return ERR.RATE_LIMITED;
    if (wide !== group && !perWide.take(h('w', wide)).ok) return ERR.RATE_LIMITED;
    if (!perAddress.take(h('a', loginAddress(op, payload), group)).ok) return ERR.RATE_LIMITED;
    const first = LOGIN_FIRST_STEPS.includes(op);
    if (!overall.take(h('w', wide), { first })) return ERR.RATE_LIMITED; // U3: per wide group
    if (!first && !verifies.take('all').ok) return ERR.RATE_LIMITED; // U3: verifies have their own overall ceiling
    return null;
  }

  async function call(fn) {
    try {
      return await fn();
    } catch (e) {
      // An unknown code or a plain Error (a bug) is internal, never "auth failed".
      throw new Refusal((typeof e?.code === 'string' && LOGIN_LEDGER[e.code]) || ERR.INTERNAL);
    }
  }

  // v0.1 (A 847f32e): optional `created`, true only when this login made the account
  const session = (r) => ({ session: r.session ?? r.session_token, expires_at: r.expires_at, account_id: r.account_id, ...(typeof r.created === 'boolean' ? { created: r.created } : {}) });

  /**
   * Run one login op. Returns { d } (the result frame's d) or { code } (a final error).
   * @param {string} op       one of the login.* ops of protocol v0
   * @param {object} payload  already checked against idyl-protocol's OPS schema by openRequest
   * @param {string|null} peer the client address; the ledger keys its email budgets on its group (U2): a string
   *                          from addressKey (never the address itself past this point; the ledger hashes it)
   */
  async function run(op, payload, peer = null) {
    const group = addressKey(peer ?? 'invalid');
    try {
      switch (op) {
        case 'login.wallet.challenge': {
          const r = await call(() => ledger.login.walletChallenge(payload.address));
          return { d: { challenge: r.challenge, expires_at: r.expires_at } };
        }
        case 'login.wallet.verify': {
          const r = await call(() => ledger.login.wallet({ address: payload.address, challenge: payload.challenge, signature: payload.signature }));
          return { d: session(r) };
        }
        case 'login.email.start': {
          if (!mailer) return { code: ERR.INTERNAL }; // no way to deliver a code: create none
          const { code } = await call(() => ledger.login.emailStart(payload.email, group));
          // sent to the address the code signs in, never to the one typed: look-alike letters can lower-case into it
          try {
            await bounded(() => mailer.sendLoginCode({ to: normalizeEmail(payload.email), code }), mailerMs);
          } catch {
            return { code: ERR.INTERNAL }; // the code was not delivered; a new start replaces it (the ledger)
          }
          // Same answer whether or not the address has an account (no account discovery).
          return { d: { sent: true } };
        }
        case 'login.email.verify': {
          const r = await call(() => ledger.login.emailFinish({ email: payload.email, code: payload.code }, group));
          return { d: session(r) };
        }
        default:
          return { code: ERR.UNKNOWN_OP };
      }
    } catch (e) {
      if (e instanceof Refusal) return { code: e.code };
      return { code: ERR.INTERNAL };
    }
  }

  return { limit, run };
}

function bounded(fn, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    Promise.resolve()
      .then(fn)
      .then(
        (v) => {
          clearTimeout(t);
          resolve(v);
        },
        (e) => {
          clearTimeout(t);
          reject(e);
        },
      );
  });
}
