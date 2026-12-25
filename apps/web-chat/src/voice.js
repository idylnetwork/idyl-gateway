// Is there a voice in a recording at all? Asked before anything is sent: a speech model writes an invented sentence when nobody spoke.
// It hears that somebody speaks, never what: no words, no language, nothing kept but two counts. When in doubt the answer is yes.
//
// A voice has a pitch: the sound repeats itself 80 to 400 times a second. Noise, clicks and silence do not; the hum of a power line
// does it lower. So: pieces of 60 ms, only what lies between 200 and 3500 Hz, and how well each piece fits onto itself one pitch later.
// The same file in the web chat and in Desktop (kept equal by a test).

/** The length of one piece in seconds; the caller hands over one at least this often. */
export const PIECE_S = 0.06;
/** Less voice than this in the whole recording: nobody spoke. */
export const VOICE_MS = 300;
const RATE = 16_000;
const N = Math.round(PIECE_S * RATE);
const LOW = Math.floor(RATE / 400);
const HIGH = Math.ceil(RATE / 80);
const FIT = 0.45;
/** Below this level (of 1) it is the noise of the electronics; below this part of the whole sound, what is left of a deep hum. */
const QUIET = 1e-4;
const PART = 0.02;
const WINDOW = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));

/** The usual second-order filter, there and back over the piece's start so that it is settled when the piece begins. */
function filter(x, kind, hz) {
  const w = (2 * Math.PI * hz) / RATE;
  const c = Math.cos(w);
  const a = Math.sin(w) / Math.SQRT2;
  const k = kind === 'high' ? (1 + c) / 2 : (1 - c) / 2;
  const [b0, b1, b2, a0, a1, a2] = [k, kind === 'high' ? -2 * k : 2 * k, k, 1 + a, -2 * c, 1 - a];
  let [x1, x2, y1, y2] = [0, 0, 0, 0];
  const run = (v) => { const y = (b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0; [x2, x1, y2, y1] = [x1, v, y1, y]; return y; };
  for (let i = Math.min(x.length, N / 2) - 1; i >= 0; i--) run(x[i]);
  return x.map(run);
}

/** The last 60 ms of `samples` (-1 to 1, `rate` a second) at 16,000 a second, or null: too short. */
function piece(samples, rate) {
  const step = rate / RATE;
  const need = Math.ceil(N * step);
  if (!(step >= 0.5) || samples.length < need) return null;
  const from = samples.length - need;
  const out = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const a = from + Math.floor(i * step);
    const b = Math.max(a + 1, Math.min(samples.length, from + Math.floor((i + 1) * step)));
    let s = 0;
    for (let j = a; j < b; j++) s += samples[j];
    out[i] = s / (b - a);
  }
  return out;
}

/** Whether this piece sounds like a voice. */
export function isVoiced(samples, rate) {
  let x = piece(samples, rate);
  if (!x) return false;
  const mean = x.reduce((a, v) => a + v, 0) / N;
  const all = x.reduce((a, v) => a + (v - mean) ** 2, 0);
  for (const [kind, hz] of [['high', 200], ['high', 200], ['high', 200], ['high', 200], ['low', 3500]]) x = filter(x, kind, hz);
  let power = 0;
  for (let i = 0; i < N; i++) power += (x[i] *= WINDOW[i]) ** 2;
  if (Math.sqrt(power / N) < Math.max(QUIET, PART * Math.sqrt(all / N))) return false;
  let best = 0;
  for (let lag = LOW; lag <= HIGH; lag++) {
    let s = 0;
    for (let i = lag; i < N; i++) s += x[i] * x[i - lag];
    if (s > best) best = s;
  }
  return best / power > FIT;
}

/**
 * hear(samples, rate, at) for the newest sound, about every 60 ms; at: its time in ms. spoke(lengthMs) → whether to send. A browser
 * that let us listen to less than half of the recording (a page in the background) gets a yes.
 */
export function createVoiceDetector() {
  let heard = 0;
  let voiced = 0;
  let last = -Infinity;
  return {
    hear(samples, rate, at) {
      if (at - last < PIECE_S * 900) return; // the same sound is not counted twice
      last = at;
      heard += PIECE_S * 1000;
      if (isVoiced(samples, rate)) voiced += PIECE_S * 1000;
    },
    spoke: (lengthMs) => voiced >= VOICE_MS || heard < lengthMs / 2,
  };
}
