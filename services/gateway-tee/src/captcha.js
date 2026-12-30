// Captcha (idyl-protocol v0.27, op `captcha`): the measured config, the operator's switch, the limits and the call to
// the captcha service (2captcha or rucaptcha: one API, two hosts) over https. gateway.js runCaptcha carries one
// captcha through.
//
// Apart from the text models, as pictures.js and dictation.js are: no provider-tee instance, no route, no check; its own
// counters and alert names. Whatever is wrong with captcha turns only it off, and nothing of it pages.
//   The person never has a captcha service account: our one key lies with the gateway (IDYL_CAPTCHA_KEY), never in the
//   app. The service gets the page's address (as the payload names it: the app drops query and fragment), the public
//   sitekey, or the picture alone. Never cookies, never the page's text.
//   The service's own `cost` is what we pay; the person pays our price (config `captcha.price`, by kind). A failed
//   captcha (no solution, ERROR_CAPTCHA_UNSOLVABLE) costs nothing.
//   A kind whose answer is a token may be ordered twice (R-CP7, 2026-12-30): the first good answer counts, the person pays once.
import https from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import { P } from './protocol.js';
import { RateLimiter } from './ratelimit.js';
import { CAPTCHAS_PER_MINUTE, CAPTCHAS_CONCURRENT, CAPTCHAS_AT_ONCE, CAPTCHA_POLL_MS, CAPTCHA_SECOND_MS } from './constants.js';

export const CAPTCHA_PRICED_KINDS = Object.freeze(P.CAPTCHA.KINDS);
const only = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k));
const tiersOk = (v) => Array.isArray(v) && v.length > 0 && new Set(v).size === v.length && v.every((x) => ['standard', 'fast', 'unrestricted'].includes(x));
const HOST_RE = /^[a-z0-9]([a-z0-9-]{0,60}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,60}[a-z0-9])?)+$/;

/** What is wrong with the measured config's `captcha` (check-release.mjs refuses the release), or null. Absent: no captcha. */
export function captchaConfigProblem(config) {
  const c = config?.captcha;
  if (c === undefined) return null;
  const bad = (why) => `captcha_bad: ${why}`;
  if (!only(c, ['offering', 'host', 'price', 'tiers', 'no_tool', 'per_task', 'wait_seconds'])) return bad('{ offering, host, price, tiers, per_task, wait_seconds, no_tool? }, nothing else');
  if (typeof c.offering !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(c.offering)) return bad('offering');
  if ((Array.isArray(config.catalog) ? config.catalog : []).some((o) => o?.id === c.offering) || config.pictures?.offering === c.offering || config.dictation?.offering === c.offering) return bad('offering has the name of another one');
  if (typeof c.host !== 'string' || !HOST_RE.test(c.host)) return bad('host: a host name, such as api.2captcha.com');
  if (!only(c.price, [...CAPTCHA_PRICED_KINDS])) return bad(`price: { ${CAPTCHA_PRICED_KINDS.join(', ')} }, nothing else`);
  // a kind since v0.28 may be left out: it is not sold (R-C1). The first five stay: an older client reads no catalog without one of them.
  const mayMiss = (k) => c.price[k] === undefined && P.CAPTCHA.KINDS_28.includes(k);
  if (!CAPTCHA_PRICED_KINDS.every((k) => mayMiss(k) || (Number.isSafeInteger(c.price[k]) && c.price[k] >= 1))) return bad('price: micro-USD for one captcha of each kind');
  if (!tiersOk(c.tiers)) return bad('tiers: standard, fast or unrestricted, each once');
  if (!Number.isSafeInteger(c.per_task) || c.per_task < 1 || c.per_task > 64) return bad('per_task: 1 to 64');
  if (!Number.isSafeInteger(c.wait_seconds) || c.wait_seconds < 5 || c.wait_seconds > 300) return bad('wait_seconds: 5 to 300');
  if (c.no_tool !== undefined && !(Array.isArray(c.no_tool) && c.no_tool.length > 0 && c.no_tool.length <= 64 && new Set(c.no_tool).size === c.no_tool.length && c.no_tool.every((x) => typeof x === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(x)))) return bad('no_tool: offering ids, each once');
  return null;
}

/**
 * The measured block, checked against the cost prices (R-C1: `captcha` key of IDYL_PROVIDER_PRICES, micro-USD per
 * captcha of each kind; absent: no cost price is known and nothing is checked). → null (no block) | { off: why } | spec
 */
