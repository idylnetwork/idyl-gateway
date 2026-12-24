// R-P4 Key pool: each provider has more than one IDYL key/account; accounts are spread across them so one ban does
// not take every user down; a banned key is removed from the pool. Its accounts move together to one spare key, and
// the group is halved at each further ban, so one abuser cannot burn the whole pool. R-G10: an account's place in a
// provider's key pool is stable (the provider's operator can group that account's requests; stated in "who sees what").
//
// Model: keys come from the CVM secret (gateway env.js: IDYL_PROVIDER_KEYS_<PROVIDER>, comma-separated). The first
// ACTIVE = ceil(n/2) keys serve; the rest are spares. An account's slot = keyed hash of its id → 64 bits h.
// A group = { root (h mod ACTIVE), depth, prefix } holds the accounts whose root matches and whose next `depth` bits
// of (h div ACTIVE) equal prefix. Initially group i (depth 0) is on active key i.
//   ban(key): its group G (never moved before) moves whole to one spare; if G was already moved once, G is split into
//   two halves (depth + 1), each on its own spare. No spare left → the group has no key (its accounts are refused on
//   this provider's routes, alert). A key id is sha256(key) prefix, never the key.
// Ban history survives a restart: every ban is passed to onBan (the API writes it to the gateway's encrypted disk) and
// replayed in order at boot (`bans`). The pool layout (key ids in order + ACTIVE) is persisted too (`layout()`, passed
// back as `layout`): a reordered secret keeps every key at its first position, a new key becomes a spare at the end,
// and a key gone from the secret keeps its place as a placeholder (never used; if it was not banned it is banned now,
// alert `key_missing`, so its group moves like any ban). Groups therefore survive restarts and secret edits. A group
// left without a key (no spare) takes a spare added later to the secret at the next boot: its accounts were refused
// until then, so nobody moves between two keys without a ban.
import crypto from 'node:crypto';
import { KEY_SLOT_DOMAIN } from './constants.js';

export const keyIdOf = (key) => crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16);

