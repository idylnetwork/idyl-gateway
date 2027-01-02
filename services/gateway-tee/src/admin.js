// Admin endpoint: POST /v1/admin on the gateway's TLS listener (TLS ends in the enclave, R-G4). Operator actions on
// the ledger that no user op covers:
//   grant          R-B8 pilot top-up: { event_id, account_id, amount } applied once per event_id
//                  (`cps:` and `bonus:` ids belong to crypto top-ups and are refused here)
//   accountCredits  what was added to an account (paid, gift or unmarked) and the Terms it accepted; read only
//   revokeKeys     { account_id, key_id } revokes that API key of the account, { account_id, all: true } every one; they are
//                  refused from then on. After a rollback a key revoked later than the copy works again
//   topupDeposits  an account's crypto deposits with the sender's address, as the payment service names it; read only
//   topupRecent    crypto top-ups of the last 24 hours, largest first, with their transactions; read only
//   topupHolds     crypto top-ups (topup/topup.js): what waits (queue, recheck) and the incidents, with why
//   topupPause     { paused } the one switch: true stops all automatic credits and take-backs, false starts them again
//   topupDismiss   { event_id } closes one without crediting it (or the rest of it), for good; { reason, count } all open ones
//                  with that reason, if there are exactly count of them
//   topupToken     IDYL's own token as a coin: { mint, program, decimals, logo (PNG, base64), state: off | soon | live, bonus_bps, promo, account_day_usd_micro,
//                  total_day_usd_micro, max_price_e8 }, within the measured config's `own_token`; the first call needs the first five, later ones say only what
//                  changes. Mint, program and decimals can never be changed (topup/own-token.js)
//   topupTokenShow  what is set now, and what was credited in it in 24 hours; read only
//   pictures       pictures in our apps (pictures.js): {} shows what is set and whether they are available; { on, tiers, per_answer, per_task }
//                  sets what is given, within the measured config's `pictures`. Off until switched on; kept in the ledger
//   dictation      dictation in our apps (dictation.js): {} shows, { on } switches. Off until switched on; kept in the ledger
//   nearRule       R-P3 build rule for NEAR's new code (near-rule.js): {} shows what it let in, what waits and why; { on } switches it
//                  (no signature needed; kept in the ledger, on until switched off); { text } / { take } move a signed configuration to another machine
//   captcha        captchas in our apps (captcha.js): {} shows, { on } switches. Off until switched on; kept in the ledger
//   errors         how often people meet which error (error-counts.js, R-E1 to R-E6): {} fetches the counts of today and yesterday, { on }
//                  switches the counting. Off until switched on; kept in the ledger
//   sight          pictures as input (R-V6a, R-V15): {} shows for each route that sees who can send some and why not everybody, and how many
//                  requests with pictures are not settled; { on, route_id, account_id } switches, for a route, an account, both or
//                  everybody; { as_all: true, account_id }: that account as everybody again. Closed until switched on; kept in the ledger
//   setStatus      G1 account status: { account_id, status: active | suspended }
//   blockProvider  R-P5 / E6 abuse report: { provider, provider_request_id } blocks that account for that provider only
//   providerReport R-P5: { provider, provider_request_id, issued_at (ms), signature (ed25519, 128 hex) } a provider's
//                  own signed abuse report, relayed by the operator; ledger.providerReport checks the signature
//                  with that provider's key in the measured config (`abuse_report_keys`), its age and replay, then
//                  blocks that account for that provider only (G3 skips the provider for it from the next request).
//                  Refusals: report_not_authenticated, report_stale, report_replayed, report_rate_limited.
//   raiseTail      R-B6 after a reconciliation alert: { route_id, factor_permille? } raises the R-B4 (c) tail
//   reconcile      R-B6 daily run inside the enclave: { from, to, bills: [{ provider, provider_key_id, billed_usd_micro }] }
//                  → ledger reconcile() over the committed RequestRecords (content-free: amounts per provider key)
//   publishReleaseList  R-G1: { document } a signed release list; checked against the release key(s) in the measured
//                  config (verifyList: signature, expiry, schema) and stored only if its version is higher than the
//                  stored one (same version: only the identical document); GET /v1/release-list serves it
//   clearReview    R-K1: { route_id } a route in `review` (proof invalid, or missing above the rate) takes requests
//                  again once IDYL checked it; providers.clearReview → { route_id, cleared: true }. A route not in
//                  review (or unknown to provider-tee) answers 409 not_in_review: the operator's clear did nothing.
//                  provider-tee persists the review in its provider state (state v2), so a restart never clears it
//                  without IDYL.
//   banKey         E6 / R-P4: { provider, key_id } a provider key the provider banned (or the operator retires after an
//                  abuse report); providers.banKey(provider, key_id) → { moved, unassigned } (groups of accounts
//                  moved to a spare key / left without a key). provider-tee's pool (key-pool.js) then serves the
//                  accounts of that key from one spare key (a group already moved once is halved over two spares); with
//                  no spare left their requests on that provider are refused (alert key_pool_exhausted). provider-tee
//                  persists the ban (its state store) and alerts key_banned. key_id is provider-tee's id (sha256(key)
//                  hex, first 16), never the key.
//   health         section 10: content-free state for the operator's alert script (health.js)
//   door           before an update: { closed: true } refuses new questions ("draining", free) while what runs goes on, false opens,
//                  {} asks → { closed, answers: how many still run }. It opens by itself after DOOR_OPENS_MS and at every start
//   handover       R-U8: this machine hands over to the next one: { to: address of its own port } copies ahead and has it check itself,
//                  { go: true } switches (handover-give.js), {} asks → { phase, why?, to, answers, reports, at }
//   publishAcceptedList  G4/R-G7: { document } a signed AcceptedList, loaded by provider-tee (same checks there) and
//                  kept on the encrypted volume for the next boot; GET /v1/accepted-list serves it
//   recoveryInfo, snapshotList, snapshotExport, snapshotImportPart, moveStateAside, restoreFromSink, prepareRollback
//                  The ledger's snapshots, restore and rollback (recovery.js); the last four only in maintenance mode
//
// Authentication: `authorization: Bearer <token>`, compared (constant time, as SHA-256 digests) with the CVM secret
// named IDYL_ADMIN_TOKEN (env.js). The token's value is entered by a human as a CVM secret and is never in the
// repository, the image or a log. No secret configured → the endpoint answers 404, as if it did not exist. The token
// is 32+ random characters, so guessing is not the risk; failed attempts are limited per client address group only to shed
// load, and a request with the right token is never refused by that limit (nobody can lock the operator out).
// Whether the secret is set switches the endpoint on, as a provider key's presence switches that provider on (R-G5:
// env carries secrets only; this is the secret's presence, not a flag).
//
// Body: JSON { op, payload } ≤ ADMIN_MAX_BODY. Answers JSON: 200 { result }, or { code } with 400 (malformed),
// 401 (auth_failed), 409 (the ledger refused: its code), 429 (rate_limited), 500 (internal).
// G5: a log line carries the op name and a result code from fixed lists; never ids, amounts or the token.