export function captchaOf(config, costPrices = null) {
  if (config?.captcha === undefined) return null;
  if (captchaConfigProblem(config)) return { off: 'bad_config' };
  const { offering: id, host, price: asked, tiers, no_tool = [], per_task, wait_seconds } = config.captcha;
  // R-C1: the cost of one captcha of each kind is `captcha:<kind>` in IDYL_PROVIDER_PRICES (out_usd_micro_per_m); a kind
  // sold below its cost is not sold; none left: off. No cost price of a kind: it is sold as asked (no check).
  const cost = (k) => (costPrices instanceof Map ? costPrices.get(`captcha:${k}`)?.price_out : costPrices?.[k]);
  const unused = CAPTCHA_PRICED_KINDS.filter((k) => { const c = cost(k); return Number.isSafeInteger(c) && asked[k] < c; }).map((k) => ({ kind: k, why: 'below_cost' }));
  const price = Object.fromEntries(CAPTCHA_PRICED_KINDS.filter((k) => asked[k] !== undefined && !unused.some((u) => u.kind === k)).map((k) => [k, asked[k]]));
  if (Object.keys(price).length === 0) return { off: 'below_cost', unused };
  // R-CP7 (2026-12-30): a second order only where both together cost less than the kind's price; a cost that is not known covers none
  const twice = Object.fromEntries(Object.entries(CAPTCHA_SECOND_MS).filter(([k]) => price[k] !== undefined && Number.isSafeInteger(cost(k)) && 2 * cost(k) < price[k]));
  // as pictures.js: the ledger's offering, kind 'captcha' (charged whole or not at all); price_out is the dearest
  // kind's price, the kind's own price goes with the reservation
  const offering = Object.freeze({ id, kind: 'captcha', price_in: 0, price_out: Math.max(...Object.values(price)), default_max_tokens: P.CAPTCHA.UNITS, routes: Object.freeze(['captcha']) });
  return Object.freeze({ offering, host, price: Object.freeze(price), tiers: Object.freeze([...tiers]), no_tool: Object.freeze([...no_tool]), per_task, wait_seconds, twice: Object.freeze(twice), unused: Object.freeze(unused) });
}

/** The admin op's payload: {} shows; { on } switches. */
export const captchaPayloadOk = (p) => only(p, ['on']) && (p.on === undefined || typeof p.on === 'boolean');

/** The captcha service's task for a kind of ours. Our names, never the service's task types, leave the gateway. */
export function captchaTask(payload) {
  const { kind, websiteURL, websiteKey, image, pageAction } = payload;
  const extra = payload.extra && typeof payload.extra === 'object' ? payload.extra : {};
  switch (kind) {
    case 'recaptcha-v2':
      return { type: 'RecaptchaV2TaskProxyless', websiteURL, websiteKey, ...(extra.invisible === true ? { isInvisible: true } : {}) };
    case 'recaptcha-v3':
      return { type: 'RecaptchaV3TaskProxyless', websiteURL, websiteKey, minScore: 0.7, ...(pageAction ? { pageAction } : {}) };
    case 'hcaptcha':
      return { type: 'HCaptchaTaskProxyless', websiteURL, websiteKey };
    case 'turnstile':
      return { type: 'TurnstileTaskProxyless', websiteURL, websiteKey };
    case 'geetest':
      // GeeTest v4 carries its captcha_id instead of a gt/challenge pair (2captcha API v2, GeeTestTaskProxyless).
      if (extra.version === 4) return { type: 'GeeTestTaskProxyless', websiteURL, version: 4, initParameters: { captcha_id: websiteKey } };
      return {
        type: 'GeeTestTaskProxyless',
        websiteURL,
        ...(websiteKey ? { gt: websiteKey } : {}),
        ...(extra.challenge ? { challenge: extra.challenge } : {}),
        ...(extra.apiServerSubdomain ? { geetestApiServerSubdomain: extra.apiServerSubdomain } : {}),
      };
    case 'funcaptcha':
      return { type: 'FunCaptchaTaskProxyless', websiteURL, websitePublicKey: websiteKey, ...(extra.apiSubdomain ? { funcaptchaApiJSSubdomain: extra.apiSubdomain } : {}), ...(extra.data ? { data: extra.data } : {}) };
    case 'yandex':
      return { type: 'YandexSmartCaptchaTaskProxyless', websiteURL, websiteKey, ...(extra.apiDomain ? { apiDomain: extra.apiDomain } : {}) };
    case 'amazon':
      // Amazon WAF: key, iv and context come from the page itself; context is required for the challenge_script form.
      if (extra.iv && extra.context) {
        return { type: 'AmazonTaskProxyless', websiteURL, websiteKey, iv: extra.iv, context: extra.context, ...(extra.challengeScript ? { challengeScript: extra.challengeScript } : {}), ...(extra.captchaScript ? { captchaScript: extra.captchaScript } : {}) };
      }
      return { type: 'AmazonTaskProxyless', websiteURL, websiteKey, ...(extra.jsapiScript ? { jsapiScript: extra.jsapiScript } : {}) };
    case 'image':
      return { type: 'ImageToTextTask', body: image };
    case 'grid':
      // A picture cut into a grid (a reCAPTCHA quiz of 9 tiles, a FunCaptcha grid): the service names the cells, the app
      // clicks them. comment is the instruction the page shows, which the service needs.
      return {
        type: 'GridTask',
        body: image,
        ...(Number.isInteger(extra.rows) && extra.rows > 0 ? { rows: extra.rows } : {}),
        ...(Number.isInteger(extra.columns) && extra.columns > 0 ? { columns: extra.columns } : {}),
        ...(typeof extra.comment === 'string' && extra.comment ? { comment: extra.comment } : {}),
      };
    case 'click':
      // "Click where the … is": the service names the places on the picture (CoordinatesTask).
      return { type: 'CoordinatesTask', body: image, ...(typeof extra.comment === 'string' && extra.comment ? { comment: extra.comment } : {}) };
    case 'rotate':
      // Turn a picture to where it belongs: the service answers the angle (RotateTask), in degrees, clockwise.
      return { type: 'RotateTask', body: image, ...(Number.isFinite(extra.angle) && extra.angle > 0 ? { angle: extra.angle } : {}), ...(typeof extra.comment === 'string' && extra.comment ? { comment: extra.comment } : {}) };
    case 'drag':
      // Carry the pieces onto the background (DragAndDropTask): the background is the picture, the pieces travel with
      // `images`, in the order the service answers for them.
      return { type: 'DragAndDropTask', background: image, images: Array.isArray(payload.images) ? payload.images : [], ...(typeof extra.comment === 'string' && extra.comment ? { comment: extra.comment } : {}) };
    default:
      return null;
  }
}

