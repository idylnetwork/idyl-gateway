// R-P3 "Build rule" (2026-12-30): a configuration or a workload of NEAR's machines that the signed list does not name is accepted when
// the one signed rule in that list (idyl-protocol build-rule.js) allows it and this file proves it:
//   1. every other check of G4 has passed or is still to pass (g4.js): the rule is asked only about the three kinds below, never about
//      the operating system or the processor's policy, and only for a machine of the app and the key service that the rule names
//   2. every image of NEAR's that is new here has a build proof from its one public source and is not older than the one it replaces
//      (build-proof.js); every other image has a digest that stands in a configuration a person signed
//   3. the configuration is compared, by structure, with one whose hash the list names, never with one that only a rule
//      admitted (build-compare.js); the same for every kind of route
//   4. a model machine runs compose files that lie, byte for byte, on NEAR's public branch, or that the list already names
// The same code judges in the gateway's enclave, which fetches the proofs, and in an app that checks again what it was given.
// What comes out is remembered here (`made`): g4.js and recheck.js believe only such an object, for exactly this rule and value.
// Pure: whatever it needs is asked of the caller (`have`). No answer is a no, with a word that says which point failed.
import crypto from 'node:crypto';
import { buildRuleOf, BUILD_RULE_KIND } from '../../idyl-protocol/src/build-rule.js';
import { NEAR_WORKLOAD_KIND, parseNearWorkload } from '../../idyl-protocol/src/lists.js';
import { readBuildProof, BuildRefused } from './build-proof.js';

export { BuildRefused };
export const BUILD_KINDS = Object.freeze(['near-gateway-compose', 'near-model-compose', NEAR_WORKLOAD_KIND]);
const MANAGER = 'nearaidev/compose-manager';
const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const refuse = (reason, about = null) => {
  throw new BuildRefused(reason, about);
};

const made = new WeakSet(); // releases that judgeBuild made, in this process

/** true only for a release judgeBuild made under exactly the rule in these entries, for this kind and value. */
export function buildAdmits(entries, provider, kind, value, release) {
  if (provider !== 'near' || !made.has(release) || release.kind !== kind || release.value !== value) return false;
  const rule = buildRuleOf(entries);
  return rule !== null && rule.id === release.rule;
}

/** What the signed list names of a kind, as Set. */
export const listedOf = (entries, kind) => new Set((entries ?? []).filter((e) => e?.provider === 'near' && e.kind === kind && typeof e.measurement === 'string').map((e) => e.measurement));

/** '<model>|<file>@<sha256>#<commit>[svc+…],…;manager=<image@digest>' → { model, files: [{ file, sha256, commit }], manager: { repo, digest } } or null. */
export function readWorkload(value) {
  const w = parseNearWorkload(value);
  const m = /^(.+);manager=([a-z0-9._/-]+)@(sha256:[0-9a-f]{64})$/.exec(w?.workload ?? '');
  if (!m) return null;
  const files = m[1].split(/(?<=\]),/).map((x) => /^([A-Za-z0-9._/-]{1,200})@([0-9a-f]{64})#([0-9a-f]{7,64}|-)\[[A-Za-z0-9._!*+-]+\]$/.exec(x));
  return files.every(Boolean) ? { model: w.model, files: files.map(([, file, sha256, commit]) => ({ file, sha256, commit })), manager: { repo: m[2], digest: m[3] } } : null;
}

/**
 * judgeBuild({ entries, kind, value, route, machine, text, have }) → release, or throws BuildRefused.
 *   entries: the signed list's; value: the measurement in question; machine: { app_id, mr_kms, key_provider } out of its own quote
 *   route: { model }: the model asked for
 *   text: the configuration the machine proved, for the two compose kinds
 *   have: { signedText(kind) → texts of configurations whose hash the list names, the one last seen running first;
 *           proof(repo, digest) → the bytes of its build proof; onBranch(file, sha256) → whether the file lay so on the branch }
 *         each may be async, answer null, or throw BuildRefused (a source that cannot be reached)
 * release: { kind, value, rule, project, version, builds: [{ image, digest, repository, commit, built_at }], used: { text?, files?, proofs } }
 *   project, version: the repository and the commit to look at (null: no new build, only things that went away); used: what an app needs to check it again
 */
