// Boot of the ledger for the gateway (src/main.js), kept apart so a test runs it against the ledger's real
// openLedger with an in-process anchor. The ledger's alerts are logged and counted by type (section 10), never with
// text.

import { openLedger } from '../../ledger/src/index.js';

/** The ledger's view of an offering (prices, default max_tokens, optional input margin), or null. */
export function ledgerOffering(o) {
  if (!o) return null;
  return {
    id: o.id,
    price_in: o.price_in,
    price_out: o.price_out,
    ...(o.price_cached !== undefined ? { price_cached: o.price_cached } : {}), // cached input (R-B2); absent = price_in
    default_max_tokens: o.default_max_tokens,
    ...(['image', 'speech', 'captcha', 'search', 'order'].includes(o.kind) ? { kind: o.kind } : {}), // a picture (pictures.js), a recording (dictation.js) or a captcha (captcha.js): charged whole or not at all; an order (studio.js) has its own way in the ledger
    routes: o.routes, // policy (14): R-B4 (c) for restored reservations without a forward mark (fastest measured route)
    ...(o.kind === 'order' ? { usual: o.usual } : {}), // what it costs us as a rule, in the unit of price_out
    ...(o.input_margin_permille !== undefined ? { input_margin_permille: o.input_margin_permille } : {}),
  };
}

/** Route the ledger's onAlert({ type, ... }) into fixed counters and log lines (G5: type only). */
export function alertSink({ counters, log }) {
  return (e) => {
    const type = typeof e?.type === 'string' ? e.type : 'unknown';
    counters.inc('alert', type); // unknown types are dropped and counted as dropped_field
    if (type === 'restart_with_held_reservations') counters.inc('restarts_with_held_reservations');
    log('alert', { alert: type });
  };
}

/**
 * @param {object} o
 * @param {string} o.dir          the ledger's directory on the encrypted volume
 * @param {object} o.anchor       the ledger's anchor client (attestedAnchor in the CVM, R-G3.6; httpAnchor only where
 *                                its guard allows it)
 * @param {Map}    o.catalog      loadCatalog() result
 * @param {object} o.providers    provider-tee (usageRecord for R-B4 recovery)
 * @param {string} o.bootId       this boot's id (R-G2)
 * @param {boolean} o.genesis     first boot of the first release only: the ledger creates the writer (measured config)
 */
export function bootLedger({ dir, anchor, catalog, providers, bootId, genesis = false, counters, log, ...rest }) {
  return openLedger({
    dir,
    anchor,
    catalog: { offering: (id) => ledgerOffering(catalog.get(id)) }, // The ledger needs it synchronous
    providers,
    bootId,
    genesis: genesis === true,
    onAlert: alertSink({ counters, log }),
    ...rest,
  });
}
