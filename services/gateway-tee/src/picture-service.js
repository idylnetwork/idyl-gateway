// The service that draws for the open way (R-PQ1, R-O5, R-O8, R-O9; protocol v0.37): one picture asked for, waited for and fetched.
// Which model, at which of the service's hosts and for how much is pictures-open.js; gateway.js runOpenPicture carries a request through.
//
// What it gets: the words of the picture, the shape, the pictures to change, and IDYL's key. No account, no name, no `user`, no header of the client.
// Ordinary TLS with the public roots, one fixed host name, only public addresses. One order: its idempotency key stands for it, so when the
// connection breaks the same order is asked about again and never a second one made. The service's own fallback to another model is never used:
// it bills both.
//   A picture that is not in the answer lies behind an address of the service, which sends on, once, to its storage. Both names are fixed; the key
//   goes to neither. Nothing else is followed.
// Never logged: the words, a picture, an address, an error text of the service.
import crypto from 'node:crypto';
import dns from 'node:dns';
import { setTimeout as delay } from 'node:timers/promises';
import { P } from './protocol.js';
import { isPublic } from './public-address.js';
import { connectPublic } from '../../provider-tee/src/providers/outside.js';
import { pqRequest, readBody, BEFORE_WRITE_CODES } from '../../provider-tee/src/pq-transport.js';

/** Technical bounds, all of our own. */
export const PICTURE_SERVICE = Object.freeze({
  /** So long the service answers on the open connection; then it gives a number to ask with (202). */
  WAIT_S: 100,
  /** Silence on a connection that waits for a picture, and on any other. */
  IDLE_MS: 130_000,
  SHORT_MS: 30_000,
  /** Between two questions about an order that still runs, unless the service names a time; and the most that is waited then. */
  POLL_MS: 5_000,
  POLL_MOST_MS: 30_000,
  /** How often the same order is sent again after a broken connection, and a finished picture is fetched. */
  AGAIN: 5,
  FETCH: 4,
  AGAIN_MS: 1_500,
  /** An answer: one of the largest pictures as base64 with what stands around it. */
  ANSWER_BYTES: Math.ceil(P.PICTURE.MAX_BYTES / 3) * 4 + 65_536,
});
/** What the service adds to the cost its answer names, in thousandths, and the steps its balance falls in, micro-USD (one real call, balance read before and after, 2026-12-31). */
export const FEE_PERMILLE = 25;
const STEP = 100;
/** A cost beyond this for one picture is no count but a mistake: micro-USD. */
const COST_MOST = 10_000_000;
/** sizes of ours → what the service calls the shape. The pixels are its own. */
export const SHAPES = Object.freeze({ '1024x1024': '1:1', '1216x832': '3:2', '832x1216': '2:3', '1344x768': '16:9', '768x1344': '9:16' });
const RESOLUTION = '1K'; // always said: without it a host may make a larger one, at another price

/** Its words for: what was asked for is not drawn here. */
const DECLINED = new Set(['content_policy_violation', 'content_filter', 'content_filtered', 'moderation_blocked', 'moderation_rejected', 'safety_violation', 'safety_filter', 'policy_violation']);
const NO_MONEY = new Set(['insufficient_credits', 'spend_cap_exceeded']);
/** Words of a 403 that is about our key or account. Any other may be about this one request. */
const OURS = /key|scope|account|organi[sz]ation|\borg_|suspend|terminat|disabled|billing|credit|quota|model_not_allowed/i;
/**
 * The number of an order is the service's own word, for example `fal:…` or `wavespeed:…` (its docs; the first trial order, 2027-01-02, was lost to a rule that knew no colon):
 * any visible signs, as long as the ledger keeps them. It goes back as it came, as one part of a path.
 */
