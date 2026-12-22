// TCB policy (R-G6): one written policy for G0 (client) and G4 (gateway). It ships inside the signed release list
// and the signed AcceptedList, so changing it needs the release key. Outside it → fail closed.
//
// Policy (all fields required except amd_sev_snp):
//   { v: 1, version: n                    the policy's own version: the same policy (same version, same content) ships
//                                          in both lists, and the gateway names it in the evidence bundle
//     accept_status: [status...]          statuses accepted outright
//     accept_advisories: ['*'] | [id...]  advisory ids a quote may carry ('*' = any; [] = none)
//     out_of_date_grace_days: n,          OutOfDate is accepted for n days after the Intel TCB recovery that made the
//                                          platform's level out of date (0 = never)
//     min_tcb_evaluation_data_number: n,  collateral older than this Intel TCB evaluation is refused (0 = no minimum)
//     amd_sev_snp?: {...},                v0.3, optional: the AMD SEV-SNP minimum (see evalSnpTcb below)
//     provider_grace?: { tinfoil?, near?, phala?, gateway?: { since, until } } }
//                                          v0.5, optional: a signed extension per provider (gateway = IDYL's own) for
//                                          one TCB update: a machine of that provider in grace stays accepted until
//                                          `until` when it is later than the normal grace end. Intel: only a machine made
//                                          OutOfDate by that update or a later one (out_of_date_since >= since), so an
//                                          extension never revives a machine already out of date before it; AMD: the
//                                          floor is amd_sev_snp.previous (policy 2026-12-16)
// Report (from the quote verifier, e.g. dcap-qvl):
//   { status, advisory_ids: [id...], out_of_date_since?: ms, tcb_evaluation_data_number?: n }
//   out_of_date_since = for each part rated OutOfDate, the earliest tcbDate later than its matched level's tcbDate
//   (the recovery that superseded it), earliest across parts (spike S3); required for grace.
import { T, check } from './schema.js';
import { ProtocolError } from './errors.js';

/** Intel TCB statuses. */
export const TCB_STATUS = Object.freeze(['UpToDate', 'SWHardeningNeeded', 'ConfigurationNeeded', 'ConfigurationAndSWHardeningNeeded', 'OutOfDate', 'OutOfDateConfigurationNeeded', 'TDRelaunchAdvised', 'TDRelaunchAdvisedConfigurationNeeded', 'Revoked']);
const DAY = 86_400_000;

export const TcbPolicy = T.obj({
  v: T.lit(1),
  version: T.int(1),
  // OutOfDate* only through the grace rule, Revoked never.
  accept_status: T.arr(T.oneOf('UpToDate', 'SWHardeningNeeded', 'ConfigurationNeeded', 'ConfigurationAndSWHardeningNeeded'), 16),
  accept_advisories: T.arr(T.nonEmpty(64), 256),
  out_of_date_grace_days: T.int(0, 365),
  min_tcb_evaluation_data_number: T.int(0),
  amd_sev_snp: T.opt((v, p) => SnpPolicy(v, p)), // v0.3, see below
  provider_grace: T.opt((v, p) => ProviderGrace(v, p)), // v0.5, see above
});
/** Who a signed grace extension may name (the providers, and IDYL's own gateway for G0). */
export const GRACE_SUBJECTS = Object.freeze(['tinfoil', 'near', 'phala', 'gateway']);
const Extension = T.obj({ since: T.int(1), until: T.int(1) });
const ProviderGrace = T.obj(Object.fromEntries(GRACE_SUBJECTS.map((k) => [k, T.opt(Extension)])));
/**
 * The end of a grace that a signed extension may lengthen: max(normal end, provider_grace[subject].until). since: the
 * Intel out_of_date_since (the extension applies only from its own update on), or null for AMD (floor: previous).
 */
const graceEnd = (policy, subject, normalEnd, since = null) => {
  const ext = subject != null && Object.hasOwn(policy.provider_grace ?? {}, subject) ? policy.provider_grace[subject] : undefined;
  if (!ext || (since !== null && since < ext.since)) return normalEnd;
  return ext.until > normalEnd ? ext.until : normalEnd;
};

