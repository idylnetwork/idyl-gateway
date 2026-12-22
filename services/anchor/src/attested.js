// R-G3.6: "Gateway and anchor talk over a mutually attested channel; the anchor is a release-list entry too."
// Built on spike S2.5 (a real Phala CVM).
//
// Channel:
//   - TLS 1.3 with the hybrid post-quantum group only (X25519MLKEM768, idyl-protocol's HYBRID_TLS_GROUPS): a
//     classical-only handshake fails. Mutual: the gateway presents a client certificate. Nobody trusts a certificate signer: each
//     side pins the peer's SPKI, which the peer's TDX quote binds.
//   - Binding (one function, both sides): report_data = sha512("idyl-anchor-channel/v1\0" ‖ canonical JSON
//     { nonce, role, tls_spki, writer_pub? }) where tls_spki = sha256(DER SPKI) hex, role 'gateway' | 'anchor',
//     writer_pub (gateway only) = the ed25519 writer key that signs takeovers and checkpoints.
//   - The gateway (client) fetches the anchor's evidence with its own nonce (GET /attest/evidence?nonce=; a client
//     certificate is required, quotes are rate-limited per client SPKI and globally), checks the served SPKI = the
//     bound one, the quote, and that the anchor's identity is an `anchor` entry of the signed release list; then
//     pins that SPKI. The answer carries a one-time challenge for that client SPKI only. The client re-checks the
//     anchor's entry against the list before every request.
//   - The gateway says hello (POST /attest/hello) with evidence over the challenge binding its client-certificate
//     SPKI and its writer key; the anchor checks the quote and that the identity is a `gateway` entry of the list,
//     and keeps a session for that client SPKI (TTL). /head, /checkpoint, /takeover are served only on a TLS
//     connection whose client certificate is a session's, re-checked against the list on every request.
//   - Writer binding: a takeover or checkpoint naming another writer than the session's is a channel refusal
//     (403 writer_not_bound: the client says hello again, never fences). The anchor core's authorizeWriter(pub) is
//     this channel's: during a gateway op it is true only for the writer key the caller's quote binds. So a
//     takeover names, and a checkpoint is signed by, that key.
//   - Recovery and rollback routes (R-G3.8, policy (12)) are authorised by the named humans' signatures, not by
//     the caller; their writer key is any well-formed key (it can act later only through an attested session).
//
// Injected (tests run without TDX; no new dependencies):
//   verifyEvidence(evidence) → { report_data, identity: { mrtd, rtmr0, rtmr1, rtmr2, compose_hash, app_id, kms_id }, tcb }
//     production: evidenceVerifierFrom(idyl-verify's dcapQuoteVerifier, replayRtmr, identityFromEventLog)
//   releaseCheck(role, identity, tcb) → boolean (sync or async)
//     production: releaseListFrom(idyl-protocol's verifyList, matchRelease, evalTcb).check
//   quoter: { getQuote(Buffer(64)) → { quote, event_log }, info() → { app_compose }, collateral?(quote) } (as the gateway)
import https from 'node:https';
import http from 'node:http';
import tls from 'node:tls';
import net from 'node:net';
import crypto from 'node:crypto';
import { AnchorError } from './anchor.js';
import { serveAnchorRoute, send, readJson, GATEWAY_ROUTES, HUMAN_ROUTES } from './server.js';
import { HEX64 } from './wire.js';
import { AnchorRefused, AnchorUnreachable } from '../../ledger/src/anchor-client.js';
import { canonical } from '../../ledger/src/canonical.js';

export const CHANNEL_DOMAIN = 'idyl-anchor-channel/v1\0';
export const HYBRID_TLS_GROUPS = 'X25519MLKEM768'; // A: packages/idyl-protocol constants HYBRID_TLS_GROUPS
export const TLS_MIN_VERSION = 'TLSv1.3';
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const MAX_CHALLENGES = 4096; // one live challenge per client SPKI; the global quote rate keeps us far below
/**
 * Quote generation (GET /attest/evidence) is rate-limited: a token bucket per client SPKI and one global bucket.
 * Under the global rate at most QUOTE_BURST_GLOBAL + CHALLENGE_TTL_MS / QUOTE_REFILL_MS_GLOBAL (360) challenges are
 * live, below MAX_CHALLENGES: no caller can evict another's challenge.
 */
export const QUOTE_BURST_PER_CLIENT = 6;
/**
 * A client SPKI that has held a valid gateway session stays "known" for this long past its session's end (and
 * across anchor restarts when a knownGateways store is given): its quotes come only from its own bucket, never from
 * the global one, so a flood of fresh keys cannot starve a known gateway's re-hello. Bounded by MAX_KNOWN_GATEWAYS
 * (entries come only from valid attestations).
 */