/**
 * The value a ready answer carries, and what a kind's answer may carry besides it: a token (reCAPTCHA, hCaptcha,
 * Turnstile, Yandex, Amazon), the text of a picture, or GeeTest's own three strings, which the page's widget needs all of.
 */
export function captchaValueOf(solution, kind = null) {
  if (solution && typeof solution === 'object') {
    // GeeTest v3 answers with three strings, v4 with five (lot_number, captcha_output, pass_token, gen_time): the
    // page's own script posts all of them, so all of them go on as JSON.
    if (kind === 'geetest' || (solution.challenge && solution.validate && solution.seccode) || (solution.lot_number && solution.pass_token && solution.captcha_output)) {
      const keys = ['challenge', 'validate', 'seccode', 'captcha_id', 'lot_number', 'pass_token', 'gen_time', 'captcha_output'];
      const got = {};
      for (const k of keys) if (typeof solution[k] === 'string' && solution[k].length > 0) got[k] = solution[k];
      if (got.lot_number && got.pass_token && got.captcha_output) return JSON.stringify(got);
      if (got.challenge && got.validate && got.seccode) return JSON.stringify({ challenge: got.challenge, validate: got.validate, seccode: got.seccode });
    }
  }
  const v = solution?.token ?? solution?.gRecaptchaResponse ?? solution?.text;
  if (typeof v === 'string' && v.length > 0 && v.length <= P.CAPTCHA.VALUE_MAX) return v;
  // A grid's answer is the numbers of the cells (1 is the top left one, counting along each row), carried as JSON.
  if (Array.isArray(solution?.click) && solution.click.length > 0 && solution.click.every((n) => Number.isInteger(n) && n > 0 && n <= 1000)) return JSON.stringify({ click: solution.click });
  // A picture to turn (RotateTask): the angle the service names, in degrees, clockwise.
  if (kind === 'rotate' && Number.isFinite(solution?.rotate)) return JSON.stringify({ angle: Math.round(((solution.rotate % 360) + 360) % 360) });
  // Pieces carried onto a background (DragAndDropTask): one place for each piece, in the order they were sent; null is
  // a piece that stays where it is (2captcha's own meaning: not moved, never the corner).
  if (kind === 'drag' && Array.isArray(solution?.coordinates) && solution.coordinates.length > 0) {
    const places = solution.coordinates.map((p) => (p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: Math.round(p.x), y: Math.round(p.y) } : null));
    if (places.some(Boolean)) return JSON.stringify({ drag: places });
  }
  // Places on a picture (CoordinatesTask): as they are, x and y in the picture's own points.
  if (Array.isArray(solution?.coordinates) && solution.coordinates.length > 0) {
    const pts = solution.coordinates.filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y)).map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
    if (pts.length) return JSON.stringify({ points: pts });
  }
  return null;
}