export function createKeyPool({ provider, keys = [], onAlert = () => {}, bans = [], onBan = null, layout = null } = {}) {
  const given = [];
  for (const k of keys) if (!given.some((x) => x.id === keyIdOf(k))) given.push({ id: keyIdOf(k), key: k, banned: false });
  let all = given;
  let active = Math.ceil(given.length / 2);
  if (layout) {
    const byId = new Map(given.map((k) => [k.id, k]));
    all = layout.order.map((id) => byId.get(id) ?? { id, key: null, banned: false, gone: true });
    for (const k of given) if (!layout.order.includes(k.id)) all.push(k); // new keys: spares at the end
    active = layout.active;
  }
  const spares = all.slice(active);
  // groups: list of { root, depth, prefix, keyIdx|null, moved }
  const groups = all.slice(0, active).map((k, i) => ({ root: i, depth: 0, prefix: 0n, key: k, moved: false }));
  const secret = crypto.createHash('sha256').update(KEY_SLOT_DOMAIN).update(provider ?? '').digest();

  function slotOf(accountId) {
    const d = crypto.createHmac('sha256', secret).update(String(accountId ?? '')).digest();
    return d.readBigUInt64BE(0);
  }
  function groupOf(accountId) {
    if (active === 0) return null;
    const h = slotOf(accountId);
    const root = Number(h % BigInt(active));
    const rest = h / BigInt(active);
    let best = null;
    for (const g of groups) {
      if (g.root !== root) continue;
      const bits = g.depth === 0 ? 0n : rest & ((1n << BigInt(g.depth)) - 1n);
      if (bits === g.prefix && (!best || g.depth > best.depth)) best = g;
    }
    return best;
  }
  // A gone key still counts as a spare during replay (as when the ban happened); it is banned right after replay, so its
  // group moves like any ban and a re-added key replays identically (its ban is in the history).
  const takeSpare = () => spares.find((k) => !k.banned && !groups.some((g) => g.key === k)) ?? null;

  const pool = {
    size: given.length,
    /** What to persist so the groups survive a restart (key ids only). */
    layout: () => ({ order: all.map((k) => k.id), active }),
    /** The key for an account (null → no usable key: refuse). */
    keyFor(accountId) {
      const g = groupOf(accountId);
      return g?.key && !g.key.banned && !g.key.gone ? { id: g.key.id, key: g.key.key } : null;
    },
    /** A key accounts are on now, by its id (null: none such). */
    keyById(id) {
      const g = groups.find((x) => x.key?.id === id && !x.key.banned && !x.key.gone);
      return g ? { id: g.key.id, key: g.key.key } : null;
    },
    keysInUse: () => [...new Set(groups.filter((g) => g.key && !g.key.banned && !g.key.gone).map((g) => g.key.id))],
    keyIdFor(accountId) {
      const g = groupOf(accountId);
      return g?.key && !g.key.banned && !g.key.gone ? g.key.id : null;
    },
    /** True when banning this key leaves none of its groups without a key: a group never moved needs one free spare,
     * a group already moved is halved and needs two (R-P4). Used before an automatic ban. */
    spareFor(keyId) {
      const k = all.find((x) => x.id === keyId);
      if (!k || k.banned) return false;
      const need = groups.filter((g) => g.key === k).reduce((n, g) => n + (g.moved ? 2 : 1), 0);
      const free = spares.filter((x) => !x.banned && !x.gone && !groups.some((g) => g.key === x)).length;
      return free >= need;
    },
    isBanned: (keyId) => all.find((x) => x.id === keyId)?.banned === true,
    /** R-P4: a key the provider banned. Returns { moved: n groups, unassigned: n groups }. */
    ban(keyId, { replay = false, missing = false } = {}) {
      const k = all.find((x) => x.id === keyId);
      if (!k || k.banned) return { moved: 0, unassigned: 0 };
      let writeFailed = false;
      k.banned = true;
      if (!replay) {
        onAlert(missing ? 'key_missing' : 'key_banned', { provider, key_id: keyId });
        if (onBan) {
          try {
            onBan(keyId);
          } catch {
            writeFailed = true;
            onAlert('provider_state_write_failed', { what: 'key_ban', provider }); // in force now; lost at restart
          }
        }
      }
      let moved = 0;
      let unassigned = 0;
      for (const g of groups.filter((x) => x.key === k)) {
        if (!g.moved) {
          g.key = takeSpare();
          g.moved = true;
          if (g.key) moved++;
          else unassigned++;
        } else {
          // halve: two subgroups, each on its own spare
          const i = groups.indexOf(g);
          const a = { root: g.root, depth: g.depth + 1, prefix: g.prefix, key: takeSpare(), moved: true };
          groups.splice(i, 1, a);
          const b = { root: g.root, depth: g.depth + 1, prefix: g.prefix | (1n << BigInt(g.depth)), key: takeSpare(), moved: true };
          groups.push(b);
          for (const x of [a, b]) x.key ? moved++ : unassigned++;
        }
      }
      if (unassigned) onAlert('key_pool_exhausted', { provider });
      return { moved, unassigned, ...(writeFailed ? { persisted: false } : {}) };
    },
    /** For monitoring: key ids in use and spares left (no key values). */
    describe() {
      return {
        provider,
        keys: all.length,
        banned: all.filter((k) => k.banned).length,
        spares_left: spares.filter((k) => !k.banned && !k.gone && !groups.some((g) => g.key === k)).length,
        // key ids (hashes, never key values) for the operator's banKey (E6)
        key_ids: all.map((k) => ({ id: k.id, banned: k.banned, gone: k.gone === true, in_use: groups.some((g) => g.key === k) })),
      };
    },
  };
  for (const id of bans) pool.ban(id, { replay: true }); // ban history from the encrypted disk, in order
  // Removed from the secret: banned (moved, persisted). Gone keys holding no group first, so a group never moves onto
  // a key that is itself gone (no needless halving); the history keeps this order, so a re-added key replays the same.
  const holds = (k) => groups.some((g) => g.key === k);
  for (const k of [...all.filter((x) => x.gone && !holds(x)), ...all.filter((x) => x.gone && holds(x))]) if (!k.banned) pool.ban(k.id, { missing: true });
  return pool;
}
