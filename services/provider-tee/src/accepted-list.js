import crypto from 'node:crypto';
// R-P3 AcceptedList: accepted provider measurements and the TCB policy (R-G6), in one list signed by the release key
// (R-G7), with a monotonic version and an expiry, loaded by the gateway at runtime (no gateway release needed) and
// verified inside the enclave. A lower version or an expired list is refused; its version goes into every evidence
// bundle (R-K2). Format and signature check are idyl-protocol's (lists.js verifyList); this module consumes them.
//
// createAcceptedList({ releaseKeys, threshold, now, onChange, onAlert })
//   .load(doc) → { ok: true, version } | { ok: false, reason }     a lower version or bad/expired list never replaces
//                                                                 the one in force; the highest version seen never drops
//   .current() → { body, doc } | null    null when none loaded or the one in force has EXPIRED (fail closed: G4 fails)
//   .accepts(provider, kind, value) → bool   the value is listed
//   .admits(provider, kind, value, release) → bool   a release rule, or NEAR's build rule, in the list in force admits it (R-P3)
//   .version() → number | null;  .tcbPolicy() → policy | null;  .signed() → the signed doc served at /v1/accepted-list
import { verifyList } from '../../../packages/idyl-protocol/src/lists.js';
import { releaseAdmits } from '../../../packages/idyl-provider-verify/src/release-rule.js';
import { stableAdmits } from '../../../packages/idyl-provider-verify/src/phala-release.js';
import { buildAdmits } from '../../../packages/idyl-provider-verify/src/build-rule.js';

export function createAcceptedList({ releaseKeys = [], threshold = 1, now = Date.now, onChange = () => {}, onAlert = () => {}, highestSeen: restored = 0, highestHash = null, persistHighest = null, buildRule = () => true } = {}) {
  let inForce = null; // { doc, body, index: Map(provider → Map(kind → Set(values))) }
  // R-P3: the highest version ever accepted survives a restart (persistHighest writes it to the gateway's encrypted
  // disk before a higher list goes in force), so a restart can never bring back an older list.
  let highestSeen = Number.isSafeInteger(restored) && restored > 0 ? restored : 0;
  let floorHash = typeof highestHash === 'string' && /^[0-9a-f]{64}$/.test(highestHash) ? highestHash : null;

  function index(body) {
    const m = new Map();
    for (const e of body.entries) {
      if (typeof e.measurement !== 'string') continue; // project pins and release rules are not measurements
      if (!m.has(e.provider)) m.set(e.provider, new Map());
      const kinds = m.get(e.provider);
      if (!kinds.has(e.kind)) kinds.set(e.kind, new Set());
      kinds.get(e.kind).add(e.measurement);
    }
    return m;
  }

  function load(doc) {
    const keys = Array.isArray(releaseKeys) ? releaseKeys : [releaseKeys];
    if (keys.length === 0) return { ok: false, reason: 'no_release_key' };
    const r = verifyList(doc, keys, { type: 'idyl.accepted-list', highestSeen, threshold, now: now() });
    if (!r.ok) {
      onAlert('accepted_list_refused', { reason: r.reason });
      return { ok: false, reason: r.reason };
    }
    const prev = inForce?.body.version ?? null;
    if (prev === r.body.version && inForce && JSON.stringify(inForce.body) === JSON.stringify(r.body)) return { ok: true, version: prev, unchanged: true };
    const hash = crypto.createHash('sha256').update(JSON.stringify(r.body)).digest('hex');
    // After a restart nothing is in force yet: the persisted hash of the floor list catches a different list under it.
    if (!inForce && r.body.version === highestSeen && floorHash && floorHash !== hash) {
      onAlert('accepted_list_conflict', { version: r.body.version });
      return { ok: false, reason: 'version_conflict' };
    }
    if (prev === r.body.version && inForce) {
      // Same version, different content: a signer error. Keep the one in force (never two lists under one version).
      onAlert('accepted_list_conflict', { version: prev });
      return { ok: false, reason: 'version_conflict' };
    }
    // floor version without a durable hash (state from before the hash existed): persist it now, same rules
    if (persistHighest && (r.body.version > highestSeen || (r.body.version === highestSeen && !floorHash))) {
      try {
        persistHighest(r.body.version, hash);
      } catch {
        onAlert('provider_state_write_failed', { what: 'accepted_list_highest' });
        return { ok: false, reason: 'state_write' }; // not in force unless the floor is durable
      }
    }
    inForce = { doc, body: r.body, index: index(r.body) };
    if (r.body.version >= highestSeen) floorHash = hash;
    highestSeen = Math.max(highestSeen, r.body.version);
    onChange({ version: r.body.version, previous: prev });
    return { ok: true, version: r.body.version };
  }

  function current() {
    if (!inForce) return null;
    if (inForce.body.expires_at <= now()) return null; // expired: refused (fail closed) until a new list is loaded
    return inForce;
  }

  return {
    load,
    current: () => {
      const c = current();
      return c ? { body: c.body, doc: c.doc } : null;
    },
    accepts(provider, kind, value) {
      const c = current();
      return !!c && typeof value === 'string' && value.length > 0 && !!c.index.get(provider)?.get(kind)?.has(value);
    },
    // NEAR: its build rule, unless the operator has switched it off (buildRule)
    admits: (provider, kind, value, release) => (provider === 'phala' ? stableAdmits(current()?.body.entries, provider, kind, value, release) : provider === 'near' ? buildRule() && buildAdmits(current()?.body.entries, provider, kind, value, release) : releaseAdmits(current()?.body.entries, provider, kind, value, release)),
    version: () => current()?.body.version ?? null,
    tcbPolicy: () => current()?.body.tcb_policy ?? null,
    signed: () => current()?.doc ?? null,
    /** expires_at of the list in force (alerts "within hours of expiry", section 10), or null. */
    expiresAt: () => current()?.body.expires_at ?? null,
    highestSeen: () => highestSeen,
  };
}
