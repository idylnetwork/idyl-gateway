# Glossary of requirement labels

Code comments in this tree cite labels such as `R-G8`, `G4` or `I14`. They are labels from IDYL's internal system
specification; the specification itself is not published; this glossary gives the meaning of each label used in the code.
"policy YYYY-MM-DD" marks an operator choice made on that date, "[to set]" a value to be confirmed before production
(the code uses a named constant with the proposed default), and "runbook N" a step of IDYL's operating procedure.

## Sections of the system logic

| ID | meaning |
| --- | --- |
| section 0 | Purpose: one IDYL account and key; the client verifies IDYL's gateway enclave, which verifies the provider's enclave |
| section 1 | Boundaries and actors: what is in scope and who sees what |
| section 2 | State model; 2.1 gateway state on its encrypted disk (accounts, offerings, routes, reservations, records) |
| section 2.2 | Gateway memory only, lost on restart: per-boot keys, provider keys, verification cache, rate-limit counters |
| section 2.3 | Client state, on the device only: verified gateway record, highest release-list version, evidence log, agent task state |
| section 2.4 | Cross-request context: reservations in flight, sub-budgets, replay window, verification cache, writer epoch |
| section 3 | Events (E1 to E12) and their effects |
| section 4 | State machine of one request: check, seal, admit, reserve, route, forward, stream, settle; `Draining` on a planned restart |
| section 5 | Decision logic: 5.1 guards (G0 to G7), 5.2 rules, 5.3 rollbacks |
| section 5.4 | One route per request: the gateway never retries; a client retry is a new request with a new request_id |
| section 7 | External errors and fallbacks: each outside failure and the behaviour it gets (fail closed, no double charge) |
| section 8 | Invariants (I1 to I17) |
| section 9 | Performance and cost targets |
| section 10 | Monitoring and alerts: counts by reason, alert conditions, no content anywhere |
| section 11 | Change protocol: code that contradicts the logic is a bug |
| section 12 | Glossary of terms (offering, route, grade, release list, AcceptedList, anchor, writer epoch, ...) |
| section 13 | Pilot defaults and values still to be set or measured (for example the TCB policy and its grace period) |

## Events (E)

| ID | meaning |
| --- | --- |
| E1 | Client start, or the gateway's key or release changed: the client runs the full gateway check (G0) |
| E2 | An inference request from a client (chat, agent, SDK): the request lifecycle of section 4 |
| E5 | Provider down or slow: the route goes down; offerings with no route up refuse |
| E6 | Abuse report naming a provider_request_id: block that account for that provider only; retire a banned key |
| E7 | Gateway restart: a planned update drains first; after a crash, held reservations are charged, then refunded by R-B4 a-d |

## Guards (G), checked before anything is sent or forwarded

| ID | meaning |
| --- | --- |
| G0 | Client: valid Intel quote within the TCB policy, event log replays to RTMR3, release identity is an entry of the signed release list, report_data binds the gateway's keys, record fresh, hybrid PQ TLS with the pinned SPKI |
| G1 | Account active and API key not revoked |
| G2 | Available quota plus balance covers the request's maximum cost |
| G3 | The chosen route is up, its provider is not blocked for the account, its grade meets the offering's; relay only when the user allows relay |
| G4 | The provider enclave key the request is encrypted to was verified by the gateway (fresh nonce, GPU, CPU TCB, key binding, measurement in the AcceptedList, hybrid PQ TLS), result at most 1 h old |
| G5 | Plaintext only in gateway enclave memory: never in logs, disk, metrics or errors |
| G6 | Agent request: the task's spent + held + max cost stays within its budget cap, checked atomically with G2 |
| G7 | Envelope sealed to this boot's key, for the running release, inside the replay window, with an unknown request_id |

## Rules: catalog (R-C)

| ID | meaning |
| --- | --- |
| R-C1 | IDYL sells offerings (a model and a tier), each with one price at a time: that of the route in use, fixed for a request when it is admitted |
| R-C2 | Routing inside an offering: the cheapest route that is up, then e2e, then availability; never outside the offering |
| R-C3 | A route counts as Fast only while its 7-day p50 output speed beats the standard routes of the model; otherwise Fast is shown unavailable |
| R-C4 | No tier switch: an offering with no route up is refused at no charge; the user decides what to do |

## Rules: gateway (R-G)

