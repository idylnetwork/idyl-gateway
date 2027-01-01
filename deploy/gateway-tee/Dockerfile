# Gateway enclave image. Base pinned by digest (R-G5); npm dependencies only from committed lockfiles (RUN npm ci,
# build-image.mjs npmLayer: integrity-checked, no install scripts).
# Base: node:22-bookworm-slim index digest pulled 2026-12-15 (same as the S1/S2 spike). Built reproducibly by
# build-image.mjs (no docker build); this file is its input and the human-readable description.
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
WORKDIR /app/services/gateway-tee
COPY services/gateway-tee/src ./src
COPY services/gateway-tee/package.json ./package.json
# idyl-protocol v0: imported by src/protocol.js by relative path. src only, never its test keys.
COPY packages/idyl-protocol/src /app/packages/idyl-protocol/src
# src imports ../vendor (ML-KEM-768, ML-DSA-65; found missing by spike S2)
COPY packages/idyl-protocol/vendor /app/packages/idyl-protocol/vendor
COPY packages/idyl-protocol/package.json /app/packages/idyl-protocol/package.json
# The OpenAI-compatible API's translation (services/gateway-tee/src/plain-api.js).
COPY packages/idyl-openai/src /app/packages/idyl-openai/src
COPY packages/idyl-openai/package.json /app/packages/idyl-openai/package.json
COPY deploy/gateway-tee/config/gateway.json /app/config/gateway.json
# The ledger and provider modules at the paths main.js imports.
COPY services/ledger/src /app/services/ledger/src
COPY services/ledger/package.json /app/services/ledger/package.json
# The ledger imports the anchor's wire format (services/anchor/src/wire.js).
COPY services/anchor/src /app/services/anchor/src
COPY services/anchor/package.json /app/services/anchor/package.json
# The provider modules (G4): code and lockfile only (no tests, no tools); dependencies from the lockfile.
COPY services/provider-tee/index.js /app/services/provider-tee/index.js
COPY services/provider-tee/src /app/services/provider-tee/src
COPY services/provider-tee/package.json /app/services/provider-tee/package.json
COPY services/provider-tee/package-lock.json /app/services/provider-tee/package-lock.json
RUN npm ci --omit=dev --ignore-scripts --no-bin-links --no-audit --no-fund --prefix /app/services/provider-tee
# The client/provider verifiers, imported by provider-tee by relative path (packages/idyl-provider-verify, own lockfile).
COPY packages/idyl-provider-verify/index.js /app/packages/idyl-provider-verify/index.js
COPY packages/idyl-provider-verify/src /app/packages/idyl-provider-verify/src
COPY packages/idyl-provider-verify/package.json /app/packages/idyl-provider-verify/package.json
COPY packages/idyl-provider-verify/package-lock.json /app/packages/idyl-provider-verify/package-lock.json
RUN npm ci --omit=dev --ignore-scripts --no-bin-links --no-audit --no-fund --prefix /app/packages/idyl-provider-verify
# provider-tee uses idyl-verify's quote verifier (G4 for CVM providers): dcap.js and its one dependency, @phala/dcap-qvl.
COPY packages/idyl-verify/src/quote/dcap.js /app/packages/idyl-verify/src/quote/dcap.js
COPY packages/idyl-verify/src/quote/package.json /app/packages/idyl-verify/src/quote/package.json
COPY packages/idyl-verify/src/quote/package-lock.json /app/packages/idyl-verify/src/quote/package-lock.json
RUN npm ci --omit=dev --ignore-scripts --no-bin-links --no-audit --no-fund --prefix /app/packages/idyl-verify/src/quote
# The web chat (services/gateway-tee/src/web.js serves these, read at boot, at their source-tree paths): the page, and
# the idyl-verify client modules it runs (G0 in the browser). idyl-protocol src and vendor are copied above.
COPY apps/web-chat /app/apps/web-chat
COPY packages/idyl-verify/src/client.js /app/packages/idyl-verify/src/client.js
COPY packages/idyl-verify/src/g0.js /app/packages/idyl-verify/src/g0.js
COPY packages/idyl-verify/src/protocol.js /app/packages/idyl-verify/src/protocol.js
COPY packages/idyl-verify/src/store.js /app/packages/idyl-verify/src/store.js
COPY packages/idyl-verify/src/transport.js /app/packages/idyl-verify/src/transport.js
COPY packages/idyl-verify/src/quote-verifier.js /app/packages/idyl-verify/src/quote-verifier.js
COPY packages/idyl-verify/src/index.js /app/packages/idyl-verify/src/index.js
# Attached files: what reads them in the browser, and the libraries it uses (packages/idyl-files/vendor/build.mjs makes these).
COPY packages/idyl-files/src /app/packages/idyl-files/src
COPY packages/idyl-files/package.json /app/packages/idyl-files/package.json
COPY packages/idyl-files/vendor/parts.js /app/packages/idyl-files/vendor/parts.js
COPY packages/idyl-files/vendor/pdf.js /app/packages/idyl-files/vendor/pdf.js
COPY packages/idyl-files/vendor/cmaps.js /app/packages/idyl-files/vendor/cmaps.js
COPY packages/idyl-files/vendor/jbig2_nowasm_fallback.js /app/packages/idyl-files/vendor/jbig2_nowasm_fallback.js
COPY packages/idyl-files/vendor/openjpeg_nowasm_fallback.js /app/packages/idyl-files/vendor/openjpeg_nowasm_fallback.js
COPY packages/idyl-files/vendor/LICENSES.txt /app/packages/idyl-files/vendor/LICENSES.txt
# A web page's bytes to text and links (services/gateway-tee/src/reader.js).
COPY packages/page-text/src /app/packages/page-text/src
COPY packages/page-text/package.json /app/packages/page-text/package.json
# /data: the compose's named volume (encrypted disk). Docker gives a NEW named volume the owner of the image's mount
# point; without this it is root's and the app (USER node, uid 1000 in the node base image) cannot write it: every boot
# refused (found by the local pilot rehearsal, 2026-12-15).
RUN install -d -o 1000 -g 1000 -m 0700 /data
USER node
# node directly, not the base image's docker-entrypoint.sh: that shell adds PWD to the environment, which the R-G5
# env check refuses (found by running the reproducible image), and it is one less program in the measured path.
ENTRYPOINT ["node", "--disable-proto=throw", "src/main.js"]
