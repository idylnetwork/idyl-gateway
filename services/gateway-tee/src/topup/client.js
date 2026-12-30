// The payment service's client (its contract v1): signed requests over hybrid post-quantum TLS, one fixed
// host from the measured config, a time limit and a size limit on every answer. The service calls nothing here: no
// webhook, no inbound address, no gateway secret ever goes to it. What it learns of an account is its id (32 hex).
// Every answer is signed by the service with a key made on its machine, whose public half is in our signed config
// (answer_key): a certificate only says who holds the DNS name. The signature covers the request it answers, one-time
// nonce included, so an answer is good once, for that question, from that service. Without it an answer is nothing.
// G5: nothing of a request or an answer reaches a log line or an Error message.

import { createHash, createHmac, createPublicKey, randomBytes, verify } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { pqRequest, readBody } from '../../../provider-tee/src/pq-transport.js';

/** code: `down` (no usable answer; reason `unsigned`: one came, but not signed by the service), `refused` (an error answer: `status`, `reason`), `bad_answer` (not the contract). */
export class TopupError extends Error {
  constructor(code, { status = null, reason = null, retryAfter = null } = {}) {
    super(`topup: ${code}`);
    this.code = code;
    this.status = status;
    this.reason = reason;
    this.retryAfter = retryAfter; // seconds, only of a 429 or 503
  }
}
/** The service takes 100 requests a second from one key. We start fewer, spread, and wait when it says so all the same. */
export const PER_SECOND = 80;
const SOON_S = 10; // 429: a Retry-After up to this is waited out here, a longer one is not. That header is not signed: it decides how long to wait and nothing else
const BUSY_S = 2; // 503: the same when it has too many calls open; a longer one is about that one question (no chain source, no addresses)
const TRIES = 4;
const KB = 1024; // the largest answer taken, per kind (default for the small ones)
const MAX_BODY = 64 * KB;
const ERROR_CODES = new Set(['unauthorized', 'replayed_request', 'forbidden_scope', 'not_found', 'conflict', 'invalid_request', 'rate_limited', 'address_quota_reached', 'address_pool_empty', 'assignments_paused', 'network_disabled', 'internal']);

export const signatureOf = (secret, { method, target, timestamp, nonce, body = '' }) =>
  createHmac('sha256', Buffer.from(secret, 'utf8')).update(`CPS1\n${method}\n${target}\n${timestamp}\n${nonce}\n${createHash('sha256').update(body).digest('hex')}`).digest('hex');

const secondsOf = (wait) => (/^[0-9]{1,6}$/.test(wait ?? '') ? Math.max(1, Number(wait)) : null);
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
/** What the service signs of an answer (header x-cps-answer-signature, base64url). `body`, `answer`: the bytes as sent. */
export const answerText = ({ keyId, method, target, timestamp, nonce, body = '', status, answer }) =>
  Buffer.from(`CPS1-ANSWER\n${keyId}\n${method}\n${target}\n${timestamp}\n${nonce}\n${createHash('sha256').update(body).digest('hex')}\n${status}\n${createHash('sha256').update(answer).digest('hex')}`, 'utf8');