export async function judgeBuild({ entries, kind, value, route, machine, text = null, have }) {
  const rule = buildRuleOf(entries);
  if (!rule || !BUILD_KINDS.includes(kind)) refuse('no_rule');
  const app = kind === 'near-gateway-compose' ? rule.gateway_app_id : rule.model_app_id;
  if (!machine) refuse('not_checked'); // an AMD machine says this in another form: only listed values there
  if (machine.app_id !== app) refuse('other_app');
  if (machine.mr_kms !== rule.key_service.mr_kms || machine.key_provider !== rule.key_service.key_provider) refuse('other_key_service');
  const proofs = {};
  const builds = new Map();
  /** A new build is proven, and so is the one it replaces: the new one must not be older. */
  async function prove({ repo, digest, was }) {
    const one = async (d) => {
      const name = `${repo}@${d}`;
      if (builds.has(name)) return builds.get(name);
      const bytes = await have.proof(repo, d);
      if (bytes == null) refuse('no_proof', name);
      const b = await readBuildProof(rule, repo, d, bytes);
      proofs[name] = Buffer.from(bytes).toString('base64');
      builds.set(name, b);
      return b;
    };
    const before = was ? one(was) : null; // both at once; what is wrong with the new one is said first
    before?.catch(() => {});
    const b = await one(digest);
    if (before && (await before).built_at > b.built_at) refuse('older_build', `${repo}@${digest}`);
    return b;
  }
  const fresh = [];
  const done = (project, version, extra = {}) => {
    const release = Object.freeze({ kind, value, rule: rule.id, builds: Object.freeze([...new Map(fresh.map((b) => [`${b.image}@${b.digest}`, b])).values()]), project, version, used: { ...extra, proofs } });
    made.add(release);
    return release;
  };

  if (kind === NEAR_WORKLOAD_KIND) {
    const now = readWorkload(value);
    if (!now || now.model !== route?.model) refuse('unreadable', 'workload');
    const listed = [...listedOf(entries, kind)].map(readWorkload).filter(Boolean);
    if (!listed.some((w) => w.model === now.model)) refuse('model_not_signed'); // the rule never opens a model that no person signed
    const signed = new Set(listed.flatMap((w) => w.files.map((f) => `${f.file}@${f.sha256}`)));
    const fromBranch = now.files.filter((f) => !signed.has(`${f.file}@${f.sha256}`));
    for (const f of fromBranch) if ((await have.onBranch(f.file, f.sha256)) !== true) refuse('file_not_on_branch', f.file);
    const managers = listed.map((w) => w.manager).filter((m) => m.repo === now.manager.repo);
    if (now.manager.repo !== MANAGER) refuse('other_image', now.manager.repo);
    if (!managers.some((m) => m.digest === now.manager.digest)) {
      if (managers.length === 0) refuse('model_not_signed');
      for (const m of new Set(managers.map((x) => x.digest))) fresh.push(await prove({ ...now.manager, was: m }));
    }
    const at = fromBranch[0] ?? now.files[0];
    return done(rule.files.repository, at.commit === '-' ? null : at.commit, { files: fromBranch.map((f) => ({ file: f.file, sha256: f.sha256 })) });
  }

  if (typeof text !== 'string' || sha256hex(text) !== value) refuse('unreadable', 'configuration');
  const listed = listedOf(entries, kind);
  const bases = ((await have.signedText(kind)) ?? []).filter((t) => typeof t === 'string' && listed.has(sha256hex(t)));
  if (bases.length === 0) refuse('no_signed_configuration');
  const { compareConfiguration } = await import('./build-compare.js'); // here only: the operator's tools import this file without its packages
  const ours = new Set(rule.images.map((x) => x.image));
  // against the one that ran last; an older signed one only when it cannot be held against that (NEAR went back and on from there)
  let first = null;
  for (const base of bases) {
    const { problems, builds: news } = compareConfiguration(ours, base, text, { hostLabels: kind === 'near-model-compose' });
    first ??= problems.length ? { ...problems[0], more: problems.length - 1 } : null;
    if (problems.length) continue;
    for (const b of news) fresh.push(await prove(b));
    const main = fresh.find((b) => b.image === 'nearaidev/cloud-api') ?? fresh[0] ?? null;
    return done(main?.repository ?? null, main?.commit ?? null, { text: base });
  }
  throw Object.assign(new BuildRefused(first.reason, first.about), { more: first.more });
}

/**
 * The values of one machine that the list does not name, each judged. facts: near.js factsOf (measurements); g, m: what
 * verifyGateway and verifyModel gave. → { releases: { [kind]: release }, refused: { kind, value, reason, about, more } | null }
 * Nothing is asked of `have` when the rule cannot help: no rule, or a system (OS) that no person signed.
 */
export async function judgeMachine({ entries, facts, g, m, route, have }) {
  const releases = {};
  const ms = facts.measurements;
  const open = Object.keys(ms).filter((kind) => !listedOf(entries, kind).has(ms[kind]));
  if (open.length === 0 || !(entries ?? []).some((e) => e?.kind === BUILD_RULE_KIND)) return { releases, refused: null };
  const system = open.find((kind) => !BUILD_KINDS.includes(kind));
  if (system) return { releases, refused: { kind: system, value: ms[system], reason: 'system_not_signed', about: null, more: 0 } };
  for (const kind of open) {
    const of = kind === 'near-gateway-compose' ? g : m;
    try {
      releases[kind] = await judgeBuild({ entries, kind, value: ms[kind], route, machine: of.from, text: of.text, have });
    } catch (e) {
      const known = e instanceof BuildRefused;
      return { releases, refused: { kind, value: ms[kind], reason: known ? e.reason : 'not_checked', about: known ? e.about : null, more: e?.more ?? 0 } };
    }
  }
  return { releases, refused: null };
}

/** What goes into the evidence, so that an app can judge the same again: the signed configuration compared with, and the proofs. */
export function buildEvidence(releases) {
  const list = Object.values(releases);
  if (list.length === 0) return null;
  const kinds = {};
  for (const { kind, used } of list) {
    const { proofs: _p, ...rest } = used;
    kinds[kind] = rest;
  }
  return { v: 1, kinds, proofs: Object.assign({}, ...list.map((r) => r.used.proofs)) };
}

/** `have` for an app: only what lies in the evidence. A branch cannot be asked without a connection. */
export function haveFromEvidence(build) {
  const known = build?.v === 1 && build.kinds && typeof build.kinds === 'object' && build.proofs && typeof build.proofs === 'object';
  return {
    signedText: (kind) => (known && typeof build.kinds[kind]?.text === 'string' ? [build.kinds[kind].text] : []),
    proof: (repo, digest) => (known && typeof build.proofs[`${repo}@${digest}`] === 'string' ? Buffer.from(build.proofs[`${repo}@${digest}`], 'base64') : null),
    onBranch: () => refuse('not_checked'),
  };
}
/** Refusals that say only that this version, or this evidence, cannot decide it: "not re-checked", never "failed". A system that the
 *  list does not name is not among them: no rule covers it. */
export const NOT_DECIDED = Object.freeze(['not_checked', 'no_rule', 'no_signed_configuration', 'no_proof']);