export const KNOWN_GATEWAY_GRACE_MS = 24 * 60 * 60 * 1000;
export const MAX_KNOWN_GATEWAYS = 256;
export const QUOTE_REFILL_MS_PER_CLIENT = 10_000;
export const QUOTE_BURST_GLOBAL = 60;
export const QUOTE_REFILL_MS_GLOBAL = 1000;
export const SESSION_TTL_MS = 60 * 60 * 1000;
export const MAX_SESSIONS = 64;
const MAX_EVIDENCE = 1 << 20; // quote + event log + app_compose + Intel collateral
const MAX_LIST = 1 << 20;
const MAX_RESPONSE = 4 << 20;
const RD = /^[0-9a-f]{128}$/;

/** Only 429 and 5xx are transient; any other unexpected status is a refusal. */
const isTransientStatus = (status) => status === 429 || (status >= 500 && status <= 599);

/** A transient channel failure (the anchor's 429/5xx): the client keeps its session and retries. */
function transient(code) {
  const e = new ChannelError(code);
  e.transient = true;
  return e;
}

/** A refusal of the channel itself (HTTP 403 on the anchor; the client turns it into AnchorUnreachable). */
export class ChannelError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
    this.status = 403;
  }
}

const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** sha256(DER SPKI) hex of a PEM certificate, X509Certificate or public/private key (idyl-verify: tls_spki). */
export function spkiSha256(x) {
  const pub = typeof x === 'string' && x.includes('CERTIFICATE') ? new crypto.X509Certificate(x).publicKey : x instanceof crypto.X509Certificate ? x.publicKey : crypto.createPublicKey(x);
  return sha256hex(pub.export({ type: 'spki', format: 'der' }));
}

/**
 * The report_data binding of the channel, used by both sides (R-G3.6). Versioned and domain-separated; canonical
 * JSON = keys sorted, no spaces; writer_pub only for the gateway (absent, not null, when it has no writer yet).
 */
export function channelReportData({ role, tls_spki, writer_pub = null, nonce }) {
  if (role !== 'gateway' && role !== 'anchor') throw new TypeError('role: gateway | anchor');
  if (typeof tls_spki !== 'string' || !HEX64.test(tls_spki)) throw new TypeError('tls_spki: sha256 hex');
  if (typeof nonce !== 'string' || !HEX64.test(nonce)) throw new TypeError('nonce: 32 bytes hex');
  if (writer_pub !== null && (role !== 'gateway' || typeof writer_pub !== 'string' || !HEX64.test(writer_pub))) throw new TypeError('writer_pub: gateway only, ed25519 hex');
  const fields = writer_pub ? { nonce, role, tls_spki, writer_pub } : { nonce, role, tls_spki };
  const json = JSON.stringify(fields, Object.keys(fields).sort());
  return crypto.createHash('sha512').update(CHANNEL_DOMAIN, 'utf8').update(json, 'utf8').digest('hex');
}

/** This side's evidence: a fresh quote over the binding (role, TLS SPKI, writer key, peer's nonce). */
export async function makeEvidence({ quoter, role, tls_spki, writer_pub = null, nonce }) {
  const rd = channelReportData({ role, tls_spki, writer_pub, nonce });
  const { quote, event_log } = await quoter.getQuote(Buffer.from(rd, 'hex'));
  const info = await quoter.info();
  const collateral = typeof quoter.collateral === 'function' ? await quoter.collateral(quote) : null;
  return { v: 1, role, tls_spki, ...(writer_pub ? { writer_pub } : {}), nonce, quote, event_log, app_compose: info?.app_compose ?? null, collateral: collateral ?? null };
}

/**
 * Check the peer's evidence: role, nonce, quote (injected verifier), report_data = binding, identity on the signed
 * release list for that role. → { tls_spki, writer_pub, identity, tcb }; throws ChannelError (fail closed).
 */
export async function checkEvidence(ev, { role, nonce, verifyEvidence, releaseCheck }) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev) || ev.v !== 1 || ev.role !== role) throw new ChannelError('bad_evidence');
  if (ev.nonce !== nonce) throw new ChannelError('bad_nonce');
  const writer_pub = ev.writer_pub ?? null;
  let rd;
  try {
    rd = channelReportData({ role, tls_spki: ev.tls_spki, writer_pub, nonce });
  } catch {
    throw new ChannelError('bad_evidence');
  }
  let rep;
  try {
    rep = await verifyEvidence(ev);
  } catch {
    throw new ChannelError('quote_refused');
  }
  if (!rep || typeof rep.report_data !== 'string' || !RD.test(rep.report_data) || !rep.identity) throw new ChannelError('quote_refused');
  if (rep.report_data !== rd) throw new ChannelError('report_data_mismatch');
  let listed = false;
  try {
    listed = await releaseCheck(role, rep.identity, rep.tcb);
  } catch {
    listed = false;
  }
  if (!listed) throw new ChannelError(`${role}_not_on_release_list`);
  return { tls_spki: ev.tls_spki, writer_pub, identity: rep.identity, tcb: rep.tcb };
}

