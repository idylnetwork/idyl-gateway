// v0.22: dictation (op 'transcribe'). One recording in, its text back as the only data frame { text }. What the recording is, is
// read from its first bytes (audioType), never from a word of the sender alone.
import { ProtocolError } from './errors.js';
import { T, check } from './schema.js';

export const DICTATION = Object.freeze({
  /** One recording in the ledger's units: price_out is the price of 1M units, so it is the price of one recording. */
  UNITS: 1_000_000,
  /** The app stops recording here; the gateway counts the packets itself and leaves a few seconds more. */
  MAX_SECONDS: 120,
  MAX_BYTES: 3 * 1024 * 1024,
  /** Longest text, UTF-8 bytes. */
  TEXT_MAX_BYTES: 16 * 1024,
});
export const AUDIO_TYPES = Object.freeze(['audio/webm', 'audio/mp4', 'audio/ogg']);

/** One of AUDIO_TYPES read from the bytes, or null for anything else. */
export function audioType(bytes) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length < 32) return null;
  if (b.readUInt32BE(0) === 0x1a45dfa3) return 'audio/webm';
  if (b.toString('latin1', 4, 8) === 'ftyp') return 'audio/mp4';
  return b.toString('latin1', 0, 4) === 'OggS' ? 'audio/ogg' : null;
}

/** Somebody said something: at least one letter or digit of any script. Only such a text is delivered and charged. */
export const isSpokenText = (text) => typeof text === 'string' && /[\p{L}\p{N}]/u.test(text);

const TextFrame = T.obj({ text: T.nonEmpty(DICTATION.TEXT_MAX_BYTES) });
/** push(d) for every data frame; end() → the text. Throws bad_frame on anything but one text. */
export function createDictationReader() {
  let text = null;
  const bad = (why) => { throw new ProtocolError('bad_frame', `dictation: ${why}`); };
  return {
    push(d) {
      if (text !== null) bad('more than one text');
      try { check(TextFrame, d, 'text'); } catch (e) { bad(e.message); }
      if (Buffer.byteLength(d.text) > DICTATION.TEXT_MAX_BYTES) bad('too long');
      if (!isSpokenText(d.text)) bad('nothing said');
      text = d.text;
    },
    end() { if (text === null) bad('no text'); return text; },
  };
}