import { createHash, timingSafeEqual } from 'node:crypto';
import { RateLimiter } from './ratelimit.js';
import { addressKey } from './address.js';
import { ADMIN_AUTH_FAILURES_PER_MINUTE, ADMIN_MAX_BODY } from './constants.js';
import { planRecovery, RECOVERY_OPS, RECOVERY_CODES } from './recovery.js';
import { HOLD_REASONS } from './topup/topup.js';
import { tokenPayloadOk } from './topup/own-token.js';
import { picturesPayloadOk } from './pictures.js';
import { picturesOpenPayloadOk } from './pictures-open.js';
import { studioPayloadOk } from './studio.js';
import { dictationPayloadOk } from './dictation.js';
import { captchaPayloadOk } from './captcha.js';
import { phalaPayload } from './phala-rule.js';
import { nearRulePayloadOk } from './near-rule.js';
import { PROVIDERS } from '../../provider-tee/src/constants.js';

export const ADMIN_PATH = '/v1/admin';
export const ADMIN_OPS = Object.freeze(['grant', 'setStatus', 'blockProvider', 'providerReport', 'raiseTail', 'reconcile', 'publishReleaseList', 'publishAcceptedList', 'health', 'door', 'handover', 'pictures', 'picturesOpen', 'studio', 'dictation', 'captcha', 'phalaRule', 'nearRule', 'errors', 'sight', 'clearReview', 'banKey', 'topupHolds', 'topupRecent', 'topupPause', 'topupDismiss', 'topupAddresses', 'topupDeposits', 'topupToken', 'topupTokenShow', 'accountCredits', 'revokeKeys', ...RECOVERY_OPS]);
/** Ledger refusal codes passed back to the operator (anything else is `internal`). */
export const ADMIN_LEDGER_CODES = Object.freeze(['bad_request', 'unknown_account', 'unknown_key', 'unknown_provider_request', 'fenced', 'halted', 'no_service', 'draining', 'anchor_unavailable', 'closed', 'report_not_authenticated', 'report_stale', 'report_replayed', 'report_rate_limited']);
/** publishReleaseList refusals: list_signature (not signed by the configured key(s)), list_expired, list_malformed,
 *  list_version (not newer than the stored list), no_release_keys (none in the measured config). */
