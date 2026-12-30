// Real Intel TDX quote verifier for G0 (spike S3). Wraps @phala/dcap-qvl (pure JavaScript, uses node:crypto for
// the ECDSA checks) and returns the report shape idyl-verify's G0 consumes:
//   { mrtd, rtmr0, rtmr1, rtmr2, rtmr3, report_data, tcb: { status, advisory_ids, tcb_evaluation_data_number,
//     out_of_date_since? } }   tcb_evaluation_data_number = min(TCB info's, QE identity's) of the collateral used.
// hex lowercase; status uses Intel's names; out_of_date_since (ms) only for OutOfDate / OutOfDateConfigurationNeeded.
// Fail closed: every failure throws a QuoteError (code 'g0_quote'); nothing is returned unless the quote, its
// certificate chain, the CRLs, the TCB info and the QE identity all verify at `now`.
//
// Collateral is supplied by the caller (collateralSource), so verification runs offline with a stored bundle;
// pccsCollateralSource() fetches it from a PCCS (Phala's or Intel's PCS) when online.
import { createRequire } from 'node:module';

export class QuoteError extends Error {
  constructor(message, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = 'QuoteError';
    this.code = 'g0_quote';
  }
}

const TEE_TYPE_TDX = 0x81;
const OUT_OF_DATE = new Set(['OutOfDate', 'OutOfDateConfigurationNeeded']);
const MAX_QUOTE_BYTES = 64 * 1024;

/** Load @phala/dcap-qvl from this directory's node_modules (see package.json here). Throws QuoteError if absent. */
export function loadDcapQvl() {
  try {
    return createRequire(import.meta.url)('@phala/dcap-qvl');
  } catch (e) {
    throw new QuoteError('dcap: @phala/dcap-qvl is not installed (npm ci in packages/idyl-verify/src/quote)', e);
  }
}

/** Collateral source that always returns the same stored bundle (offline). */
export const fixedCollateralSource = (collateral) => async () => collateral;

/** Collateral source that fetches from a PCCS / Intel PCS for each quote (network). */
export function pccsCollateralSource(url, { qvl = loadDcapQvl() } = {}) {
  return async (quote) => qvl.getCollateral(url ?? qvl.PHALA_PCCS_URL, quote);
}

/**
 * createDcapQuoteVerifier({ collateralSource, now, qvl }) → { verify(quoteHex) }
 *   collateralSource: async (quoteBytes: Buffer) => dcap-qvl collateral object (required)
 *   now: () => ms since epoch (default Date.now) or a fixed ms number; the time every validity window is checked at
 *   qvl: the @phala/dcap-qvl module (injectable for tests)
 */
export function createDcapQuoteVerifier({ collateralSource, now = Date.now, qvl } = {}) {
  if (typeof collateralSource !== 'function') throw new TypeError('dcap: collateralSource must be a function');
  const clock = typeof now === 'function' ? now : () => now;
  return {
    async verify(quoteHex) {
      const lib = qvl ?? loadDcapQvl();
      const raw = parseHex(quoteHex);
      const t = clock();
      if (!Number.isSafeInteger(t) || t <= 0) throw new QuoteError('dcap: bad clock');
      let collateral;
      try {
        collateral = await collateralSource(raw);
      } catch (e) {
        throw new QuoteError('dcap: collateral unavailable', e);
      }
      if (!collateral || typeof collateral !== 'object') throw new QuoteError('dcap: collateral missing');
      let vr;
      try {
        vr = lib.verify(raw, collateral, Math.floor(t / 1000));
      } catch (e) {
        throw new QuoteError(`dcap: quote refused: ${e?.message ?? e}`, e);
      }
      try {
        return toG0Report(lib, raw, collateral, vr);
      } catch (e) {
        if (e instanceof QuoteError) throw e;
        throw new QuoteError(`dcap: ${e?.message ?? e}`, e);
      }
    },
  };
}

/**
 * The report_data that a TDX quote says, hex, before anything of it is checked. Good for one thing: a quote that says something else than
 * what is asked for can be refused without the work of a whole check.
 */
export function claimedReportData(quoteHex) {
  return hx(tdBase(loadDcapQvl().Quote.parse(parseHex(quoteHex)).report).reportData, 64);
}

function parseHex(s) {
  if (typeof s !== 'string' || s.length === 0 || s.length % 2 || s.length > MAX_QUOTE_BYTES * 2 || !/^[0-9a-fA-F]+$/.test(s)) {
    throw new QuoteError('dcap: quote must be non-empty even-length hex');
  }
  return Buffer.from(s, 'hex');
}

const hx = (u8, len) => {
  const b = Buffer.from(u8 ?? []);
  if (b.length !== len) throw new QuoteError(`dcap: field length ${b.length}, expected ${len}`);
  return b.toString('hex');
};

function tdBase(report) {
  // td10 → TDReport10; td15 → { base: TDReport10 }; td15ex → { base: { base: TDReport10 } }
  if (report?.type === 'td10') return report.data;
  if (report?.type === 'td15') return report.data.base;
  if (report?.type === 'td15ex') return report.data.base.base;
  throw new QuoteError(`dcap: not a TDX report (${report?.type})`);
}

