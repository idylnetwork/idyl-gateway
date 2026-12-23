// R-B4 (b) per-request usage records that carry no id of ours (policy 2026-12-15 (9): Tinfoil, matched by
// key + model + time). Pure functions: the Tinfoil provider module fetches GET /api/billing/requests (admin key) for the
// request's key (key_id) and model around forwarded_at, and passes the rows here. Its usageRecord() returns
// usageRecordResult(match): the usage, 'unmatchable' when `.ambiguous` is set (and alerts), else null.
// The ledger asks only once the export is final (TIME_MATCH_FINAL_MS after the forward) and only when no other
// request of ours on the same key and route was live within the skew (the key is shared by all users).
//
// A record matches only if it is the ONLY one for that key and model within TINFOIL_MATCH_SKEW_MS of our
// forwarded_at. Two or more candidates are ambiguous (parallel requests on one key): no match, `ambiguous` is
// reported so the caller can alert. The ledger asks only once the export is final, so an ambiguity never goes
// away: it cannot be matched safely, and policy 2026-12-15 (13) applies ("moves to R-B4 (c)/(d) 15 minutes
// after the forward instead of waiting 24 hours"): the provider module returns 'unmatchable' and the ledger applies (c)/(d) at once.
// No candidate yet (null) keeps waiting up to the (b) window. A wrong match is worse than none: "charge exactly
// that" (R-B4 b). The ledger also checks the matched usage for plausibility.
import { TINFOIL_MATCH_SKEW_MS } from './constants.js';

const isCount = (n) => Number.isSafeInteger(n) && n >= 0;

/**
 * @param {Array} requests rows of Tinfoil's export (pages' `requests`, concatenated)
 * @param {{ model: string, forwarded_at: number, api_key_name?: string }} req our request (api_key_name: the
 *   pool key's name, when the rows were not already fetched with key_id)
 * @returns {{ usage: { input_tokens, output_tokens, cached_input_tokens? } | null, record_id?: string, ambiguous?: number }}
 */
export function matchTinfoilRecord(requests, { model, forwarded_at, api_key_name } = {}, { skewMs = TINFOIL_MATCH_SKEW_MS } = {}) {
  if (!Array.isArray(requests) || typeof model !== 'string' || !Number.isSafeInteger(forwarded_at)) return { usage: null };
  const seen = new Set();
  const hits = [];
  for (const r of requests) {
    if (!r || typeof r.id !== 'string' || seen.has(r.id)) continue;
    seen.add(r.id); // the same record on two pages counts once
    if (r.model !== model) continue;
    if (api_key_name !== undefined && r.api_key_name !== api_key_name) continue;
    const at = typeof r.time === 'string' ? Date.parse(r.time) : NaN;
    if (!Number.isFinite(at) || Math.abs(at - forwarded_at) > skewMs) continue;
    hits.push(r);
  }
  if (hits.length !== 1) return hits.length ? { usage: null, ambiguous: hits.length } : { usage: null };
  const r = hits[0];
  if (!isCount(r.input_tokens) || !isCount(r.output_tokens) || !isCount(r.cached_input_tokens ?? 0) || (r.cached_input_tokens ?? 0) > r.input_tokens) return { usage: null };
  // input_tokens includes cached ones (charged at the offering's cached price), output_tokens includes reasoning (S7)
  return { usage: { input_tokens: r.input_tokens, output_tokens: r.output_tokens, ...(r.cached_input_tokens > 0 ? { cached_input_tokens: r.cached_input_tokens } : {}) }, record_id: r.id };
}

/**
 * What the provider module's usageRecord() returns for a match result: the usage; 'unmatchable' when ambiguous (policy (13):
 * the ledger then applies R-B4 (c)/(d) at once; valid because the ledger asks only once the export is final);
 * null when no record is there yet (keep waiting).
 */
export function usageRecordResult(match) {
  if (match?.usage) return match.usage;
  return match?.ambiguous ? 'unmatchable' : null;
}
