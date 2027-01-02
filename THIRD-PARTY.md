# Third-party components

Checked 2026-12-16 against the committed lockfiles (`services/provider-tee`, `packages/idyl-provider-verify`,
`packages/idyl-verify/src/quote`), installed with `npm ci --omit=dev --ignore-scripts`, reading each package's
`license` field and its LICENSE file.

Where used:
- **image G**: gateway container image (`deploy/gateway-tee/Dockerfile`)
- **image A**: anchor container image (`deploy/anchor-tee/Dockerfile`)
- **client**: the client-side verifiers (`packages/idyl-verify`, `packages/idyl-provider-verify`)
- **build-only**: used to produce a committed file, not shipped itself
- **test data**: IDYL's own tests are not exported, except the verify tool's test (`tools/verify/test`)

"Compatible" means: may be distributed together with IDYL's own code under Apache-2.0. The third-party part keeps
its own license; IDYL does not relicense it.

## Vendored code

| Component | Version | Where used | License | Compatible | Notes |
| --- | --- | --- | --- | --- | --- |
| @noble/post-quantum | 0.7.1 | image G, image A, client (`vendor/ml-kem-768.js`, `vendor/ml-dsa-65.js`) | MIT | yes | Bundled by esbuild with license comments inline; keep the header. |
| @noble/hashes | 2.4.0 | same, plus `vendor/sha3.js` | MIT | yes | As above. |
| @noble/curves | 2.4.0 | same (`ml-kem-768.js`, `ml-dsa-65.js`) | MIT | yes | As above. |
| @noble/ciphers | 2.4.0 | build-only | MIT | yes | Pinned by the vendor scripts; no code of it ends up in the bundles. |
| esbuild | 0.25.10 | build-only (`scripts/vendor-ml-*.mjs`) | MIT | yes | Fetched at build time, not distributed. |

## npm dependencies: Intel TDX quote verifier tree (`packages/idyl-verify/src/quote`)

Used in image G, image A and the client. The same packages also appear in the tree below.

| Component | Version | Where used | License | Compatible | Notes |
| --- | --- | --- | --- | --- | --- |
| @phala/dcap-qvl | 0.7.5 | image G, image A, client | Apache-2.0 | yes | Intel TDX quote verifier. Ships no LICENSE file (license only in package.json and README); its upstream repository's LICENSE says MIT. Both are fine. |
| @peculiar/asn1-schema, @peculiar/asn1-x509 | 2.11.1 | image G, image A, client | MIT | yes | |
| @peculiar/utils | 2.0.3 | image G, image A, client | MIT | yes | |
| asn1js | 3.1.0 | image G, image A, client | BSD-3-Clause | yes | Keep notice (it is in the package). |
| pvtsutils | 1.3.6 | image G, image A, client | MIT | yes | |
| pvutils | 1.2.0 | image G, image A, client | MIT | yes | |
| tslib | 2.9.1 | image G, image A, client | 0BSD | yes | |
| asn1.js | 5.4.1 | image G, image A, client | MIT | yes | |
| bn.js | 5.2.5, 4.12.5 | image G, image A, client | MIT | yes | |
| elliptic | 6.6.1 | image G, image A, client | MIT | yes | No LICENSE file; MIT stated in package.json and README. |
| hash.js, hmac-drbg, brorand, minimalistic-crypto-utils | 1.1.7, 1.0.1, 1.1.0, 1.0.1 | image G, image A, client | MIT | yes | No LICENSE file; MIT stated in package.json and README. |
| minimalistic-assert, inherits | 1.0.1, 2.0.4 | image G, image A, client | ISC | yes | |
| safer-buffer | 2.1.2 | image G, image A, client | MIT | yes | |
| buffer, base64-js | 6.0.3, 1.5.1 | image G, image A, client | MIT | yes | |
| ieee754 | 1.2.1 | image G, image A, client | BSD-3-Clause | yes | |

## npm dependencies: provider evidence verifiers (`services/provider-tee`, `packages/idyl-provider-verify`)

Used in image G (both lockfiles) and the client (`idyl-provider-verify`). Includes everything in the table above.