/** onUnsigned: called for every answer that is not signed by the service: somebody may stand between. */
export function createClient({ url, keyId, secret, answerKey, onUnsigned = () => {}, now = Date.now, timeoutMs = 10_000, perSecond = PER_SECOND, connect }) {
  const signer = createPublicKey({ key: Buffer.concat([ED25519_SPKI, Buffer.from(answerKey, 'hex')]), format: 'der', type: 'spki' });
  const signed = (sig, said) => typeof sig === 'string' && /^[A-Za-z0-9_-]{86}$/.test(sig) && verify(null, answerText(said), signer, Buffer.from(sig, 'base64url'));
  let closed = new AbortController();
  // Every call of this gateway passes here, in the order it came: one start each 1/perSecond of a second, none before the
  // time the service named in its last "too many requests".
  let nextStart = 0;
  let quietUntil = 0;
  async function turn() {
    const at = performance.now();
    const mine = Math.max(at, nextStart, quietUntil);
    nextStart = mine + 1_000 / perSecond;
    if (mine > at) await sleep(mine - at, undefined, { signal: closed.signal }).catch(() => { throw new TopupError('down'); });
    if (performance.now() < quietUntil) await turn(); // it said so while this one waited: again in the line
  }
  async function call(...args) {
    for (let i = 1; ; i++) {
      await turn();
      try {
        return await once(...args);
      } catch (e) {
        if (e.retryAfter === null || e.reason === 'address_quota_reached' || e.retryAfter > (e.status === 429 ? SOON_S : BUSY_S) || i >= TRIES) throw e;
        const until = performance.now() + e.retryAfter * 1_000;
        if (until > quietUntil + 100) [quietUntil, nextStart] = [until, until];
      }
    }
  }
  async function once(method, target, payload = null, max = MAX_BODY) {
    const body = payload === null ? '' : JSON.stringify(payload);
    const timestamp = String(Math.floor(now() / 1000));
    const nonce = randomBytes(24).toString('base64url');
    let status;
    let answer;
    let sig;
    let wait;
    try {
      const r = await pqRequest(`${url}${target}`, {
        method,
        headers: {
          accept: 'application/json', 'user-agent': 'idyl-gateway', ...(body ? { 'content-type': 'application/json' } : {}),
          'x-cps-key': keyId, 'x-cps-timestamp': timestamp, 'x-cps-nonce': nonce, 'x-cps-signature': signatureOf(secret, { method, target, timestamp, nonce, body }),
        },
        body: body || null,
        signal: AbortSignal.any([closed.signal, AbortSignal.timeout(timeoutMs)]),
        ...(connect ? { connect } : {}),
      });
      status = r.status;
      wait = r.headers['retry-after'];
      sig = r.headers['x-cps-answer-signature'];
      answer = await readBody(r.body, max);
    } catch {
      throw new TopupError('down');
    }
    if (!signed(sig, { keyId, method, target, timestamp, nonce, body, status, answer })) {
      // its front with nothing running behind it, or the service too busy to read the request: an outage. A stranger can cause one anyway
      if (sig === undefined && (status >= 500 || status === 408)) throw new TopupError('down', { status, retryAfter: status === 503 ? secondsOf(wait) : null });
      onUnsigned();
      throw new TopupError('down', { status, reason: 'unsigned' });
    }
    let d = null;
    try {
      d = JSON.parse(answer.toString('utf8'));
    } catch {}
    if (status >= 200 && status < 300) {
      if (!d || typeof d !== 'object' || Array.isArray(d)) throw new TopupError('bad_answer');
      return d;
    }
    const reason = d?.error?.code;
    throw new TopupError(status >= 500 && reason !== 'address_pool_empty' && reason !== 'assignments_paused' ? 'down' : 'refused', { status, reason: ERROR_CODES.has(reason) ? reason : null, retryAfter: status === 429 || status === 503 ? secondsOf(wait) : null });
  }
  const who = (account) => `/v1/customers/${encodeURIComponent(account)}`;
  return {
    networks: () => call('GET', '/v1/networks', null, 512 * KB),
    watchers: () => call('GET', '/v1/watchers', null, 256 * KB),
    events: (after, limit = 100) => call('GET', `/v1/events?after=${after}&limit=${limit}`, null, 2048 * KB),
    address: (account, network) => call('POST', `${who(account)}/addresses`, { network }),
    deposits: (account, { limit, cursor = null }) => call('GET', `${who(account)}/deposits?limit=${limit}${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`, null, 512 * KB),
    deposit: (id) => call('GET', `/v1/deposits/${encodeURIComponent(id)}`),
    balance: (account) => call('GET', `${who(account)}/balance`),
    /** Proposed addition to contract v1 (optional): absent → not_found, and the page shows no Solana wallet button. */
    transferParams: (network) => call('GET', `/v1/networks/${network}/transfer-params`),
    /** Ends the calls under way; none succeeds after it. */
    close: () => closed.abort(),
    open() {
      if (closed.signal.aborted) closed = new AbortController();
    },
  };
}