export const isNumber = (x) => typeof x === 'string' && /^[\x21-\x7e]{1,256}$/.test(x) && !/^\.+$/.test(x);
export const inPath = (number) => encodeURIComponent(number).replaceAll('%3A', ':');
/** What an unreadable number looks like, without saying it: letters as a, digits as 0. For the operator's trial alone. */
export const formOf = (x) => (typeof x === 'string' ? x.slice(0, 80).replace(/[A-Za-z]/g, 'a').replace(/\d/g, '0').replace(/[^\x20-\x7e]/g, '?') : x === null ? 'null' : typeof x);
/** What it calls a job that ended well; an answer at once may have no state at all. Any other word is no end that somebody pays for. */
const WELL = new Set(['completed', 'succeeded']);
const RUNS = new Set(['processing', 'queued', 'pending', 'in_progress', 'running', 'starting']);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * code: 'declined' | 'empty' (a whole answer without a picture, and no fault in it: words. cost: what it billed, named: the same before the fee, tokens: how many it wrote, or null, read: how many it read, or 0; whether that is the price of words pictures-open.js says) | 'busy' | 'out' (our balance or key) | 'refused' | 'failed' | 'lost' (billed, or it may be, and no picture). unbilled: the service says, or it
 * is certain, that nothing was billed; `busy` always is.
 */
