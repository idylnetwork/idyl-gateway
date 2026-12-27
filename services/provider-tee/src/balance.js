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
//   The one without a TEE (documentation, 2026-12-26)
//             402 insufficient_credits: nothing left (outside.js says so, as the word means less at NEAR AI).
//             402 insufficient_credits_for_hold: less left than this one request could cost. Answers may be 8 to 16 times as long
//             since 2026-12-27 (R-B3), so it comes while that much more is left than before: keep more there.
//             402 key_budget_exceeded, key_daily_budget_exceeded: a limit set on this key.
// Any other 402 counts as an empty account.
//
//   'empty'  the provider is out at once.
//   'key'    only that key is out: accounts on other keys keep the provider.
//   'low'    alarm at once; out when a second account meets it within LOW_WINDOW_MS. One account alone cannot take the provider
//            from the others by asking for very long answers.
//
// What is out stays out for every customer until a try of the gateway's own (gateway-probe.js) was answered: a customer's
// request is never the try. A refused try costs nothing, the one that is answered a token or two. Tries go one at a time, first
// after RETRY_MS, then slowly up to RETRY_MAX_MS apart. Each takes another key: the probe key where there is one, then the pool
// keys in use, those not refused yet first (at once, as a budget on one key reads like an empty account). One answer brings
// the provider back; the keys refused meanwhile stay out, each until it is answered itself. After 'low' a try asks for as
// long an answer as the refused request did (it is cut at its first token), as a short one would pass and bring nothing back.
// What is out is kept with the provider state, so a restart does not send customers there; it is tried at once then.
export const RETRY_MS = 60_000;
export const RETRY_MAX_MS = 5 * 60_000;
const RETRY_STEP_MS = 15_000;
export const TRY_MAX_MS = 10 * 60_000; // a try that says nothing for this long is over; the gateway cuts one long before
const RELAPSE_MS = 15 * 60_000; // empty again this soon after it came back: the wait goes on doubled
export const LOW_WINDOW_MS = 5 * 60_000;
const NOT_OURS = new Set(['provider_error']);
const KEY_ONLY = new Set(['api_key_limit_exceeded', 'key_budget_exceeded', 'key_daily_budget_exceeded']);
const LOW = new Set(['insufficient_credits', 'insufficient_credits_for_hold']);