const fail = (code, why = code) => Object.assign(new Error(why), { code });
/** The service's errorCode → our word: unsolvable (free) or a fault of the service. */
const codeOf = (errorCode) => (errorCode === 'ERROR_CAPTCHA_UNSOLVABLE' ? 'captcha_unsolvable' : /^ERROR_(ZERO_BALANCE|KEY_DOES_NOT_EXIST|ACCOUNT_SUSPENDED|IP_BLOCKED|IP_NOT_ALLOWED)$/.test(errorCode ?? '') ? 'captcha_out' : 'captcha_service');

const MAX_BODY = 64 * 1024;
const CALL_TIMEOUT_MS = 20_000;

/** POST JSON to the service over https: no redirect to another host, a time limit, a size limit. → the parsed answer. */
export function httpsPost(host, path, body, { signal, timeoutMs = CALL_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = https.request({ host, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': payload.length, 'user-agent': 'idyl-gateway' }, timeout: timeoutMs, signal }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(fail('captcha_service', `http ${res.statusCode}`));
      }
      const parts = [];
      let n = 0;
      res.on('data', (c) => {
        n += c.length;
        if (n > MAX_BODY) req.destroy(fail('captcha_service', 'answer too large'));
        else parts.push(c);
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));
        } catch {
          reject(fail('captcha_service', 'answer not json'));
        }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(fail('captcha_service', 'timeout')));
    req.on('error', reject);
    req.end(payload);
  });
}

/** After how long the captcha is ordered a second time, or null: once. A GeeTest v3 challenge is good for one worker only (2captcha's docs). */
export const secondAfter = (twice, { kind, extra }) => (kind === 'geetest' && extra?.version !== 4 ? null : (twice?.[kind] ?? null));

/** What a captcha without a good answer failed of, when its two orders say different things: no money or a bad key, then unsolvable, then the rest. */
const WORSE = ['captcha_unsolvable', 'captcha_out'];
const worse = (a, b) => (a && WORSE.indexOf(a.code) >= WORSE.indexOf(b.code) ? a : b);

/**
 * One captcha at the service: createTask, then getTaskResult every pollMs until it is ready, the signal says stop or
 * waitMs is over. → { value, taskId, orders } ; throws { code: 'captcha_unsolvable' | 'captcha_out' | 'captcha_service', orders }.
 *
 * R-CP7 (2026-12-30), secondMs: the same captcha is ordered again when the first order has no answer that long after it was made
 * (null: never; nor when `wanted` says that nobody waits any more). The first good answer counts and ends the other order, whose
 * answer is never asked for. An order that fails ends the wait only when no other one runs. The questions about the second
 * order fall halfway between those about the first.
 */
export function solveAtService({ host, key, payload, signal, waitMs, secondMs = null, wanted = () => true, post = httpsPost, pollMs = CAPTCHA_POLL_MS }) {
  const over = new AbortController(); // ends every order
  const end = () => over.abort();
  const goesOn = () => { if (over.signal.aborted) throw fail('stopped'); };
  let orders = 0; // that the service may bill: every one asked for, less those it refused or could not solve, by its own word
  let until;
  let nextAsk; // when the service is asked about the first order again

  const order = async (task, isFirst, onMade) => {
    goesOn();
    orders++; // before it is asked for: an order without an answer may have been made
    const made = await post(host, '/createTask', { clientKey: key, task }, { signal: over.signal });
    if (made?.errorId) orders--;
    if (made?.errorId) throw fail(codeOf(made.errorCode), made.errorCode ?? 'createTask');
    const taskId = made?.taskId;
    if (taskId === undefined) throw fail('captcha_service', 'no taskId');
    onMade?.();
    let wait = pollMs;
    if (!isFirst) wait += (((nextAsk + pollMs / 2 - Date.now()) % pollMs) + pollMs) % pollMs;
    for (;; wait = pollMs) {
      if (isFirst) nextAsk = Date.now() + wait;
      await delay(wait, undefined, { signal: over.signal }).catch(() => {});
      goesOn();
      if (Date.now() > until) throw fail('captcha_service', 'not ready in time');
      const got = await post(host, '/getTaskResult', { clientKey: key, taskId }, { signal: over.signal });
      goesOn();
      if (got?.errorId && got.errorCode === 'ERROR_CAPTCHA_UNSOLVABLE') orders--;
      if (got?.errorId) throw fail(codeOf(got.errorCode), got.errorCode ?? 'getTaskResult');
      if (got?.status === 'ready') {
        const value = captchaValueOf(got.solution, payload.kind);
        if (!value) throw fail('captcha_service', 'no value');
        return { value, taskId: String(taskId) };
      }
    }
  };

  return new Promise((resolve, reject) => {
    const task = captchaTask(payload);
    if (!task) throw fail('bad_request');
    let running = 0;
    let why = null;
    let timer = null;
    const finish = (settle, v) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', end);
      end();
      settle(v);
    };
    const start = (isFirst, onMade) => {
      running++;
      order(task, isFirst, onMade).then(
        (solved) => finish(resolve, { ...solved, orders }),
        (e) => {
          why = worse(why, e?.code ? e : fail(over.signal.aborted ? 'stopped' : 'captcha_service', String(e?.message ?? e)));
          if (--running === 0) finish(reject, Object.assign(why, { orders }));
        },
      );
    };
    if (signal?.aborted) end();
    else signal?.addEventListener('abort', end, { once: true });
    start(true, () => {
      until = Date.now() + waitMs;
      if (secondMs !== null) timer = setTimeout(() => { if (!over.signal.aborted && wanted()) start(false); }, secondMs);
    });
  });
}