export class PictureFailed extends Error {
  constructor(code, { unbilled = false, retryAfterMs = null, cost = null, named = null, tokens = null, read = 0 } = {}) {
    super(code);
    Object.assign(this, { code, unbilled, retryAfterMs, cost, named, tokens, read });
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** What was asked for is not made there: its word in an answer, or in an order that failed. */
export const isDeclined = (json) => DECLINED.has(json?.error?.code) || DECLINED.has(json?.error?.type);
/** Dollars as the service writes them → what it takes for them in micro-USD, rounded up at every step; null: no count. */
export function costOfAnswer(usd, { most = COST_MOST, fee = FEE_PERMILLE } = {}) {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd <= 0) return null;
  const micro = Math.ceil(Number((usd * 1e6).toFixed(3)));
  return micro > most ? null : Math.ceil((micro * (1000 + fee)) / (1000 * STEP)) * STEP;
}

/** dns.lookup for a connection: every address of the name must be a public one. */
const publicLookup = (lookup) => (name, options, cb) =>
  lookup(name, { ...options, all: true }, (e, list) => {
    if (e) return cb(e);
    if (!list.length || !list.every((a) => isPublic(a.address))) return cb(Object.assign(new Error('address'), { code: 'EACCES' }));
    return options.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
  });

/**
 * What the clients of this service share (this one and studio-service.js): one answer as JSON, the free question about the balance, what a refusal means,
 * and a file without the key. limits: SHORT_MS, POLL_MOST_MS, ANSWER_BYTES.
 */
export function speakTo({ host, key, connect = connectPublic, lookup = dns.lookup, limits: L }) {
  const reach = (u, o) => connect(u, { ...o, tlsOptions: { lookup: publicLookup(lookup) } });
  const ask = (url, o) => pqRequest(url, { connect: reach, ...o, headers: { accept: 'application/json', 'accept-encoding': 'identity', ...o.headers } });
  const auth = { authorization: `Bearer ${key}` };

  /** One answer of the service → { status, headers, json } */
  async function said(url, o) {
    const res = await ask(url, o);
    let json = null;
    try {
      json = JSON.parse((await readBody(res.body, L.ANSWER_BYTES)).toString('utf8'));
    } catch (e) {
      if (e?.code === 'too_large') throw new PictureFailed('lost');
      if (!(e instanceof SyntaxError)) throw e;
    }
    return { status: res.status, headers: res.headers, json: isObj(json) ? json : null };
  }
  const waitOf = (headers) => {
    const s = Number(headers['retry-after']);
    return Number.isFinite(s) && s > 0 ? Math.min(s * 1000, L.POLL_MOST_MS) : null;
  };

  /** What is not a picture. A 4xx and a failed job are never billed there. */
  function refusal({ status, headers, json }) {
    const code = isObj(json?.error) ? [json.error.code, json.error.type].find((c) => typeof c === 'string') : null;
    if (isDeclined(json)) return new PictureFailed('declined', { unbilled: true });
    if (status === 401 || status === 402 || NO_MONEY.has(code) || (status === 403 && [json?.error?.code, json?.error?.type].some((x) => typeof x === 'string' && OURS.test(x)))) return new PictureFailed('out', { unbilled: true });
    if (status === 403) return Object.assign(new PictureFailed('out', { unbilled: true }), { unsure: true });
    if (status === 429) return new PictureFailed('busy', { unbilled: true, retryAfterMs: waitOf(headers) });
    if (status >= 400 && status < 500) return new PictureFailed('refused', { unbilled: true });
    return new PictureFailed('failed', { unbilled: status >= 500 || json?.status === 'failed' });
  }

  /**
   * What the service still has of ours, by its free question about it; nothing of a person is in it.
   * → micro-USD | 'refused' (our key or account) | null (no answer, or one that does not say)
   */
  async function balance() {
    try {
      const { status, json } = await said(`https://${host}/v1/balance`, { headers: auth, signal: AbortSignal.timeout(L.SHORT_MS), idleTimeoutMs: L.SHORT_MS });
      if (status === 200) return Number.isFinite(json?.available_usd) ? Math.floor(json.available_usd * 1e6) : null;
      return status === 401 || status === 402 || (status === 403 && json?.error?.code !== 'missing_scope') ? 'refused' : null;
    } catch {
      return null;
    }
  }
  /** As refusal(), but a 403 with a word nobody knows is about this one request when the balance says that our key works. */
  async function refused(answer) {
    const e = refusal(answer);
    return e.unsure && (await balance()) > 0 ? new PictureFailed('failed', { unbilled: true }) : e;
  }

  /** The bytes behind an address of the answer, sent on at most once, never with the key. hops: the names it may be at first, and those it may be sent on to. */
  async function fetched(address, { signal, hops, accept, most }) {
    let to = address;
    for (let hop = 0; hop < 2; hop++) {
      let u;
      try { u = new URL(to); } catch { throw new PictureFailed('failed'); }
      if (u.protocol !== 'https:' || !hops[hop].includes(u.hostname) || u.port || u.username || u.password) throw new PictureFailed('failed');
      const res = await ask(u.href, { signal, idleTimeoutMs: L.SHORT_MS, headers: { accept } });
      if (hop === 0 && [301, 302, 303, 307, 308].includes(res.status)) {
        res.destroy();
        to = String(res.headers.location ?? '');
        continue;
      }
      if (res.status !== 200) {
        res.destroy();
        throw Object.assign(new Error('not there'), { again: res.status === 404 || res.status === 429 || res.status >= 500 });
      }
      return await readBody(res.body, most);
    }
    throw new PictureFailed('failed');
  }

  return { said, auth, waitOf, refused, balance, fetched };
}

/**
 * @param {object} o
 * @param {string} o.host        the service, one fixed name
 * @param {string|null} o.files  its storage, one fixed name; null: a picture that is only sent on to is not fetched
 * @param {string} o.key
 * connect, lookup, limits: tests only
 */
export function createPictureService({ host, files = null, key, connect, lookup, limits = {} }) {
  const L = { ...PICTURE_SERVICE, ...limits };
  const { said, auth, waitOf, refused, balance, fetched } = speakTo({ host, key, connect, lookup, limits: L });
  const hops = [[host], files === null ? [] : [files]];

  const inWords = (json) => Array.isArray(json?.data) && json.data.length === 0 && (json.error ?? null) === null && ((json.status ?? null) === null || WELL.has(json.status)) && costOfAnswer(json.usage?.cost) !== null;
  const countOf = (n) => (Number.isSafeInteger(n) && n > 0 ? n : null);
  async function pictureOf(json, signal) {
    const one = Array.isArray(json?.data) && isObj(json.data[0]) ? json.data[0] : null;
    const cost = costOfAnswer(json?.usage?.cost);
    if (inWords(json)) {
      const u = json.usage;
      throw new PictureFailed('empty', { cost, named: Number((u.cost * 1e6).toFixed(3)), tokens: countOf(u.completion_tokens), read: countOf(u.prompt_tokens) ?? 0 });
    }
    let bytes = null;
    const b64 = typeof one?.b64_json === 'string' ? one.b64_json.replace(/^data:image\/[a-z]{1,8};base64,/, '') : '';
    if (BASE64.test(b64)) bytes = Buffer.from(b64, 'base64');
    else if (typeof one?.url === 'string') {
      for (let n = 1; bytes === null; n++) { // it is paid for: fetched again when that fails
        try {
          bytes = await fetched(one.url, { signal, hops, accept: 'image/*', most: P.PICTURE.MAX_BYTES });
        } catch (e) {
          if (signal?.aborted || e instanceof PictureFailed || e?.code === 'too_large' || e?.again === false || n >= L.FETCH) throw new PictureFailed('lost');
          await delay(L.AGAIN_MS * n, undefined, { signal }).catch(() => {});
        }
      }
    }
    const info = bytes && bytes.length <= P.PICTURE.MAX_BYTES ? P.pictureInfo(bytes, P.PICTURE.MADE_SIDE) : null;
    if (!info) throw new PictureFailed('lost');
    return { bytes, ...info, cost };
  }

  return {
    balance,
    /**
     * draw({ model, at, prompt, size, pictures }, signal) → { bytes, type, width, height, cost }
     *   model, at: the service's name of the model and the one host of it that may draw. pictures: rows of checkPictures.
     *   cost: micro-USD with the fee, or null when the answer names none. The answer does not say which host drew it.
     * Throws PictureFailed. The signal ends it at the latest: an order that runs is asked about until then.
     */
    async draw({ model, at, prompt, size, pictures = [] }, signal) {
      const body = Buffer.from(JSON.stringify({
        model, prompt, n: 1, aspect_ratio: SHAPES[size], resolution: RESOLUTION, store: false,
        ...(pictures.length ? { input_references: pictures.map((p) => ({ type: 'image_url', image_url: { url: `data:${p.type};base64,${p.data}` } })) } : {}),
        provider: { only: [at], allow_fallbacks: false }, max_wait_sec: L.WAIT_S, on_timeout: 'handoff',
      }));
      const headers = { ...auth, 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() };
      let answer = null;
      let doubt = false; // the order may run there, and be billed: from then on only its picture, or that it failed, is an end of it
      let broken = 0;
      const rest = (ms) => delay(ms, undefined, { signal }).catch(() => { throw new PictureFailed(doubt ? 'lost' : 'failed', { unbilled: !doubt }); });
      while (answer === null) {
        let got = null;
        try {
          got = await said(`https://${host}/v1/images`, { method: 'POST', headers, body, signal, idleTimeoutMs: L.IDLE_MS });
        } catch (e) {
          if (e instanceof PictureFailed) throw e;
          doubt ||= !BEFORE_WRITE_CODES.has(e?.code);
        }
        const runs = got?.status === 409 && got.json?.error?.code === 'idempotency_key_in_progress';
        doubt ||= runs || (got?.status >= 500 && !isObj(got.json?.error)); // no word of the service itself: something in front of it
        if (runs || (doubt && got?.status === 429)) await rest(waitOf(got.headers) ?? L.POLL_MS); // asked about again, by its key
        else if (got && (got.status < 500 || got.json?.status === 'failed' || (!doubt && isObj(got.json?.error)))) answer = got;
        else if (signal?.aborted || ++broken >= (doubt ? L.AGAIN : 2)) {
          const failed = !doubt || [got?.json?.error?.code, got?.json?.error?.type].includes('upstream_error'); // its word for: this order failed, and is not billed
          throw new PictureFailed(failed ? 'failed' : 'lost', { unbilled: failed });
        }
        else await rest(L.AGAIN_MS * broken); // the same one again
      }
      if (answer.json?.status === 'failed') throw await refused(answer);
      if (answer.status !== 200 && answer.status !== 202) {
        const e = await refused(answer);
        throw doubt && e.code !== 'declined' ? new PictureFailed('lost') : e; // this repeat was refused; what became of the first is not said. Declined is the order itself
      }
      doubt = true;
      if ((Array.isArray(answer.json?.data) && answer.json.data.length > 0) || (answer.status === 200 && inWords(answer.json))) return pictureOf(answer.json, signal);
      const id = answer.json?.id;
      if (!isNumber(id)) throw new PictureFailed('lost');
      for (let again = waitOf(answer.headers); ; again = answer ? waitOf(answer.headers) : null) {
        await rest(again ?? L.POLL_MS);
        try {
          answer = await said(`https://${host}/v1/images/${inPath(id)}`, { headers: auth, signal, idleTimeoutMs: L.SHORT_MS });
        } catch (e) {
          if (e instanceof PictureFailed) throw e;
          answer = null;
        }
        if (answer?.json?.status === 'failed') throw await refused(answer);
        if (answer?.status === 200 && !RUNS.has(answer.json?.status)) return pictureOf(answer.json, signal);
        if (answer && ![200, 202, 429].includes(answer.status) && answer.status < 500) throw new PictureFailed('lost'); // it does not know the order
      }
    },
  };
}
