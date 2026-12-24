// Crypto top-ups of this gateway, or null when they are off: no `topup` in the measured config, no IDYL_TOPUP_KEY, or
// files that cannot be read as written (an alert pages; the gateway serves everything else).
import { TOPUP_SECRET_NAME } from '../env.js';
import { createClient } from './client.js';
import { topupStore } from './store.js';
import { createTopup } from './topup.js';

export function topupOf(config, env, { ledger, dir, alert, connect, now, mono, timing }) {
  const c = config?.topup;
  if (!c) return null;
  const secret = env[TOPUP_SECRET_NAME];
  if (!secret) {
    alert('topup_key_missing');
    return null;
  }
  const since = mono ?? (() => performance.now());
  let last = -Infinity;
  const unsigned = () => { // at once, then once an hour while it lasts
    if (since() - last < 3_600_000) return;
    last = since();
    alert('topup_unsigned_answer');
  };
  try {
    return createTopup({ config: c, client: createClient({ url: c.url, keyId: c.key_id, secret, answerKey: c.answer_key, onUnsigned: unsigned, connect, now, ...(timing?.callMs ? { timeoutMs: timing.callMs } : {}) }), ledger, store: topupStore(dir), alert, now, mono, timing });
  } catch {
    alert('topup_state_refused');
    return null;
  }
}
