// Errors of the provider modules. Messages are fixed codes and term names only: an upstream body, a prompt, an
// answer or a key never enters an Error (G5, R-G10: upstream error bodies are mapped to codes, never passed on).

/**
 * What chat() throws (interface with B, gateway.js PROVIDER_CODES): code ∈ 'rejected' | 'rate_limited' | 'error' |
 * 'unavailable' (the provider refuses everybody's requests now, balance.js; nothing billed).
 * usage = what the provider billed, when known ({input_tokens, output_tokens}; {0,0} = billed nothing).
 * why = for a refusal of our own, made before the provider had the whole request: a word of OWN_REFUSALS (constants.js), never
 * anything from the request. Absent: the provider answered so (`http`), or it is not known.
 */
export class ProviderError extends Error {
  constructor(code, usage, why) {
    super(code);
    this.name = 'ProviderError';
    this.code = code;
    if (usage) this.usage = usage;
    if (why) this.why = why;
  }
}

/** CheckFailed (a G4 term failed; term, reason, quarantine) and need(): shared with the client verifiers. */
export { CheckFailed, need } from '../../../packages/idyl-provider-verify/src/errors.js';

/** A transport-level failure (connect, TLS group, pin, timeout, size). No body text. */
export class TransportError extends Error {
  constructor(code, detail = '') {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'TransportError';
    this.code = code;
  }
}
