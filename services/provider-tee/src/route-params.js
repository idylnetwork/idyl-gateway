// R-B4 (c) route parameters measured live, per route id, with their source. Used by routeParams() when the measured
// route config carries no values of its own. Integers (the ledger takes counts).
//   max_tps: highest output tokens/s seen over whole answers (output tokens incl. reasoning ÷ time from first delta to
//            the end of the stream, receipt fetch included, so a slight underestimate of the peak rate)
//   abort_delay_ms: time from IDYL's abort to the provider stream closed on IDYL's side (highest seen). What the
//            provider generates and bills after that close cannot be observed per request (Phala reports no usage
//            after an abort); R-B6 reconciliation raises the tail when the bill shows more.
// Other routes: not measured → routeParams null → the ledger takes UNMEASURED_ROUTE, a generous default (R-B4, 2026-12-27).
export const MEASURED_ROUTE_PARAMS = Object.freeze({
  'phala:z-ai/glm-5.3': Object.freeze({
    max_tps: 82,
    abort_delay_ms: 11,
    source:
      'live 2026-12-15: measure-route-params, 3 answers of 388-400 tokens at 70.2/70.7/82.0 tok/s, 3 aborts closed in 0-2 ms; an integration run abort closed 11 ms after the signal',
  }),
  'tinfoil:glm-5-3': Object.freeze({
    max_tps: 330,
    abort_delay_ms: 1,
    source:
      'live 2026-12-15 (test key): live run, answers of 64-300 tokens at 180.6/214.9/329.9 tok/s (whole answer), 2 aborts closed on our side in 1 ms; Tinfoil reported usage after the abort (13 output tokens)',
  }),
  'near:z-ai/glm-5.3-flash': Object.freeze({
    max_tps: 75,
    abort_delay_ms: 3,
    source:
      'live 2026-12-15 (test key): live run, answers of 64-300 tokens at 50.2/62.6/74.3 tok/s (whole answer), 2 aborts closed on our side in ≤3 ms; NEAR reported usage after the abort (11 output tokens)',
  }),
});
