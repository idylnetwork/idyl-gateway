// R-B6 bill adapters: turn each provider's billing data into reconcile() input
// [{ provider, provider_key_id, billed_usd_micro }] for one period [from, to).
// Facts from spike S7 (provider billing, 2026-12-15):
// - Tinfoil: GET https://api.tinfoil.sh/api/billing/requests (admin key) returns pages { requests, next_cursor? };
//   per request id, time, api_key (masked), model, input_tokens (cached included), cached_input_tokens,
//   output_tokens (reasoning included); api_key_name is from Tinfoil's docs (read 2026-12-15), not from S7.
//   No cost field: the cost is tokens × Tinfoil's per-model prices, which the operator passes in (µUSD per
//   million tokens; cached input may be cheaper). Per-request extras (e.g. web search) are not in the export;
//   IDYL uses none (policy 2026-12-15 (11): model Q&A only, the Tinfoil route refuses extras), so the export
//   covers the whole bill. Keys are named by api_key_name; ours
//   are the provider module's key ids (first 16 hex of sha256(key)), so the operator passes the mapping.
//   `time` is probably the request start, our finished_at its end: a request across the period edge can show
//   a gap one day and the opposite gap the next (noise, never a hidden loss over both days).
// - Phala, NEAR AI: no billing export or API known yet. Accepted (policy 2026-12-15 (10)): the operator copies the period's total per key into a totals file; the adapter checks
//   the period and converts USD to µUSD.
// Money is never rounded down: a total that is not a whole µUSD rounds up (more alerts, never a missed loss).

import { LedgerError } from './errors.js';

const bad = (msg) => new LedgerError('bad_bill', msg);
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
// Lowest price taken (µUSD per million tokens = $0.001/M): catches a file written in USD instead of µUSD.
export const MIN_PRICE_MICRO_PER_MILLION = 1000;
const KEY_ID = /^[0-9a-f]{16}$/; // the provider module's key id
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
// Only full ISO times with a zone: Date.parse reads looser strings as local time.
function isoMs(x) {
  if (typeof x !== 'string' || !ISO.test(x)) return NaN;
  const ms = Date.parse(x);
  // Date.parse rolls impossible dates over (02-30 → 03-02): the calendar date and time must read back the same.
  const zone = x.endsWith('Z') ? 0 : (x.at(-6) === '-' ? -1 : 1) * (Number(x.slice(-5, -3)) * 60 + Number(x.slice(-2)));
  const local = new Date(ms + zone * 60_000).toISOString();
  return Number.isFinite(ms) && local.slice(0, 16) === x.slice(0, 16) ? ms : NaN;
}
const safe = (n, what) => {
  if (!Number.isSafeInteger(n)) throw bad(`${what}: amount too large`);
  return n;
};

function period(from, to) {
  const f = isoMs(from);
  const t = isoMs(to);
  if (!Number.isFinite(f) || !Number.isFinite(t) || f >= t) throw bad('from/to must be ISO times with from < to');
  return [f, t];
}

function keyIdChecked(id, what) {
  if (typeof id !== 'string' || !KEY_ID.test(id)) throw bad(`${what}: provider_key_id must be the provider module's key id (16 lowercase hex)`);
  return id;
}

/** Price per million tokens in µUSD (integer). */
function priceOf(prices, model) {
  const p = Object.hasOwn(prices, model) ? prices[model] : undefined;
  const ok = (v) => isCount(v) && v >= MIN_PRICE_MICRO_PER_MILLION;
  if (!p || !ok(p.input) || !ok(p.output) || (p.cached_input !== undefined && !ok(p.cached_input))) {
    throw bad(`no valid price for model ${JSON.stringify(model)} (need integer µUSD per million: input, output, cached_input? each ≥ ${MIN_PRICE_MICRO_PER_MILLION})`);
  }
  return { input: BigInt(p.input), cached: BigInt(p.cached_input ?? p.input), output: BigInt(p.output) };
}