| Component | Version | Where used | License | Compatible | Notes |
| --- | --- | --- | --- | --- | --- |
| @sigstore/bundle | 5.0.1 | image G, client | Apache-2.0 | Stable release bundles. |
| @sigstore/core | 4.0.2 | image G, client | Apache-2.0 | Transitive. |
| @sigstore/protobuf-specs | 0.5.2 | image G, client | Apache-2.0 | Bundle and trust material decoding. |
| @sigstore/verify | 4.1.5 | image G, client | Apache-2.0 | Offline verification with public Sigstore and GitHub trust anchors. |
| @nearai/inference-sdk | 0.4.0 | image G, client | MIT | yes | Pulls in most of the packages below. Also pulls @phala/dcap-qvl 0.7.3 (Apache-2.0, same notes as 0.7.5). |
| @phala/aci-verifier | 0.12.0 | image G, client | Apache-2.0 | yes | Its browser bundle includes ieee754, buffer, pvtsutils, pvutils, asn1js (all permissive, notices kept inline). |
| @tinfoilsh/verifier | 2.1.0 | image G, client (`idyl-provider-verify` only) | Apache-2.0 | yes | Embeds public root certificates (Intel SGX, AMD) and a Sigstore trusted root. |
| @anthropic-ai/sdk | 1.14.0 | image G, client | Apache-2.0 | yes | Transitive; earlier versions were MIT (noted in its LICENSE-MIT). |
| openai | 7.64.0 | image G, client | Apache-2.0 | yes | Transitive. |
| @opentelemetry/api | 1.10.0 | image G, client | Apache-2.0 | yes | |
| @freedomofpress/sigstore-browser | 0.3.1 | image G, client | MIT in package.json, Apache-2.0 LICENSE file | yes | Treat as Apache-2.0 (the stricter of the two). |
| @freedomofpress/crypto-browser | 0.3.0 | image G, client | Apache-2.0 | yes | |
| @freedomofpress/tuf-browser | 0.3.0 | image G, client | MIT | yes | |
| @noble/curves | 2.5.0, 1.2.0 | image G, client | MIT | yes | |
| @noble/hashes | 2.5.0, 1.8.0, 1.3.2 | image G, client | MIT | yes | |
| @noble/ciphers | 1.3.0 | image G, client | MIT | yes | |
| ed2curve, tweetnacl | 0.3.0, 1.0.3 | image G, client | Unlicense | yes | Public-domain dedication. |
| ethers | 6.17.0 | image G, client | MIT | yes | |
| @adraffy/ens-normalize | 1.11.1 | image G, client | MIT | yes | |
| aes-js | 4.0.0-beta.5 | image G, client | MIT | yes | |
| tslib | 2.7.0 | image G, client | 0BSD | yes | |
| @types/node, undici-types | 22.7.5, 6.19.8 | image G, client | MIT | yes | Type definitions only. |
| ws | 8.21.0 | image G, client | MIT | yes | |
| undici | 7.30.3 | image G, client | MIT | yes | |
| hpke, jose | 1.1.10, 6.2.18 | image G, client | MIT | yes | |
| ohttp-ts, bhttp-ts, quicvarint | 0.7.1, 0.7.0, 0.2.2 | image G, client | MIT | yes | |
| valibot | 1.5.0 | image G, client | MIT | yes | |
| json-schema-to-ts, ts-algebra | 3.1.1, 2.0.0 | image G, client | MIT | yes | |
| @babel/runtime | 7.29.19 | image G, client | MIT | yes | |
| standardwebhooks | 1.4.2 | image G, client | MIT | yes | |
| yaml | 2.9.1 | image G, client | ISC | yes | |

No package in any lockfile is under GPL, LGPL, MPL or another copyleft license, and none ships a NOTICE file.
The devDependencies of `services/provider-tee` (@noble/ciphers, @noble/hashes, @phala/dcap-qvl, ed2curve, tweetnacl)
are also production dependencies through other packages; no lockfile has a dev-only entry.

## Base image (image G, image A)

| Component | Version | Where used | License | Compatible | Notes |
| --- | --- | --- | --- | --- | --- |
| node:22-bookworm-slim (by digest `sha256:bb1bfa8e…27070`) | Debian 12.15, 88 packages | image G, image A | Mixed: GPL-2/3, LGPL, BSD, MIT, Artistic and others | condition | Includes bash, coreutils, grep, sed, tar, gzip, dpkg, apt, util-linux (GPL) and glibc (LGPL). Fine to ship next to Apache-2.0 code (separate programs). Publishing the built image means distributing these binaries: see below. |
| Node.js | 22.24.0 | image G, image A | MIT, with bundled OpenSSL (Apache-2.0), V8, ICU, libuv, zlib and others | yes | All terms in `/usr/local/LICENSE` inside the image. |
| npm | 10.9.9 | image G, image A (install step only) | Artistic-2.0 | yes | Comes with the base image; not used at run time. |
| Yarn | 1.22.22 | image G, image A | BSD-2-Clause | yes | Comes with the base image; unused. |
| Corepack | (bundled) | image G, image A | MIT | yes | Comes with the base image; unused. |

**What the GPL parts mean.** Publishing the Dockerfile and the base digest only is not distribution of those
binaries: anyone who rebuilds pulls the base image from Docker Hub themselves. Pushing the built image to a public
registry is distribution. Then, for every GPL package in it, IDYL must make the matching source code available:
either host the Debian source packages for the exact versions next to the image, or ship a written offer to provide
them (valid at least three years). The source is public on snapshot.debian.org; IDYL should keep a copy, or a
list of exact package versions with links, for as long as the image is published. This does not affect the license
of IDYL's own code. How IDYL does this: base-image/SOURCES.md (pinned snapshot 20261123T000000Z, exact
package list, download script, sources published next to any published image, and a written offer).

IDYL's test files are not part of this export (they stay in IDYL's private repository); the only test here is `tools/verify/test/cli.test.js`, IDYL's own code.

## Adapted code

`services/provider-tee/src/providers/phala-collateral.js` and `near-collateral.js` follow the collateral-fetching
steps of `@phala/dcap-qvl` 0.7.5 `src/collateral.js` (https://github.com/Phala-Network/dcap-qvl, checked 2026-12-16;
the repository's LICENSE is MIT, the npm package declares Apache-2.0). IDYL changed them. Its license:

```
MIT License

Copyright (c) 2026 Phala Network

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