/**
 * Production verifyEvidence from the shared packages (packages/idyl-verify quote-verifier.js dcapQuoteVerifier,
 * packages/idyl-protocol replayRtmr and identityFromEventLog), the same steps as the client's G0 3-4: quote →
 * report; the event log replays to RTMR3; app identity from the log; sha256(app_compose) = compose_hash.
 */
export function evidenceVerifierFrom({ quoteVerifier, replayRtmr, identityFromEventLog }) {
  if (![quoteVerifier, replayRtmr, identityFromEventLog].every((f) => typeof f === 'function')) throw new TypeError('evidenceVerifierFrom: quoteVerifier, replayRtmr, identityFromEventLog');
  return async (ev) => {
    if (typeof ev?.quote !== 'string' || !Array.isArray(ev.event_log) || typeof ev.app_compose !== 'string') throw new Error('evidence shape');
    const q = await quoteVerifier(ev.quote, { collateral: ev.collateral ?? null });
    if (replayRtmr(ev.event_log, 3) !== q.rtmr3) throw new Error('event log does not replay to RTMR3');
    const app = identityFromEventLog(ev.event_log);
    if (sha256hex(Buffer.from(ev.app_compose, 'utf8')) !== app.compose_hash) throw new Error('app_compose does not match compose_hash');
    return { report_data: q.report_data, tcb: q.tcb, identity: { mrtd: q.mrtd, rtmr0: q.rtmr0, rtmr1: q.rtmr1, rtmr2: q.rtmr2, ...app } };
  };
}

/**
 * Production releaseCheck from the signed release list (packages/idyl-protocol lists.js: entries with role
 * 'gateway' | 'anchor'; verifyList, matchRelease; tcb.js evalTcb for the list's tcb_policy, R-G6).
 * `list`: the signed doc at start (may be null: every check fails until one is accepted). offer(doc) accepts a
 * signed list with version ≥ the current one (R-G7); onAccept(doc) persists it. check(role, identity, tcb) is
 * false once the list expired. A re-push of the identical list is not verified again and not written (`unchanged`);
 * a same-version doc is accepted only with the same canonical body (other signatures), else
 * `same_version_other_body`; onAccept runs whenever the list in force changes. → { check, offer, version, valid }
 */
export function releaseListFrom({ list = null, releaseKeys, threshold = 1, now = Date.now, verifyList, matchRelease, evalTcb, onAccept = () => {} }) {
  if (![verifyList, matchRelease, evalTcb].every((f) => typeof f === 'function')) throw new TypeError('releaseListFrom: verifyList, matchRelease, evalTcb');
  let cur = null; // { doc, body, text }
  const offer = (doc) => {
    let text;
    try {
      text = JSON.stringify(doc);
    } catch {
      return { ok: false, reason: 'malformed' };
    }
    if (cur && text === cur.text) return { ok: true, version: cur.body.version, unchanged: true }; // a re-push: no verify, no write
    // same version: only the signatures may differ (e.g. one more co-signature); the body must be the one in force
    if (cur && doc?.body?.version === cur.body.version) {
      let same = false;
      try {
        same = canonical(doc.body) === canonical(cur.body);
      } catch {
        same = false;
      }
      if (!same) return { ok: false, reason: 'same_version_other_body' };
    }
    const vl = verifyList(doc, releaseKeys, { type: 'idyl.release-list', highestSeen: cur?.body.version ?? 0, threshold, now: now() });
    if (!vl.ok) return { ok: false, reason: vl.reason };
    cur = { doc, body: vl.body, text }; // a same-version doc (same body, other signatures) is kept and saved
    return { ok: true, version: vl.body.version };
  };
  if (list) offer(list); // an expired or bad list leaves cur null: every check fails closed
  return {
    check(role, identity, tcb) {
      if (!cur || now() >= cur.body.expires_at) return false;
      if (!evalTcb(cur.body.tcb_policy, tcb, now()).ok) return false;
      return !!matchRelease(cur.body, identity, role);
    },
    offer(doc) {
      const r = offer(doc);
      if (r.ok && !r.unchanged) onAccept(doc); // persisted whenever the list in force changed; an identical re-push writes nothing
      return r;
    },
    version: () => cur?.body.version ?? 0,
    /** A usable list is held (none, or expired → POST /attest/release-list is open to any client cert, rate-limited). */
    valid: () => !!cur && now() < cur.body.expires_at,
  };
}

