// R-P3 "Build rule" (2026-12-30): what the gateway's enclave fetches and keeps so that new code of NEAR's can be judged without a
// person (packages/idyl-provider-verify src/build-rule.js judges; near.js asks, and only for a value the signed list does not name).
//
// Fetched, over our own hybrid post-quantum TLS like everything on the provider side, from these hosts and no other; nothing about a
// request, a person or this gateway is in what is asked:
//   Docker Hub (auth.docker.io, registry-1.docker.io, and production.cloudfront.docker.com, where it sends for the bytes): the build
//     proof that GitHub's build put beside an image (OCI referrers, a Sigstore bundle). What it says is checked by its signatures.
//   raw.githubusercontent.com: one compose file of the branch the rule names. That it lies there is what the TLS connection says.
// Limits: a size for each answer, FETCH_MS for each fetch, JUDGE_MS for one judgement. A source that is silent means "not yet".
//
// Kept (on the gateway's encrypted disk, `store`), each read again with suspicion after a restart:
//   texts   configurations of NEAR's machines that passed a check here; one may be compared with only while the signed list names its hash
//   proofs  build proofs; each is verified again whenever it is used
//   files   '<file>@<sha256>' of compose files that this enclave itself saw on the branch
// One of these for all provider instances of a gateway: pictures and dictation run on the same machines of NEAR's.
import crypto from 'node:crypto';
import { pqRequest, readBody } from './pq-transport.js';
import { readBuildProof, PROOF_MAX_BYTES } from '../../../packages/idyl-provider-verify/src/build-proof.js';
import { judgeMachine, listedOf, BuildRefused, BUILD_KINDS } from '../../../packages/idyl-provider-verify/src/build-rule.js';
import { buildRuleOf } from '../../../packages/idyl-protocol/src/build-rule.js';

const HOSTS = Object.freeze({ token: 'auth.docker.io', registry: 'registry-1.docker.io', blobs: 'production.cloudfront.docker.com', files: 'raw.githubusercontent.com' });
export const FETCH_MS = 8_000;
export const JUDGE_MS = 12_000;
/** How long a check waits for a judgement, ms. free: another machine can be used at once (what is kept is judged in this time; nothing is
 *  waited for from outside); none: nothing else can. After that it goes on beside, and the route is checked again when it is done. */
export const PATIENCE_MS = Object.freeze({ free: 500, none: 5_000 });
const REMEMBER_MS = 60_000; // a judgement, for the check that follows it
const FILE_MAX = 2 * 1024 * 1024;
const TEXT_MAX = 512 * 1024;
const KEEP = Object.freeze({ texts: 12, proofs: 64, files: 512 }); // texts: of each kind
const SLSA = 'https://slsa.dev/provenance/v1';
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const FILE = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))(?!.*\/\/)[A-Za-z0-9._-][A-Za-z0-9._/-]{0,199}$/;
const TEXT_KINDS = BUILD_KINDS.slice(0, 2);
const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const unreachable = () => new BuildRefused('source_unreachable');

/**
 * createNearBuilds({ store, now, request, log }) →
 *   judge({ entries, facts, g, m, route }) → { releases, refused } (build-rule.js judgeMachine with what is fetched or kept)
 *                           and, when nothing is left open, the configurations of this machine are kept
 *   judgeAll([{ key, facts, g, m }], { entries, route, later }) → the same for each machine of one check, null: not known yet (then
 *                           later() once all are). Without `later` it waits for all
 *   configurations(entries) → [{ kind, sha256, seen_at, signed }], textOf(sha256), take(texts, entries) → how many were kept (below)
 * store: { load() → object | null, save(object) }; null: nothing outlives the process.
 */
