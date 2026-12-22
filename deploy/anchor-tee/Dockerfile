# Anchor enclave image (R-G3, R-G3.6): services/anchor in attested mode, its own CVM (pilot: on the gateway's host,
# policy 2026-12-15). Base pinned by digest (R-G5), the same base as the gateway image. Built reproducibly by
# deploy/gateway-tee/build-image.mjs --dockerfile deploy/anchor-tee/Dockerfile (no docker build); this file is its input.
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
WORKDIR /app/services/anchor
COPY services/anchor/src ./src
COPY services/anchor/package.json ./package.json
# The anchor imports two of the ledger's files (anchor-client.js: plainAnchorAllowed, errors; canonical.js), nothing else.
COPY services/ledger/src/anchor-client.js /app/services/ledger/src/anchor-client.js
COPY services/ledger/src/canonical.js /app/services/ledger/src/canonical.js
COPY services/ledger/package.json /app/services/ledger/package.json
# Attested mode needs the protocol packages: idyl-protocol (lists, RTMR replay; src only, never its test keys) and the quote verifier.
COPY packages/idyl-protocol/src /app/packages/idyl-protocol/src
COPY packages/idyl-protocol/vendor /app/packages/idyl-protocol/vendor
COPY packages/idyl-protocol/package.json /app/packages/idyl-protocol/package.json
COPY packages/idyl-verify/package.json /app/packages/idyl-verify/package.json
COPY packages/idyl-verify/src/quote-verifier.js /app/packages/idyl-verify/src/quote-verifier.js
COPY packages/idyl-verify/src/quote/dcap.js /app/packages/idyl-verify/src/quote/dcap.js
COPY packages/idyl-verify/src/quote/package.json /app/packages/idyl-verify/src/quote/package.json
COPY packages/idyl-verify/src/quote/package-lock.json /app/packages/idyl-verify/src/quote/package-lock.json
RUN npm ci --omit=dev --ignore-scripts --no-bin-links --no-audit --no-fund --prefix /app/packages/idyl-verify/src/quote
# The measured config (no secrets): config/anchor.json.
COPY deploy/anchor-tee/config/anchor.json /app/config/anchor.json
# /data: the compose's named volume (encrypted disk), owned by the app user (node, uid 1000) as in the gateway image.
RUN install -d -o 1000 -g 1000 -m 0700 /data
USER node
ENTRYPOINT ["node", "--disable-proto=throw", "src/main.js", "--config", "/app/config/anchor.json"]
