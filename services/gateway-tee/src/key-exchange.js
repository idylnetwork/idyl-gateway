// Which key exchange a TLS connection really used, for the OpenAI-compatible API's x-idyl-key-exchange header.
// Node tells a server nothing about it (getEphemeralKeyInfo is null there), but OpenSSL (3.0 on) writes the group into the
// connection's session: SSL_SESSION ::= SEQUENCE { …, kex_group [19] INTEGER OPTIONAL, … }. A resumed connection makes a
// new exchange and has its own value. Read from there: the exchange that happened, not a guess from what was offered.
const NAMES = new Map([[0x11ec, 'X25519MLKEM768'], [0x001d, 'X25519']]);
const KEX_GROUP_TAG = 0xb3; // context-specific, constructed, 19

/** One DER element at `at`: { tag, start, end } of its content; null when it does not fit. */
function element(b, at) {
  if (at + 2 > b.length) return null;
  let len = b[at + 1];
  let start = at + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 3 || start + n > b.length) return null;
    len = b.readUIntBE(start, n);
    start += n;
  }
  return start + len <= b.length ? { tag: b[at], start, end: start + len } : null;
}

/** DER of an SSL_SESSION → the group's name, or null (not there, or none of ours). */
export function groupOfSession(der) {
  if (!Buffer.isBuffer(der)) return null;
  const seq = element(der, 0);
  if (seq?.tag !== 0x30) return null;
  for (let at = seq.start; at < seq.end;) {
    const e = element(der, at);
    if (!e) return null;
    if (e.tag === KEX_GROUP_TAG) {
      const v = element(der, e.start);
      return v?.tag === 0x02 && v.end - v.start <= 4 && v.end > v.start ? NAMES.get(der.readUIntBE(v.start, v.end - v.start)) ?? null : null;
    }
    at = e.end;
  }
  return null;
}

/** A server-side TLSSocket → 'X25519MLKEM768' | 'X25519' | null (unknown: say nothing). */
export function keyExchangeOf(socket) {
  try {
    return groupOfSession(socket.getSession());
  } catch {
    return null;
  }
}
