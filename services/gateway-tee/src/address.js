// Copied from services/gateway/lib/address.js (production gateway; reused, not shared, so the enclave image is self-contained).
// Client addresses, grouped the way one subscriber holds them.
//
// An IPv4 address is one subscriber (or one NAT). An IPv6 subscriber normally holds a whole /64
// (often a /56 or /48): every address in it is theirs to use, one per request if they like. So a
// per-address limit keyed by the full IPv6 address is no limit at all for them. Everything that
// counts per client address (the core rate limits, the admin lockout, the privacy plugin's daily
// hashes, the points anti-cheat, a mesh head's pending handshakes) keys on addressKey(), never on
// the raw address. Source of truth: services/gateway/lib/address.js; `npm run catalog` copies it
// byte-for-byte to services/node/lib/address.js.
//
//   "4:<a.b.c.d>"           IPv4, and IPv4-mapped IPv6 (::ffff:a.b.c.d): one address, either way
//   "6:<first four groups>" IPv6, grouped by /64
//   "invalid"               anything else, all in one group, so junk values cannot mint fresh keys

import { isIP } from 'node:net';

/** Eight 16-bit groups of a syntactically valid IPv6 address (net.isIP === 6), or null. */
function expandIpv6(s) {
  let text = s;
  // Embedded IPv4 tail (::ffff:192.0.2.1) → two hex groups.
  const dot = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (dot) {
    const b = dot.slice(2).map(Number);
    if (b.some((x) => x > 255)) return null;
    text = `${dot[1]}${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part) => (part === '' ? [] : part.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if ([...head, ...tail].some(Number.isNaN)) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...new Array(fill).fill(0), ...tail];
}

/**
 * The group a client address belongs to (see the top of this file). Accepts "[v6]", "[v6]:port",
 * "v4:port" and a zone id ("fe80::1%eth0").
 * @param {unknown} input
 * @returns {string}
 */
export function addressKey(input) {
  if (typeof input !== 'string') return 'invalid';
  let s = input.trim().toLowerCase();
  if (!s || s.length > 80) return 'invalid';
  const bracket = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(s);
  if (bracket) s = bracket[1];
  const zone = s.indexOf('%');
  if (zone > 0) s = s.slice(0, zone);
  const v4port = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(s);
  if (v4port) s = v4port[1];
  const family = isIP(s);
  if (family === 4) return `4:${s}`;
  if (family !== 6) return 'invalid';
  const g = expandIpv6(s);
  if (!g) return 'invalid';
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return `4:${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  }
  return `6:${g.slice(0, 4).map((x) => x.toString(16)).join(':')}`;
}

/** Whether an IPv4 address's four numbers are in a range no stranger on the internet can reach or should be sent to. */
function v4Private([a, b, c]) {
  return a === 0 // "this network"
    || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) // private
    || a === 127 // loopback
    || (a === 169 && b === 254) // link-local
    || (a === 100 && b >= 64 && b <= 127) // carrier-grade NAT
    || (a === 192 && b === 0 && c === 0) // IETF protocol assignments
    || (a === 198 && (b === 18 || b === 19)) // benchmarking (and proxies' fake-IP ranges)
    || a >= 224; // multicast and reserved
}

/**
 * Whether an IP address is one a computer should not be sent to by a stranger: loopback, private, link-local, carrier-grade
 * NAT, unspecified, multicast and other special-use ranges, in any IPv6 spelling of them too (::ffff:7f00:1 and
 * ::ffff:127.0.0.1 are 127.0.0.1; ::a.b.c.d, 64:ff9b::a.b.c.d and 2002:aabb:ccdd:: carry an IPv4 address the same way).
 * Accepts "[v6]" and a zone id. Anything that is not an IP address (net.isIP() === 0, which includes 127.1, 2130706433
 * and 0177.0.0.1): false; numericHost() is the check for those.
 * @param {unknown} input
 * @returns {boolean}
 */
export function isPrivateIp(input) {
  if (typeof input !== 'string') return false;
  let s = input.trim().toLowerCase();
  const bracket = /^\[([^\]]+)\]$/.exec(s);
  if (bracket) s = bracket[1];
  const zone = s.indexOf('%');
  if (zone > 0) s = s.slice(0, zone);
  const family = isIP(s);
  if (family === 4) return v4Private(s.split('.').map(Number));
  if (family !== 6) return false;
  const g = expandIpv6(s);
  if (!g) return true; // net.isIP says IPv6 but it cannot be read: not one to send anyone to
  const zero = (i, j) => g.slice(i, j).every((x) => x === 0);
  const v4 = (hi, lo) => v4Private([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  if (zero(0, 8) || (zero(0, 7) && g[7] === 1)) return true; // :: and ::1
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true; // link-local, old site-local
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  if (zero(0, 5) && (g[5] === 0xffff || g[5] === 0)) return v4(g[6], g[7]); // ::ffff:a.b.c.d mapped, ::a.b.c.d compatible
  if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return v4(g[6], g[7]); // ::ffff:0:a.b.c.d translated
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return v4(g[6], g[7]); // NAT64
  if (g[0] === 0x2002) return v4(g[1], g[2]); // 6to4
  return false;
}

/**
 * Whether a host name ends in a number (or 0x…): a resolver reads such a name as an IPv4 address in one of its old forms
 * (2130706433, 127.1, 0x7f.0.0.1 and 0177.0.0.1 are all 127.0.0.1; 010.0.0.1 is 8.0.0.1), so it cannot be checked as a
 * name, and only the plain dotted form (net.isIP() === 4) should be accepted as an address.
 * @param {unknown} host
 * @returns {boolean}
 */
export function numericHost(host) {
  if (typeof host !== 'string') return false;
  const h = host.trim().replace(/\.$/, '');
  return /^(?:\d+|0x[0-9a-f]*)$/i.test(h.slice(h.lastIndexOf('.') + 1));
}
