// FAKE quote: a stand-in for a TDX quote, for local tests and Integration 1 ("simulated quote"). It
// proves nothing. idyl-verify accepts it only with an explicitly injected fake quote verifier; the real verifier
// (dcap-qvl, spike S3) refuses it. Format: hex of "IDYL-FAKE-QUOTE\0" ‖ canonical JSON
//   { mrtd, rtmr0, rtmr1, rtmr2, rtmr3, report_data (hex64), status, advisory_ids, out_of_date_since? }
import { canonicalBytes } from './canonical.js';
import { concat, hex } from './bytes.js';
import { ProtocolError } from './errors.js';

const MAGIC = Buffer.from('IDYL-FAKE-QUOTE\0');

export function makeFakeQuote(q) {
  return hex(concat(MAGIC, canonicalBytes(q)));
}

/** Parse a fake quote into the quote-verifier report shape idyl-verify expects. Throws ProtocolError('g0_quote'). */
export function parseFakeQuote(quoteHex) {
  const b = Buffer.from(String(quoteHex), 'hex');
  if (!b.subarray(0, MAGIC.length).equals(MAGIC)) throw new ProtocolError('g0_quote', 'not a fake quote');
  try {
    const q = JSON.parse(b.subarray(MAGIC.length).toString('utf8'));
    return { mrtd: q.mrtd, rtmr0: q.rtmr0, rtmr1: q.rtmr1, rtmr2: q.rtmr2, rtmr3: q.rtmr3, report_data: q.report_data, tcb: { status: q.status, advisory_ids: q.advisory_ids, out_of_date_since: q.out_of_date_since } };
  } catch {
    throw new ProtocolError('g0_quote', 'fake quote: bad JSON');
  }
}
