// Canonical JSON: the only encoding that is hashed or signed. Object keys sorted by UTF-16 code units (as RFC 8785),
// no whitespace, numbers as ECMAScript's shortest form (as RFC 8785; no NaN, Infinity or -0; signed documents use
// integers only), no undefined. Same bytes on every side.
import { ProtocolError } from './errors.js';

export function canonical(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || Object.is(v, -0) || (Number.isInteger(v) && !Number.isSafeInteger(v))) throw new ProtocolError('bad_request', 'canonical JSON: number out of range');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))) {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  throw new ProtocolError('bad_request', `canonical JSON: unsupported value ${typeof v}`);
}

export const canonicalBytes = (v) => Buffer.from(canonical(v), 'utf8');

/** Parse JSON and require that it is already canonical (signed documents must round-trip byte for byte). */
export function parseCanonical(bytes) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(bytes)); } catch { throw new ProtocolError('bad_request', 'not UTF-8'); }
  let v;
  try { v = JSON.parse(text); } catch { throw new ProtocolError('bad_request', 'not JSON'); }
  if (canonical(v) !== text) throw new ProtocolError('bad_request', 'not canonical JSON');
  return v;
}
