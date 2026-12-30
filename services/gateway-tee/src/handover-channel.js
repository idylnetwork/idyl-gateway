// The channel between two machines of the gateway while one hands over to the next (R-U8 (4), 2026-12-30).
//
// The next machine is the server (own-port.js), the one that serves is the client. Nobody trusts a certificate signer:
//   1. The client asks for the server's evidence with a nonce of its own: a quote that binds the nonce, the side and the
//      server's TLS key. It checks the quote, that the release is an entry of the signed release list and that both are
//      machines of the same app, and from then on speaks only to that TLS key.
//   2. The server answered with a nonce too. The client says hello over that connection with evidence that binds this
//      nonce and the server's TLS key, so it is of no use anywhere else, and the signed release list, which a new machine
//      does not have yet. The server checks the same three things and gives a session: a word that is good for this channel only.
//      Anybody can say hello, and a whole check is a sixth of a second of the only processor. So the hello comes with a word over
//      the same nonce, made with a key that the KMS gives to machines of this app only (appWord): who does not have it is
//      refused before anything is read. It opens the door to the check and replaces no part of it.
// Everything after that needs the session. No name, header or body of it is ever logged.
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { TLS_GROUPS, TLS_MIN_VERSION, tlsSpkiSha256 } from './tee.js';

export const HANDOVER_PATH = '/v1/handover/';
const DOMAIN = 'idyl-gateway-handover/v1\0';
export const APP_KEY_PATH = 'idyl/gateway/handover/v1'; // quoter.getKey: the same for every machine of the app, none else has it
export const APP_WORD = 'x-idyl-app';
const HEX64 = /^[0-9a-f]{64}$/;
const ANSWER_MAX = 4 << 20;

/** Why a machine was not accepted, or what it answered: fixed words, for the log and the operator. */
export class HandoverError extends Error {
  constructor(code, more = {}) {
    super(code);
    this.code = code;
    Object.assign(this, more);
  }
}

const binding = ({ side, tls_spki, nonce }) => createHash('sha512').update(DOMAIN).update(JSON.stringify({ nonce, side, tls_spki })).digest();

export const appWord = (key, { tls_spki, nonce }) => createHmac('sha256', key).update(DOMAIN).update(JSON.stringify({ nonce, tls_spki })).digest('hex');
export function isAppWord(said, key, o) {
  return typeof said === 'string' && HEX64.test(said) && timingSafeEqual(Buffer.from(said, 'hex'), Buffer.from(appWord(key, o), 'hex'));
}

/** side: 'next' (the server) or 'now' (the client). tls_spki: the server's, on both sides. */
export async function evidenceOf({ quoter, side, tls_spki, nonce }) {
  const [{ quote, event_log }, info] = await Promise.all([quoter.getQuote(binding({ side, tls_spki, nonce })), quoter.info()]);
  return { v: 1, side, tls_spki, nonce, quote, event_log, app_compose: info?.app_compose ?? null, collateral: (await quoter.collateral?.(quote)) ?? null };
}

/**
 * Throws unless `ev` is a quote of a listed release of this same app over exactly this side, TLS key and nonce.
 * claimed: (quote) → the report_data it says, before anything of it is checked: another one is refused without the check of the quote.
 */
export async function checkEvidence(ev, { side, tls_spki, nonce, appId, claimed, verifyEvidence, releaseCheck }) {
  if (ev?.v !== 1 || ev.side !== side || ev.tls_spki !== tls_spki || ev.nonce !== nonce) throw new HandoverError('bad_evidence');
  const bound = binding({ side, tls_spki, nonce }).toString('hex');
  let rep;
  try {
    if (claimed(ev.quote) !== bound) throw new HandoverError('bad_evidence');
    rep = await verifyEvidence(ev);
  } catch (e) {
    throw e instanceof HandoverError ? e : new HandoverError('quote_refused');
  }
  if (rep?.report_data !== bound) throw new HandoverError('bad_evidence');
  if (typeof appId !== 'string' || !appId || rep.identity?.app_id !== appId) throw new HandoverError('other_app');
  if ((await releaseCheck('gateway', rep.identity, rep.tcb)) !== true) throw new HandoverError('not_listed');
}