/**
 * Tinfoil: the export as fetched, { query: { start, end }, pages: [{ cursor, requests, next_cursor? }] } (pages = every
 * page of GET /api/billing/requests in order, each with the cursor it was fetched with: null for the first), the period, Tinfoil's prices per model, and keys:
 * { [api_key_name]: provider_key_id }. The fetched range must cover the period and the page set must be complete
 * (each page's cursor is the previous page's next_cursor; only the last has none). A request whose key name is not mapped, or whose model has no price,
 * is an error (never silently left out of the bill).
 */
export function tinfoilBills(exported, { from, to, prices, keys }) {
  const [f, t] = period(from, to);
  if (!prices || typeof prices !== 'object') throw bad('prices required');
  if (!keys || typeof keys !== 'object') throw bad('keys required ({ api_key_name: provider_key_id })');
  // The export records its query: only start and end. A model or key_id filter would make the bill too low.
  const q = exported?.query;
  if (!q || typeof q !== 'object' || Object.keys(q).sort().join() !== 'end,start') throw bad('the export\'s query must be exactly { start, end } (no model or key_id filter)');
  const s0 = isoMs(q.start);
  const e0 = isoMs(q.end);
  if (!Number.isFinite(s0) || !Number.isFinite(e0) || s0 >= f || e0 <= t) throw bad('the export\'s start/end must be ISO times strictly outside the period (Tinfoil\'s edge semantics are unverified: fetch a margin)');
  const list = exported.pages;
  if (!Array.isArray(list) || list.length === 0) throw bad('pages required');
  const followed = new Set();
  list.forEach((page, i) => {
    const last = i === list.length - 1;
    const linked = i === 0 ? page?.cursor === null : page?.cursor === list[i - 1].next_cursor;
    if (!page || !linked || (last ? page.next_cursor !== undefined && page.next_cursor !== null : typeof page.next_cursor !== 'string' || followed.has(page.next_cursor))) {
      throw bad('incomplete export: pages must chain by cursor (first null, each = the previous next_cursor), the last without next_cursor');
    }
    if (!last) followed.add(page.next_cursor);
  });
  const seen = new Map();
  const masks = new Map(); // api_key_name → masked api_key
  const sums = new Map(); // provider_key_id → BigInt µUSD × 1e6
  for (const page of list) {
    if (!page || !Array.isArray(page.requests)) throw bad('each page needs a requests array');
    for (const r of page.requests) {
      if (!r || typeof r.id !== 'string' || typeof r.model !== 'string' || typeof r.api_key_name !== 'string') throw bad('request needs id, model, api_key_name');
      if (![r.input_tokens, r.cached_input_tokens, r.output_tokens].every(isCount) || r.cached_input_tokens > r.input_tokens) {
        throw bad(`request ${r.id}: token counts must be integers ≥ 0 with cached_input_tokens ≤ input_tokens`);
      }
      const at = isoMs(r.time);
      if (!Number.isFinite(at)) throw bad(`request ${r.id}: bad time`);
      if (at < s0 || at > e0) throw bad(`request ${r.id}: time outside the export's query range`);
      const sig = `${r.time}|${r.api_key_name}|${r.model}|${r.input_tokens}|${r.cached_input_tokens}|${r.output_tokens}`;
      if (seen.has(r.id)) {
        if (seen.get(r.id) !== sig) throw bad(`request ${r.id} appears twice with different contents`);
        continue; // the same record on two overlapping pages counts once
      }
      seen.set(r.id, sig); // checked before the period filter: a conflicting copy outside the period is refused too
      if (at < f || at >= t) continue;
      // Key names are labels: two keys with one name would merge their bills. The masked key tells them apart.
      if (typeof r.api_key !== 'string' || !r.api_key) throw bad(`request ${r.id}: api_key (masked) required`);
      if (masks.has(r.api_key_name) && masks.get(r.api_key_name) !== r.api_key) throw bad(`key name ${JSON.stringify(r.api_key_name)} is used by two keys`);
      masks.set(r.api_key_name, r.api_key);
      if (!Object.hasOwn(keys, r.api_key_name)) throw bad(`key name ${JSON.stringify(r.api_key_name)} has no provider_key_id mapping`);
      const id = keyIdChecked(keys[r.api_key_name], 'tinfoil');
      const p = priceOf(prices, r.model);
      const cached = BigInt(r.cached_input_tokens);
      const cost = (BigInt(r.input_tokens) - cached) * p.input + cached * p.cached + BigInt(r.output_tokens) * p.output;
      sums.set(id, (sums.get(id) ?? 0n) + cost);
    }
  }
  for (const name of Object.keys(keys)) {
    const id = keyIdChecked(keys[name], 'tinfoil');
    if (!sums.has(id)) sums.set(id, 0n); // every mapped key gets a row, 0 when nothing was billed
  }
  return [...sums].sort(([a], [b]) => a.localeCompare(b)).map(([provider_key_id, s]) => ({
    provider: 'tinfoil',
    provider_key_id,
    billed_usd_micro: safe(Number((s + 999_999n) / 1_000_000n), provider_key_id),
  }));
}