/**
 * @param {object} o
 * @param {object} o.spec    captchaOf(...) result with an offering
 * @param {object} o.ledger  keeps the operator's switch (anchored)
 * @param {string} o.key     the captcha service's key (a CVM secret; never logged, never in an answer)
 */
export function createCaptcha({ spec, ledger, key = null, post = httpsPost, now = Date.now, waitMs = null, pollMs = CAPTCHA_POLL_MS }) {
  const minute = RateLimiter.perMinute(CAPTCHAS_PER_MINUTE, undefined, { now });
  const running = new Map(); // account id → captchas on their way
  let all = 0;
  let outSince = null;
  let solved = 0;
  let failed = 0;
  // On by default (2026-12-29): only the operator's `--off` turns captchas off. A ledger that never set the
  // switch (null) and a fresh release both mean on.
  const onNow = () => ledger.captcha?.()?.on !== false;

  return {
    spec,
    takes: (p) => p.offering === spec.offering.id && Object.hasOwn(spec.price, p.kind),
    /** Switched on and a key: a captcha may be asked for now. */
    ready: () => onNow() && !!key,
    priceFor: (kind) => spec.price[kind],
    /** How often this one may be ordered (R-CP7). */
    ordersOf: (payload) => (secondAfter(spec.twice, payload) === null ? 1 : 2),
    /** The kind's price, or null; the offering for the ledger. */
    catalog(account = {}) {
      if (!onNow()) return undefined;
      const available = !!key;
      return { offering: spec.offering.id, price: { ...spec.price }, tiers: [...spec.tiers], per_task: spec.per_task, ...(spec.no_tool.length ? { no_tool: [...spec.no_tool] } : {}), available, ...(available ? {} : { unavailable_reason: 'temporary' }) };
    },
    /** One place, or null: too many at once or in this minute. The caller gives it back. */
    place(accountId) {
      const mine = running.get(accountId) ?? 0;
      if (mine >= CAPTCHAS_CONCURRENT || all >= CAPTCHAS_AT_ONCE || !minute.take(accountId).ok) return null;
      running.set(accountId, mine + 1);
      all++;
      return () => {
        all--;
        const n = running.get(accountId) - 1;
        if (n > 0) running.set(accountId, n);
        else running.delete(accountId);
      };
    },
    /** One captcha at the service: → { value, taskId, orders }. Throws { code }. wanted: whether somebody still waits for it. */
    async solve(payload, signal, wanted) {
      if (!key) throw fail('captcha_out', 'no key');
      const r = await solveAtService({ host: spec.host, key, payload, signal, waitMs: waitMs ?? spec.wait_seconds * 1000, secondMs: secondAfter(spec.twice, payload), wanted, post, pollMs });
      solved++;
      return r;
    },
    noteFailed: () => { failed++; },
    /** The operator's admin op. */
    async admin(p) {
      if (p.on !== undefined) {
        await ledger.setCaptcha({ on: p.on });
        if (!onNow()) outSince = null;
        else if (!key) outSince ??= now();
      }
      return { offering: spec.offering.id, ...this.health() };
    },
    /** For the operator only: content-free. */
    health() {
      const on = onNow();
      const available = on && !!key;
      return { on, available, host: spec.host, key_set: !!key, in_flight: all, solved, failed, twice: Object.keys(spec.twice), out_since: available ? null : outSince };
    },
  };
}