export const ADMIN_LIST_CODES = Object.freeze(['list_signature', 'list_expired', 'list_malformed', 'list_version', 'no_release_keys']);
/** provider-tee's refusals for provider ops: not_in_review (clearReview on a route not in review, or unknown to provider-tee). */
export const ADMIN_PROVIDER_CODES = Object.freeze(['not_in_review']);
/** Crypto top-ups (topup/topup.js): off here, nothing open with that event id or reason, or another number of them than given;
 *  token_*: no place for one in the measured config, the first call did not say all, another mint than the one set, not a mint (or one of another coin), not a plain small PNG, above the measured limits, live without a highest price that is believed. */
export const ADMIN_TOPUP_CODES = Object.freeze(['topup_off', 'topup_unavailable', 'no_such_hold', 'amount_differs', 'token_no_place', 'token_incomplete', 'token_fixed', 'token_mint', 'token_logo', 'token_limits', 'token_price']);
/** pictures: none in the measured config (or off since boot, health says why); a tier the measured config does not have. */
export const ADMIN_PICTURE_CODES = Object.freeze(['no_pictures', 'pictures_tiers']);
/** picturesOpen: none in the measured config (or off since boot, health says why); a way the config does not have. */
export const ADMIN_PICTURES_OPEN_CODES = Object.freeze(['no_pictures_open', 'pictures_open_way']);
/** studio: no videos in the measured config and no order open; an offer the config does not have; an order that is not here. */
export const ADMIN_STUDIO_CODES = Object.freeze(['no_studio', 'studio_offer', 'unknown_request']);
/** dictation: none in the measured config, or off since boot (health says why). */
export const ADMIN_DICTATION_CODES = Object.freeze(['no_dictation']);
/** captcha: none in the measured config, or off since boot (health says why). */
export const ADMIN_CAPTCHA_CODES = Object.freeze(['no_captcha']);
/** nearRule: a configuration that the signed list does not name. */
export const ADMIN_NEAR_RULE_CODES = Object.freeze(['text_not_signed']);
/** sight: a route that takes no pictures cannot be switched; with none that does, nothing can be switched on. */
export const ADMIN_SIGHT_CODES = Object.freeze(['no_such_route']);
/** grant: a new event id must say whether the credit was paid for. */
export const ADMIN_GRANT_CODES = Object.freeze(['event_id_unmarked']);
/** handover: { go } before the next machine is ready. */
export const ADMIN_HANDOVER_CODES = Object.freeze(['not_ready']);
export const ADMIN_RESULTS = Object.freeze(['ok', 'auth_failed', 'rate_limited', 'internal', ...ADMIN_HANDOVER_CODES, ...ADMIN_LEDGER_CODES, ...ADMIN_LIST_CODES, ...RECOVERY_CODES, ...ADMIN_PROVIDER_CODES, ...ADMIN_TOPUP_CODES, ...ADMIN_PICTURE_CODES, ...ADMIN_PICTURES_OPEN_CODES, ...ADMIN_STUDIO_CODES, ...ADMIN_SIGHT_CODES, ...ADMIN_DICTATION_CODES, ...ADMIN_NEAR_RULE_CODES, ...ADMIN_GRANT_CODES]);

