// Requirement labels in comments (R-G5, G5, ...) are explained in GLOSSARY.md at the repository root.
// Delivery of email sign-in codes (R-U1 email login; login.js calls sendLoginCode). Off unless the measured config says
// `login.email: true` and names the mail service: `mailer: { provider, from }`. The service's address is fixed here and
// its API key is the CVM secret IDYL_MAIL_KEY (R-G5: no URL and no switch from env).
//
// The connection is hybrid post-quantum TLS only, like every other outgoing one (provider-tee's pq-transport.js).
// What the mail service learns: the email address, the code, the time, and that the address signs in to IDYL. Nothing
// of the account (id, balance, network address, prompts) is sent to it. An email sent on from there travels like any
// other email. G5: no address, code, key or answer of the service reaches a log line or an Error message.

import { pqRequest, readBody } from '../../provider-tee/src/pq-transport.js';
import { MAIL_SECRET_NAME, BootRefused } from './env.js';
import { MAILER_CALL_MAX_MS } from './constants.js';

/** The mail services this gateway can use: where a message is posted. api.resend.com takes X25519MLKEM768 (checked 2026-12-20). */
export const MAIL_SERVICES = Object.freeze({ resend: 'https://api.resend.com/emails' });
/** `name@domain` or `Name <name@domain>`, plain ASCII. */
const FROM_RE = /^(?:[A-Za-z0-9 .-]{1,64} <[a-z0-9._+-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+>|[a-z0-9._+-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+)$/;
/** One plain recipient: nothing a mail service could read as a display name or a second address. */
const TO_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[^\s@<>()[\]\\,;:"]{1,190}$/;

/** The text of the message. Plain text only: no link, no picture, so nothing in it can report that it was opened. */
export function loginCodeMessage(code) {
  return {
    subject: 'Your IDYL sign-in code',
    text: [
      `Your IDYL sign-in code is ${code}`,
      '',
      'Type it into IDYL Desktop, or into IDYL’s sign-in page in your browser. It works once, for 10 minutes.',
      'IDYL never asks for this code by email, phone or chat. If you did not try to sign in, ignore this message.',
    ].join('\n'),
  };
}

/** What is wrong with the measured config's email sign-in settings (check-release.mjs and boot), or null. */
export function mailerConfigProblem(config) {
  if (config?.login?.email !== true) return null;
  const m = config.mailer;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return 'email_without_mailer: login.email is true but the config has no mailer { provider, from }';
  if (Object.keys(m).some((k) => k !== 'provider' && k !== 'from') || !Object.hasOwn(MAIL_SERVICES, m.provider) || typeof m.from !== 'string' || !FROM_RE.test(m.from)) {
    return `mailer_bad: mailer must be { provider: ${Object.keys(MAIL_SERVICES).join(' | ')}, from: "Name <name@domain>" }`;
  }
  return null;
}

/**
 * The gateway's mailer, or null when email sign-in is off. A bad config, or no key, refuses boot (names only).
 * @param {object} config measured config
 * @param {object} env    checked by validateEnv
 * @param {object} [o] { connect } tests only; { onFail } called (no argument) when a code was not accepted for delivery
 */
export function mailerOf(config, env, { connect, onFail = () => {} } = {}) {
  if (config?.login?.email !== true) return null;
  const problem = mailerConfigProblem(config);
  if (problem) throw new BootRefused(problem);
  const key = env[MAIL_SECRET_NAME];
  if (!key) throw new BootRefused(`mail_key_missing: login.email is true and the ${MAIL_SECRET_NAME} secret is not set`);
  const url = MAIL_SERVICES[config.mailer.provider];
  return {
    async sendLoginCode({ to, code }) {
      try {
        const address = String(to).trim();
        if (!TO_RE.test(address)) throw new Error('recipient');
        const r = await pqRequest(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'idyl-gateway' },
          body: JSON.stringify({ from: config.mailer.from, to: [address], ...loginCodeMessage(code) }),
          signal: AbortSignal.timeout(MAILER_CALL_MAX_MS),
          ...(connect ? { connect } : {}),
        });
        await readBody(r.body, 64 * 1024); // read and dropped
        if (r.status < 200 || r.status > 299) throw new Error('status');
      } catch {
        onFail();
        throw new Error('mail_send_failed'); // fixed text: never the address, the code or the service's answer
      }
    },
  };
}
