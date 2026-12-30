// The hand-over of the ledger from one machine to the next while people work (R-U8 to R-U11, 2026-12-30). Here: what
// the old machine signs, what of its memory goes along, and which ends are another machine's to report. The steps
// themselves are in ledger.js (handOff, openAgain, takeReport); the model is model/handover.mjs.
//
// The state carries `handed`: { [writer_pub]: { at, until } }, one entry per machine that wrote a last version, and on
// every reservation it still held then `with: writer_pub`. Until `until` the end of such a reservation comes from that
// machine as a signed report; after it R-B4 settles it (R-U10).
import { canonical } from './canonical.js';
import { sign, verify } from '../../anchor/src/wire.js';
import * as C from './constants.js';

const DOMAIN = 'idyl-handover-report/v1\0';
const bytesOf = (text) => Buffer.from(DOMAIN + text, 'utf8');
/** Without undefined fields and class instances: what the other side reads is exactly what was signed. */
const plain = (x) => JSON.parse(JSON.stringify(x));

/** The end of one answer as the old machine saw it → { report (text), by, sig }. */
export function signReport(writer, body) {
  const report = canonical(plain(body));
  return { report, by: writer.pub, sig: sign(writer.seed, bytesOf(report)) };
}

/** → the report's body, or null when it is not signed by `by`. */
export function openReport({ report, by, sig } = {}) {
  if (typeof report !== 'string' || report.length > C.HANDOVER_REPORT_MAX || typeof by !== 'string' || typeof sig !== 'string') return null;
  try {
    return verify(by, bytesOf(report), sig) ? JSON.parse(report) : null;
  } catch {
    return null;
  }
}

/** R-U10: this reservation's answer runs on another machine, which reports its end. */
export const elsewhere = (state, res, pub) => typeof res.with === 'string' && res.with !== pub && !!state.handed?.[res.with];

/**
 * Sign-ins that are half done live only in memory: without them a person who has just asked for a code would have to ask
 * again. Codes are here as hashes only, as in the maps themselves.
 */
const MAPS = Object.freeze({ nonces: C.MAX_PENDING_NONCES, googleNonces: C.MAX_PENDING_GOOGLE_NONCES, emailBudget: C.MAX_PENDING_EMAIL_CODES, emailGroupBudget: C.MAX_PENDING_EMAIL_CODES });
export function signInsOf(ledger) {
  const out = { emailChallenges: [...ledger.emailChallenges].map(([k, codes]) => [k, [...codes]]) };
  for (const name of Object.keys(MAPS)) out[name] = [...ledger[name]];
  return plain(out);
}
export function takeSignIns(ledger, given) {
  const pairs = (x, most) => (Array.isArray(x) ? x.filter((p) => Array.isArray(p) && typeof p[0] === 'string' && p[1] && typeof p[1] === 'object').slice(-most) : []);
  for (const [name, most] of Object.entries(MAPS)) for (const [k, v] of pairs(given?.[name], most)) if (!ledger[name].has(k)) ledger[name].set(k, v);
  for (const [k, codes] of pairs(given?.emailChallenges, C.MAX_PENDING_EMAIL_CODES)) if (!ledger.emailChallenges.has(k)) ledger.emailChallenges.set(k, new Map(pairs(codes, C.EMAIL_LIVE_CODES_PER_ADDRESS)));
}
