// Prompt cache isolation. Providers keep the processed start of recent prompts and reuse it for a later prompt that
// begins the same way, on one provider key for all accounts on it: by the answer's speed or its cached count one account
// could notice that another had sent the same beginning. So every request carries a `cache_salt` of its account: the
// provider reuses a prompt only for the same salt.
//
// salt = HMAC-SHA256(day key, provider NUL account id). The day key is random, made in this enclave, held in memory only,
// never written or sent, and replaced by a new one when the UTC day changes (the old one is gone, so nobody can link an
// account's salts of two days, IDYL included). Two providers see unrelated values. Within one day a provider can tell which requests
// share a salt. The third provider gets no salt: its module (providers/near.js) refuses unknown fields and encrypts per field, and no
// route of the release uses it. Before one does, its request must carry a salt too, tested live, or caching be off there.
// A new day or a restart costs each account one read of its conversation at the full input price.
import { createHmac, randomBytes } from 'node:crypto';

const DAY_MS = 24 * 3_600_000;

export function createCacheSalts({ now = Date.now, random = randomBytes } = {}) {
  let day = null;
  let key = null;
  /** The account's value for this provider today: 64 hex characters. */
  return (provider, accountId) => {
    const d = Math.floor(now() / DAY_MS);
    if (d !== day) {
      day = d;
      key = random(32);
    }
    return createHmac('sha256', key).update(`${provider}\0${accountId}`).digest('hex');
  };
}
