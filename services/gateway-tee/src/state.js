// Section 4 of the system logic: the state machine of one request, on the gateway side.
//
// GatewayCheck happens on the client (G0) and never reaches the gateway; the gateway's first state is Sealed.
// `Replayed` is the diagram's "Sealed --> [*]" edge (R-G8: request_id already known, recorded result returned,
// nothing reserved or forwarded). Every transition the pipeline makes goes through `to()`, which throws on an
// edge that is not in the diagram, so the code cannot drift from the logic silently.

export const S = Object.freeze({
  Sealed: 'Sealed',
  Admitted: 'Admitted',
  Reserved: 'Reserved',
  RouteCheck: 'RouteCheck',
  Forwarding: 'Forwarding',
  Streaming: 'Streaming',
  Refused: 'Refused',
  Settled: 'Settled',
  Unverified: 'Unverified',
  Replayed: 'Replayed',
});

/** Allowed edges, copied from the mermaid diagram in section 4. */
export const EDGES = Object.freeze({
  Sealed: ['Admitted', 'Refused', 'Replayed'],
  Admitted: ['Reserved', 'Refused'],
  Reserved: ['RouteCheck'],
  RouteCheck: ['Forwarding', 'Refused'],
  Forwarding: ['Refused', 'Streaming'],
  Streaming: ['Settled', 'Unverified'],
  Refused: [],
  Settled: [],
  Unverified: [],
  Replayed: [],
});

export const ENDS = Object.freeze(new Set(['Refused', 'Settled', 'Unverified', 'Replayed']));

export class IllegalTransition extends Error {
  constructor(from, to) {
    super(`illegal transition ${from} -> ${to}`);
    this.code = 'illegal_transition';
  }
}

export class RequestFsm {
  constructor() {
    this.state = S.Sealed;
    this.path = [S.Sealed];
    this.reserved = false; // a reservation exists that must reach an end (section 4, "every reservation ...")
    this.forwarded = false;
  }

  to(next) {
    if (!EDGES[this.state].includes(next)) throw new IllegalTransition(this.state, next);
    this.state = next;
    this.path.push(next);
    if (next === S.Reserved) this.reserved = true;
    if (next === S.Forwarding) this.forwarded = true;
    return this;
  }

  get ended() {
    return ENDS.has(this.state);
  }

  /** Admitted = auth passed (section 4); every end after admission closes with a settlement frame (R-B7). */
  get admitted() {
    return this.path.includes(S.Admitted);
  }
}