const str = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const ACCOUNT_ID = /^[0-9a-f]{32}$/; // The ledger's account ids (randomId: 16 random bytes, hex)
// Ids used as keys of the ledger's plain-object state: plain characters only, and never a name Object.prototype has
// (`__proto__`, `constructor`...), so an admin call cannot reach the prototype.
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const keyId = (v) => typeof v === 'string' && KEY_ID.test(v) && !(v in Object.prototype);
const int = (v, min) => Number.isSafeInteger(v) && v >= min;
// provider-tee's route ids: `<provider>:<upstream model>` (provider-tee routeIdOf); the model part may hold '/' and ':'
// (NEAR's `z-ai/glm-5.3`). The provider prefix keeps it from ever being an Object.prototype name.
const ROUTE_ID = new RegExp(`^(${PROVIDERS.join('|')}):[\\x21-\\x7e]{1,200}$`);
const routeId = (v) => typeof v === 'string' && ROUTE_ID.test(v);
const provider = (v) => typeof v === 'string' && PROVIDERS.includes(v); // known providers (E6 banKey, R-P5 providerReport)
const providerRequestId = (v) => typeof v === 'string' && v.length >= 1 && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v); // The ledger's provId

/**
 * R-P5: the measured config's `abuse_report_keys` { provider: ed25519 public key hex | [hex] } → abuseReportKeys.
 * Only known providers, 64-hex keys; anything else refuses the boot (a typo would leave that provider without a key,
 * every report refused as report_not_authenticated). Absent → {} (no provider can report).
 */
export function loadAbuseReportKeys(keys) {
  if (keys === undefined) return {};
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) throw new Error('abuse_report_keys: { provider: ed25519 public key hex | [hex] }');
  const out = {};
  for (const [name, v] of Object.entries(keys)) {
    if (!provider(name)) throw new Error(`abuse_report_keys: unknown provider ${JSON.stringify(name).slice(0, 40)}`);
    const list = Array.isArray(v) ? v : [v];
    if (!list.length || list.length > 8 || !list.every((k) => typeof k === 'string' && /^[0-9a-f]{64}$/.test(k))) throw new Error(`abuse_report_keys.${name}: 1-8 ed25519 public keys, 64 lowercase hex`);
    out[name] = [...list];
  }
  return out;
}

const topupOf = (extra) => {
  if (!extra.topup) throw Object.assign(new Error('top-ups are off'), { code: 'topup_off' });
  return extra.topup;
};