/**
 * Default (policy 2026-12-16, replacing the 2026-12-15 pilot default): UpToDate only, as the reference client accepts
 * TDX quotes; after an Intel TCB recovery a machine whose level it superseded (OutOfDate, out_of_date_since = the
 * recovery's date) is accepted for 3 days of grace, with an alert at once (the gateway's grace alerts), then refused.
 * Longer, or SWHardeningNeeded, only as an explicit value the signer writes into a list's tcb_policy (sign.mjs --tcb).
 * version 3: the content changed (1: UpToDate + SWHardeningNeeded + 30 days; 2: UpToDate only, no grace, never signed
 * into a release). accept_advisories ['*'] as before (an UpToDate quote carries none).
 */
export const DEFAULT_TCB_POLICY = Object.freeze({ v: 1, version: 3, accept_status: ['UpToDate'], accept_advisories: ['*'], out_of_date_grace_days: 3, min_tcb_evaluation_data_number: 0 });

/**
 * evalTcb(policy, report, now, subject?) → { ok: true, grace: bool, grace_until? } | { ok: false, reason }. subject: the
 * provider ('tinfoil' | 'near' | 'phala') or 'gateway' (G0), for its signed grace extension (provider_grace).
 * reasons: 'policy' (malformed policy), 'report' (malformed report), 'revoked', 'collateral', 'status', 'advisory', 'grace_expired',
 * 'grace_unknown'. Never throws.
 */
export function evalTcb(policy, report, now = Date.now(), subject = null) {
  try { check(TcbPolicy, policy, 'tcb_policy'); } catch { return { ok: false, reason: 'policy' }; }
  if (!report || !TCB_STATUS.includes(report.status) || !Array.isArray(report.advisory_ids) || report.advisory_ids.some((a) => typeof a !== 'string')) return { ok: false, reason: 'report' };
  const { status, advisory_ids: adv } = report;
  if (policy.min_tcb_evaluation_data_number > 0 && !(Number.isSafeInteger(report.tcb_evaluation_data_number) && report.tcb_evaluation_data_number >= policy.min_tcb_evaluation_data_number)) return { ok: false, reason: 'collateral' };
  if (status === 'Revoked') return { ok: false, reason: 'revoked' };
  const anyAdv = policy.accept_advisories.includes('*');
  if (!anyAdv && adv.some((a) => !policy.accept_advisories.includes(a))) return { ok: false, reason: 'advisory' };
  if (policy.accept_status.includes(status)) return { ok: true, grace: false };
  if (status === 'OutOfDate' && (policy.out_of_date_grace_days > 0 || graceEnd(policy, subject, 0, report.out_of_date_since ?? Number.MAX_SAFE_INTEGER) > 0)) {
    const since = report.out_of_date_since;
    if (!Number.isSafeInteger(since) || since > now) return { ok: false, reason: 'grace_unknown' };
    const until = graceEnd(policy, subject, since + policy.out_of_date_grace_days * DAY, since);
    return now <= until ? { ok: true, grace: true, grace_until: until } : { ok: false, reason: 'grace_expired' };
  }
  return { ok: false, reason: 'status' };
}

// ---- AMD SEV-SNP (v0.3, policy 2026-12-15 "Tinfoil's AMD SEV-SNP machines are accepted": IDYL's signed TCB
// policy gains an AMD field). Optional field of the TCB policy:
//   amd_sev_snp: {
//     min_tcb: { milan?: TCB, genoa?: TCB, turin?: TCB + fmc_spl }   minimum security patch level per component of
//              the report's REPORTED_TCB, per CPU product (AMD numbers patch levels per product). TCB =
//              { bl_spl, tee_spl, snp_spl, ucode_spl }; Turin also has fmc_spl. A product not listed is refused.
//     min_guest_svn: n                                               minimum GUEST_SVN
//     forbid_policy_bits: [name...]   guest policy bits that must be 0 ('debug' is always forbidden, listed or not)
//     require_policy_bits: [name...]  guest policy bits that must be 1 }
// Without amd_sev_snp the policy says nothing about SNP: evalSnpTcb answers { ok: false, reason: 'no_snp_policy' } and
// the provider check (G4) applies the interim rule (Tinfoil's signed platform endorsement minimum).
// Compatibility: the policy shape is closed, so a v0.2 reader refuses a list carrying amd_sev_snp; sign such a list
// only once every client and gateway reads v0.3.

