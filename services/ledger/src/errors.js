export class LedgerError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'LedgerError';
    this.code = code;
  }
}

/** Thrown only by test fault points: the instance stops writing, as if the process had died there. */
export class SimulatedCrash extends Error {
  constructor(point) {
    super(`simulated crash at ${point}`);
    this.point = point;
  }
}