/** Checks an admin payload; returns the ledger call or null when malformed. Extra fields are refused. */
function plan(op, p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const only = (...k) => Object.keys(p).every((x) => k.includes(x));
  switch (op) {
    case 'grant':
      if (!only('event_id', 'account_id', 'amount') || !keyId(p.event_id) || /^(cps|bonus):/.test(p.event_id) || !(typeof p.account_id === 'string' && ACCOUNT_ID.test(p.account_id)) || !int(p.amount, 1)) return null;
      return async (l) => { // awaited: in maintenance the ledger's stand-in refuses with a promise
        // `gift:` or `paid:` for a new one, so that every credit says what it was; an older id is a retry and changes nothing
        if (!/^(gift|paid):./.test(p.event_id) && !(await l.knowsEvent(p.event_id))) throw Object.assign(new Error('event id'), { code: 'event_id_unmarked' });
        return l.grant({ event_id: p.event_id, account_id: p.account_id, amount: p.amount });
      };
    case 'accountCredits':
      if (!only('account_id') || !(typeof p.account_id === 'string' && ACCOUNT_ID.test(p.account_id))) return null;
      return async (l) => {
        const r = await l.accountCredits(p.account_id);
        if (!r) throw Object.assign(new Error('account'), { code: 'unknown_account' });
        return r;
      };
    case 'revokeKeys': { // one or all: said, never meant by leaving something out
      const one = only('account_id', 'key_id') && typeof p.key_id === 'string' && /^[0-9a-f]{32}$/.test(p.key_id);
      if (!(typeof p.account_id === 'string' && ACCOUNT_ID.test(p.account_id)) || !(one || (only('account_id', 'all') && p.all === true))) return null;
      return (l) => l.revokeKeys({ account_id: p.account_id, key_id: one ? p.key_id : null });
    }
    case 'topupDeposits':
      if (!only('account_id', 'cursor') || !(typeof p.account_id === 'string' && ACCOUNT_ID.test(p.account_id)) || (p.cursor !== undefined && !str(p.cursor, 512))) return null;
      return (_l, x) => topupOf(x).topupDeposits({ account_id: p.account_id, cursor: p.cursor });
    case 'topupHolds':
      if (Object.keys(p).length) return null;
      return (_l, x) => topupOf(x).topupHolds();
    case 'topupRecent':
      if (Object.keys(p).length) return null;
      return (_l, x) => topupOf(x).topupRecent();
    case 'topupAddresses':
      if (!only('from') || (p.from !== undefined && !int(p.from, 0))) return null;
      return (_l, x) => topupOf(x).topupAddresses({ from: p.from });
    case 'topupPause':
      if (!only('paused') || typeof p.paused !== 'boolean') return null;
      return (_l, x) => topupOf(x).topupPause({ paused: p.paused });
    case 'topupToken':
      if (!tokenPayloadOk(p)) return null;
      return (_l, x) => topupOf(x).topupToken(p);
    case 'pictures':
      if (!picturesPayloadOk(p)) return null;
      return (_l, x) => x.pictures(p);
    case 'picturesOpen':
      if (!picturesOpenPayloadOk(p)) return null;
      return (_l, x) => x.picturesOpen(p);
    case 'studio':
      if (!studioPayloadOk(p)) return null;
      return (_l, x) => x.studio(p);
    case 'dictation':
      if (!dictationPayloadOk(p)) return null;
      return (_l, x) => x.dictation(p);
    case 'captcha':
      if (!captchaPayloadOk(p)) return null;
      return (_l, x) => x.captcha(p);
    case 'phalaRule':
      if (!phalaPayload(p)) return null;
      return (_l, x) => x.phalaRule(p);
    case 'nearRule':
      if (!nearRulePayloadOk(p)) return null;
      return (_l, x) => x.nearRule(p);
    case 'errors':
      if (!only('on') || (p.on !== undefined && typeof p.on !== 'boolean')) return null;
      return (_l, x) => x.errors(p);
    case 'sight': // a scope only with a switch; never a switch meant by leaving `on` out; `as_all` is for one account, everywhere
      if (p.as_all !== undefined ? !(only('as_all', 'account_id') && p.as_all === true && p.account_id !== undefined) : !only('on', 'route_id', 'account_id') || (p.on === undefined ? Object.keys(p).length > 0 : typeof p.on !== 'boolean')) return null;
      if ((p.route_id !== undefined && !routeId(p.route_id)) || (p.account_id !== undefined && !(typeof p.account_id === 'string' && ACCOUNT_ID.test(p.account_id)))) return null;
      return (_l, x) => x.sight(p);
    case 'topupTokenShow':
      if (Object.keys(p).length) return null;
      return (_l, x) => topupOf(x).topupTokenShow();
    case 'topupDismiss':
      if (only('reason', 'count') && HOLD_REASONS.includes(p.reason) && int(p.count, 1)) return (_l, x) => topupOf(x).topupDismiss({ reason: p.reason, count: p.count });
      if (!only('event_id') || !keyId(p.event_id)) return null;
      return (_l, x) => topupOf(x).topupDismiss({ event_id: p.event_id });
    case 'setStatus':
      if (!only('account_id', 'status') || !(typeof p.account_id === 'string' && ACCOUNT_ID.test(p.account_id)) || (p.status !== 'active' && p.status !== 'suspended')) return null;
      return async (l) => {
        await l.setStatus(p.account_id, p.status);
        return { account_id: p.account_id, status: p.status };
      };
    case 'blockProvider':
      if (!only('provider', 'provider_request_id') || !keyId(p.provider) || !str(p.provider_request_id, 256)) return null;
      return (l) => l.blockProvider({ provider: p.provider, provider_request_id: p.provider_request_id });
    case 'providerReport':
      // The ledger's own checks, kept here so a malformed report is a 400, never a ledger call (R-P5)
      if (!only('provider', 'provider_request_id', 'issued_at', 'signature') || !provider(p.provider) || !providerRequestId(p.provider_request_id)) return null;
      if (!int(p.issued_at, 0) || !(typeof p.signature === 'string' && /^[0-9a-f]{128}$/.test(p.signature))) return null;
      return (l) => l.providerReport({ provider: p.provider, provider_request_id: p.provider_request_id, issued_at: p.issued_at, signature: p.signature });
    case 'raiseTail':
      if (!only('route_id', 'factor_permille') || !routeId(p.route_id) || (p.factor_permille !== undefined && !int(p.factor_permille, 1000))) return null;
      return (l) => (p.factor_permille === undefined ? l.raiseTail(p.route_id) : l.raiseTail(p.route_id, p.factor_permille));
    case 'reconcile': {
      if (!only('from', 'to', 'bills') || !isoTime(p.from) || !isoTime(p.to) || Date.parse(p.from) >= Date.parse(p.to) || !Array.isArray(p.bills) || p.bills.length > 300) return null;
      const okBill = (b) => b && typeof b === 'object' && Object.keys(b).every((k) => ['provider', 'provider_key_id', 'billed_usd_micro'].includes(k)) && keyId(b.provider) && (b.provider_key_id === undefined || b.provider_key_id === null || keyId(b.provider_key_id)) && int(b.billed_usd_micro, 0);
      if (!p.bills.every(okBill)) return null;
      return (_l, x) => x.reconcile({ from: Date.parse(p.from), to: Date.parse(p.to), bills: p.bills });
    }
    case 'clearReview':
      if (!only('route_id') || !routeId(p.route_id)) return null;
      return (_l, x) => x.clearReview(p.route_id);
    case 'banKey':
      if (!only('provider', 'key_id') || !provider(p.provider) || !(typeof p.key_id === 'string' && /^[0-9a-f]{16}$/.test(p.key_id))) return null;
      return (_l, x) => x.banKey(p.provider, p.key_id);
    case 'health':
      if (Object.keys(p).length) return null;
      return (_l, x) => x.health();
    case 'door':
      if (!only('closed') || (p.closed !== undefined && typeof p.closed !== 'boolean')) return null;
      return (_l, x) => x.door(p);
    case 'handover':
      if (!only('to', 'go') || (p.to !== undefined && !(str(p.to, 300) && p.to.startsWith('https://'))) || (p.go !== undefined && p.go !== true) || (p.go && p.to !== undefined)) return null;
      return (_l, x) => x.handover(p);
    case 'publishReleaseList':
    case 'publishAcceptedList':
      if (!only('document') || !p.document || typeof p.document !== 'object') return null;
      return (_l, x) => x[op](p.document);
    default: {
      const r = planRecovery(op, p, only); // recovery.js: snapshots, restore, rollback, recoveryInfo
      return r === undefined ? null : r;
    }
  }
}
const isoTime = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/.test(v) && Number.isFinite(Date.parse(v));