function peerSpki(socket) {
  const c = socket.getPeerX509Certificate?.();
  return c ? spkiSha256(c) : null;
}

/**
 * Anchor side. Construct the Anchor core with `authorizeWriter: channel.authorizeWriter`, then
 * `channel.createServer(anchor).listen(port, host)`.
 *   key, cert: the anchor's TLS identity (cert.js loadOrCreateTlsIdentity, on the encrypted volume)
 *   quoter: the anchor CVM's quoter (dstack.js), verifyEvidence, releaseCheck: see the top of this file
 *   offerReleaseList(doc) → { ok, version | reason }: optional; serves POST /attest/release-list (signed docs only):
 *     from an attested gateway session while releaseListValid() (the anchor holds a usable list); from any client
 *     certificate while it does not (bootstrap, or the list expired), always under the per-client rate limit
 *   knownGateways: optional { load() → { spki: known_until }, save(obj) } (main.js: a file on the encrypted volume)
 */
export function attestedChannel({ key, cert, quoter, verifyEvidence, releaseCheck, offerReleaseList = null, releaseListValid = () => true, knownGateways = null, now = Date.now, sessionTtlMs = SESSION_TTL_MS, onAlert = () => {}, quoteRate = {} }) {
  if (!key || !cert) throw new TypeError('attestedChannel: key and cert');
  if (spkiSha256(cert) !== spkiSha256(key)) throw new TypeError('attestedChannel: cert is not over key');
  for (const [n, f] of Object.entries({ verifyEvidence, releaseCheck })) if (typeof f !== 'function') throw new TypeError(`attestedChannel: ${n} is required`);
  if (!quoter || typeof quoter.getQuote !== 'function' || typeof quoter.info !== 'function') throw new TypeError('attestedChannel: quoter');
  const ownSpki = spkiSha256(cert);
  const challenges = new Map(); // client SPKI → { nonce, expires_at }: one live challenge per client, one use
  const rate = { perClient: QUOTE_BURST_PER_CLIENT, perClientMs: QUOTE_REFILL_MS_PER_CLIENT, global: QUOTE_BURST_GLOBAL, globalMs: QUOTE_REFILL_MS_GLOBAL, ...quoteRate };
  const buckets = new Map(); // client SPKI → { tokens, at }
  const globalBucket = { tokens: rate.global, at: now() };
  const sessions = new Map(); // client TLS SPKI → { writer_pub, identity, tcb, expires_at }
  const known = new Map(); // client SPKI → known_until (ms): gateways that held a valid session
  try {
    for (const [k, until] of Object.entries(knownGateways?.load?.() ?? {})) if (HEX64.test(k) && Number.isSafeInteger(until)) known.set(k, until);
  } catch {
    onAlert({ type: 'known_gateways_unreadable' }); // only the quota reservation is lost: they spend shared tokens once
  }
  function remember(cspki, until) {
    const t = now();
    for (const [k, u] of known) if (u < t) known.delete(k);
    known.delete(cspki);
    if (known.size >= MAX_KNOWN_GATEWAYS) known.delete(known.keys().next().value);
    known.set(cspki, until);
    try {
      knownGateways?.save?.(Object.fromEntries(known));
    } catch {
      onAlert({ type: 'known_gateways_unwritable' });
    }
  }
  const isKnown = (cspki, t) => (known.get(cspki) ?? -1) >= t;
  const HUMAN = Symbol('human');
  let caller = null; // set only while a core call runs (synchronously)

  const authorizeWriter = (pub) => {
    if (caller === HUMAN) return typeof pub === 'string' && HEX64.test(pub); // the named humans' signatures decide
    return !!caller && typeof pub === 'string' && caller.writer_pub === pub; // the writer key the caller's quote binds
  };

  const take = (b, burst, refillMs, t) => {
    b.tokens = Math.min(burst, b.tokens + Math.max(0, t - b.at) / refillMs);
    b.at = t;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  };
  function quoteAllowed(cspki) {
    const t = now();
    let b = buckets.get(cspki);
    if (!b) {
      if (buckets.size >= MAX_CHALLENGES) buckets.delete(buckets.keys().next().value); // a dropped bucket only refills
      b = { tokens: rate.perClient, at: t };
      buckets.set(cspki, b);
    }
    if (b.tokens + Math.max(0, t - b.at) / rate.perClientMs < 1) return false; // the client's own limit first: it spends no global token
    if (!isKnown(cspki, t) && !take(globalBucket, rate.global, rate.globalMs, t)) return false; // known gateways: own bucket only
    return take(b, rate.perClient, rate.perClientMs, t);
  }
  function issueChallenge(cspki) {
    const t = now();
    for (const [k, c] of challenges) if (c.expires_at < t) challenges.delete(k);
    challenges.delete(cspki);
    if (challenges.size >= MAX_CHALLENGES) challenges.delete(challenges.keys().next().value); // unreachable under the quote rate
    const nonce = crypto.randomBytes(32).toString('hex');
    challenges.set(cspki, { nonce, expires_at: t + CHALLENGE_TTL_MS });
    return nonce;
  }
  function takeChallenge(cspki, nonce) {
    const c = challenges.get(cspki);
    if (!c || typeof nonce !== 'string' || c.nonce !== nonce) return false;
    challenges.delete(cspki); // one use
    return now() <= c.expires_at;
  }

  async function run(cspki, route, fn, body) {
    if (HUMAN_ROUTES.includes(route)) {
      caller = HUMAN;
      try {
        return fn();
      } finally {
        caller = null;
      }
    }
    if (!GATEWAY_ROUTES.includes(route)) throw new ChannelError('not_found');
    const s = cspki ? sessions.get(cspki) : null;
    if (!s || now() > s.expires_at) {
      if (s) sessions.delete(cspki);
      throw new ChannelError('not_attested');
    }
    let listed = false;
    try {
      listed = await releaseCheck('gateway', s.identity, s.tcb); // a release taken off the list stops at once
    } catch {
      listed = false;
    }
    if (!listed) {
      sessions.delete(cspki);
      onAlert({ type: 'gateway_session_revoked', reason: 'not_on_release_list' });
      throw new ChannelError('not_attested');
    }
    // the writer the request names must be the one this session's quote binds; otherwise it is the channel's business
    // (a stale session after a re-hello), not a refusal of the anchor: 403, the client says hello again and never fences
    const wp = body?.writer_pub;
    if ((route === 'POST /takeover' || route === 'POST /checkpoint') && typeof wp === 'string' && HEX64.test(wp) && wp !== s.writer_pub) throw new ChannelError('writer_not_bound');
    caller = s;
    try {
      return fn();
    } finally {
      caller = null;
    }
  }

  function createServer(anchor) {
    if (anchor?.authorizeWriter !== authorizeWriter) throw new TypeError('attestedChannel: the anchor must be built with this channel\'s authorizeWriter (R-G3.6 writer binding)');
    return https.createServer({ key, cert, requestCert: true, rejectUnauthorized: false, ecdhCurve: HYBRID_TLS_GROUPS, minVersion: TLS_MIN_VERSION }, async (req, res) => {
      const cspki = peerSpki(req.socket);
      let url;
      try {
        url = new URL(req.url, 'https://anchor');
      } catch {
        return send(res, 400, { error: 'bad_request' });
      }
      const route = `${req.method} ${url.pathname}`;
      try {
        if (route === 'GET /attest/evidence') {
          if (!cspki) throw new ChannelError('no_client_cert'); // every quote is asked for by a key-holding client
          const nonce = url.searchParams.get('nonce');
          if (typeof nonce !== 'string' || !HEX64.test(nonce)) return send(res, 400, { error: 'bad_request' });
          if (!quoteAllowed(cspki)) {
            onAlert({ type: 'quote_rate_limited' });
            return send(res, 429, { error: 'rate_limited' });
          }
          const evidence = await makeEvidence({ quoter, role: 'anchor', tls_spki: ownSpki, nonce });
          return send(res, 200, { evidence, challenge: issueChallenge(cspki) });
        }
        if (route === 'POST /attest/hello') {
          if (!cspki) throw new ChannelError('no_client_cert');
          const ev = await readJson(req, MAX_EVIDENCE);
          if (ev.tls_spki !== cspki) throw new ChannelError('spki_mismatch'); // the quote must bind this connection's key
          if (!takeChallenge(cspki, ev.nonce)) throw new ChannelError('bad_challenge'); // only this client's own challenge
          let s;
          try {
            s = await checkEvidence(ev, { role: 'gateway', nonce: ev.nonce, verifyEvidence, releaseCheck });
          } catch (e) {
            onAlert({ type: 'gateway_attestation_refused', reason: e.code ?? 'error' });
            throw e;
          }
          const t = now();
          for (const [k, v] of sessions) if (v.expires_at < t) sessions.delete(k);
          if (!sessions.has(cspki) && sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
          sessions.delete(cspki);
          sessions.set(cspki, { writer_pub: s.writer_pub, identity: s.identity, tcb: s.tcb, expires_at: t + sessionTtlMs });
          remember(cspki, t + sessionTtlMs + KNOWN_GATEWAY_GRACE_MS);
          onAlert({ type: 'gateway_attested', compose_hash: s.identity.compose_hash, app_id: s.identity.app_id, writer_pub: s.writer_pub });
          return send(res, 200, { ok: true, writer_pub: s.writer_pub, expires_at: t + sessionTtlMs, ttl_ms: sessionTtlMs });
        }
        if (route === 'POST /attest/release-list') {
          if (!offerReleaseList) return send(res, 404, { error: 'not_found' });
          if (!cspki) throw new ChannelError('no_client_cert');
          let open = false;
          try {
            open = !releaseListValid(); // bootstrap or an expired list: nobody could attest, so any client may push
          } catch {
            open = false;
          }
          if (!open) {
            const s = sessions.get(cspki);
            if (!s || now() > s.expires_at) throw new ChannelError('not_attested');
          }
          if (!quoteAllowed(cspki)) return send(res, 429, { error: 'rate_limited' }); // each push costs a hybrid verify
          const r = offerReleaseList(await readJson(req, MAX_LIST)); // the release keys' signatures decide (R-G7)
          return r.ok ? send(res, 200, { version: r.version, ...(r.unchanged ? { unchanged: true } : {}) }) : send(res, 409, { error: `release_list_${r.reason}` });
        }
      } catch (e) {
        if (e instanceof ChannelError) return send(res, 403, { error: e.code });
        if (e instanceof AnchorError) return send(res, 400, { error: e.code });
        return send(res, 500, { error: 'internal' });
      }
      return serveAnchorRoute(anchor, req, res, { run: (r, fn, body) => run(cspki, r, fn, body) });
    });
  }

  return { authorizeWriter, createServer, tlsSpki: ownSpki, sessions: () => sessions.size, knownGateways: () => known.size };
}

/**
 * One HTTPS request over TLS 1.3 with the hybrid group only, the peer's SPKI checked against `spki` before anything
 * is sent, an optional client certificate (key, cert). `spki` is required for every request except the evidence
 * fetch (GET /attest/evidence?…), which is how a peer is first verified: no other request ever goes out unpinned.
 * → { status, json, served } (served = the peer's SPKI). Used by attestedAnchor and by bin/recover.js.
 */
export function pinnedRequest(url, { method = 'GET', path, body = null, spki = null, key, cert, servername, timeoutMs = 10_000 }) {
  const u = new URL(url);
  const target = path ?? u.pathname;
  if (!(typeof spki === 'string' && HEX64.test(spki)) && !(method === 'GET' && target.startsWith('/attest/evidence?'))) return Promise.reject(new ChannelError('not_pinned'));
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port || 443);
  const connect = () =>
    new Promise((resolve, reject) => {
      const s = tls.connect({ host, port, servername: servername ?? (net.isIP(host) ? undefined : host), ...(key ? { key, cert } : {}), ecdhCurve: HYBRID_TLS_GROUPS, minVersion: TLS_MIN_VERSION, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
      s.setTimeout(timeoutMs, () => s.destroy(new Error('timeout')));
      s.once('error', reject);
      s.once('secureConnect', () => {
        const served = peerSpki(s);
        if (spki && served !== spki) {
          s.destroy();
          return reject(new ChannelError('anchor_spki_mismatch'));
        }
        s.removeListener('error', reject);
        s.setTimeout(0); // the request's own timeout runs from here
        s.on('error', () => {}); // surfaced through the request
        resolve({ socket: s, served });
      });
    });
  return connect().then(
    ({ socket, served }) =>
      new Promise((resolve, reject) => {
        const data = body === undefined || body === null ? null : Buffer.from(JSON.stringify(body));
        const req = http.request({ createConnection: () => socket, method, path: path ?? u.pathname, headers: { host: u.host, connection: 'close', ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, (res) => {
          const chunks = [];
          let size = 0;
          res.on('data', (c) => {
            size += c.length;
            if (size > MAX_RESPONSE) req.destroy(new Error('response too large'));
            else chunks.push(c);
          });
          res.on('end', () => {
            socket.destroy();
            let json = null;
            try {
              json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              /* not JSON */
            }
            resolve({ status: res.statusCode, json, served });
          });
          res.on('error', reject);
        });
        req.on('error', (e) => {
          socket.destroy();
          reject(e);
        });
        req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
        if (data) req.write(data);
        req.end();
      }),
  );
}

/**
 * Gateway side (for B): the same interface as the ledger's httpAnchor (head, checkpoint, takeover), over the
 * attested channel. Throws AnchorRefused only for a refusal of the verified anchor core (409/400); every channel
 * failure (anchor not attested or not listed, SPKI mismatch, our hello refused, network) is AnchorUnreachable, so
 * the ledger stops serving and retries (R-G3.4, R-G3.5) and never fences on an unverified answer.
 *   url: https://host:port of the anchor
 *   key, cert: the gateway's TLS identity (its client certificate; the SPKI its quote binds)
 *   quoter, verifyEvidence, releaseCheck: see the top of this file
 * The writer key bound in the hello is the one the request names: takeover.writer_pub, checkpoint.writer_pub
 * (the ledger sends it); a new writer key → a new hello. head() needs a session but no writer.
 */
export function attestedAnchor(url, { key, cert, quoter, verifyEvidence, releaseCheck, timeoutMs = 10_000, servername, renewAt = 0.75 } = {}) {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new TypeError('attestedAnchor: https URL');
  if (!key || !cert || spkiSha256(cert) !== spkiSha256(key)) throw new TypeError('attestedAnchor: cert must be over key');
  for (const [n, f] of Object.entries({ verifyEvidence, releaseCheck })) if (typeof f !== 'function') throw new TypeError(`attestedAnchor: ${n} is required`);
  if (!quoter || typeof quoter.getQuote !== 'function' || typeof quoter.info !== 'function') throw new TypeError('attestedAnchor: quoter');
  const ownSpki = spkiSha256(cert);
  let pin = null; // the anchor's attested SPKI
  let anchorId = null; // { identity, tcb } of the verified anchor: re-checked against the list before every request
  let session = false; // the anchor holds a session for us
  let bound = null; // the writer key our current session binds
  let lock = Promise.resolve();
  let renewTimer = null;
  let closed = false;

  async function exchange(method, path, body, pinned) {
    try {
      return await pinnedRequest(u, { method, path, body, spki: pinned, key, cert, servername, timeoutMs });
    } catch (e) {
      if (e instanceof ChannelError && e.code === 'anchor_spki_mismatch') drop(); // a redeployed anchor must attest again
      throw e;
    }
  }

  function drop() {
    pin = null;
    anchorId = null;
    session = false;
  }
  /** The pin for one step, read once: a concurrent drop() makes the step fail, never go out unpinned. */
  function pinned() {
    const p = pin;
    if (!p) throw new ChannelError('not_pinned');
    return p;
  }

  /**
   * Renew the session before its TTL, in the background, so a re-hello (and its quote) is never on a request's path.
   * A failed renewal is retried sooner; the session in force stays usable until it expires.
   */
  function scheduleRenewal(ttlMs, failed = false) {
    if (renewTimer) clearTimeout(renewTimer);
    renewTimer = null;
    if (closed || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) return;
    const delay = failed ? Math.max(50, Math.min(30_000, Math.floor(ttlMs / 8))) : Math.max(50, Math.floor(ttlMs * renewAt));
    renewTimer = setTimeout(() => {
      renewTimer = null;
      if (closed || !session) return; // refused and dropped: the next call says hello anyway
      // `bound` read inside the lock: a hello queued for a new writer is never undone by an old renewal
      serial(() => (closed || !session ? null : hello(bound))).catch(() => scheduleRenewal(ttlMs, true));
    }, delay);
    renewTimer.unref?.();
  }

  /** "the anchor is a release-list entry too": checked before every request, not only at hello. */
  async function anchorStillListed() {
    let ok = false;
    try {
      ok = !!anchorId && (await releaseCheck('anchor', anchorId.identity, anchorId.tcb));
    } catch {
      ok = false;
    }
    if (!ok) {
      drop();
      throw new ChannelError('anchor_not_on_release_list');
    }
  }

  /**
   * Fetch and verify the anchor's evidence, then pin it. Every caller (hello, the release-list fallback) gets the
   * same rule: a non-transient failure (the anchor does not verify, or answers other than 200/429/5xx) drops pin,
   * identity and session; a transient one (network, 429, 5xx) keeps what is in force.
   */
  async function verifyAnchor() {
    try {
      const nonce = crypto.randomBytes(32).toString('hex');
      const r = await exchange('GET', `/attest/evidence?nonce=${nonce}`, null, null);
      if (r.status !== 200 || !r.json?.evidence) throw isTransientStatus(r.status) ? transient('anchor_evidence') : new ChannelError('anchor_evidence'); // 429, 5xx: try again later
      const ev = r.json.evidence;
      if (ev.tls_spki !== r.served) throw new ChannelError('anchor_spki_mismatch'); // the served key must be the bound one
      const a = await checkEvidence(ev, { role: 'anchor', nonce, verifyEvidence, releaseCheck }); // "the anchor is a release-list entry too"
      if (typeof r.json.challenge !== 'string' || !HEX64.test(r.json.challenge)) throw new ChannelError('anchor_evidence');
      pin = ev.tls_spki;
      anchorId = { identity: a.identity, tcb: a.tcb };
      return { challenge: r.json.challenge, spki: ev.tls_spki };
    } catch (e) {
      if (e instanceof ChannelError && !e.transient) drop(); // the anchor did not verify: pin and identity go too
      throw e;
    }
  }

  /**
   * Verify the anchor and say hello. The session in force is kept on a transient failure (network, timeout, the
   * anchor's 429/5xx): it stays usable until it expires and a renewal retries. It is dropped only when the channel
   * refuses (the anchor is not verified, or the anchor refuses our hello with 403).
   */
  async function hello(writer_pub) {
    try {
      const { challenge, spki } = await verifyAnchor(); // fresh: every hello re-verifies the anchor (drops it if it does not verify)
      const ev = await makeEvidence({ quoter, role: 'gateway', tls_spki: ownSpki, writer_pub, nonce: challenge });
      const r = await exchange('POST', '/attest/hello', ev, spki); // the SPKI just verified, whatever happened meanwhile
      if (r.status === 403) throw new ChannelError(typeof r.json?.error === 'string' ? r.json.error : 'hello_refused');
      if (r.status !== 200) throw isTransientStatus(r.status) ? transient(`hello_http_${r.status}`) : new ChannelError(`hello_http_${r.status}`);
      if (pin !== spki) throw new ChannelError('not_pinned'); // dropped while we were saying hello
      session = true;
      bound = writer_pub;
      scheduleRenewal(r.json?.ttl_ms);
    } catch (e) {
      if (e instanceof ChannelError && !e.transient) session = false; // a refusal: the next call starts afresh
      throw e;
    }
  }

  const serial = (fn) => {
    const p = lock.then(fn, fn);
    lock = p.catch(() => {});
    return p;
  };

  async function call(method, path, body, writer) {
    try {
      const want = writer === undefined ? bound : writer;
      if (!session || !pin || want !== bound) await serial(() => (session && pin && want === bound ? null : hello(want)));
      await anchorStillListed();
      let r = await exchange(method, path, body, pinned());
      if (r.status === 403) {
        // session expired or dropped (anchor restart, list change): one fresh hello, then once more
        await serial(() => hello(want));
        await anchorStillListed();
        r = await exchange(method, path, body, pinned());
      }
      if (r.status === 200 && r.json) return r.json;
      if ((r.status === 409 || r.status === 400) && typeof r.json?.error === 'string') throw new AnchorRefused(r.json.error);
      throw new AnchorUnreachable(new Error(`HTTP ${r.status}${typeof r.json?.error === 'string' ? ` ${r.json.error}` : ''}`));
    } catch (e) {
      if (e instanceof AnchorRefused || e instanceof AnchorUnreachable) throw e;
      throw new AnchorUnreachable(e);
    }
  }

  return {
    head: () => call('GET', '/head', null, undefined),
    checkpoint: (b) => call('POST', '/checkpoint', b, typeof b?.writer_pub === 'string' ? b.writer_pub : undefined),
    takeover: (b) => call('POST', '/takeover', b, typeof b?.writer_pub === 'string' ? b.writer_pub : null),
    /** Boot check (optional): verify the anchor and say hello now, binding `writer_pub` (or none). */
    connect: (writer_pub = null) =>
      serial(() => hello(writer_pub)).catch((e) => {
        throw e instanceof AnchorUnreachable ? e : new AnchorUnreachable(e);
      }),
    /**
     * Hand the anchor a newer signed release list (R-G7: the release keys' signatures decide; version ≥ the anchor's).
     * The gateway calls it whenever it accepts a new list, so the anchor can attest the next release. → { version }
     */
    offerReleaseList: (doc) =>
      (async () => {
        // over our session when we can have one; without (the anchor has no usable list, so nobody can attest) the
        // anchor takes the push from any client certificate
        if (!session || !pin) await serial(() => (session && pin ? null : hello(bound))).catch(() => serial(() => verifyAnchor())); // the fallback always verifies afresh
        await anchorStillListed();
        const r = await exchange('POST', '/attest/release-list', doc, pinned());
        if (r.status === 200 && r.json) return r.json;
        if (r.status === 409 && typeof r.json?.error === 'string') throw new AnchorRefused(r.json.error);
        throw new AnchorUnreachable(new Error(`HTTP ${r.status}`));
      })().catch((e) => {
        throw e instanceof AnchorRefused || e instanceof AnchorUnreachable ? e : new AnchorUnreachable(e);
      }),
    /** The anchor's attested SPKI once verified (logs, health). */
    pinnedSpki: () => pin,
    /** Stop the background session renewal (shutdown). */
    close: () => {
      closed = true;
      if (renewTimer) clearTimeout(renewTimer);
      renewTimer = null;
    },
    /** Tests only: send on the current session without re-binding the writer. */
    _raw: (method, path, body) => exchange(method, path, body, pin),
  };
}
