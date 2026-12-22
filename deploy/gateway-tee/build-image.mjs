#!/usr/bin/env node
// Reproducible gateway image (R-G5, R-G1): builds the image that deploy/gateway-tee/Dockerfile describes, WITHOUT
// docker build, as an OCI image layout whose bytes depend only on the checkout and the pinned base:
//   - base: the FROM line's index digest; manifest and config fetched from the registry and checked against their
//     digests (base layers are referenced by digest, downloaded only with --with-base);
//   - one app layer: an uncompressed POSIX tar of the COPY sources as committed at HEAD, sorted, mtime 0, uid/gid 0, root:root,
//     dirs 0755, files 0644 (uncompressed, so no zlib version can change a byte);
//   - config: base config + WORKDIR/USER/CMD from the Dockerfile, created = 1970-01-01T00:00:00Z.
// Same checkout → same manifest digest on any machine. Supported Dockerfile instructions: FROM (with @sha256),
// WORKDIR, COPY <src> <dest>, RUN npm ci (one fixed form, npmLayer), RUN install -d -o <uid> -g <gid> -m <mode> <dir>
// (an empty directory owned by a numeric uid/gid: the volume mount point, so a new named volume is the app user's),
// USER, ENTRYPOINT [json], CMD [json]; anything else is refused. The npm step needs the npm registry (packages checked against the lockfile's integrity hashes).
//
//   node deploy/gateway-tee/build-image.mjs --out <dir> [--with-base] [--skip-missing] [--platform linux/amd64]
// Prints JSON: { manifest_digest, config_digest, app_layer_diff_id, code_sha256, base, skipped } (code_sha256:
// code-hash.js over the app layer's files under /app, what main.js computes at boot; the compose label carries it). Push the layout with any OCI
// tool (e.g. `skopeo copy oci:<dir> docker://<image registry>/idyl-gateway-tee@<digest>`); the compose then
// pins `@<manifest_digest>`. --with-base also stores the base layers, so `tar -C <dir> -cf - . | docker load` works.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync, mkdtempSync, readdirSync, lstatSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const opt = (n) => {
  const i = args.indexOf(n);
  return i < 0 ? undefined : args[i + 1];
};
const out = opt('--out');
const platform = opt('--platform') ?? 'linux/amd64';
const withBase = args.includes('--with-base');
const skipMissing = args.includes('--skip-missing');
const dockerfile = opt('--dockerfile') ?? join(ROOT, 'deploy/gateway-tee/Dockerfile');
if (!out) {
  console.error('usage: build-image.mjs --out <dir> [--with-base] [--skip-missing] [--platform linux/amd64]');
  process.exit(2);
}
const sha256 = (b) => `sha256:${createHash('sha256').update(b).digest('hex')}`;