/** The admin ops that call provider-tee (main.js passes them in `extra`): R-K1 clearReview, E6 banKey. pics, speech: { spec, providers } of pictures.js and dictation.js. */
export function providerOps(providers, pics = null, speech = null) {
  const apart = [...(pics ? [{ providers: pics.providers, routes: [pics.spec.route] }] : []), ...(speech ? [{ providers: speech.providers, routes: speech.spec.routes }] : [])];
  const at = (route_id) => apart.find((x) => x.routes.some((r) => r.id === route_id))?.providers ?? providers;
  return {
    clearReview: (route_id) => {
      if (at(route_id).clearReview(route_id) !== true) throw Object.assign(new Error('not in review'), { code: 'not_in_review' });
      return { route_id, cleared: true };
    },
    banKey: (provider, key_id) => {
      const r = providers.banKey(provider, key_id);
      for (const x of apart) if (x.routes.some((r) => r.provider === provider)) x.providers.banKey(provider, key_id); // the same key, in their own pools
      return { provider, key_id, moved: r?.moved ?? 0, unassigned: r?.unassigned ?? 0 };
    },
  };
}

/**
 * The op `sight` (R-V15). A route that sees is closed until it is opened here: for everybody, for one account, for one account on one
 * route. A switch lasts until it is set again, also over a restart; text goes on. An account's own entry goes before the one for all, so
 * `on` for all leaves an account that is off by name (also by losses); but `off` for all leaves nobody on by name. `as_all` takes an
 * account's own entries away.
 * → { opened?, note?, routes: { <route>: { can_send, why?, on, off } }, unsettled }: the routes that `on` without a route opened; who can
 * send now, why not everybody, the accounts with an entry of their own that can and that cannot; and how many requests with pictures are
 * not settled.
 */
