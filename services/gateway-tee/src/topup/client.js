// The payment service's client (its contract v1): signed requests over hybrid post-quantum TLS, one fixed
// host from the measured config, a time limit and a size limit on every answer. The service calls nothing here: no
// webhook, no inbound address, no gateway secret ever goes to it. What it learns of an account is its id (32 hex).
// G5: nothing of a request or an answer reaches a log line or an Error message.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { pqRequest, readBody } from '../../../provider-tee/src/pq-transport.js';

/** code: `down` (no usable answer), `refused` (an error answer: `status`, `reason`), `bad_answer` (not the contract). */
export class TopupError extends Error {
  constructor(code, { status = null, reason = null } = {}) {
    super(`topup: ${code}`);
    this.code = code;
    this.status = status;
    this.reason = reason;
  }
}
const KB = 1024; // the largest answer taken, per kind (default for the small ones)
const MAX_BODY = 64 * KB;
const ERROR_CODES = new Set(['unauthorized', 'replayed_request', 'forbidden_scope', 'not_found', 'conflict', 'invalid_request', 'rate_limited', 'address_pool_empty', 'assignments_paused', 'network_disabled', 'internal']);

export const signatureOf = (secret, { method, target, timestamp, nonce, body = '' }) =>
  createHmac('sha256', Buffer.from(secret, 'utf8')).update(`CPS1\n${method}\n${target}\n${timestamp}\n${nonce}\n${createHash('sha256').update(body).digest('hex')}`).digest('hex');

export function createClient({ url, keyId, secret, now = Date.now, timeoutMs = 10_000, connect }) {
  const closed = new AbortController();
  async function call(method, target, payload = null, max = MAX_BODY) {
    const body = payload === null ? '' : JSON.stringify(payload);
    const timestamp = String(Math.floor(now() / 1000));
    const nonce = randomBytes(24).toString('base64url');
    let status;
    let text;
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
      text = (await readBody(r.body, max)).toString('utf8');
    } catch {
      throw new TopupError('down');
    }
    let d = null;
    try {
      d = JSON.parse(text);
    } catch {}
    if (status >= 200 && status < 300) {
      if (!d || typeof d !== 'object' || Array.isArray(d)) throw new TopupError('bad_answer');
      return d;
    }
    const reason = d?.error?.code;
    throw new TopupError(status >= 500 && reason !== 'address_pool_empty' && reason !== 'assignments_paused' ? 'down' : 'refused', { status, reason: ERROR_CODES.has(reason) ? reason : null });
  }
  const who = (account) => `/v1/customers/${encodeURIComponent(account)}`;
  return {
    networks: () => call('GET', '/v1/networks', null, 512 * KB),
    watchers: () => call('GET', '/v1/watchers', null, 256 * KB),
    events: (after, limit = 100) => call('GET', `/v1/events?after=${after}&limit=${limit}`, null, 2048 * KB),
    address: (account, network) => call('POST', `${who(account)}/addresses`, { network }),
    deposits: (account, { limit, cursor = null }) => call('GET', `${who(account)}/deposits?limit=${limit}${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`, null, 512 * KB),
    deposit: (id) => call('GET', `/v1/deposits/${encodeURIComponent(id)}`),
    /** Proposed addition to contract v1 (optional): absent → not_found, and the page shows no Solana wallet button. */
    transferParams: (network) => call('GET', `/v1/networks/${network}/transfer-params`),
    /** Ends the calls under way; none succeeds after it. */
    close: () => closed.abort(),
  };
}