| ID | meaning |
| --- | --- |
| R-G1 | Release identity = {OS image (MRTD, RTMR0-2), compose hash, app id, KMS identity}, accepted only as an entry of a release list signed by IDYL's release key, with a monotonic version, an expiry and an overlap window |
| R-G2 | The HPKE key is made inside the gateway at each boot and kept in memory only; the KMS derives only the disk and secret keys |
| R-G3 | A separate state anchor enclave holds {epoch, n, hash} so the gateway's state cannot be rolled back |
| R-G3.1 | Writer epoch: only the holder of the current epoch may checkpoint; a takeover raises it and fences the old writer |
| R-G3.2 | Two-phase checkpoint: write pending, the anchor records it, then commit; checkpoints are batched |
| R-G3.3 | No money effect is acted on or shown before its checkpoint is anchored; a request is forwarded only after its reservation is anchored |
| R-G3.4 | Boot: serve only with the current epoch and a version equal to the anchor's; otherwise no service |
| R-G3.5 | Anchor unreachable at runtime: admit nothing new; requests in flight finish and settle when it returns |
| R-G3.6 | Gateway and anchor talk over a mutually attested, hybrid-only TLS channel; the anchor is a release-list entry too |
| R-G3.8 | "Anchor lost" recovery is a written, rehearsed procedure run by humans, never automatic |
| R-G4 | Client TLS ends inside the gateway enclave and offers only hybrid post-quantum groups; native clients pin the SPKI |
| R-G5 | Measured build: images pinned by digest, no public logs, no core dumps; the environment carries only named secrets, never behaviour |
| R-G6 | One TCB policy (accepted statuses, advisories, grace after an Intel TCB recovery), shipped signed; outside it fail closed |
| R-G7 | The release key signs the release list, the AcceptedList and the TCB policy; it is kept offline |
| R-G8 | Envelope and replay: key, request_id, issued_at, release hash and body sealed inside; one request_id is never forwarded or charged twice |
| R-G9 | One writer: with two gateway VMs, only the writer-epoch holder serves |
| R-G10 | Metadata: frames batched and padded, client metadata stripped before forwarding, upstream errors mapped to codes and sealed |

## Rules: providers (R-P)

| ID | meaning |
| --- | --- |
| R-P1 | Each route uses IDYL's provider module; fail closed; one POST per request; no retry by the gateway |
| R-P2 | A provider check is reused at most 1 h per (route, enclave key); a failure forces a full check; on relay routes it covers the provider's gateway enclave |
| R-P3 | Accepted provider measurements live in a signed, versioned, expiring AcceptedList; a machine outside it is quarantined |
| R-P4 | Key pool: several provider keys; accounts spread across them; a banned key is removed and its accounts move together |
| R-P5 | Abuse report: block the account for that provider only, over an authenticated pre-agreed channel; balance and other providers stay |
| R-P6 | Per-provider audit items: model, OS and configuration pinned in the measured route config; a relay route's model worker is not bound per request, and nothing may claim more |
| R-P7 | IDYL enforces its own per-account limits below each provider's per-key limits; a rate-limit refusal does not mark the route down |

## Rules: client keys and evidence (R-K)

| ID | meaning |
| --- | --- |
| R-K1 | Tokens stream as they arrive; the end-of-answer proof is checked over the raw bytes: valid, invalid, missing, none_partial or channel_only; invalid or frequent missing sends the route to review |
| R-K2 | Each answer ends with an evidence bundle signed by the gateway's evidence key (request_id, hashes, route, enclave key, AcceptedList version, proof); the client stores and re-checks it |

## Rules: users (R-U)

| ID | meaning |
| --- | --- |
| R-U1 | Sign-in by email, passkey or wallet; an account may have several methods, any one signs in |
| R-U2 | Recovery only through the account's own sign-in methods; with all lost, the account cannot be recovered (the user is told at sign-up) |
| R-U3 | API keys are shown once; only their SHA-256 is stored; users never need a provider key |

## Rules: agent (R-A)

| ID | meaning |
| --- | --- |
| R-A2 | Each agent task has a user-set spending cap held at the gateway {cap, spent, held}; a step that would pass it is refused and the agent asks |
| R-A4 | The agent uses only offerings whose routes pass tool calls through, measured per route |

## Rules: billing (R-B)

| ID | meaning |
| --- | --- |
| R-B0 | No loss: whatever a provider bills for a request, the user pays at the offering's price, on every outcome |
| R-B1 | Reserve before forwarding: own input count times a margin plus max_tokens; max_tokens is always sent upstream |
| R-B2 | Settle at price times usage read in the enclave, cached input at its own price; missing or implausible usage → own count, capped by the reservation |
| R-B3 | An answer may take as long as it is being written, up to 256,000 tokens or what window and money leave. Cut-off (client disconnect, 5 min silence, no first token in 60 s): abort upstream at once, then settle what was billed |
| R-B4 | Restart: held reservations are charged in full on boot, then refunded by the first rule that applies: (a) never forwarded, (b) provider record, (c) journal bound, (d) at most the usual length of the model is charged |
| R-B6 | Daily reconciliation per provider key: our charges against the provider's billed usage; a gap alerts |
| R-B7 | Every admitted request ends with a sealed settlement frame {request_id, charge, balances after, proof} |
| R-B8 | A payment event is applied once, by the processor's event id |

