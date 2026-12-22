// Copied from services/gateway/lib/ratelimit.js (production gateway; reused, not shared, so the enclave image is self-contained).
// Token-bucket rate limiter (in memory, per key). Lazy refill; idle buckets are swept.
//
// A limiter keyed by client address is built with keyOf: addressKey (lib/address.js), so every
// address of one IPv6 /64 spends from one bucket, and an IPv4 address and its IPv4-mapped IPv6 form
// from the same one. Callers pass the raw address either way.

export class RateLimiter {
  /**
   * @param {{capacity:number, refillPerSec:number, maxKeys?:number, now?:()=>number, keyOf?:(key:string)=>string}} opts
   *   keyOf maps the key a caller passes to the bucket it spends from (identity by default)
   */
  constructor({ capacity, refillPerSec, maxKeys = 50_000, now = Date.now, keyOf = null }) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.maxKeys = maxKeys;
    this.now = now;
    this.keyOf = typeof keyOf === 'function' ? keyOf : null;
    this.buckets = new Map();
  }

  /**
   * @param {number} rpm
   * @param {number} [burst] defaults to half a minute's worth, at least 10
   * @param {{keyOf?:(key:string)=>string, now?:()=>number, maxKeys?:number}} [opts]
   */
  static perMinute(rpm, burst, opts = {}) {
    return new RateLimiter({ ...opts, capacity: burst ?? Math.max(10, Math.ceil(rpm / 2)), refillPerSec: rpm / 60 });
  }

  /** The bucket `key` spends from. */
  bucketKey(key) {
    return this.keyOf ? this.keyOf(key) : key;
  }

  take(rawKey, cost = 1) {
    const key = this.bucketKey(rawKey);
    const now = this.now();
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) this.sweep(true);
      b = { tokens: this.capacity, at: now };
      this.buckets.set(key, b);
    } else {
      b.tokens = Math.min(this.capacity, b.tokens + ((now - b.at) / 1000) * this.refillPerSec);
      b.at = now;
    }
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return { ok: true, remaining: Math.floor(b.tokens), retryAfterSec: 0 };
    }
    const retryAfterSec = Math.max(1, Math.ceil((cost - b.tokens) / this.refillPerSec));
    return { ok: false, remaining: 0, retryAfterSec };
  }

  /** Seconds until `key` could take `cost` again; 0 when it can now. Reads only: creates and spends nothing. */
  waitSec(key, cost = 1) {
    const b = this.buckets.get(this.bucketKey(key));
    if (!b) return 0;
    const tokens = Math.min(this.capacity, b.tokens + ((this.now() - b.at) / 1000) * this.refillPerSec);
    return tokens >= cost ? 0 : Math.max(1, Math.ceil((cost - tokens) / this.refillPerSec));
  }

  /** Drop buckets that have refilled completely (they carry no state). */
  sweep(force = false) {
    const now = this.now();
    for (const [k, b] of this.buckets) {
      const tokens = b.tokens + ((now - b.at) / 1000) * this.refillPerSec;
      if (tokens >= this.capacity) this.buckets.delete(k);
    }
    if (force && this.buckets.size >= this.maxKeys) {
      // Still full of active buckets: drop the oldest half rather than grow unbounded.
      let n = Math.floor(this.buckets.size / 2);
      for (const k of this.buckets.keys()) {
        if (n-- <= 0) break;
        this.buckets.delete(k);
      }
    }
  }
}