/** The server's nonces: nothing is kept for them, so nobody can push another's out. Good for `ttlMs`. */
export function createNonces({ ttlMs = 5 * 60_000, now = Date.now } = {}) {
  const secret = randomBytes(32);
  const mac = (head) => createHmac('sha256', secret).update(head).digest().subarray(0, 16);
  return {
    make() {
      const head = Buffer.concat([Buffer.alloc(6), randomBytes(10)]);
      head.writeUIntBE(now(), 0, 6);
      return Buffer.concat([head, mac(head)]).toString('hex');
    },
    good(nonce) {
      if (typeof nonce !== 'string' || !HEX64.test(nonce)) return false;
      const b = Buffer.from(nonce, 'hex');
      const at = b.readUIntBE(0, 6);
      return timingSafeEqual(mac(b.subarray(0, 16)), b.subarray(16)) && at <= now() && now() - at < ttlMs;
    },
  };
}

/**
 * The client's side. → { call(name, { json | raw, query, timeoutMs }) → the answer, close() }.
 * call throws HandoverError: `unreachable` (no answer: it may have arrived all the same), or the code the server answered with.
 */
export async function connectNext(url, { quoter, appId, appKey, claimed, verifyEvidence, releaseCheck, releaseList, timeoutMs = 10_000 }) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new HandoverError('bad_address');
  }
  if (u.protocol !== 'https:') throw new HandoverError('bad_address');
  let pinned = null; // from the first connection on, the one TLS key this channel speaks to
  const agent = new https.Agent({ keepAlive: true, maxSockets: 4 });
  agent.createConnection = (_o, done) => {
    const s = tls.connect({ host: u.hostname, port: Number(u.port || 443), ...(net.isIP(u.hostname) ? {} : { servername: u.hostname }), ecdhCurve: TLS_GROUPS, minVersion: TLS_MIN_VERSION, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
    const failed = (e) => done(e);
    s.setTimeout(timeoutMs, () => s.destroy(new Error('timeout')));
    s.once('error', failed);
    s.once('secureConnect', () => {
      const x = s.getPeerX509Certificate();
      const served = x ? tlsSpkiSha256(x.publicKey.export({ type: 'spki', format: 'der' })) : null;
      if (!served || (pinned ??= served) !== served) return s.destroy(new HandoverError('other_key'));
      s.setTimeout(0);
      s.off('error', failed);
      done(null, s);
    });
  };
  const send = (name, { json, raw, query = {}, headers = {}, timeoutMs: ms = timeoutMs } = {}) =>
    new Promise((resolve, reject) => {
      const body = raw ?? Buffer.from(JSON.stringify(json ?? {}));
      const target = `${HANDOVER_PATH}${name}${Object.keys(query).length ? `?${new URLSearchParams(query)}` : ''}`;
      const req = https.request({ agent, host: u.hostname, port: Number(u.port || 443), method: 'POST', path: target, headers: { 'content-length': body.length, ...headers } }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          if ((size += c.length) > ANSWER_MAX) return req.destroy(new Error('too large'));
          chunks.push(c);
        });
        res.on('error', () => reject(new HandoverError('unreachable')));
        res.on('end', () => {
          let answer = null;
          try {
            answer = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch { /* not ours: below */ }
          if (res.statusCode === 200 && answer) return resolve(answer);
          reject(new HandoverError(typeof answer?.code === 'string' ? answer.code : 'unreachable', { answer }));
        });
      });
      const timer = setTimeout(() => req.destroy(new Error('timeout')), ms);
      req.on('close', () => clearTimeout(timer));
      req.on('error', (e) => reject(e instanceof HandoverError ? e : new HandoverError('unreachable')));
      req.end(body);
    });

  try {
    const nonce = randomBytes(32).toString('hex');
    const first = await send('evidence', { json: { nonce } });
    await checkEvidence(first.evidence, { side: 'next', tls_spki: pinned, nonce, appId, claimed, verifyEvidence, releaseCheck });
    if (typeof first.nonce !== 'string' || !HEX64.test(first.nonce)) throw new HandoverError('bad_evidence');
    const mine = await evidenceOf({ quoter, side: 'now', tls_spki: pinned, nonce: first.nonce });
    const hello = await send('hello', { json: { evidence: mine, release_list: releaseList() }, query: { nonce: first.nonce }, headers: { [APP_WORD]: appWord(appKey, { tls_spki: pinned, nonce: first.nonce }) } });
    const headers = { authorization: `Bearer ${hello.session}` };
    return { call: (name, o = {}) => send(name, { ...o, headers }), close: () => agent.destroy() };
  } catch (e) {
    agent.destroy();
    throw e;
  }
}
