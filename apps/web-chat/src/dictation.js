// Dictation without its looks: records, asks for the text, says plainly what went wrong. The button, the ring and the words on the
// screen are elsewhere; they use listen() and write(). The same file in the web chat and in Desktop (kept equal by a test): what
// differs is `call`, how a recording gets to the gateway.
//   - The microphone is on only between listen() and stop(), and let go at once.
//   - The recording is in this page's memory only, until its text came, forget(), or the page goes. The text goes nowhere from here.
//   - Nobody spoke (voice.js): nothing is sent, nothing charged.
import { createVoiceDetector, PIECE_S } from './voice.js';

const TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/ogg;codecs=opus'];
const BITS_PER_SECOND = 32_000;
/** How long the browser may take to hand over the end of a recording. */
const FLUSH_MS = 5_000;

// One short line each: they stand at the message box, some with a button "Try again" (2026-12-28).
const USUAL = 'It could not be written down. You were not charged.';
const SAY = {
  not_allowed: 'The microphone is blocked. Allow it in your browser or system.',
  not_readable: 'The microphone is in use or cannot be read.',
  no_microphone: 'No microphone was found.',
  cannot_record: 'Recording does not work in this browser.',
  too_large: 'Too large, nothing was sent. Try a shorter recording.',
  relay_off: 'Dictation needs relay routes. They are off in your account.',
  no_route: 'Dictation is not available right now. You were not charged.',
  audio_unreadable: 'It could not be read. You were not charged. Record it again.',
  rate_limited: 'Too many recordings at once. You were not charged.',
  busy: 'No room for it right now. You were not charged.',
  no_funds: 'Your balance is too low for a recording. Nothing was charged.',
  no_trial: 'The rest of your trial does not cover a recording. Top up to dictate.',
  trial_busy: 'Your trial is in use. Wait for the answer, then try again.', // one free request at a time (R-FC3)
  price_changed: 'The price of dictation has changed. Nothing was charged.',
  first_token_timeout: 'Writing it down took too long. You were not charged.',
  total_timeout: 'Writing it down took too long. You were not charged.',
  auth_failed: 'You are signed out. Sign in and try again.',
  stopped: 'Stopped.',
  unproven: 'The text failed its check and is not shown. Usage has its charge.',
  lost: 'Connection lost. You may be charged, and again if you try again.',
};
/** Trying the same recording again cannot help. */
const FINAL = new Set(['audio_unreadable', 'too_large', 'relay_off']);

/** .code, .message (a plain sentence for the person), .again (the same recording may be sent again). */
export class DictationError extends Error {
  constructor(code, name = 'DictationError') {
    super(SAY[code] ?? USUAL);
    this.name = name;
    this.code = code;
    this.again = !FINAL.has(code);
  }
}

const dollars = (micro) => `$${(micro / 1e6).toFixed(6).replace(/0{1,4}$/, '')}`;
/**
 * What the page shows, from the catalog's `dictation`: null (switched off, or a gateway that does not know it: no button), or
 * { available, line, price }: line is the price in a sentence, for the button's name and tip, or why there is none now.
 */
export function dictationState(entry, { trial = false } = {}) {
  if (!entry) return null;
  if (!entry.available) return { available: false, line: entry.unavailable_reason ? 'Dictation is not available right now.' : SAY.relay_off };
  const minutes = entry.max_seconds / 60;
  const price = dollars(entry.price);
  const long = minutes === 1 ? 'a minute' : `${minutes} minutes`;
  if (trial) return { available: true, price, line: `Up to ${long} for each recording, within your free trial.` };
  return { available: true, price, line: `${price} for each recording of up to ${long}. Charged only when text comes back. It does not count toward the conversation’s cap.` };
}

/** The whole text from an answer's checked frames (idyl-verify's iterator); reader: createDictationReader() of idyl-protocol. */
export async function readDictation(frames, reader) {
  let settled = null;
  let error = null;
  let text = null;
  try {
    for await (const f of frames) {
      if (f.t === 'data') { reader.push(f.d); text = reader.end(); }
      else if (f.t === 'error') error = f.code;
      else if (f.t === 'settlement') settled = f;
    }
  } catch (e) {
    const code = String(e?.code ?? '');
    // The gateway was not verified, or refused before anything was sent on: nothing was charged. Else nobody knows.
    if (text === null) throw Object.assign(new Error('dictation'), { code: settled ? error ?? 'lost' : /^(g0_|draining$|busy$|bad_envelope$)/.test(code) ? code : 'lost' });
    if (code !== 'cut') throw Object.assign(new Error('dictation'), { code: 'unproven' }); // not the text the gateway signed for
  }
  if (text !== null) return text; // it is paid: the person gets it, also when only the end of the answer was cut
  throw Object.assign(new Error('dictation'), { code: settled?.charge > 0 ? 'lost' : error ?? 'lost' });
}

function browser() {
  const g = globalThis;
  return {
    microphone: (o) => (g.navigator?.mediaDevices?.getUserMedia ? g.navigator.mediaDevices.getUserMedia(o) : Promise.reject(Object.assign(new Error('none'), { name: 'NotFoundError' }))),
    Recorder: g.MediaRecorder,
    Audio: g.AudioContext,
  };
}

