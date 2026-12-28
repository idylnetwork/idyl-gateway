// How long an answer may be (R-B3, 2026-12-27): up to ANSWER_MAX_TOKENS, thinking included, and
// less where the model's window or the money ends. Then it gets shorter; it is not refused. The money is held for the number that
// comes out, and the provider never gets a larger one (R-B1).
import { P } from './protocol.js';

const { ANSWER_MAX_TOKENS, ANSWER_MIN_TOKENS } = P.LIMITS;
/** The first protocol version whose clients leave max_tokens out for "as long as possible". */
const SAYS_NOTHING_SINCE = 24;

/**
 * → { wanted, before, usual, least, shared }.
 *   wanted: the most tokens before the window and the money are looked at. A number the client named is a most: never raised.
 *   shared: as long as possible, so it leaves money for the requests beside it (ledger money.js answerLength).
 *   before: what gateways up to release 19 sent for this request. They served it when it fitted, so no answer gets less now.
 *   usual:  the same for the money: no answer that got so much then gets less now.
 * The catalog's default_max_tokens is still that old number, since the apps up to 0.6.3 plan their summaries with it: a larger one
 * would make them summarize much earlier. Their agent also names it in every step, which says "the default" and nothing more: from
 * a sign-in of such an app it counts as no number. `whole`: an API answer that is not streamed has to be there within 9 minutes, so
 * without a number of its own it keeps the old one.
 */
export function wantedLength({ named, offering, proto, session, whole = false }) {
  const most = offering.max_tokens ?? ANSWER_MAX_TOKENS;
  const shared = named === undefined || (session && proto < SAYS_NOTHING_SINCE && named === offering.default_max_tokens);
  const wanted = Math.min(most, !shared ? named : whole ? offering.default_max_tokens : most);
  return { wanted, before: Math.min(wanted, named ?? offering.default_max_tokens), usual: Math.min(offering.default_max_tokens, wanted), least: Math.min(ANSWER_MIN_TOKENS, wanted), shared };
}

/**
 * → { first, then, once }: the number to send, and what to send when the provider refuses it before a word (gateway.js forward: once, the
 * first of `then` that is smaller). Providers refuse a request whose input and max_tokens together pass the window, and only they know
 * how many tokens the input is. `bound`: its certain upper bound, four times too high for English; `about()`: our estimate, a third too
 * low for some languages and five times too high for others; `atLeast(enough)`: its certain lower bound (all provider-tee count.js).
 *   first: `wanted`, or what is left when the input is twice our estimate (a quarter of the window more at most), and never less than
 *          `before`, unless that is certain to be refused.
 *   then:  `before`, so what release 19 served is served whatever we estimate; where `before` itself was too much, what our estimate
 *          leaves, with an eighth or as in `first`. `least` at least.
 *   once:  the number for a request that cannot be sent again when it is refused (R-P7, the second route): the lower one of the two guesses.
 */
export function fitWindow({ wanted, before, least }, { window, bound, about, atLeast }) {
  if (!Number.isSafeInteger(window) || bound + wanted <= window) return { first: wanted, then: [before], once: wanted };
  const n = Math.min(bound, about());
  const left = (input) => Math.max(least, window - Math.min(bound, input));
  const near = left(Math.ceil(n * 1.125));
  const careful = left(n + Math.min(n, Math.ceil(window / 4)));
  const never = atLeast(window - before + 1) > window - before;
  const first = Math.min(wanted, never ? Math.min(before, near) : Math.max(before, careful));
  return { first, then: [before, near, careful], once: Math.min(first, careful) };
}