/** Guest policy bits (AMD SEV-SNP ABI, GUEST_POLICY). Bits 0-15 are the ABI version, bit 17 is reserved (1). */
export const SNP_POLICY_BITS = Object.freeze({ smt: 16, migrate_ma: 18, debug: 19, single_socket: 20, cxl_allow: 21, mem_aes_256_xts: 22, rapl_dis: 23, ciphertext_hiding: 24, page_swap_disable: 25 });
const SPL = T.int(0, 255);
const BitName = T.oneOf(...Object.keys(SNP_POLICY_BITS));
const Tcb = T.obj({ bl_spl: SPL, tee_spl: SPL, snp_spl: SPL, ucode_spl: SPL });
const TurinTcb = T.obj({ fmc_spl: SPL, bl_spl: SPL, tee_spl: SPL, snp_spl: SPL, ucode_spl: SPL });
const MinTcb = T.obj({ milan: T.opt(Tcb), genoa: T.opt(Tcb), turin: T.opt(TurinTcb) });
export const SnpPolicy = T.obj({
  min_tcb: MinTcb,
  // v0.5, optional: the minimum in force before the signer raised min_tcb (an AMD TCB update), accepted as a grace
  // until `until` (sign.mjs --snp-grace-from: the old minimum, until = signing time + the default grace days)
  previous: T.opt(T.obj({ min_tcb: MinTcb, until: T.int(1) })),
  min_guest_svn: T.int(0, 0xffffffff),
  forbid_policy_bits: T.arr(BitName, 16),
  require_policy_bits: T.arr(BitName, 16),
});

/**
 * snpProduct(family, model) → 'milan' | 'genoa' | 'turin' | null (CPUID family and model as in the report).
 * Family 19h: models 00h-0Fh Milan; 10h-1Fh and A0h-AFh Genoa (incl. Bergamo, Siena). Family 1Ah: models 00h-1Fh Turin.
 * Anything else is unknown (fail closed).
 */
export function snpProduct(family, model) {
  if (!Number.isInteger(model) || model < 0 || model > 0xff) return null;
  if (family === 0x19) return model <= 0x0f ? 'milan' : (model >= 0x10 && model <= 0x1f) || (model >= 0xa0 && model <= 0xaf) ? 'genoa' : null;
  if (family === 0x1a) return model <= 0x1f ? 'turin' : null;
  return null;
}

/** Report versions whose layout this parser knows (ABI: v3 added CPUID family/model; v5 the mitigation vectors). */
export const SNP_REPORT_VERSIONS = Object.freeze([3, 4, 5]);

/**
 * parseSnpReport(bytes) → { version, guest_svn, policy (BigInt), family, model, product, reported_tcb, current_tcb,
 * committed_tcb, launch_tcb } from a raw SEV-SNP ATTESTATION_REPORT (AMD SEV-SNP ABI; 1184 bytes). Only report
 * versions 3-5 (they carry the CPU family and model) and the products snpProduct knows are accepted: anything else
 * throws (fail closed). TCB_VERSION layout: Turin: fmc, bl, tee, snp at bytes 0-3, microcode at byte 7; Milan and
 * Genoa: bl, tee at bytes 0-1, snp at byte 6, microcode at byte 7.
 * Parses only: the caller must first verify the report's signature with the VCEK and check that REPORTED_TCB equals
 * the TCB in the VCEK certificate's extensions (the verifier's job: Tinfoil's or provider-tee's); otherwise nothing
 * here proves anything. Throws ProtocolError('bad_request') on a malformed or unknown report.
 */
