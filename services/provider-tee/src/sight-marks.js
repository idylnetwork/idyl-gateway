// R-O5: which machine of an open provider gets a picture (2026-12-29). One model of it runs on several machines, some of them lose every
// picture and answer without it, and nothing in the answer says so. `prompt_cache_key` decides which machine a request goes to, for hours or
// for minutes. So a request with a picture carries one of a few marks, the same for everybody, and only one whose machine has just counted a
// tiny picture of our own (checked at most once a minute). The person's text and answer are not looked at: a picture is known from the
// form, a lost one from the count of our own request. No mark works, or not within MARKS_MS: sent without one, as before.
//
//   route config   "picture_marks": { "marks": 8, "seen": 164 }     seen: what this model counts for our own request when the picture arrived
//
// An account keeps its mark while that works, or the provider's cache of the conversation is lost and the history costs the full price.
// Whose turn is where follows from a secret of the day (cache-salt.js): the provider can guess that two requests of one day with
// the same mark belong together (of the accounts on one key of ours, one in eight has it), and nothing links two days.
import { createHash } from 'node:crypto';

/** 256 x 256 points in one colour, 88 bytes. */
export const OWN_PICTURE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAQAAAAEAAQAAAAB0CZXLAAAAH0lEQVR42u3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAvg0hAAABYOSdlwAAAABJRU5ErkJggg==';
export const OWN_QUESTION = Object.freeze([{ role: 'user', content: [{ type: 'image_url', image_url: { url: OWN_PICTURE } }, { type: 'text', text: 'Which colour is this?' }] }]);
/** The longest a person waits for all checks together, and for the first one before the others are asked. */
export const MARKS_MS = 5_000;
const FIRST_MS = 2_500;
const FRESH_MS = 60_000;
const NEAR = 20; // tokens: a changed template is still the same way of counting
const DAY_MS = 24 * 3_600_000;
const MOST_KEPT = 10_000;

const whole = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
/** Whether the `picture_marks` of a route in the config is one, or absent. */
export const marksOk = ({ picture_marks: m }) => m === undefined || (m !== null && typeof m === 'object' && Object.keys(m).sort().join() === 'marks,seen' && whole(m.marks, 2, 16) && whole(m.seen, NEAR + 1, 100_000));

/** All marks, in the order of `who`. */
export function marksOf(n, who) {
  const at = (m) => createHash('sha256').update(`${who}\0${m}`).digest('hex');
  return Array.from({ length: n }, (_, i) => `pictures-${i + 1}`).map((m) => [at(m), m]).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, m]) => m);
}

export function createSightMarks({ now = Date.now, alert = () => {} } = {}) {
  const checks = new Map(); // `route key mark` → { at, sees: promise of a boolean, lost: the provider answered, and with another count }
  const kept = new Map(); // `route who` → the mark of its last picture
  const told = new Map(); // route → when the operator was told that none works

  /** count(mark, signal) → the tokens the provider counts for our own picture. A check that began goes on for the others who wait for it. */
  const sees = (route, key, mark, count) => {
    const id = `${route.id} ${key} ${mark}`;
    const last = checks.get(id);
    if (last && now() - last.at < FRESH_MS) return last.sees;
    const c = { at: now(), lost: false };
    c.sees = Promise.resolve().then(() => count(mark, AbortSignal.timeout(FIRST_MS))).then((n) => {
      const ok = Math.abs(n - route.picture_marks.seen) <= NEAR;
      c.lost = !ok && Number.isSafeInteger(n);
      return ok;
    }, () => false);
    checks.set(id, c);
    return c.sees;
  };

  /** The mark for a request with a picture, or null for none. `who`: the account's secret value of the day. */
  async function choose(route, who, count, signal, key = '') {
    const me = `${route.id} ${who}`;
    const own = marksOf(route.picture_marks.marks, who);
    const stay = kept.get(me);
    const order = stay ? [stay, ...own.filter((m) => m !== stay)] : own;
    let gone;
    const left = new Promise((r) => { gone = () => r(null); });
    signal?.addEventListener('abort', gone, { once: true });
    try {
      if (signal?.aborted) return null;
      const search = async () => {
        if (await sees(route, key, order[0], count)) return order[0];
        if (signal?.aborted) return null;
        const rest = order.slice(1).map((m) => sees(route, key, m, count)); // all at once: nobody waits for one after the other
        for (const [i, r] of rest.entries()) if (await r) return order[i + 1];
        return null;
      };
      const mark = await Promise.race([search(), left]);
      if (signal?.aborted) return null;
      if (mark) {
        kept.delete(me);
        kept.set(me, mark);
        if (kept.size > MOST_KEPT) kept.delete(kept.keys().next().value);
      } else if (own.filter((m) => checks.get(`${route.id} ${key} ${m}`)?.lost).length * 2 >= own.length && now() - (told.get(route.id) ?? -Infinity) >= DAY_MS) { // an outage is told elsewhere
        told.set(route.id, now());
        alert('sight_marks_out', { route: route.id });
      }
      return mark;
    } finally {
      signal?.removeEventListener('abort', gone);
    }
  }
  return { choose };
}