/** "12.3456789" → µUSD, rounded up. Strings only (no floats in money). */
export function usdToMicro(usd) {
  if (typeof usd !== 'string' || !/^\d{1,9}(\.\d+)?$/.test(usd)) throw bad(`usd must be a decimal string, got ${JSON.stringify(usd)}`);
  const [whole, frac = ''] = usd.split('.');
  const head = BigInt(whole) * 1_000_000n + BigInt((frac.slice(0, 6) + '000000').slice(0, 6));
  return Number(/[1-9]/.test(frac.slice(6)) ? head + 1n : head);
}

/**
 * Phala, NEAR AI (no export known, S7): totals copied from the dashboard,
 * { provider, from, to, totals: [{ provider_key_id, usd: "1.234567" }] }. The file's period must be the run's.
 */
export function manualBills(provider, doc, { from, to }) {
  period(from, to);
  if (!doc || doc.provider !== provider) throw bad(`totals file is not for ${provider}`);
  if (isoMs(doc.from) !== isoMs(from) || isoMs(doc.to) !== isoMs(to)) {
    throw bad(`${provider} totals cover ${doc.from}–${doc.to}, not the run's ${from}–${to}`);
  }
  if (!Array.isArray(doc.totals) || doc.totals.length === 0) throw bad('totals: one entry per key required ("0" for a key billed nothing)');
  const sums = new Map();
  for (const x of doc.totals) {
    const id = keyIdChecked(x?.provider_key_id, provider);
    sums.set(id, safe((sums.get(id) ?? 0) + usdToMicro(x.usd), id));
  }
  return [...sums].sort(([a], [b]) => a.localeCompare(b)).map(([provider_key_id, billed_usd_micro]) => ({ provider, provider_key_id, billed_usd_micro }));
}

/**
 * Every key IDYL holds must have a bill row (the provider module's key ids per provider: { provider: [key id, ...] }). A missing
 * provider or key would read as billed 0 and hide a loss, so it is refused.
 */
export function requireKeys(bills, known) {
  if (!known || typeof known !== 'object') throw bad('known keys required');
  const have = new Set(bills.map((b) => `${b.provider}\n${b.provider_key_id}`));
  const missing = [];
  for (const provider of Object.keys(known)) {
    if (!Array.isArray(known[provider])) throw bad(`known keys for ${provider} must be a list`);
    for (const id of known[provider]) if (!have.has(`${provider}\n${keyIdChecked(id, provider)}`)) missing.push(`${provider}:${id}`);
  }
  if (missing.length) throw bad(`no bill for ${missing.join(', ')}`);
  return bills;
}

export const phalaBills = (doc, opts) => manualBills('phala', doc, opts);
export const nearBills = (doc, opts) => manualBills('near', doc, opts);

/**
 * The bills file carries its period: { from, to, bills }. Returns the bills when the period is exactly the run's
 * (bills from another day would make the bill too low and hide a loss); throws otherwise.
 */
export function billsFor(doc, from, to) {
  const ms = (x) => (typeof x === 'number' ? x : isoMs(x));
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.bills)) throw bad('bills file must be { from, to, bills }');
  const [a, b, c, d] = [isoMs(doc.from), isoMs(doc.to), ms(from), ms(to)]; // the file: ISO strings only
  if (![a, b, c, d].every(Number.isFinite) || a !== c || b !== d) throw bad(`bills cover ${doc.from}–${doc.to}, not the run's period`);
  return doc.bills;
}
