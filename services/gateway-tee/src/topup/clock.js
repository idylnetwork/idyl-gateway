// Is the wall clock good enough to count 24 hours with? The limits are over the last 24 hours by the wall clock, which belongs
// to the machine's host. It is compared with the monotonic clock, which nobody sets: when the two part, crediting stops
// until the wall clock is back, or until 24 hours have really passed. Then everything credited before the jump is really older
// than 24 hours, whatever the wall clock says, so the limits hold either way and nobody has to do anything.
//
// A clock that was already wrong at the start is not seen here, but by the payment service: it refuses requests
// signed more than 5 minutes off, and nothing is credited without its answer. A hacked service would not refuse them: then every restart with the clock set a day ahead allows one more day's total.

import { DAY } from './limits.js';

export const CLOCK_SLACK_MS = 5 * 60_000; // what ordinary time keeping may correct in a day

/** `jumped`: an earlier process stopped while its clock was in doubt. → { ok(), bad } */
export function createClock({ now, mono, jumped = false }) {
  const apart = () => now() - mono();
  let base = jumped ? NaN : apart(); // wall minus monotonic, as it was good
  let basedAt = mono();
  let last = apart();
  let badSince = jumped ? mono() : null;
  return {
    get bad() { return badSince !== null; },
    ok() {
      const d = apart();
      if (Math.abs(d - base) <= CLOCK_SLACK_MS) badSince = null;
      else if (badSince === null || Math.abs(d - last) > CLOCK_SLACK_MS) {
        badSince = mono();
        last = d;
      } else if (mono() - badSince >= DAY) {
        badSince = null;
        base = d;
        basedAt = mono();
      }
      if (badSince === null && mono() - basedAt >= DAY) {
        base = d;
        basedAt = mono();
      }
      return badSince === null;
    },
  };
}
