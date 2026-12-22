// Errors of the provider verifiers. Messages are fixed codes and term names only (G5, R-G10).

/**
 * A G4 term failed for one machine (or for the whole check). term ∈ G4_TERMS or 'fetch' (evidence could not be
 * fetched or is incomplete) or 'internal'. reason: a short fixed code. quarantine: true when the only failure is a
 * measurement outside the AcceptedList (R-P3: the machine is quarantined, not just skipped).
 */
export class CheckFailed extends Error {
  constructor(term, reason, { quarantine = false } = {}) {
    super(`${term}: ${reason}`);
    this.name = 'CheckFailed';
    this.term = term;
    this.reason = reason;
    this.quarantine = quarantine;
  }
}

/** Assert helper for check code: throws CheckFailed(term, reason) when cond is false. */
export function need(cond, term, reason) {
  if (!cond) throw new CheckFailed(term, reason);
}