function toG0Report(lib, raw, collateral, vr) {
  const quote = lib.Quote.parse(raw);
  if (quote.header.teeType !== TEE_TYPE_TDX) throw new QuoteError('dcap: not a TDX quote');
  if (typeof vr?.status !== 'string' || !Array.isArray(vr.advisory_ids)) throw new QuoteError('dcap: verifier returned no status');
  const td = tdBase(vr.report);
  // A debug TD lets the host read its memory: refused here as well, not only inside the library (threat model O6).
  // TDATTRIBUTES bit 0 = DEBUG (Intel TDX module spec; byte 0 of the little-endian field).
  const attrs = Buffer.from(td.tdAttributes ?? []);
  if (attrs.length !== 8) throw new QuoteError('dcap: TD attributes missing');
  if (attrs[0] & 1) throw new QuoteError('dcap: debug TD refused');
  const tcb = { status: vr.status, advisory_ids: [...vr.advisory_ids], tcb_evaluation_data_number: evaluationDataNumber(collateral) };
  if (OUT_OF_DATE.has(vr.status)) tcb.out_of_date_since = outOfDateSince(lib, quote, collateral, td);
  return {
    mrtd: hx(td.mrTd, 48),
    rtmr0: hx(td.rtMr0, 48),
    rtmr1: hx(td.rtMr1, 48),
    rtmr2: hx(td.rtMr2, 48),
    rtmr3: hx(td.rtMr3, 48),
    report_data: hx(td.reportData, 64),
    tcb,
  };
}

// R-G6 min_tcb_evaluation_data_number: the Intel TCB evaluation the verdict rests on = the lower of the TCB info's and
// the QE identity's tcbEvaluationDataNumber in the collateral lib.verify just accepted (both Intel-signed).
function evaluationDataNumber(collateral) {
  let n;
  try {
    n = Math.min(JSON.parse(collateral.tcb_info).tcbEvaluationDataNumber, JSON.parse(collateral.qe_identity).tcbEvaluationDataNumber);
  } catch (e) {
    throw new QuoteError('dcap: collateral JSON', e);
  }
  if (!Number.isSafeInteger(n) || n < 0) throw new QuoteError('dcap: collateral has no tcbEvaluationDataNumber');
  return n;
}

// ---- out_of_date_since -------------------------------------------------------------------------------------------
// Definition (spike S3): for each TCB component that the verified collateral rates OutOfDate
// (platform level in tcbInfo.tcbLevels, TDX module level in tcbInfo.tdxModuleIdentities, QE level in
// qeIdentity.tcbLevels), the date it became out of date = the earliest tcbDate in that component's list that is later
// than the tcbDate of the level the platform matched (= the TCB recovery that superseded it). out_of_date_since = the
// earliest of those dates (ms). Only called after lib.verify accepted the same collateral strings, so the JSON parsed
// here is Intel-signed. If no component explains the OutOfDate status, throw (fail closed).

const ms = (d) => {
  const v = Date.parse(d);
  if (!Number.isFinite(v)) throw new QuoteError(`dcap: bad tcbDate ${d}`);
  return v;
};

function supersededAt(levels, matched) {
  const m = ms(matched.tcbDate);
  let best = null;
  for (const l of levels) {
    const d = ms(l.tcbDate);
    if (d > m && (best === null || d < best)) best = d;
  }
  if (best === null) throw new QuoteError('dcap: OutOfDate level with no later TCB level');
  return best;
}

const geq = (actual, required, start = 0) => {
  for (let i = start; i < actual.length; i++) if (actual[i] < required[i]) return false;
  return true;
};

function outOfDateSince(lib, quote, collateral, td) {
  const tcbInfo = lib.TcbInfo.fromJSON(collateral.tcb_info);
  tcbInfo.canonicalizeTcbLevels();
  const qeId = JSON.parse(collateral.qe_identity);
  const auth = quote.authData.intoV3();
  const chain = collateral.pck_certificate_chain != null
    ? lib.utils.extractCerts(Buffer.from(collateral.pck_certificate_chain, 'utf-8'))
    : lib.utils.extractCerts(Buffer.from(auth.certificationData.body));
  const ext = lib.utils.getIntelExtension(chain[0]);
  const cpuSvn = [...lib.utils.getCpuSvn(ext)];
  const pceSvn = lib.utils.getPceSvn(ext);
  const teeTcbSvn = [...td.teeTcbSvn];
  const since = [];

  // Platform level (same matching rule as dcap-qvl / Intel QVL).
  const plat = tcbInfo.tcbLevels.find((l) => pceSvn >= l.tcb.pcesvn
    && geq(cpuSvn, l.tcb.sgxtcbcomponents.map((c) => c.svn))
    && geq(teeTcbSvn, l.tcb.tdxtcbcomponents.map((c) => c.svn), teeTcbSvn[1] > 0 ? 2 : 0));
  if (!plat) throw new QuoteError('dcap: no platform TCB level');
  if (OUT_OF_DATE.has(plat.tcbStatus)) since.push(supersededAt(tcbInfo.tcbLevels, plat));

  // TDX module level (module version teeTcbSvn[1] > 0).
  if (teeTcbSvn[1] > 0) {
    const want = `TDX_${teeTcbSvn[1].toString(16).toUpperCase().padStart(2, '0')}`;
    const ident = (tcbInfo.tdxModuleIdentities ?? []).find((i) => i.id.toUpperCase() === want);
    const mod = ident?.tcbLevels.find((l) => teeTcbSvn[0] >= l.tcb.isvsvn);
    if (!mod) throw new QuoteError('dcap: no TDX module TCB level');
    if (OUT_OF_DATE.has(mod.tcbStatus)) since.push(supersededAt(ident.tcbLevels, mod));
  }

  // QE level.
  const qeIsvSvn = Buffer.from(auth.qeReport).readUInt16LE(258); // SGX REPORT body: ISVSVN at offset 258
  const qe = qeId.tcbLevels.find((l) => qeIsvSvn >= l.tcb.isvsvn);
  if (!qe) throw new QuoteError('dcap: no QE TCB level');
  if (OUT_OF_DATE.has(qe.tcbStatus)) since.push(supersededAt(qeId.tcbLevels, qe));

  if (since.length === 0) throw new QuoteError('dcap: OutOfDate status not explained by any TCB component');
  return Math.min(...since);
}
