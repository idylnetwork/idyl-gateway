// State anchor core (R-G3, R-G9, I6, I13). Holds { epoch, n, hash, writer_pub } and nothing else: no content,
// no balances. Only the writer of the current epoch may checkpoint; a takeover raises the epoch and every
// checkpoint of an older epoch is refused from then on.
//
// Pilot (policy 2026-12-15): the anchor runs on the gateway's host; no offsite copy, no standby. Every writer
// request is signed by the writer key; `authorizeWriter(writer_pub)` is the mutually attested channel's check in
// production (R-G3.6, src/attested.js: the writer key the caller's quote binds) and an allowlist in plain mode.
import crypto from 'node:crypto';
import { checkpointMessage, takeoverMessage, recoveryMessage, rollbackMessage, verify, isVersion, HEX64 } from './wire.js';

export const RECOVERY_CHALLENGE_TTL_MS = 60 * 60 * 1000;
export const REASON = /^[\x20-\x7e]{1,200}$/;
/** Rollbacks kept in the anchor's state (append-only, oldest dropped past this). */
export const ROLLBACK_HISTORY = 20;

export class AnchorError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
}

const EMPTY = Object.freeze({ epoch: 0, n: 0, hash: null, writer_pub: null });

export class Anchor {
  /** @param {{ store: {read(): object|null, write(r: object): void}, authorizeWriter: (pub: string) => boolean, now?: () => number, onAlert?: (e: object) => void }} opts */
  /**
   * recoveryKeys: public keys (hex) of the named humans who may approve an "anchor lost" recovery (R-G3.8);
   * recoveryThreshold: how many distinct ones must sign. Logic: two people before real money; the pilot
   * (section 13: "an IDYL owner authorises") may run with 1, which is flagged by an alert at start and on every
   * recovery.
   */
  constructor({ store, authorizeWriter, now = Date.now, onAlert = () => {}, recoveryKeys = [], recoveryThreshold = 2 }) {
    if (typeof authorizeWriter !== 'function') throw new TypeError('authorizeWriter is required');
    // entries: { name, pub } (R-G3.8 "named humans") or a bare hex key (named by its key)
    const named = Array.isArray(recoveryKeys) ? recoveryKeys.map((k) => (typeof k === 'string' ? { name: k.slice(0, 8), pub: k } : k)) : null;
    if (!named || !named.every((k) => k && typeof k.pub === 'string' && HEX64.test(k.pub) && typeof k.name === 'string' && /^[\x20-\x7e]{1,64}$/.test(k.name))) throw new TypeError('recoveryKeys: [{ name, pub (hex ed25519) }]');
    if (!Number.isSafeInteger(recoveryThreshold) || recoveryThreshold < 1) throw new TypeError('recoveryThreshold ≥ 1');
    if (named.length && recoveryThreshold > new Set(named.map((k) => k.pub)).size) throw new TypeError('recoveryThreshold above the number of named keys: recovery could never succeed');
    this.store = store;
    this.authorizeWriter = authorizeWriter;
    this.now = now;
    this.onAlert = onAlert;
    this.recoveryKeys = new Map(named.map((k) => [k.pub, k.name]));
    this.recoveryThreshold = recoveryThreshold;
    this.challenge = null;
    this.rbChallenge = null; // Policy (12) rollback challenge, separate from the "anchor lost" one
    this.state = { ...EMPTY, ...(store.read() ?? {}) };
    if (!named.length) this.onAlert({ type: 'recovery_not_configured' }); // R-G3.8 impossible until keys are set
    else if (recoveryThreshold < 2) this.onAlert({ type: 'single_person_recovery', threshold: recoveryThreshold }); // pilot only
  }

