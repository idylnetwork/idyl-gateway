// R-P3 build rule (2026-12-30) in the gateway: what of NEAR's new code the signed rule let in, what waits and why, and the operator's
// switch. The judging is provider-tee's (near-builds.js, one for the text routes, pictures and dictation); this file holds it together:
//   the switch lives in the ledger, so it stays over a restart and moves with a hand-over; never set means on
//   a machine that takes over checks its routes before it has the ledger (R-U7). Until then a copy of the switch counts, near-rule-state.json,
//   which goes over with near-builds.json; none there: off. The copy is never more than the ledger says: off is written first, on last
//   the configurations a person signed are the base of every comparison. A machine that has seen none yet (restored onto an empty disk) is
//   given them by the operator: taken only when their hash stands in the signed list, so whoever hands them over decides nothing
// Admin op nearRule: {} shows; { on } switches; { text: <sha256> } gives one configuration out; { take: <base64 gzip> } takes one in.
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { buildRuleOf } from '../../../packages/idyl-protocol/src/build-rule.js';
import { providerStateStore } from './provider-state.js';
import { NEAR_RULE_KINDS, shortMeasurement } from './health.js';

const TEXT_MAX = 512 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;

export const nearRulePayloadOk = (p) => {
  const keys = Object.keys(p);
  if (keys.length === 0) return true;
  if (keys.length !== 1) return false;
  if (keys[0] === 'on') return typeof p.on === 'boolean';
  if (keys[0] === 'text') return typeof p.text === 'string' && HEX64.test(p.text);
  return keys[0] === 'take' && typeof p.take === 'string' && p.take.length > 0 && p.take.length <= 60_000 && /^[A-Za-z0-9+/]+={0,2}$/.test(p.take);
};

/**
 * createNearRule({ dir, createNearBuilds, log }) →
 *   options            what every provider-tee instance of this gateway gets: { nearBuilds, buildRule }
 *   open(ledger, all)  once the ledger is there: from now on its switch counts, and if that is another one, all looks again. all: the instances
 *   admin(p), health()
 */
export function createNearRule({ dir, createNearBuilds, log = () => {}, ...rest }) {
  const nearBuilds = createNearBuilds({ store: providerStateStore(join(dir, 'near-builds.json')), log, ...rest });
  const copy = providerStateStore(join(dir, 'near-rule-state.json'));
  let before = false;
  try {
    before = copy.load()?.on === true;
  } catch {
    log('near_builds_store', { reason: 'load' });
  }
  const keep = (is) => {
    try {
      copy.save({ on: is });
    } catch {
      log('near_builds_store', { reason: 'save' });
    }
  };
  let ledger = null;
  let all = [];
  let kept = true; // the ledger has taken the last switch for good
  let last = 0; // the number of the last switch: one that waited longer than a later one changes nothing any more
  let stopped = false; // switched off here: holds at once, whatever the ledger then answers (R-G3: it may wait for the anchor)
  const on = () => !stopped && (ledger === null ? before : ledger.nearRule()?.on !== false);
  const switched = () => {
    for (const x of all) x.buildRuleSwitched?.();
  };
  const entries = () => all[0]?.acceptedEntries?.() ?? [];
  const described = () => all.map((x) => x.describe?.()).filter(Boolean);
  const admitted = () => [...new Map(described().flatMap((d) => d.admitted_by_rule ?? []).filter((x) => NEAR_RULE_KINDS.includes(x.kind)).map((x) => [`${x.kind}|${x.measurement}`, x])).values()];
  const waiting = () => described().flatMap((d) => d.routes ?? []).filter((r) => r.build_refused).map((r) => ({ route: r.id, ...r.build_refused }));
  const fail = (code) => {
    throw Object.assign(new Error(code), { code });
  };
  return {
    options: { nearBuilds, buildRule: on },
    open(l, instances) {
      ledger = l;
      all = instances.filter(Boolean);
      if (on() === before) return;
      keep(on());
      switched(); // checked under another switch until now
    },
    async admin(p) {
      if (p.text !== undefined) return { sha256: p.text, text: gzipSync(nearBuilds.textOf(p.text) ?? fail('bad_request')).toString('base64') };
      if (p.take !== undefined) {
        let text;
        try {
          text = gunzipSync(Buffer.from(p.take, 'base64'), { maxOutputLength: TEXT_MAX }).toString('utf8');
        } catch {
          fail('bad_request');
        }
        const signed = nearBuilds.configurations(entries()).some((c) => c.sha256 === createHash('sha256').update(text).digest('hex'));
        if (nearBuilds.take([text], entries()) === 0 && !signed) fail('text_not_signed');
        switched(); // what waited for it is looked at again now
      }
      if (p.on !== undefined) {
        const mine = ++last;
        if (!p.on) {
          stopped = true;
          keep(false);
          switched();
        }
        kept = false;
        await ledger.setNearRule({ on: p.on }); // an error: off holds in this process only, and ops.mjs says so
        if (mine === last) kept = true;
        if (p.on && mine === last) {
          stopped = false;
          keep(on());
          switched();
        }
      }
      return { on: on(), kept, in_list: buildRuleOf(entries()) !== null, admitted: admitted(), waiting: waiting(), configurations: nearBuilds.configurations(entries()) };
    },
    /** For the operator's checks: words of fixed lists and names out of NEAR's public files (health.js looks at each again). */
    health: () => ({ on: on(), in_list: buildRuleOf(entries()) !== null, waiting: waiting().map(({ route, kind, value, reason, about, since, at }) => ({ route, kind, value: value === null ? null : shortMeasurement(kind, value), reason, about, since, at })) }),
  };
}