export function parseSnpReport(bytes) {
  const b = Buffer.from(bytes);
  if (b.length !== 0x4a0) throw new ProtocolError('bad_request', 'snp report: length');
  const version = b.readUInt32LE(0x00);
  if (!SNP_REPORT_VERSIONS.includes(version)) throw new ProtocolError('bad_request', 'snp report: unknown version');
  const family = b[0x188];
  const model = b[0x189];
  const product = snpProduct(family, model);
  if (!product) throw new ProtocolError('bad_request', 'snp report: unknown CPU family or model');
  const tcb = (off) => {
    const t = b.subarray(off, off + 8);
    return product === 'turin' ? { fmc_spl: t[0], bl_spl: t[1], tee_spl: t[2], snp_spl: t[3], ucode_spl: t[7] } : { bl_spl: t[0], tee_spl: t[1], snp_spl: t[6], ucode_spl: t[7] };
  };
  return { version, guest_svn: b.readUInt32LE(0x04), policy: b.readBigUInt64LE(0x08), family, model, product, reported_tcb: tcb(0x180), current_tcb: tcb(0x38), committed_tcb: tcb(0x1e0), launch_tcb: tcb(0x1f0) };
}

/**
 * evalSnpTcb(tcbPolicy, facts, now?, subject?) → { ok: true, grace?, grace_until? } | { ok: false, reason }. facts: parseSnpReport's output, or the same
 * fields from a verifier that checked the report (see parseSnpReport: signature and VCEK TCB first):
 * { family, model, guest_svn, policy: BigInt | '0x…', reported_tcb } where reported_tcb has exactly the components
 * of the product (fmc_spl on Turin only). reasons: 'policy' (malformed TCB policy), 'no_snp_policy', 'report'
 * (malformed facts, unknown product, or TCB components that do not match the product), 'product_not_accepted',
 * 'tcb:<component>', 'guest_svn', 'debug', 'policy_bit:<name>', 'grace_expired'. Never throws. A report below min_tcb but at
 * or above amd_sev_snp.previous.min_tcb (v0.5) is accepted in grace until previous.until, or the subject's signed
 * provider_grace when later (policy 2026-12-16: 3 days after an AMD TCB update).
 */
export function evalSnpTcb(tcbPolicy, facts, now = Date.now(), subject = null) {
  try { check(TcbPolicy, tcbPolicy, 'tcb_policy'); } catch { return { ok: false, reason: 'policy' }; }
  const p = tcbPolicy.amd_sev_snp;
  if (!p) return { ok: false, reason: 'no_snp_policy' };
  let bits;
  try { bits = typeof facts?.policy === 'bigint' ? facts.policy : /^0x[0-9a-f]{1,16}$/i.test(facts?.policy ?? '') ? BigInt(facts.policy) : null; } catch { bits = null; }
  const product = Number.isInteger(facts?.family) && Number.isInteger(facts?.model) ? snpProduct(facts.family, facts.model) : null;
  const t = facts?.reported_tcb;
  const comps = product === 'turin' ? ['fmc_spl', 'bl_spl', 'tee_spl', 'snp_spl', 'ucode_spl'] : ['bl_spl', 'tee_spl', 'snp_spl', 'ucode_spl'];
  const spl = (x) => Number.isInteger(x) && x >= 0 && x <= 255;
  if (!product || bits === null || bits < 0n || bits >= 1n << 64n || !Number.isSafeInteger(facts.guest_svn) || !t || typeof t !== 'object'
    || Object.keys(t).length !== comps.length || !comps.every((k) => spl(t[k]))) return { ok: false, reason: 'report' };
  const min = p.min_tcb[product];
  if (!min) return { ok: false, reason: 'product_not_accepted' };
  const below = comps.find((k) => t[k] < min[k]);
  let grace = null;
  if (below) {
    const prev = p.previous?.min_tcb?.[product];
    if (!prev || comps.some((k) => t[k] < prev[k])) return { ok: false, reason: `tcb:${below}` };
    grace = graceEnd(tcbPolicy, subject, p.previous.until);
  }
  if (facts.guest_svn < p.min_guest_svn) return { ok: false, reason: 'guest_svn' };
  const bit = (name) => ((bits >> BigInt(SNP_POLICY_BITS[name])) & 1n) === 1n;
  if (bit('debug')) return { ok: false, reason: 'debug' };
  for (const n of p.forbid_policy_bits) if (bit(n)) return { ok: false, reason: `policy_bit:${n}` };
  for (const n of p.require_policy_bits) if (!bit(n)) return { ok: false, reason: `policy_bit:${n}` };
  if (grace !== null) return now <= grace ? { ok: true, grace: true, grace_until: grace } : { ok: false, reason: 'grace_expired' };
  return { ok: true };
}
