// R-G1 publication: the signed release list the gateway serves on GET /v1/release-list. The operator publishes a
// list signed with IDYL's release signing tool through the admin op publishReleaseList; the gateway
// checks it against the release public key(s) in its measured config (the same keys clients pin), stores it on the
// encrypted volume and serves it as is. Clients verify it again themselves (G0); this check only keeps a wrong or
// stale document from being served (a lower version would make every client that saw the higher one refuse G0).
// Known limit: a fresh volume (a new CVM in a rollout) accepts any unexpired signed list as its first; publish the
// current one first (release.mjs prints the command). Clients still refuse a version below the highest they saw.
import { existsSync, readFileSync } from 'node:fs';
import { verifyList } from '../../../packages/idyl-protocol/src/index.js';
import { writeDurable } from './acme.js';

const REASON = { signature: 'list_signature', args: 'no_release_keys', expired: 'list_expired', malformed: 'list_malformed', version: 'list_version' };
const err = (code) => Object.assign(new Error(`release list: ${code}`), { code });

/**
 * @param {object} o
 * @param {string} o.path             file on the encrypted volume
 * @param {object[]} o.releaseKeys    hybrid public keys (measured config `release_keys`); empty → publishing refused
 * @param {number} [o.threshold]      distinct signers needed (measured config, default 1)
 */
export function releaseListStore({ path, releaseKeys = [], threshold = 1, now = Date.now }) {
  let current = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  return {
    current: () => current,
    publish(doc) {
      if (!Array.isArray(releaseKeys) || releaseKeys.length === 0) throw err('no_release_keys');
      const r = verifyList(doc, releaseKeys, { type: 'idyl.release-list', highestSeen: 0, threshold, now: now() });
      if (!r.ok) throw err(REASON[r.reason] ?? 'list_malformed');
      const have = current?.body?.version ?? 0;
      const same = current && JSON.stringify(current) === JSON.stringify(doc);
      if (!same && r.body.version <= have) throw err('list_version');
      if (!same) {
        writeDurable(path, JSON.stringify(doc));
        current = doc;
      }
      return { version: r.body.version, expires_at: r.body.expires_at };
    },
  };
}
