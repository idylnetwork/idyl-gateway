// R-PH3/4. The proof store is untrusted. Only the single writer's anchored
// policy record can authorize use. Pending switch / floor changes fence sends.
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { providerStateStore } from './provider-state.js';
import { compareStable, phalaRuleOf, PHALA_COMPOSE } from '../../../packages/idyl-protocol/src/phala-rule.js';
import { digest, stableAdmits, verifyStable } from '../../../packages/idyl-provider-verify/src/phala-release.js';

const hashOk = (h) => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h);
const failed = (code) => {
  throw Object.assign(new Error(code), { code });
};
export function phalaPayload(p) {
  const keys = Object.keys(p);
  return (
    !keys.length ||
    (keys.length === 1 && typeof p.on === 'boolean') ||
    (keys.length === 2 && hashOk(p.hash) && typeof p.bundle === 'string' && p.bundle.length <= 60000)
  );
}
export function createPhalaRule({ dir, store = providerStateStore(join(dir, 'phala-proofs.json')), now = Date.now }) {
  let ledger,
    provider,
    stopped = false,
    serial = Promise.resolve(),
    generation = 0,
    last = null,
    missing = null;
  const proofs = new Map();
  try {
    for (const [k, v] of Object.entries(store.load() ?? {}).slice(-16))
      if (hashOk(k) && typeof v === 'string' && v.length <= 60000) proofs.set(k, v);
  } catch {
    last = 'store_unreadable';
  }
  const enqueue = (fn) => {
    const next = serial.then(fn);
    serial = next.catch(() => {});
    return next;
  };
  const doc = () => provider?.acceptedList()?.body;
  function usable(body, state) {
    return (
      body &&
      body.expires_at > now() &&
      state &&
      !state.unknown &&
      state.list <= body.version &&
      (state.list !== body.version || state.policy === digest(JSON.stringify(body)))
    );
  }
  function stateFor(body, old) {
    if (old !== null && !usable(body, old)) failed('no_service');
    return {
      on: old?.on === true,
      tag: old?.tag ?? null,
      hash: old?.hash ?? null,
      list: body.version,
      policy: digest(JSON.stringify(body)),
    };
  }
  function allowed(release, version) {
    const body = doc(),
      s = ledger?.phalaState();
    return (
      !stopped &&
      s?.on === true &&
      usable(body, s) &&
      version === body.version &&
      version === s.list &&
      s.tag === release.version &&
      s.hash === release.hash &&
      stableAdmits(body.entries, 'phala', PHALA_COMPOSE, s.hash, release)
    );
  }
  function wake() {
    if (phalaRuleOf(doc()?.entries)) provider?.phalaChanged();
  }
  return {
    async open(l, p) {
      ledger = l;
      provider = p;
      try {
        await this.changed();
      } catch {
        last = 'state_unavailable';
      }
      if (ledger.phalaState()?.on) wake();
    },
    allowed,
    // Only the authenticated giver's current, already-admitted pair. This
    // returns no usable handle, cannot advance the floor and stops at open().
    preview(release, body, state) {
      return (
        !ledger &&
        state?.on === true &&
        usable(body, state) &&
        state.list === body.version &&
        state.tag === release.version &&
        state.hash === release.hash &&
        stableAdmits(body.entries, 'phala', PHALA_COMPOSE, state.hash, release)
      );
    },
    // Update the anchored list floor on a change even if the new list removes the rule.
    changed() {
      return enqueue(async () => {
        const body = doc(),
          s = ledger.phalaState();
        if (body && s && !s.unknown && s.list < body.version) await ledger.setPhalaState(s, stateFor(body, s));
      });
    },
    async prepare(machine, body) {
      const hash = machine?.facts?.measurements?.[PHALA_COMPOSE];
      if (!hashOk(hash) || !phalaRuleOf(body.entries) || stopped) return;
      const packed = proofs.get(hash);
      if (!packed) {
        last = 'proof_missing';
        missing = hash;
        return;
      }
      try {
        const proof = JSON.parse(gunzipSync(Buffer.from(packed, 'base64'), { maxOutputLength: 160 * 1024 }));
        const compose = JSON.parse(machine.data.gateway.attestation).attestation.evidence.app_compose;
        const release = await verifyStable({
          compose,
          proof,
          at: machine.facts.nonce.at,
          entries: body.entries,
          measurements: machine.facts.measurements,
          deployment: machine.facts.deployment,
        });
        machine.facts.releases = { [PHALA_COMPOSE]: release };
        machine.data.stable = proof;
      } catch {
        last = 'proof_refused';
        missing = hash;
      }
    },
    admit(release, version) {
      return enqueue(async () => {
        const body = doc(),
          s = ledger?.phalaState();
        if (
          stopped ||
          !s?.on ||
          !usable(body, s) ||
          body.version !== version ||
          !stableAdmits(body.entries, 'phala', PHALA_COMPOSE, release.hash, release)
        )
          return false;
        if (s.tag) {
          const order = compareStable(release.version, s.tag);
          if (order < 0 || (!order && release.hash !== s.hash)) {
            last = 'rollback';
            return false;
          }
        }
        if (!allowed(release, version)) await ledger.setPhalaState(s, { ...stateFor(body, s), tag: release.version, hash: release.hash });
        if (!allowed(release, version)) return false;
        if (missing === release.hash) missing = null;
        if (!missing) last = null;
        return true;
      });
    },
    async admin(p) {
      if (!phalaPayload(p)) failed('bad_request');
      if (p.bundle !== undefined) {
        try {
          const proof = JSON.parse(gunzipSync(Buffer.from(p.bundle, 'base64'), { maxOutputLength: 160 * 1024 }));
          if (JSON.parse(proof.measurements).app.compose_hash !== p.hash || proof.bundles.length !== 3) failed('bad_request');
        } catch {
          failed('bad_request');
        }
        if (proofs.get(p.hash) !== p.bundle) {
          const next = new Map(proofs);
          next.delete(p.hash);
          next.set(p.hash, p.bundle);
          const current = ledger.phalaState()?.hash;
          while (next.size > 16) next.delete([...next.keys()].find((h) => h !== current && h !== p.hash));
          store.save(Object.fromEntries(next));
          proofs.clear();
          for (const [k, v] of next) proofs.set(k, v);
          if (missing === p.hash) {
            missing = null;
            last = null;
          }
          if (ledger.phalaState()?.on) wake();
        }
      }
      if (p.on !== undefined) {
        const mine = ++generation;
        if (!p.on) {
          stopped = true;
          wake();
        }
        await enqueue(async () => {
          const body = doc(),
            old = ledger.phalaState();
          if (p.on && (!phalaRuleOf(body?.entries) || body.expires_at <= now())) failed('bad_request');
          if (!p.on && !old && !body) failed('no_service');
          const saved = await ledger.setPhalaState(old, { ...(!p.on && old ? old : stateFor(body, old)), on: p.on });
          if (saved?.on !== p.on) failed('no_service');
          if (mine === generation && p.on) {
            stopped = false;
            wake();
          }
        });
      }
      return this.health();
    },
    health() {
      const s = ledger?.phalaState(),
        body = doc();
      return {
        on: Boolean(!stopped && s?.on && usable(body, s)),
        unknown: s?.unknown === true,
        in_list: Boolean(phalaRuleOf(body?.entries)),
        tag: s?.tag ?? null,
        hash: s?.hash ?? null,
        cached: [...proofs.keys()],
        last,
        missing,
      };
    },
  };
}