export function createNearBuilds({ store = null, now = Date.now, request = pqRequest, log = () => {}, patience = PATIENCE_MS } = {}) {
  const texts = new Map(); // `${kind}|${sha256}` → { kind, sha256, text, at }
  const proofs = new Map(); // `${repo}@${digest}` → Buffer
  const files = new Map(); // `${file}@${sha256}` → at
  const asked = new Map(); // what is being fetched now: one question at a time for all who ask
  const judged = new Map(); // machine, as judged → { entries, until, p }

  const trim = (m, n) => {
    while (m.size > n) m.delete(m.keys().next().value); // the longest unused first
  };
  /** → true when this text was not here yet. Over the limit goes the oldest that the signed list does not name. */
  function keepText(kind, text, at, entries = []) {
    if (!TEXT_KINDS.includes(kind) || typeof text !== 'string' || text.length === 0 || text.length > TEXT_MAX || !Number.isSafeInteger(at)) return false;
    const sha256 = sha256hex(text);
    const k = `${kind}|${sha256}`;
    const known = texts.delete(k);
    texts.set(k, { kind, sha256, text, at });
    const all = [...texts].filter(([, t]) => t.kind === kind).sort(([, x], [, y]) => x.at - y.at);
    const signed = listedOf(entries, kind);
    if (all.length > KEEP.texts) texts.delete((all.find(([q, t]) => q !== k && !signed.has(t.sha256)) ?? all[0])[0]);
    return !known;
  }
  try {
    const s = store?.load() ?? {};
    for (const t of Array.isArray(s.texts) ? s.texts : []) keepText(t?.kind, t?.text, t?.at);
    for (const [k, v] of Array.isArray(s.proofs) ? s.proofs : []) if (typeof k === 'string' && typeof v === 'string' && v.length <= PROOF_MAX_BYTES * 2) proofs.set(k, Buffer.from(v, 'base64'));
    for (const [k, at] of Array.isArray(s.files) ? s.files : []) if (/^[A-Za-z0-9._/-]+@[0-9a-f]{64}$/.test(k) && Number.isSafeInteger(at)) files.set(k, at);
  } catch {
    log('near_builds_store', { reason: 'load' }); // a convenience: everything can be fetched or seen again
  }
  function save() {
    if (!store) return;
    try {
      store.save({ v: 1, texts: [...texts.values()].map(({ kind, text, at }) => ({ kind, text, at })), proofs: [...proofs].map(([k, b]) => [k, b.toString('base64')]), files: [...files] });
    } catch {
      log('near_builds_store', { reason: 'save' });
    }
  }

  function once(key, fn) {
    if (!asked.has(key)) asked.set(key, fn().finally(() => asked.delete(key)));
    return asked.get(key);
  }

  /** One GET at a fixed host → { status, headers, bytes }. A failed connection, or an answer too large or too late, throws. */
  async function get(host, path, { headers = {}, max, signal }) {
    const r = await request(`https://${host}${path}`, { method: 'GET', headers: { accept: '*/*', 'accept-encoding': 'identity', ...headers }, signal });
    return { status: r.status, headers: r.headers ?? {}, bytes: await readBody(r.body, max) };
  }
  const json = (r) => JSON.parse(r.bytes.toString('utf8'));
  const good = (r) => {
    if (r.status !== 200) throw new Error(`http_${r.status}`);
    return r;
  };

  /** The first build proof beside an image that holds (the same bytes may have been built again later: what counts is how old the code is);
   *  else the first one, so that the judge can say what is wrong; null: none there. */
  async function fetchProof(rule, repo, digest) {
    const signal = AbortSignal.timeout(FETCH_MS);
    const { token } = json(good(await get(HOSTS.token, `/token?service=registry.docker.io&scope=repository:${repo}:pull`, { max: 64 * 1024, signal })));
    if (typeof token !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(token)) throw new Error('token');
    const at = (what, max) => get(HOSTS.registry, `/v2/${repo}/${what}`, { headers: { authorization: `Bearer ${token}` }, max, signal });
    const list = await at(`referrers/${digest}`, 512 * 1024);
    if (list.status === 404) return null;
    const made = (m) => String(m.annotations?.['org.opencontainers.image.created'] ?? '');
    const found = (json(good(list)).manifests ?? []).filter((m) => m?.annotations?.['dev.sigstore.bundle.predicateType'] === SLSA && DIGEST.test(m.digest)).sort((a, b) => (made(a) < made(b) ? -1 : 1));
    let first = null;
    for (const m of found.slice(0, 3)) {
      const blob = json(good(await at(`manifests/${m.digest}`, 64 * 1024)))?.layers?.[0]?.digest;
      if (!DIGEST.test(blob)) continue;
      let r = await at(`blobs/${blob}`, PROOF_MAX_BYTES);
      if (r.status >= 301 && r.status <= 308) {
        const to = new URL(String(r.headers.location));
        if (to.protocol !== 'https:' || to.host !== HOSTS.blobs || to.username || to.password) throw new Error('redirect');
        r = await get(HOSTS.blobs, to.pathname + to.search, { max: PROOF_MAX_BYTES, signal });
      }
      if (`sha256:${sha256hex(good(r).bytes)}` !== blob) throw new Error('blob');
      first ??= r.bytes;
      if (await readBuildProof(rule, repo, digest, r.bytes).then(() => true, () => false)) return r.bytes;
    }
    return first;
  }

  async function proof(rule, repo, digest) {
    const key = `${repo}@${digest}`;
    if (!rule.images.some((x) => x.image === repo) || !DIGEST.test(digest)) return null;
    const kept = proofs.get(key);
    if (kept && (await readBuildProof(rule, repo, digest, kept).then(() => true, () => false))) return kept;
    return once(`proof|${rule.id}|${key}`, async () => {
      let bytes;
      try {
        bytes = await fetchProof(rule, repo, digest);
      } catch {
        throw unreachable();
      }
      if (bytes && (await readBuildProof(rule, repo, digest, bytes).then(() => true, () => false))) {
        proofs.delete(key);
        proofs.set(key, bytes);
        trim(proofs, KEEP.proofs);
        save();
      }
      return bytes;
    });
  }

  /** Whether this file lay so on the branch when this enclave looked: now, or earlier. */
  async function onBranch(rule, file, sha256) {
    const key = `${file}@${sha256}`;
    if (files.has(key)) return true;
    if (!FILE.test(file)) return false;
    const seen = await once(`file|${rule.id}|${file}`, async () => {
      try {
        const r = await get(HOSTS.files, `/${rule.files.repository}/${rule.files.ref}/${file}`, { max: FILE_MAX, signal: AbortSignal.timeout(FETCH_MS) });
        if (r.status === 404) return null;
        return sha256hex(good(r).bytes);
      } catch {
        throw unreachable();
      }
    });
    if (seen) {
      files.delete(`${file}@${seen}`);
      files.set(`${file}@${seen}`, now());
      trim(files, KEEP.files);
      save();
    }
    return seen === sha256;
  }

  async function judgeNow({ entries, facts, g, m, route }) {
    const rule = buildRuleOf(entries);
    const have = {
      signedText: (kind) => [...texts.values()].filter((t) => t.kind === kind).sort((x, y) => y.at - x.at).map((t) => t.text),
      proof: (repo, digest) => proof(rule, repo, digest),
      onBranch: (file, sha256) => onBranch(rule, file, sha256),
    };
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ releases: {}, refused: { kind: null, value: null, reason: 'source_unreachable', about: null, more: 0 } }), JUDGE_MS);
    });
    let r;
    try {
      r = await Promise.race([judgeMachine({ entries, facts, g, m, route, have }), late]);
    } finally {
      clearTimeout(timer);
    }
    if (allListed(entries, facts, r.releases)) {
      const fresh = [keepText('near-gateway-compose', g.text, now(), entries), keepText('near-model-compose', m.text, now(), entries)];
      if (fresh.includes(true)) save();
    }
    return r;
  }
  const allListed = (entries, facts, releases = {}) => Object.entries(facts.measurements).every(([kind, value]) => releases[kind] || listedOf(entries, kind).has(value));

  function judge(q) {
    const key = sha256hex(JSON.stringify([q.route.model, q.facts.measurements, q.g?.from, q.m?.from]));
    const had = judged.get(key);
    if (had && had.entries === q.entries && now() < had.until) return had.p;
    const one = { entries: q.entries, until: Infinity, p: judgeNow(q).finally(() => (one.until = now() + REMEMBER_MS)) };
    judged.delete(key);
    judged.set(key, one);
    trim(judged, KEEP.proofs);
    return one.p;
  }

  return {
    judge,
    async judgeAll(list, { entries, route, later = null }) {
      // A key is usable only when every machine holding it passed (I2), so only one that no open machine holds is free now
      const open = new Set(list.filter((x) => !allListed(entries, x.facts)).map((x) => x.key));
      const asks = list.map((x) => judge({ entries, facts: x.facts, g: x.g, m: x.m, route }));
      const all = Promise.all(asks);
      if (!later) return all;
      let timer;
      const late = new Promise((resolve) => {
        timer = setTimeout(resolve, list.some((x) => !open.has(x.key)) ? patience.free : patience.none, null);
      });
      const out = await Promise.all(asks.map((p) => Promise.race([p, late])));
      clearTimeout(timer);
      if (out.includes(null)) all.then(later, later);
      return out;
    },
    configurations: (entries) => [...texts.values()].map((t) => ({ kind: t.kind, sha256: t.sha256, seen_at: t.at, signed: listedOf(entries, t.kind).has(t.sha256) })),
    textOf: (sha256) => [...texts.values()].find((t) => t.sha256 === sha256)?.text ?? null,
    /** Texts from another gateway of ours, for a machine that has seen none yet: taken only when the signed list names their hash. */
    take(list, entries) {
      let n = 0;
      for (const text of list) {
        for (const kind of TEXT_KINDS) {
          const sha256 = typeof text === 'string' ? sha256hex(text) : '';
          if (listedOf(entries, kind).has(sha256) && !texts.has(`${kind}|${sha256}`) && keepText(kind, text, now(), entries)) n++;
        }
      }
      if (n > 0) {
        judged.clear();
        save();
      }
      return n;
    },
  };
}
