# IDYL verification components

IDYL is a private AI network. This repository holds exactly the code you need to check one claim:
**IDYL does not and cannot read your prompts.** Nothing else is here.

How to check it: [VERIFY.md](VERIFY.md). Labels used in code comments (R-G8, G4, ...): [GLOSSARY.md](GLOSSARY.md).

## What is here

| Path | What it is |
| --- | --- |
| `services/gateway-tee` | The gateway. It runs inside an Intel TDX confidential VM, opens each sealed request, sends it to a model running in another attested enclave, and seals the answer back. |
| `services/provider-tee`, `packages/idyl-provider-verify` | How the gateway checks the attestation of each model enclave before it sends anything there. Also used by clients to re-check that evidence. |
| `services/ledger`, `services/anchor` | Balances and usage counts. They run in the same gateway image (and the anchor in its own confidential VM), so they are public too. |
| `packages/idyl-protocol` | The wire format and the cryptography (HPKE with a hybrid post-quantum key exchange, hybrid signatures, signed lists). `vendor/` holds three bundled crypto libraries; `scripts/vendor-check.mjs` rebuilds them from pinned sources. |
| `packages/idyl-verify` | The client library: it checks the gateway's attestation before sending anything and seals every request to the attested key. |
| `packages/idyl-broker` | The encrypted API for your own programs: a small local server that looks like OpenAI's, checks the gateway and seals every request to it. |
| `packages/idyl-openai` | The translation between OpenAI's format and IDYL's protocol, used by the gateway and the broker. |
| `packages/idyl-files` | Attached files: what reads them in the web chat, on your own device, before anything is sent. `vendor/` holds the libraries it uses; `vendor/build.mjs` rebuilds them from pinned sources. |
| `deploy/gateway-tee`, `deploy/anchor-tee` | Everything needed to rebuild the container images byte for byte (`build-image.mjs`) and to recompute the hash the confidential VM measures (`release-entry.mjs`). |
| `tools/verify` | `idyl-verify-cli`: fetches a gateway's attestation, rebuilds the image, and compares. |

## Rebuild the gateway image

Needs Node.js 22 or later, npm, git and network access to Docker Hub and the npm registry.

```
node deploy/gateway-tee/build-image.mjs --out /tmp/idyl-gateway-image
node deploy/gateway-tee/release-entry.mjs --image-digest <manifest_digest printed above> --oci /tmp/idyl-gateway-image
```

The image is built from the committed files of this repository (not the working tree), with fixed timestamps and
owners, so the same commit gives the same image digest on any machine.

## License

Apache License 2.0 (`LICENSE`). Third-party parts keep their own licenses: `NOTICE`, `THIRD-PARTY.md`.