const OPENED = 'opened are the routes that can take pictures now; one that comes with a later release stays closed until somebody opens it';
export const sightOp = (ledger, providers) => async ({ on, as_all, route_id = null, account_id = null }) => {
  const routes = [...(await providers.routes()).values()].filter((r) => r.sees);
  const ids = routes.map((r) => r.id);
  if (on !== undefined || as_all) {
    if (route_id !== null ? !routes.some((r) => r.id === route_id) : on && routes.length === 0) throw Object.assign(new Error('route'), { code: 'no_such_route' });
    if (account_id !== null && !(await ledger.account(account_id))) throw Object.assign(new Error('account'), { code: 'unknown_account' });
    await ledger.setSight(as_all ? { as_all, account_id } : { route_id, account_id, on, routes: ids });
  }
  const named = Object.keys(ledger.sight().accounts).map((key) => key.split(' '));
  const said = (r) => {
    const all = ledger.sightOff({ route_id: r.id });
    const theirs = new Set(named.filter(([, route]) => route === r.id || route === '*').map(([id]) => id));
    const own = [...theirs].map((id) => [id, ledger.sightOff({ route_id: r.id, account_id: id })]);
    const yes = own.filter(([, no]) => !no).map(([id]) => id);
    const not = Object.fromEntries(own.filter(([, no]) => no).map(([id, no]) => [id, no.why]));
    const but = Object.keys(not).length;
    const some = (n) => `${n} account${n === 1 ? '' : 's'}`;
    const can_send = r.sight_paused ? 'nobody while it is paused after failures' : all ? (yes.length ? `only ${some(yes.length)}` : 'nobody') : `everybody${but ? ` but ${some(but)}` : ''}`;
    return { can_send, ...(all ? { why: all.why } : {}), on: yes, off: not };
  };
  return { ...(on && route_id === null ? { opened: ids, note: OPENED } : {}), routes: Object.fromEntries(routes.map((r) => [r.id, said(r)])), unsettled: ledger.sightUnsettled() };
};

