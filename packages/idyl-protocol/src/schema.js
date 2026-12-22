// Minimal shape checks. Each checker throws ProtocolError('bad_request', '<path>: <why>') and returns the value.
import { ProtocolError } from './errors.js';
import { HEX, B64 } from './bytes.js';

const fail = (path, why) => { throw new ProtocolError('bad_request', `${path}: ${why}`); };

export const T = Object.freeze({
  int: (min = 0, max = Number.MAX_SAFE_INTEGER) => (v, p) => (Number.isSafeInteger(v) && v >= min && v <= max ? v : fail(p, `integer in [${min}, ${max}]`)),
  str: (max = 1 << 20) => (v, p) => (typeof v === 'string' && v.length <= max ? v : fail(p, 'string')),
  nonEmpty: (max = 1 << 16) => (v, p) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : fail(p, 'non-empty string')),
  hex: (bytes) => (v, p) => (typeof v === 'string' && HEX.test(v) && (bytes == null || v.length === bytes * 2) ? v : fail(p, `hex${bytes ? ` of ${bytes} bytes` : ''}`)),
  b64: () => (v, p) => (typeof v === 'string' && B64.test(v) && v.length > 0 ? v : fail(p, 'base64')),
  bool: () => (v, p) => (typeof v === 'boolean' ? v : fail(p, 'boolean')),
  oneOf: (...xs) => (v, p) => (xs.includes(v) ? v : fail(p, `one of ${xs.join('|')}`)),
  lit: (x) => (v, p) => (v === x ? v : fail(p, `must be ${JSON.stringify(x)}`)),
  arr: (item, max = 10_000) => (v, p) => { if (!Array.isArray(v) || v.length > max) fail(p, 'array'); for (let i = 0; i < v.length; i++) item(v[i], `${p}[${i}]`); return v; },
  opt: (c) => (v, p) => (v === undefined ? v : c(v, p)),
  nullable: (c) => (v, p) => (v === null ? v : c(v, p)),
  any: () => (v) => v,
  /** Object with exactly these keys (optional ones may be missing); unknown keys are refused unless open. */
  obj: (shape, { open = false } = {}) => (v, p) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) fail(p, 'object');
    for (const k of Object.keys(shape)) shape[k](v[k], `${p}.${k}`);
    // Own keys only: `k in shape` would let 'constructor', 'toString', '__proto__'… through a closed shape.
    if (!open) for (const k of Object.keys(v)) if (!Object.hasOwn(shape, k)) fail(`${p}.${k}`, 'unknown field');
    return v;
  },
});

export const check = (checker, v, path = '$') => checker(v, path);