## Invariants (I)

| ID | meaning |
| --- | --- |
| I1 | Plaintext exists only on the device, in gateway enclave memory and in the provider enclave |
| I2 | Sent ⇒ G0 passed; forwarded ⇒ G4 passed for the enclave key used, at most 1 h old |
| I3 | A request uses a route of its offering, never a lower grade than the offering's minimum without the user |
| I4 | Charge ≤ reservation; a provider bill beyond the reservation is recorded as a loss with an alert |
| I4a | Not forwarded ⇒ charge 0 |
| I5 | Balance ≥ 0 |
| I6 | The gateway serves only while it holds the current writer epoch and its committed state equals the anchor's |
| I7 | An accepted gateway's release identity is an entry of the current signed release list and its event log replays |
| I8 | Every connection on the route uses hybrid ML-KEM-768 + X25519 |
| I9 | Agent task: spent + held ≤ budget cap, enforced at the gateway |
| I13 | At most one gateway VM writes state at any moment |
| I14 | One request_id ⇒ at most one reservation, one forward, one charge |
| I15 | A money effect is shown or acted on only once its checkpoint is anchored |
| I17 | Every evidence bundle is signed by the verified gateway and names its request_id |

## Spikes (S): tests run on real systems before building

| ID | meaning |
| --- | --- |
| S1 | TLS passthrough into a dstack CVM: TLS ends inside the CVM, the served SPKI equals the attested one, hybrid-only holds; the client address is visible only through a PROXY v2 header |
| S2 | Real quote from inside a dstack CVM (guest agent `GetQuote` and `Info`) passed the client's G0 with gateway-bundled collateral; the gateway-anchor attested channel worked |
| S3 | Intel TDX DCAP quote verification in Node on real dstack quotes: event-log replay, MRTD/RTMRs, app id, KMS identity, collateral handling |
| S4 | Hybrid-only TLS (X25519MLKEM768) is enforced in Node 22 and Electron 45; how each reports the group and the peer SPKI |
| S7 | Provider billing facts: input counts include cached tokens, output counts include reasoning; which providers offer per-request usage records |

## Operational, review and attack-review items (O, K, C, U)

| ID | meaning |
| --- | --- |
| O2 | The gateway's DNS name: the release gate refuses a placeholder `tls.domain` |
| O4 | Alerts to a human: an optional webhook alert sink, off by default, sends only fixed alert names and counts |
| O6 | Threat: booting the listed image as a debug TD; the client's quote check refuses debug TDs |
| O7 | Email delivery for email login: email login stays off until a mailer is configured |
| K6 | The release public key: the release gate refuses a config with no release key (every list would be refused) |
| K8 | The admin endpoint can run on its own port: admin path only, hybrid-only TLS, few connections, short deadlines |
| C3 | No mailer: `login.email` is false, and the release gate refuses email login without a mailer config |
| C4 | The release gate checks that the measured config can serve: routes present, release keys set, catalog names known routes, no placeholder addresses |
| U1 | A malformed provider usage (not two safe non-negative integers) is treated as absent |
| U2 | Email sign-in budgets are kept per (address, client address group), with an address-wide ceiling |
| U3 | Login availability: a fair share of the login budget is kept for clients with no recent first step; verify steps have their own ceiling |
| U5 | An absurd own token count is clamped to the reservation's bounds before pricing |
| U6 | A cost outside the safe number range is refused as `bad_request` (`cost`) |

## Runbook

| ID | meaning |
| --- | --- |
| runbook 8 | Ledger snapshots, restore and rollback: when the ledger will not open, the gateway enters maintenance mode; procedure A restores the anchor's head from a sealed snapshot, procedure B is a human-signed rollback. "section 8" next to "runbook" means this step |

## Other references

| Label | Meaning |
|---|---|
| SEALED-PROTOCOL section 14 | Cited in the generated headers of `vendor/ml-kem-768.js` and `scripts/vendor-ml-kem.mjs`: IDYL's earlier specification of the hybrid ML-KEM-768 key exchange. In this tree the same construction is `packages/idyl-protocol/src/xwing.js` and `hpke.js`. Public at https://idylnetwork.com/docs.html (section "Sealed protocol"). |
| PQ-SIGNATURES | Cited in the generated headers of `vendor/ml-dsa-65.js` and `scripts/vendor-ml-dsa.mjs`: IDYL's specification of its hybrid signatures (ed25519 + ML-DSA-65). Public at https://idylnetwork.com/docs.html (section "Post-quantum signatures"). |
