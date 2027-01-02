# Verifying IDYL

This page explains how anyone can check IDYL's main privacy claim with the tool in `tools/verify/`.

## What IDYL claims

The operator of IDYL cannot read your prompts or answers.

- Every request goes through the IDYL gateway. The gateway runs inside an Intel TDX confidential VM (CVM) on the
  dstack OS. The memory of a CVM is encrypted by the CPU. The host machine and its operator cannot read it.
- The code of the gateway is public. Anyone can rebuild its container image from this repository and get the same
  image digest, byte for byte.
- The CPU signs a report (a "quote") that says which OS and which app the CVM runs. The quote also carries the
  gateway's public keys.
- The client checks the quote, then seals each request to the gateway key named in the quote. Only code inside that
  CVM can open it.
- IDYL signs a release list. It names each gateway release that clients accept. Clients refuse any other release.

## What you need

- Node.js 22 or newer, git, and network access.
- This repository. It is one git commit; the rebuild uses that commit.
- Once: `npm ci` in `packages/idyl-verify/src/quote`. This installs the DCAP quote verification library at the
  exact version pinned by its lockfile.
- For the local API broker and provider evidence checks, also run
  `npm ci --prefix packages/idyl-provider-verify`. This includes the offline Sigstore verifier.

## Steps

Run every command from the repository root. Replace `gateway.example` with the real gateway address.

1. Get the release list and the release key.

   ```
   curl -s https://gateway.example/v1/release-list > list.json
   ```

   The gateway accepts only the hybrid post-quantum TLS group X25519MLKEM768, so this needs a curl built with
   OpenSSL 3.5 or newer (older ones fail with exit code 35). Without one, skip the file: `verify` without `--list`
   fetches the list from the gateway itself and checks its signature the same way.

   The release public key is in `deploy/gateway-tee/config/gateway.json` (`release_keys`). The tool uses it by
   default and prints its fingerprint. Compare that fingerprint with one you got from IDYL through another channel. You can
   also pass your own copy with `--keys key.json`.

2. Check the list.

   ```
   node tools/verify/idyl-verify-cli.mjs list --file list.json
   ```

3. Rebuild the image and compute the expected `compose_hash`.

   ```
   node tools/verify/idyl-verify-cli.mjs rebuild
   ```

   This takes under a minute on a normal machine. It needs the network for the pinned base image and for npm packages, which are
   checked against the committed lockfiles. It prints the image digest and the image's code hash (`code_sha256`),
   which the gateway's compose names. To skip the rebuild and use a published image digest and code hash, run
   `rebuild --image-digest sha256:... --code-sha256 <64 hex>` instead (the anchor needs only `--image-digest`).

4. Check the running gateway.

   ```
   node tools/verify/idyl-verify-cli.mjs attest --gateway https://gateway.example --list list.json
   ```

5. Or do all of the above in one command.

   ```
   node tools/verify/idyl-verify-cli.mjs verify --gateway https://gateway.example --list list.json --rebuild
   ```

   Add `--anchor https://anchor.example:8443` to check the anchor CVM too. The anchor keeps the ledger's state safe
   from rollback. It is checked the same way; rebuild its image with `rebuild --role anchor`.