/**
 * @param {object} o
 * @param {object} o.ledger           the ledger
 * @param {Buffer|null} o.tokenSha256 SHA-256 of the admin token (env.js adminTokenSha256), or null: endpoint off
 * @param {Function} o.log            observe.js logger
 * @param {Function} [o.now]
 * @param {object} [o.extra]          { reconcile({from,to,bills}) → report, publishReleaseList(doc) → { version } }
 */
export function createAdmin({ ledger, tokenSha256, log = () => {}, now = Date.now, extra = {} }) {
  const failures = RateLimiter.perMinute(ADMIN_AUTH_FAILURES_PER_MINUTE, ADMIN_AUTH_FAILURES_PER_MINUTE, { now }); // per address group

  function authorized(header) {
    const m = typeof header === 'string' ? /^Bearer ([\x21-\x7e]{1,512})$/.exec(header) : null;
    const given = createHash('sha256').update(m ? m[1] : '').digest();
    return m !== null && timingSafeEqual(given, tokenSha256);
  }

  /** (req, body Buffer|null) → { status, body }. The caller reads the body (≤ ADMIN_MAX_BODY) and sends the JSON. */
  async function handle(req, body) {
    if (!tokenSha256) return { status: 404, body: { code: 'not_found' } };
    if (!authorized(req.headers?.authorization)) {
      const ok = failures.take(addressKey(req.socket?.remoteAddress ?? 'invalid')).ok;
      return answer(null, ok ? 401 : 429, ok ? 'auth_failed' : 'rate_limited');
    }
    let msg;
    try {
      msg = body ? JSON.parse(body.toString('utf8')) : null;
    } catch {
      msg = null;
    }
    const op = msg && typeof msg === 'object' && ADMIN_OPS.includes(msg.op) ? msg.op : null;
    const run = op ? plan(op, msg.payload ?? {}) : null;
    if (!run) return answer(op, 400, 'bad_request');
    try {
      const result = await run(ledger, extra);
      return answer(op, 200, 'ok', result);
    } catch (e) {
      const code = ADMIN_HANDOVER_CODES.includes(e?.code) || ADMIN_LEDGER_CODES.includes(e?.code) || ADMIN_LIST_CODES.includes(e?.code) || RECOVERY_CODES.includes(e?.code) || ADMIN_PROVIDER_CODES.includes(e?.code) || ADMIN_TOPUP_CODES.includes(e?.code) || ADMIN_PICTURE_CODES.includes(e?.code) || ADMIN_PICTURES_OPEN_CODES.includes(e?.code) || ADMIN_STUDIO_CODES.includes(e?.code) || ADMIN_SIGHT_CODES.includes(e?.code) || ADMIN_DICTATION_CODES.includes(e?.code) || ADMIN_GRANT_CODES.includes(e?.code) ? e.code : 'internal';
      return answer(op, code === 'internal' ? 500 : 409, code);
    }
  }

  function answer(op, status, code, result) {
    log('admin_op', { admin_op: op ?? undefined, admin_result: code });
    return { status, body: code === 'ok' ? { result } : { code } };
  }

  // The body (up to ADMIN_MAX_BODY) is read only for a request carrying the right token: others are answered from
  // the headers alone (no 64 KiB reads for strangers).
  return { handle, maxBody: ADMIN_MAX_BODY, mayReadBody: (req) => !!tokenSha256 && authorized(req.headers?.authorization) };
}
