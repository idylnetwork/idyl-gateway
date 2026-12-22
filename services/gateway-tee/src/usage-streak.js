// Provider-tee's usage_record_fetch_failed (Tinfoil's billing export unreachable or refusing) warns each
// time; three fetch failures in a row (no fetch that went through between them) page once as
// usage_record_fetch_failing: R-B4 (b) then settles nothing by records until it is fixed. A fetch "went through" when a
// usageRecord call ended without a fetch failure alerted during it (a record, no row yet, unmatchable or unsupported).
// Content-free: counts only.
export const FETCH_FAIL_PAGE_AFTER = 3;

export function usageFetchStreak({ onPage, threshold = FETCH_FAIL_PAGE_AFTER }) {
  let streak = 0;
  let failures = 0;
  return {
    /** Feed every provider-tee alert name through this (main.js onAlert). */
    onAlert(name) {
      if (name !== 'usage_record_fetch_failed') return;
      failures++;
      if (++streak === threshold) onPage();
    },
    /** provider-tee for the ledger: usageRecord resets the streak when it ends without a fetch failure. */
    wrap(providers) {
      if (typeof providers?.usageRecord !== 'function') return providers;
      const usageRecord = async (...args) => {
        const before = failures;
        const r = await providers.usageRecord(...args);
        if (failures === before) streak = 0;
        return r;
      };
      return new Proxy(providers, { get: (t, k) => (k === 'usageRecord' ? usageRecord : t[k]) });
    },
    get streak() {
      return streak;
    },
  };
}
