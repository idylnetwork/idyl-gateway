// The provider module's stateStore: the provider layer's durable state (AcceptedList floor, key bans, pool layout) on
// the encrypted volume. Synchronous, as provider-tee requires. No file yet → null (first boot); unreadable or malformed
// → throws, and provider-tee stops the boot (a lost floor or ban list must never be silently reset). Content-free:
// versions, key ids.
import { existsSync, readFileSync } from 'node:fs';
import { writeDurable } from './acme.js';

export function providerStateStore(path) {
  return {
    load() {
      if (!existsSync(path)) return null;
      const v = JSON.parse(readFileSync(path, 'utf8'));
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('provider state: not an object');
      return v;
    },
    save(state) {
      writeDurable(path, JSON.stringify(state)); // tmp + fsync + rename + dir fsync
    },
  };
}
