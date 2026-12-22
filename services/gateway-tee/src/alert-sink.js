// O4: the alert sender's shared pieces. The CVM secret / operator variable IDYL_ALERT_WEBHOOK holds
//   `<https URL>`            a generic webhook: POST {"text": "..."}
//   `<https URL> <chat_id>`  Telegram's bot API (https://api.telegram.org/bot<token>/sendMessage): POST {"chat_id", "text"}
// Unset or '' → off. A bad value still refuses the gateway's boot (env.js validateEnv, same parser).
//
// Who sends: only the operator's cron check (deploy/gateway-tee/alerts.mjs with alert-causes.mjs). It reads every
// alert counter the gateway keeps (health `alerts`), sees the gateway down from outside (exit 3), and has a state file,
// so it can send one message per new cause, repeat it at most hourly, say when it is resolved and send one daily
// summary. The gateway no longer pushes from inside the CVM: an in-memory sender loses its state on every restart and
// would repeat the cron's messages.
// Transport (kept): provider-tee's hybrid-only TLS 1.3 (pq-transport.js, X25519MLKEM768 only, as every outbound
// connection); a server without it fails the handshake and the send is refused, never downgraded. A 10 s deadline per
// send.
import { pqRequest } from '../../provider-tee/src/pq-transport.js';
import { isAllowedAlert } from './observe.js';
import { WARN_ALERTS, COUNT_ONLY_ALERTS } from './health.js';

export { ALERT_SECRET_NAME } from './env.js';
import { parseAlertWebhook } from './env.js';
export const ALERT_SINK = Object.freeze({ SEND_TIMEOUT_MS: 10_000 });
/** The secret's value → { url, chatId } | null: env.js's parser, the one validateEnv uses. */
export { parseAlertWebhook };

/** Page-level: an allow-listed alert name that health does not treat as a warning or a count only. */
export function isPageAlert(name) {
  return typeof name === 'string' && isAllowedAlert(name) && !WARN_ALERTS.has(name) && !COUNT_ONLY_ALERTS.has(name);
}

/**
 * One POST of `text` to the configured endpoint over provider-tee's hybrid-only TLS (pqRequest), bounded by a deadline;
 * the answer is read (within the deadline) and discarded. → true on a 2xx, false otherwise. Never throws and never
 * reports why: an error could carry the URL, and the URL of a Telegram bot carries its token.
 */
export async function postAlert(config, text, { request = pqRequest, timeoutMs = ALERT_SINK.SEND_TIMEOUT_MS } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const body = JSON.stringify(config.chatId ? { chat_id: config.chatId, text } : { text });
    const res = await request(config.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: ac.signal });
    const ok = res.status >= 200 && res.status < 300;
    try {
      for await (const _ of res.body ?? []) if (ac.signal.aborted) break;
    } catch {
      /* the status decided */
    }
    return ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
