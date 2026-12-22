# Base image: sources of its free software

The gateway and anchor container images are built on top of one pinned base image:

- `node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070`
  (linux/amd64 manifest `sha256:7d44e1134e45410e9d513b5b0ca605e0d5b2140eee40fcf77e85f3dded87e4ce`),
  built 2026-12-09.
- Debian 12.15 ("bookworm"), from the Debian archive as of snapshot **20261123T000000Z**:
  `https://snapshot.debian.org/archive/debian/20261123T000000Z` and
  `https://snapshot.debian.org/archive/debian-security/20261123T000000Z` (the snapshot the base image's own
  apt sources name).
- Node.js 22 (MIT license, with the licenses of its bundled parts in `/usr/local/LICENSE` inside the image;
  source: `https://github.com/nodejs/node`).

Many Debian packages in the image are under the GNU GPL or LGPL (for example bash, coreutils, glibc, tar).
Their licenses are in the image at `/usr/share/doc/<package>/copyright`.

## The exact sources

- `debian-packages.tsv`: every installed package: name, version, source package, source version (88 packages).
- `debian-sources.tsv`: the 63 source packages and versions they come from.
- `node scripts/base-image-sources.mjs --out <dir>` downloads each of those source packages (the `.dsc` and its
  tarballs) from snapshot.debian.org and checks every file against the hash the archive gives it.
  `--urls` lists the download addresses only.

When IDYL publishes a built image, it publishes the downloaded sources next to it, at the same place and for as
long as the image is offered.

## Written offer

For at least three years after IDYL last distributes an image built from this repository, Lowtide Labs LLC will
give anyone who asks, for no more than the cost of making the copy, a complete machine-readable copy of the source
code of every GPL- or LGPL-licensed program in that image, at the exact versions listed here. Ask at
opensource@idylnetwork.com.