// ---- Dockerfile (restricted subset)
export function parseDockerfile(text) {
  const r = { from: null, workdir: '/', copies: [], npm: [], dirs: [], user: null, cmd: null, entrypoint: undefined };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [ins, ...rest] = line.split(/\s+/);
    const arg = line.slice(ins.length).trim();
    switch (ins) {
      case 'FROM': {
        const m = /^([a-z0-9./-]+)(?::[\w.-]+)?@(sha256:[0-9a-f]{64})$/.exec(arg);
        if (!m) throw new Error('FROM must pin a digest');
        if (/^sha256:0{64}$/.test(m[2])) throw new Error('FROM digest is the placeholder');
        r.from = { repo: m[1], digest: m[2] };
        break;
      }
      case 'WORKDIR':
        r.workdir = posix.resolve(r.workdir, arg);
        break;
      case 'COPY':
        if (rest.length !== 2 || rest[0].startsWith('--')) throw new Error(`COPY form not supported: ${line}`);
        r.copies.push({ src: rest[0], dest: posix.resolve(r.workdir, rest[1]) });
        break;
      case 'RUN': {
        // an owned empty directory (a volume mount point: Docker copies its owner into a new named volume)
        const d = /^install -d -o (\d{1,5}) -g (\d{1,5}) -m (0[0-7]{3}) (\/[\w./-]*)$/.exec(arg);
        if (d) {
          const at = posix.resolve(d[4]);
          if (at === '/' || at === r.workdir) throw new Error(`RUN install -d: ${at} must not be / or WORKDIR`);
          r.dirs.push({ path: posix.resolve(d[4]), uid: Number(d[1]), gid: Number(d[2]), mode: parseInt(d[3], 8) });
          break;
        }
        // the other RUN form supported: dependencies from a committed lockfile (see npmLayer)
        const m = /^npm ci --omit=dev --ignore-scripts --no-bin-links --no-audit --no-fund --prefix (\/[\w./-]+)$/.exec(arg);
        if (!m) throw new Error(`RUN form not supported: ${line}`);
        r.npm.push(posix.resolve(m[1]));
        break;
      }
      case 'USER':
        r.user = arg;
        break;
      case 'CMD':
        r.cmd = JSON.parse(arg);
        break;
      case 'ENTRYPOINT':
        r.entrypoint = JSON.parse(arg);
        r.cmd = null; // Docker: a new ENTRYPOINT clears the inherited CMD
        break;
      default:
        throw new Error(`instruction not supported: ${ins}`);
    }
  }
  return r;
}

// ---- deterministic POSIX ustar (oci-tar.mjs, shared with the code-hash tests)
export { header, tarOf, FILE_MODE } from './oci-tar.mjs';
import { tarOf } from './oci-tar.mjs';
// Code hash (services/gateway-tee/src/code-hash.js): the same value main.js computes at boot over /app.
import { codeHashOfEntries, codeHashOfTar } from '../../services/gateway-tee/src/code-hash.js';

// Sources come from the git commit (HEAD), not the working tree: untracked files, local edits and line-ending
// conversion cannot change the layer; symlinks are refused.
const git = (...a) => execFileSync('git', ['-C', ROOT, ...a], { maxBuffer: 1 << 28 });
function addTree(entries, src, dest) {
  const rows = git('ls-tree', '-r', '-z', 'HEAD', '--', src).toString('utf8').split('\0').filter(Boolean);
  if (!rows.length) return false;
  const addDirs = (d) => {
    for (let x = posix.dirname(d); x !== '/' && x !== '.'; x = posix.dirname(x)) entries.set(x.slice(1), null);
  };
  for (const row of rows) {
    const [meta, path] = row.split('\t');
    const [mode, type, oid] = meta.split(' ');
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) throw new Error(`not a regular file: ${path} (${mode})`);
    const rel = path === src ? '' : path.slice(src.length + 1);
    const to = rel ? posix.join(dest, rel) : dest;
    if (rel.split('/').some((n) => n === 'node_modules')) continue;
    addDirs(to);
    entries.set(to.slice(1), git('cat-file', 'blob', oid));
  }
  if (rows.length > 1 || rows[0].split('\t')[1] !== src) entries.set(dest.slice(1), null);
  return true;
}

