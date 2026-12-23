// A provider that refuses because our account there has nothing left to spend. Every request to it would fail the same
// way, so its routes go out at once for everybody (the offering's next route serves, R-P7), and one request at a time
// tries again until the provider answers.
//
// What the providers say (their documentation and public source, read 2026-12-23; never provoked on a live account):
//   Tinfoil   402 insufficient_quota: out of credits, the account's usage limit, or no active billing.
//             429 insufficient_quota: a lifetime cap set on this key.
//   NEAR AI   402 no_credits, no_limit_configured: nothing left. 402 api_key_limit_exceeded: a limit set on this key.
//             402 insufficient_credits: the most this one request could cost is more than what is left, so a small one
//             may still pass. 402 provider_error: somebody else's bill, passed on; not ours.
//   Phala     402 insufficient_quota: the account's balance or a budget set on the key; the answer does not say which.
// Any other 402 counts as an empty account.
//
//   'empty'  the provider is out at once.
//   'key'    only that key is out: accounts on other keys keep the provider.
//   'low'    alarm at once; out when a second account meets it within LOW_WINDOW_MS, or the try after an outage does. One
//            account alone cannot take the provider from the others by asking for very long answers.
//
// Tries: after RETRY_MS, on the gateway's probe where the provider has a probe key (`probed`), else by one customer's
// request. A try costs a customer an error only in the second case, so there the wait doubles, up to RETRY_MAX_MS; it also
// doubles when an account that just came back is empty again within RETRY_MAX_MS. The probe key may have a limit of its own
// that reads like an empty account: after 3 refused probes (then 6, 12, at most 15) one customer's request tries as well.
// Memory only: after a restart the first refusal says it again.
export const RETRY_MS = 60_000;
export const RETRY_MAX_MS = 15 * 60_000;
const PROBES_FIRST = 3;
const PROBES_MAX = 15;
export const LOW_WINDOW_MS = 5 * 60_000;
const NOT_OURS = new Set(['provider_error']);
const KEY_ONLY = new Set(['api_key_limit_exceeded']);

/** What an HTTP refusal says about our balance: 'empty' | 'low' | 'key' | null. `code`: refusalCode of its body. */
export function balanceRefusal(status, code) {
  if (status === 429) return code === 'insufficient_quota' ? 'key' : null;
  if (status !== 402 || NOT_OURS.has(code)) return null;
  return KEY_ONLY.has(code) ? 'key' : code === 'insufficient_credits' ? 'low' : 'empty';
}

/** The error's machine-readable word from a refusal's body, or null. Never its text (R-G10). */
export function refusalCode(body) {
  try {
    const e = JSON.parse(String(body))?.error;
    const v = typeof e?.code === 'string' ? e.code : e?.type;
    return typeof v === 'string' && /^[a-z][a-z_]{0,39}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function createBalances({ now = Date.now, onAlert = () => {}, probed = () => false } = {}) {
  // provider, or `provider key` → { provider, key, since, until, wait, trying, failed, turnAfter, open }
  //   trying: the claim of the one request that tries now, or null. failed: probes refused since a customer last tried;
  //   at turnAfter it is a customer's turn (open), and stays so until one tried. The probes go on meanwhile.
  const out = new Map();
  const back = new Map(); // same → { at, wait } of its last return
  const low = new Map(); // provider → Map(source → at)
  const nameOf = (provider, key) => (key ? `${provider} ${key}` : provider);
  const due = (s) => Boolean(s) && !s.trying && now() >= s.until;
  const stateOf = (s) => (!s ? null : due(s) || (s.open && !s.trying) ? 'retry' : 'out');

  function probeRefused(s) {
    if (++s.failed >= s.turnAfter) s.open = true;
    s.until = now() + s.wait;
  }

  function trip(provider, key, claim) {
    const name = nameOf(provider, key);
    const s = out.get(name);
    if (s && claim?.s !== s) return; // answers to requests sent before it went out
    const t = now();
    if (s) {
      if (s.trying === claim) s.trying = null;
      if (!key && claim.probe) return probeRefused(s);
      if (key || !probed(provider)) s.wait = Math.min(s.wait * 2, RETRY_MAX_MS);
      Object.assign(s, { until: t + s.wait, open: false, failed: 0, turnAfter: Math.min(s.turnAfter * 2, PROBES_MAX) });
      return;
    }
    const b = back.get(name);
    const wait = b && t - b.at < RETRY_MAX_MS ? Math.min(b.wait * 2, RETRY_MAX_MS) : RETRY_MS;
    out.set(name, { provider, key: key ?? null, since: t, until: t + wait, wait, trying: null, failed: 0, turnAfter: PROBES_FIRST, open: false });
    onAlert(key ? 'provider_key_budget_empty' : 'provider_balance_empty', { provider, ...(key ? { key_id: key } : {}) });
  }

  return {
    /** 'out' | 'retry' (one request may try) | null, for the provider as a whole. */
    state: (provider) => stateOf(out.get(provider)),
    keyState: (provider, key) => stateOf(out.get(nameOf(provider, key))),
    /** Whether the gateway's probe should ask now. */
    probeDue: (provider) => due(out.get(provider)),
    /** Whether the next try is a customer's: no probe key, or its probes were refused too often to go by them alone. */
    customersTurn: (provider) => stateOf(out.get(provider)) === 'retry' && (!probed(provider) || out.get(provider).open),
    /** Before the POST → { ok, s?, probe }; ok false: out, or somebody else is trying. A claim with `s` is the try: end it. */
    claim(provider, key, { probe = false } = {}) {
      const both = [out.get(provider), out.get(nameOf(provider, key))].filter(Boolean);
      if (both.some((s) => stateOf(s) === 'out')) return { ok: false };
      const s = both[0];
      const c = { ok: true, s, both, probe };
      if (s && !(probe && s.open)) s.trying = c; // beside an open turn a probe takes nobody's place
      return c;
    },
    /** The provider took the request: whatever was out for it is back. */
    answered(c) {
      for (const s of c?.both ?? []) {
        const name = nameOf(s.provider, s.key);
        if (out.get(name) !== s) continue;
        out.delete(name);
        back.set(name, { at: now(), wait: s.wait });
        onAlert('provider_balance_back', { provider: s.provider });
      }
    },
    refused(kind, provider, key, claim, source) {
      if (kind === 'key') {
        trip(provider, key, claim);
        if (claim?.probe && claim.s && !claim.s.key) probeRefused(claim.s); // a probe on a spent key cannot tell about the account
        else if (claim?.s && !claim.s.key) trip(provider, null, claim); // the account's try is over as well: nobody else tries before the next one is due
        return;
      }
      if (kind === 'empty') return trip(provider, null, claim);
      const t = now();
      const m = low.get(provider) ?? new Map();
      for (const [k, at] of m) if (t - at >= LOW_WINDOW_MS) m.delete(k);
      if (m.size === 0) onAlert('provider_balance_low', { provider });
      m.set(source, t);
      while (m.size > 16) m.delete(m.keys().next().value);
      low.set(provider, m);
      if (m.size >= 2 || (claim?.s && !claim.s.key)) trip(provider, null, claim);
    },
    /** The try ended without a word about the balance: the next request may try. */
    release(c) {
      if (c?.s?.trying === c) c.s.trying = null;
    },
    describe: () => [...out.values()].map((s) => ({ provider: s.provider, scope: s.key ? 'key' : 'account', since: s.since })),
  };
}