/** What an HTTP refusal says about our balance: 'empty' | 'low' | 'key' | null. `code`: refusalCode of its body. */
export function balanceRefusal(status, code) {
  if (status === 429) return code === 'insufficient_quota' ? 'key' : null;
  if (status !== 402 || NOT_OURS.has(code)) return null;
  return KEY_ONLY.has(code) ? 'key' : LOW.has(code) ? 'low' : 'empty';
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

/**
 * keysOf(provider) → the pool key ids in use; probeKeyOf(provider) → the probe key's id or null; onChange(entries): what is
 * out, to be kept; restored: such entries from before the restart.
 */
export function createBalances({ now = Date.now, onAlert = () => {}, keysOf = () => [], probeKeyOf = () => null, onChange = () => {}, restored = [] } = {}) {
  // provider, or `provider key` → { provider, key, since, until, wait, trying, refused, need, least, quiet }
  //   until: the next try, not before; trying: the claim of the one that runs; refused: the keys refused in this outage;
  //   tried: the keys tried or refused in it, the latest last; need: { route, max_tokens } of the request that was too dear
  //   ('low'); least: max_tokens of a try;
  //   quiet: a key that is out only until its own try, not announced yet.
  const out = new Map();
  const back = new Map(); // same → { at, wait } of its last return
  const low = new Map(); // provider → Map(source → { at, need })
  const nameOf = (provider, key) => (key ? `${provider} ${key}` : provider);
  const allKeys = (provider) => [probeKeyOf(provider), ...keysOf(provider)].filter(Boolean);
  /** Is a try of it under way? One whose module never ends does not hold up the next one for ever. */
  const trying = (s) => s.trying !== null && now() - s.trying.at < TRY_MAX_MS;
  const kept = () => onChange([...out.values()].map(({ provider, key, since, need }) => ({ provider, key, since, ...(need ? { need } : {}) })));
  const add = (provider, key, more) => out.set(nameOf(provider, key), { provider, key: key ?? null, since: now(), until: now(), wait: RETRY_MS, trying: null, refused: new Set(), tried: new Set(), need: null, least: 1, quiet: false, ...more });
  for (const { provider, key, since, need } of restored) add(provider, key, { since, need: need ?? null });
  const keyAlert = (s) => onAlert('provider_key_budget_empty', { provider: s.provider, key_id: s.key });

  function trip(provider, key, by, need = null) {
    const name = nameOf(provider, key);
    const b = back.get(name);
    const again = b && now() - b.at < RELAPSE_MS;
    const wait = again ? Math.min(b.wait * 2, RETRY_MAX_MS) : RETRY_MS;
    const other = !key && !need && !again && allKeys(provider).some((k) => k !== by);
    add(provider, key, { until: now() + (other ? 0 : wait), wait, need, refused: new Set([by]), tried: new Set([by]) });
    if (key) keyAlert(out.get(name));
    else onAlert('provider_balance_empty', { provider });
    kept();
  }

  return {
    /** 'out' | null, for the provider as a whole. */
    state: (provider) => (out.has(provider) ? 'out' : null),
    keyState: (provider, key) => (out.has(nameOf(provider, key)) ? 'out' : null),
    /** The tries due now, at most one per provider → [{ provider, key, probe_key, route?, max_tokens }]; each is handed out once. ready(provider): whether a route could carry one. */
    due(ready = () => true) {
      const t = now();
      const tries = [];
      for (const provider of new Set([...out.values()].map((s) => s.provider))) {
        const keys = allKeys(provider);
        for (const s of [...out.values()]) if (s.provider === provider && s.key && !keys.includes(s.key)) (out.delete(nameOf(provider, s.key)), kept()); // no account is on that key any more
        const mine = [...out.values()].filter((s) => s.provider === provider);
        const s = mine.find((x) => !x.key) ?? mine.filter((x) => t >= x.until && !trying(x)).sort((a, b) => a.until - b.until)[0];
        if (!s || trying(s) || t < s.until || keys.length === 0 || !ready(provider)) continue;
        const key = s.key ?? keys.find((k) => !s.tried.has(k)) ?? [...s.tried].find((k) => keys.includes(k));
        s.tried.delete(key);
        s.tried.add(key);
        s.until = t + RETRY_MS; // also when this try ends without a word about the balance
        tries.push({ provider, key, probe_key: key === probeKeyOf(provider), ...(s.need ? { route: s.need.route } : {}), max_tokens: Math.max(s.least, s.need?.max_tokens ?? 1) });
      }
      return tries;
    },
    /** Before the POST → { ok, s?, probe }; ok false: out for a customer, or a try runs already. A claim with `s` is the try: end it. */
    claim(provider, key, { probe = false } = {}) {
      const both = [out.get(provider), out.get(nameOf(provider, key))].filter(Boolean);
      const s = both[0];
      if (s && (!probe || trying(s))) return { ok: false };
      const c = { ok: true, s, both, probe, provider, key, at: now() };
      if (s) s.trying = c;
      return c;
    },
    /** The provider took the request: whatever was out for it is back. */
    answered(c) {
      let any = false;
      for (const s of c?.both ?? []) {
        const name = nameOf(s.provider, s.key);
        if (out.get(name) !== s) continue;
        any = true;
        out.delete(name);
        back.set(name, { at: now(), wait: s.wait });
        if (!s.quiet) onAlert('provider_balance_back', { provider: s.provider });
        if (s.key || s.need) continue;
        for (const k of allKeys(s.provider)) if (k !== c.key && s.refused.has(k) && !out.has(nameOf(s.provider, k))) add(s.provider, k, { quiet: true });
      }
      if (any) kept();
    },
    /** `ask`: { route, max_tokens } of the refused request. */
    refused(kind, provider, key, claim, source, ask = null) {
      const t = now();
      const s = claim?.s;
      if (s) { // the gateway's own try
        if (out.get(nameOf(s.provider, s.key)) !== s) return;
        s.wait = Math.min(s.wait + RETRY_STEP_MS, RETRY_MAX_MS);
        s.until = t + s.wait;
        s.refused.add(key);
        if (s.quiet) {
          s.quiet = false;
          keyAlert(s);
        }
        if (!s.key && !s.need && allKeys(provider).some((k) => !s.tried.has(k))) s.until = t; // the other keys first
        if (!s.key && kind === 'key' && !out.has(nameOf(provider, key))) trip(provider, key, key);
        return;
      }
      if ([provider, nameOf(provider, key)].some((n) => back.get(n)?.at >= claim?.at)) return; // sent before it came back
      if (kind === 'key') return void (out.has(nameOf(provider, key)) || trip(provider, key, key));
      const already = out.get(provider);
      if (already) return void (already.refused.add(key), already.tried.add(key)); // sent before it went out
      if (kind === 'empty') return trip(provider, null, key);
      const m = low.get(provider) ?? new Map();
      for (const [k, x] of m) if (t - x.at >= LOW_WINDOW_MS) m.delete(k);
      if (m.size === 0) onAlert('provider_balance_low', { provider });
      m.set(source, { at: t, need: ask });
      while (m.size > 16) m.delete(m.keys().next().value);
      low.set(provider, m);
      if (m.size < 2) return;
      // the smaller of the two latest: what both could not have, so nobody waits for more than was asked
      const need = [...m.values()].slice(-2).map((x) => x.need).filter(Boolean).sort((a, b) => a.max_tokens - b.max_tokens)[0] ?? null;
      low.delete(provider);
      trip(provider, null, key, need);
    },
    /** The model refused the try as malformed (400, 422): some take no answer of one token. */
    malformed(c) {
      if (c?.s) c.s.least = 16;
    },
    /** The try ended, with or without a word about the balance. */
    release(c) {
      if (c?.s?.trying === c) c.s.trying = null;
    },
    describe: () => [...out.values()].filter((s) => !s.quiet).map((s) => ({ provider: s.provider, scope: s.key ? 'key' : 'account', since: s.since })),
  };
}