  #lost() {
    const h = this.state;
    return h.epoch === 0 && h.n === 0 && h.hash === null && h.writer_pub === null;
  }

  /** R-G3.8: a one-time challenge, only while the anchor holds no state (lost). Never automatic: humans sign it. */
  recoveryChallenge() {
    if (!this.#lost()) throw new AnchorError('not_lost');
    // a live challenge is returned again: asking twice must not void approvals already collected
    if (this.challenge && this.now() <= this.challenge.expires_at) return { ...this.challenge };
    this.challenge = { nonce: crypto.randomBytes(32).toString('hex'), expires_at: this.now() + RECOVERY_CHALLENGE_TTL_MS };
    return { ...this.challenge };
  }

  /**
   * R-G3.8: re-seat the gateway's committed head on a lost anchor, approved by `recoveryThreshold` distinct named
   * humans. The epoch becomes request.epoch + 1, so any other copy of the old writer state is fenced (I13).
   */
  recover({ request, signatures } = {}) {
    const r = request ?? {};
    if (!isVersion(r.epoch) || !isVersion(r.n) || r.n < 1 || typeof r.hash !== 'string' || !HEX64.test(r.hash) || typeof r.writer_pub !== 'string' || !HEX64.test(r.writer_pub) || typeof r.nonce !== 'string' || typeof r.reason !== 'string' || !REASON.test(r.reason) || !Array.isArray(signatures)) {
      throw new AnchorError('bad_request');
    }
    if (!this.#lost()) throw new AnchorError('not_lost');
    const c = this.challenge;
    if (!c || c.nonce !== r.nonce || this.now() > c.expires_at) throw new AnchorError('bad_challenge');
    const msg = recoveryMessage(r);
    const signers = new Set();
    for (const s of signatures) {
      if (s && this.recoveryKeys.has(s.pub) && verify(s.pub, msg, s.sig)) signers.add(s.pub);
    }
    if (signers.size < this.recoveryThreshold) {
      this.onAlert({ type: 'recovery_refused', signers: signers.size, threshold: this.recoveryThreshold });
      throw new AnchorError('not_enough_signers');
    }
    if (!this.authorizeWriter(r.writer_pub)) throw new AnchorError('not_authorized');
    const next = { epoch: r.epoch + 1, n: r.n, hash: r.hash, writer_pub: r.writer_pub, updated_at: this.now(), recovered: { at: this.now(), signers: [...signers].sort().map((pub) => ({ name: this.recoveryKeys.get(pub), pub })), reason: r.reason } };
    this.store.write(next); // durable before the answer
    this.state = next;
    this.challenge = null; // one use
    this.onAlert({ type: 'anchor_recovered', epoch: next.epoch, n: next.n, signers: signers.size, names: [...signers].map((p) => this.recoveryKeys.get(p)).sort(), ...(this.recoveryThreshold < 2 ? { single_person: true } : {}) });
    return this.head();
  }

  /** Policy (12) pilot rollback: a one-time challenge, only while the anchor holds a head. Never automatic. */
  rollbackChallenge() {
    if (this.#lost()) throw new AnchorError('lost'); // R-G3.8 recovery, not a rollback
    if (this.rbChallenge && this.now() <= this.rbChallenge.expires_at) return { ...this.rbChallenge }; // keep approvals
    this.rbChallenge = { nonce: crypto.randomBytes(32).toString('hex'), expires_at: this.now() + RECOVERY_CHALLENGE_TTL_MS };
    return { ...this.rbChallenge };
  }

  /**
   * Policy 2026-12-15 (12): "Pilot: a rollback to an older ledger snapshot is allowed only when the named people
   * of R-G3.8 sign it". Same rules as recover(): `recoveryThreshold` distinct named keys sign the request, a one-use
   * challenge with a TTL, names and reason recorded, single-person alerting. Refused unless request.from is exactly
   * the current head (the approval is for cutting this history, nothing newer). The head becomes
   * { epoch + 1, to_n, to_hash, writer_pub }: the current writer is fenced (I13); the restored VM (writer_pub)
   * checkpoints on from to_n.
   */
  rollback({ request, signatures } = {}) {
    const r = request ?? {};
    const f = r.from ?? {};
    if (!isVersion(f.epoch) || !isVersion(f.n) || typeof f.hash !== 'string' || !HEX64.test(f.hash) || !isVersion(r.to_n) || r.to_n < 1 || typeof r.to_hash !== 'string' || !HEX64.test(r.to_hash) || typeof r.writer_pub !== 'string' || !HEX64.test(r.writer_pub) || typeof r.nonce !== 'string' || typeof r.reason !== 'string' || !REASON.test(r.reason) || !Array.isArray(signatures)) {
      throw new AnchorError('bad_request');
    }
    if (this.#lost()) throw new AnchorError('lost');
    const h = this.state;
    const c = this.rbChallenge;
    if (!c || c.nonce !== r.nonce || this.now() > c.expires_at) throw new AnchorError('bad_challenge');
    if (f.epoch !== h.epoch || f.n !== h.n || f.hash !== h.hash) throw new AnchorError('stale_head'); // the head moved
    if (r.to_n >= h.n) throw new AnchorError('not_older');
    if (r.writer_pub === h.writer_pub) throw new AnchorError('same_writer'); // the old writer must be fenced
    const msg = rollbackMessage(r);
    const signers = new Set();
    for (const s of signatures) {
      if (s && this.recoveryKeys.has(s.pub) && verify(s.pub, msg, s.sig)) signers.add(s.pub);
    }
    if (signers.size < this.recoveryThreshold) {
      this.onAlert({ type: 'rollback_refused', signers: signers.size, threshold: this.recoveryThreshold });
      throw new AnchorError('not_enough_signers');
    }
    if (!this.authorizeWriter(r.writer_pub)) throw new AnchorError('not_authorized');
    const names = [...signers].sort().map((pub) => ({ name: this.recoveryKeys.get(pub), pub }));
    const entry = { at: this.now(), from: { epoch: h.epoch, n: h.n, hash: h.hash }, to_n: r.to_n, to_hash: r.to_hash, writer_pub: r.writer_pub, signers: names, reason: r.reason };
    const { rolled_back: _old, ...rest } = h; // (an early build kept only the last one; carried into the history)
    const rollbacks = [...(h.rollbacks ?? (_old ? [_old] : [])), entry].slice(-ROLLBACK_HISTORY);
    const next = { ...rest, epoch: h.epoch + 1, n: r.to_n, hash: r.to_hash, writer_pub: r.writer_pub, updated_at: this.now(), rollbacks };
    this.store.write(next); // durable before the answer
    this.state = next;
    this.rbChallenge = null; // one use
    this.onAlert({ type: 'anchor_rolled_back', epoch: next.epoch, from_n: h.n, n: next.n, signers: signers.size, names: names.map((x) => x.name).sort(), ...(this.recoveryThreshold < 2 ? { single_person: true } : {}) });
    return this.head();
  }

  head() {
    const { epoch, n, hash, writer_pub } = this.state;
    return { epoch, n, hash, writer_pub };
  }

  /** R-G3.1 / R-G9: a writer takes the epoch. Pilot: only over state equal to the head (no replication). */
  takeover({ writer_pub, from_epoch, n, hash, sig } = {}) {
    if (typeof writer_pub !== 'string' || !HEX64.test(writer_pub)) throw new AnchorError('bad_request');
    // wire types before the signed message is built (as checkpoint() does): an object field is a coded refusal, not a 500
    if (!isVersion(from_epoch) || !isVersion(n) || !(hash == null || (typeof hash === 'string' && HEX64.test(hash)))) throw new AnchorError('bad_request');
    if (!this.authorizeWriter(writer_pub)) throw new AnchorError('not_authorized');
    if (!verify(writer_pub, takeoverMessage({ writer_pub, from_epoch, n, hash }), sig)) throw new AnchorError('bad_signature');
    const h = this.state;
    if (from_epoch !== h.epoch) throw new AnchorError('stale_epoch');
    if (n !== h.n || (hash ?? null) !== h.hash) throw new AnchorError('state_mismatch');
    const next = { ...h, epoch: h.epoch + 1, writer_pub, updated_at: this.now() };
    this.store.write(next); // durable before the answer
    this.state = next;
    this.onAlert({ type: 'anchor_takeover', epoch: next.epoch });
    return this.head();
  }

  /** R-G3.2: record version n = head.n + 1 of the current epoch's writer. Idempotent for the head itself. */
  checkpoint({ epoch, n, hash, sig } = {}) {
    if (!isVersion(epoch) || !isVersion(n) || typeof hash !== 'string' || !HEX64.test(hash)) throw new AnchorError('bad_request');
    const h = this.state;
    if (epoch !== h.epoch || !h.writer_pub) {
      this.onAlert({ type: 'checkpoint_refused', reason: 'stale_epoch', epoch, current: h.epoch });
      throw new AnchorError('stale_epoch'); // I13: an old writer's checkpoint is refused
    }
    if (!this.authorizeWriter(h.writer_pub)) throw new AnchorError('not_authorized'); // a revoked writer key stops at once
    if (!verify(h.writer_pub, checkpointMessage({ epoch, n, hash }), sig)) {
      this.onAlert({ type: 'checkpoint_refused', reason: 'bad_signature' });
      throw new AnchorError('bad_signature');
    }
    if (n === h.n && hash === h.hash) return this.head(); // the answer was lost; same version re-sent
    if (n !== h.n + 1) {
      this.onAlert({ type: 'checkpoint_refused', reason: 'version_mismatch', n, head: h.n });
      throw new AnchorError('version_mismatch');
    }
    const next = { ...h, n, hash, updated_at: this.now() };
    this.store.write(next); // durable before the answer (R-G3.2)
    this.state = next;
    return this.head();
  }
}