/**
 * createDictation({ entry, call }) → { listen, write, forget }
 *   entry()  the catalog's `dictation` as last read
 *   call({ offering, audio: { bytes, type }, max_price }, { signal }) → Promise<text>; rejects with { code } of the protocol
 *   listen() → Promise<{ level(): 0..1, stop(), gone() }>; gone(): the microphone was unplugged or taken away, what it heard until then
 *            may still be written; rejects with name NotAllowedError, NotFoundError or NotReadableError
 *   write(sound, { signal }) → Promise<string>: '' when nobody spoke or no word was understood; rejects with a DictationError
 *            whose recording may be sent again with the same `sound` when .again. Never two at a time for one sound.
 *   forget(sound)   lets go of a recording that is not wanted (cancelled)
 */
export function createDictation({ entry, call, env = browser(), now = () => performance.now() }) {
  const kept = new WeakMap(); // sound → { done: Promise<{ bytes, type }>, voice, length() }
  const writing = new WeakSet();

  async function listen() {
    const { Recorder, Audio } = env;
    if (!Recorder || !Audio) throw new DictationError('cannot_record');
    let stream;
    try {
      stream = await env.microphone({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    } catch (e) {
      const none = e?.name === 'NotFoundError' || e?.name === 'OverconstrainedError';
      if (e?.name === 'NotReadableError') throw new DictationError('not_readable', e.name);
      throw new DictationError(none ? 'no_microphone' : 'not_allowed', none ? 'NotFoundError' : 'NotAllowedError');
    }
    const free = () => { for (const t of stream.getTracks()) t.stop(); };
    let audio = null;
    try {
      const type = TYPES.find((t) => Recorder.isTypeSupported(t));
      if (!type) throw new DictationError('cannot_record');
      const recorder = new Recorder(stream, { mimeType: type, audioBitsPerSecond: BITS_PER_SECOND });
      audio = new Audio();
      const ear = audio.createAnalyser();
      ear.fftSize = 2 ** Math.ceil(Math.log2(audio.sampleRate * PIECE_S));
      audio.createMediaStreamSource(stream).connect(ear);
      Promise.resolve(audio.resume?.()).catch(() => {});
      const wave = new Float32Array(ear.fftSize);
      const voice = createVoiceDetector();
      const parts = [];
      const began = now();
      let ended = null;
      let timer = null;
      let most = null;
      let taken = false;
      const done = new Promise((resolve) => {
        const finish = () => resolve(new Blob(parts));
        recorder.ondataavailable = (e) => { if (e.data?.size) parts.push(e.data); };
        recorder.onstop = finish;
        recorder.onerror = () => { stop(); finish(); };
      }).then(async (blob) => ({ bytes: new Uint8Array(await blob.arrayBuffer()), type: type.split(';')[0] }));
      done.catch(() => {});
      function stop() {
        if (ended !== null) return;
        ended = now();
        clearInterval(timer);
        clearTimeout(most);
        try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* already over */ }
        free();
        Promise.resolve(audio.close()).catch(() => {});
      }
      recorder.start();
      timer = setInterval(() => {
        if (audio.state !== 'running') return; // not listening yet: that is no silence
        ear.getFloatTimeDomainData(wave);
        voice.hear(wave, audio.sampleRate, now());
      }, PIECE_S * 1000);
      most = setTimeout(stop, (entry()?.max_seconds ?? 120) * 1000);
      for (const t of stream.getTracks()) t.addEventListener?.('ended', () => { if (ended === null) taken = true; stop(); });
      const sound = {
        level() {
          if (ended !== null) return 0;
          ear.getFloatTimeDomainData(wave);
          let s = 0;
          for (const x of wave) s += x * x;
          return Math.min(1, Math.max(0, (10 * Math.log10(s / wave.length + 1e-9) + 52) / 38));
        },
        stop,
        gone: () => taken,
      };
      kept.set(sound, { done, voice, length: () => (ended ?? now()) - began });
      return sound;
    } catch (e) {
      free();
      Promise.resolve(audio?.close()).catch(() => {});
      throw e instanceof DictationError ? e : new DictationError('cannot_record');
    }
  }

  async function write(sound, { signal } = {}) {
    sound.stop();
    const mine = kept.get(sound);
    if (!mine || writing.has(sound)) throw new DictationError('stopped');
    writing.add(sound);
    const shown = entry()?.price ?? Infinity; // the list may be read again while the end of the recording is waited for
    try {
      let late;
      const audio = await Promise.race([mine.done, new Promise((r) => { late = setTimeout(r, FLUSH_MS, null); })]).finally(() => clearTimeout(late));
      if (!mine.voice.spoke(mine.length())) { kept.delete(sound); return ''; }
      const offer = entry();
      const state = dictationState(offer);
      if (!state?.available) throw new DictationError(offer && !offer.unavailable_reason ? 'relay_off' : 'no_route');
      if (!audio?.bytes.length) throw new DictationError('audio_unreadable');
      if (audio.bytes.length > offer.max_bytes) throw new DictationError('too_large');
      if (signal?.aborted) throw new DictationError('stopped');
      const text = await call({ offering: offer.offering, audio, max_price: Math.min(shown, offer.price) }, { signal });
      kept.delete(sound);
      return text.trim();
    } catch (e) {
      if (e?.code === 'nothing_heard') { kept.delete(sound); return ''; }
      const err = e instanceof DictationError ? e : new DictationError(signal?.aborted ? 'stopped' : String(e?.code ?? 'lost'));
      if (!err.again) kept.delete(sound);
      throw err;
    } finally {
      writing.delete(sound);
    }
  }

  return { listen, write, forget: (sound) => { sound.stop(); kept.delete(sound); } };
}