6. Check that the running code is the released code. `attest` and `verify` do this step for you (the `code hash`
   line); here is how to do it by hand.

   The measured compose names the image's code hash in the label `idyl.code_sha256`. Every new release changes
   this label, so the container is always recreated, and a container left over from an older release cannot keep
   running under the new compose. The gateway hashes its own code when it starts, and refuses to start if its code
   does not match the label. When asked with `?code=1`, it also binds that hash into the quote.

   - Compute the hash from the image you rebuilt:

     ```
     node deploy/gateway-tee/release-entry.mjs --image-digest <digest> --oci <build-image.mjs --out dir>
     ```

     It prints `code_sha256`. `idyl-verify-cli.mjs rebuild` prints the same hash.

   - Or compute it inside the image's `/app`:

     ```
     cd /app && { printf 'idyl/gateway-code/v1\n'; find . -type f | sed 's|^\./||' | LC_ALL=C sort | while IFS= read -r f; do printf '%s %s %s\n' "$(stat -c %04a "$f")" "$(sha256sum < "$f" | cut -c1-64)" "$f"; done; } | sha256sum
     ```

   - Then check the binding:

     ```
     curl -s "https://gateway.example/v1/attestation?nonce=<64 hex>&code=1"
     ```

     The answer must carry the same `code_sha256`. The quote's report_data must equal `sha512("idyl/gateway-report/v2"
     ‖ 0x00 ‖ canonical JSON of { boot_id, code_sha256, hpke_pub, nonce, sig_pub, tls_spki })`.

   The tool and the client library will check this as part of `attest` and `G0` once the protocol change ships.
   Until then, the `release entry` and `source` checks above still prove which compose was started. They do not
   prove that the container running is the one that compose names.

Each check prints one line: `OK <item>: <reason>`, `FAIL <item>: <reason>`, or `SKIP <item>: <reason>` for
something that was not checked. The last line is the result. Exit code 0 means every check passed. 1 means a check
failed. 3 means nothing failed but something was skipped, so the verification is not complete.

## What each check proves

| Check | What it proves |
|---|---|
| `release list` | IDYL's release key signed this list, and it has not expired. |
| `gateway reachable`, `attestation format` | The gateway answered with a fresh attestation for a random nonce we chose, so it is not a replay. |
| `tls` | The connection used TLS 1.3 with a hybrid post-quantum key exchange only, and the server's TLS key is the key named in the quote. Nobody in between holds that key. |
| `quote` | Intel's attestation chain signed the quote, and the CVM is not in debug mode. |
| `tcb` | The CPU's security patch level is accepted by the policy in the signed list. |
| `event log` | The log of what dstack started replays to the measured value RTMR3. This gives the app's `compose_hash`, `app_id` and key provider. |
| `app-compose` | The app description the gateway serves is exactly the one that was measured. |
| `canonical compose` | That description pins one container image by digest and has no extra settings. It is what the release step produces. |
| `key binding` | The quote binds the gateway's request key, TLS key, evidence key, boot id and our nonce. Requests sealed to that key can only be opened inside this CVM. |
| `os image`, `kms` | The OS measurements (MRTD, RTMR0-2) and the key provider are the ones listed in `deploy/gateway-tee/os-measurements.json`. |
| `release entry` | The whole identity (OS, `compose_hash`, `app_id`, key provider) is an entry of the signed list. |
| `source` | The measured `compose_hash` equals the one computed from the image you rebuilt from this source. |
| `code hash` (step 6) | The code running in the CVM is the code that the measured compose names (label `idyl.code_sha256`), bound in the quote's report_data. A container of other code under a newly attested compose fails. |
| `G0` | The client's own gateway check (`packages/idyl-verify`) accepts this gateway. It is the same code the client runs. |

Together: the gateway you talk to runs the public code you rebuilt, inside a genuine TDX CVM, and only that code
holds the key your requests are sealed to.

## What this does not prove

Be clear about the limits.

- **The desktop app and its agent engine are not open source.** The app runs the same check before it sends anything, but you must
  trust the app build you install. If you do not, use the open client library in `packages/idyl-verify` or this
  tool.
- **The OS image.** MRTD and RTMR0-2 come from the dstack OS image that the confidential VM platform provides. This
  tool compares them with `os-measurements.json`; it does not rebuild the OS. To check them yourself, build the
  dstack OS from its public sources (https://github.com/Dstack-TEE/dstack) and compute the measurements for the
  same image version and VM size. The values depend on both.
- **The hardware.** You trust Intel: its CPUs, its attestation root key, and its patch level data. Physical attacks
  on the server are outside the TDX threat model.
- **The key provider.** Disk keys come from the platform's key management service. Its identity is measured
  (`kms_id`), but you trust that service to give keys only to the measured app.
- **The `app_id`.** The platform assigns it when the app is first deployed. It can only be checked against the
  signed list, not computed from source.
- **Model providers.** The gateway forwards each request for a private model to a model provider that runs in its own
  confidential computing environment. The gateway checks that provider's own attestation, and the client receives
  signed evidence of it with each answer. This tool checks the gateway and the anchor, not the providers.
  Providers differ in strength. On an end-to-end route the request stays encrypted until the attested machine that
  runs the model. On a relay route the provider's own attested gateway opens the request and passes it on inside
  the provider's network, and the model machine's evidence is not tied to your request; such routes are labeled
  relay. The gateway uses the cheapest route that is up and passes its checks, so a relay route may serve your
  request also while an end-to-end route is up. The evidence with each answer states which kind served it, for clients of
  protocol v0.13 and later. The web chat shows it. IDYL Desktop 0.5.7 receives it but does not show it for a single answer yet.
- **Models marked "Not private".** They run at an outside provider without such an environment. The operator of IDYL cannot
  read those requests either, but that provider could. Nothing about its machines is checked, and the evidence with the
  answer says so: grade `open`, proof `none`.
- **Metadata.** The network and the host can see when you connect, from which address, and how large requests and
  answers are. Content is protected; traffic patterns are not hidden.
- **One moment, one list.** The tool checks the gateway at the moment you run it, against the list you give it. It
  does not remember older list versions, so it cannot detect a rollback to an older list. The client does.
- **What the code does.** A signed list says IDYL approved a release. A rebuild says the code is the public code.
  Neither says the code is free of bugs. For that, read the code: the gateway is in `services/gateway-tee`.