// ---- `RUN npm ci ... --prefix <dir>`: run on the build host in a scratch copy of the COPY'd package.json and
// package-lock.json (from HEAD), so every package comes from the lockfile with its integrity hash checked; no install
// scripts, no .bin links; the resulting node_modules (regular files only, symlinks refused) goes into the app layer
// under <dir>/node_modules with the same fixed tar metadata.
function npmLayer(entries, dir) {
  const pkg = entries.get(posix.join(dir, 'package.json').slice(1));
  const lock = entries.get(posix.join(dir, 'package-lock.json').slice(1));
  if (!pkg || !lock) throw new Error(`RUN npm ci: ${dir} needs a COPY'd package.json and package-lock.json`);
  const tmp = mkdtempSync(join(tmpdir(), 'idyl-npm-'));
  try {
    writeFileSync(join(tmp, 'package.json'), pkg);
    writeFileSync(join(tmp, 'package-lock.json'), lock);
    // Only lockfile entries that install the same bytes on any machine: integrity pinned, no install scripts, no
    // os/cpu-specific packages. npm runs with no user/global config and no npm_config_* env.
    const lj = JSON.parse(lock);
    for (const [k, v] of Object.entries(lj.packages ?? {})) {
      if (!k) continue;
      if (v.hasInstallScript || v.os || v.cpu || (!v.link && !v.integrity)) throw new Error(`lockfile entry not reproducible: ${k}`);
    }
    const env = Object.fromEntries(Object.entries(process.env).filter(([n]) => !/^npm_config_/i.test(n)));
    writeFileSync(join(tmp, 'empty-userrc'), '');
    writeFileSync(join(tmp, 'empty-globalrc'), '');
    const npmMajor = Number(execFileSync('npm', ['-v'], { encoding: 'utf8', env }).split('.')[0]);
    if (npmMajor < 9) throw new Error('npm >= 9 required (lockfile v3)');
    execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund', '--loglevel=error', '--update-notifier=false', `--userconfig=${join(tmp, 'empty-userrc')}`, `--globalconfig=${join(tmp, 'empty-globalrc')}`, '--install-strategy=hoisted'], { cwd: tmp, env, stdio: ['ignore', 'ignore', 'inherit'] });
    const walk = (abs, rel) => {
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) throw new Error(`npm ci produced a symlink: ${rel}`);
      if (st.isDirectory()) {
        entries.set(posix.join(dir, rel).slice(1), null);
        for (const n of readdirSync(abs)) walk(join(abs, n), posix.join(rel, n));
      } else if (st.isFile()) {
        // npm's own install record holds no time or host data, but drop it anyway: the lockfile is the record
        if (rel === 'node_modules/.package-lock.json') return;
        entries.set(posix.join(dir, rel).slice(1), readFileSync(abs));
      } else throw new Error(`npm ci produced a special file: ${rel}`);
    };
    walk(join(tmp, 'node_modules'), 'node_modules');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---- registry (anonymous pull, digests checked)
async function registry(repo) {
  const name = repo.includes('/') ? repo : `library/${repo}`;
  const tok = await (await fetch(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${name}:pull`)).json();
  return async (kind, digest, accept) => {
    const r = await fetch(`https://registry-1.docker.io/v2/${name}/${kind}/${digest}`, { headers: { authorization: `Bearer ${tok.token}`, accept } });
    if (r.status !== 200) throw new Error(`registry ${kind} ${digest}: ${r.status}`);
    const b = Buffer.from(await r.arrayBuffer());
    if (sha256(b) !== digest) throw new Error(`registry ${kind} ${digest}: digest mismatch`);
    return b;
  };
}

if (git('status', '--porcelain', '--untracked-files=no').length && !args.includes('--allow-dirty')) {
  console.error('refused: uncommitted changes (the image is built from HEAD; --allow-dirty to ignore them)');
  process.exit(1);
}
const df = parseDockerfile(readFileSync(dockerfile, 'utf8'));
const get = await registry(df.from.repo);
const OCI_INDEX = 'application/vnd.oci.image.index.v1+json';
const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const index = JSON.parse(await get('manifests', df.from.digest, `${OCI_INDEX}, ${OCI_MANIFEST}`));
const [os, arch] = platform.split('/');
const pick = index.manifests?.find((m) => m.platform?.os === os && m.platform?.architecture === arch);
if (!pick || pick.mediaType !== OCI_MANIFEST) throw new Error('base: no OCI manifest for the platform');
const baseManifest = JSON.parse(await get('manifests', pick.digest, OCI_MANIFEST));
const baseConfigBytes = await get('blobs', baseManifest.config.digest, '*/*');
const baseConfig = JSON.parse(baseConfigBytes);

const entries = new Map();
const skipped = [];
for (const c of df.copies) {
  if (!addTree(entries, c.src.replace(/\/$/, ''), c.dest)) {
    if (!skipMissing) throw new Error(`COPY source missing: ${c.src}`);
    skipped.push(c.src);
  }
}
for (const dir of df.npm) {
  if (skipMissing && !entries.has(posix.join(dir, 'package-lock.json').slice(1))) {
    skipped.push(`RUN npm ci --prefix ${dir}`);
    continue;
  }
  npmLayer(entries, dir);
}
entries.set(df.workdir.slice(1), null);
for (const d of df.dirs) {
  if (d.path === df.workdir) throw new Error(`RUN install -d: ${d.path} must not be WORKDIR`);
  if ([...entries.keys()].some((k) => k.startsWith(`${d.path.slice(1)}/`))) throw new Error(`RUN install -d ${d.path}: must stay empty`);
  entries.set(d.path.slice(1), { uid: d.uid, gid: d.gid, mode: d.mode });
}
const layer = tarOf(entries);
const layerDigest = sha256(layer);
// The code hash of the app layer, from the entries and again from the layer's bytes (what a verifier pulls): equal, or
// the build stops.
const codeSha256 = codeHashOfEntries(entries);
if (codeHashOfTar(layer) !== codeSha256) throw new Error('code hash: entries and layer differ');

const EPOCH = '1970-01-01T00:00:00Z';
const config = {
  ...baseConfig,
  created: EPOCH,
  config: { ...baseConfig.config, WorkingDir: df.workdir, User: df.user ?? baseConfig.config.User, Entrypoint: df.entrypoint === undefined ? baseConfig.config.Entrypoint : df.entrypoint, Cmd: df.entrypoint === undefined ? df.cmd ?? baseConfig.config.Cmd : df.cmd },
  rootfs: { type: 'layers', diff_ids: [...baseConfig.rootfs.diff_ids, layerDigest] },
  history: [...(baseConfig.history ?? []), { created: EPOCH, created_by: 'idyl build-image.mjs: app layer (deploy/gateway-tee/Dockerfile COPY set)' }],
};
const configBytes = Buffer.from(JSON.stringify(config));
const manifest = {
  schemaVersion: 2,
  mediaType: OCI_MANIFEST,
  config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: sha256(configBytes), size: configBytes.length },
  layers: [...baseManifest.layers, { mediaType: 'application/vnd.oci.image.layer.v1.tar', digest: layerDigest, size: layer.length }],
};
const manifestBytes = Buffer.from(JSON.stringify(manifest));
const manifestDigest = sha256(manifestBytes);

const blobs = join(out, 'blobs', 'sha256');
mkdirSync(blobs, { recursive: true });
const put = (b) => writeFileSync(join(blobs, sha256(b).slice(7)), b);
put(layer);
put(configBytes);
put(manifestBytes);
if (withBase) {
  for (const l of baseManifest.layers) put(await get('blobs', l.digest, '*/*'));
  // docker-archive view of the same blobs, so `docker load` works without an OCI-aware image store (local tests)
  const blob = (d) => `blobs/sha256/${d.slice(7)}`;
  writeFileSync(join(out, 'manifest.json'), JSON.stringify([{ Config: blob(manifest.config.digest), RepoTags: ['idyl-gateway-tee:repro'], Layers: manifest.layers.map((l) => blob(l.digest)) }]));
}
writeFileSync(join(out, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }));
writeFileSync(join(out, 'index.json'), JSON.stringify({ schemaVersion: 2, mediaType: OCI_INDEX, manifests: [{ mediaType: OCI_MANIFEST, digest: manifestDigest, size: manifestBytes.length, annotations: { 'org.opencontainers.image.ref.name': skipped.length ? 'idyl-gateway-tee-dev-incomplete' : 'idyl-gateway-tee' } }] }));
console.log(JSON.stringify({ complete: skipped.length === 0, manifest_digest: manifestDigest, config_digest: manifest.config.digest, app_layer_diff_id: layerDigest, code_sha256: codeSha256, app_layer_files: [...entries.values()].filter((v) => v !== null).length, base: { image: `${df.from.repo}@${df.from.digest}`, platform_manifest: pick.digest }, skipped }, null, 2));
