// R-P3 "Build rule" (v0.30, 2026-12-30): one signed entry of the AcceptedList says from which public sources new code of
// NEAR's machines may be accepted without a signature for each value. The proof is made and judged elsewhere
// (idyl-provider-verify src/build-rule.js); this file is only the entry: its form, the one rule that is signed today, and what
// it means in plain words for the person who signs it.
//
// The entry has the shape of an ordinary measurement, { provider: 'near', kind: 'near-build-rule', measurement }, so that every
// app and gateway since v0.4 takes the list as before: for them it is a value that no machine shows. `measurement` is the
// canonical JSON of the rule:
//   v 1; issuer, owner, owner_id: who signs the build proofs (the OIDC issuer; the GitHub account and its number)
//   images: { image, repository, repository_id, workflow, ref }: each image with the one source it may come from
//   files: { repository, ref }: where the compose files of model machines lie
//   gateway_app_id, model_app_id, key_service: { mr_kms, key_provider }: the only apps and the only key service whose machines may run it
// An entry that is not exactly in this form, or a second one, is no rule at all: then only listed values pass.
import { T, check } from './schema.js';
import { canonicalBytes } from './canonical.js';

export const BUILD_RULE_KIND = 'near-build-rule';
/** The first protocol minor whose apps know the rule. An older one would call evidence that only the rule admits false, so it is not sent that. */
export const BUILD_RULE_SINCE = 30;

const like = (re, what) => (v, p) => (typeof v === 'string' && v.length <= 256 && re.test(v) ? v : T.lit(what)(Symbol(), p));
const GithubId = like(/^[1-9][0-9]{0,19}$/, 'decimal GitHub id');
const Repository = like(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, '<owner>/<repository>');
const Branch = like(/^refs\/heads\/[A-Za-z0-9._-]+$/, 'refs/heads/<branch>');
const Rule = T.obj({
  v: T.lit(1),
  issuer: like(/^https:\/\/[a-z0-9.-]+$/, 'https://<OIDC issuer>'),
  owner: like(/^[A-Za-z0-9-]+$/, 'GitHub account'), owner_id: GithubId,
  images: T.arr(T.obj({
    image: like(/^[a-z0-9-]+\/[a-z0-9._-]+$/, '<account>/<image> on Docker Hub'),
    repository: Repository, repository_id: GithubId,
    workflow: like(/^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/, '.github/workflows/<file>'),
    ref: Branch,
  }), 16),
  files: T.obj({ repository: Repository, ref: Branch }),
  gateway_app_id: T.hex(20), model_app_id: T.hex(20),
  key_service: T.obj({ mr_kms: T.hex(32), key_provider: like(/^[a-z0-9-]{1,32}:[0-9a-f]{2,230}$/, '<name>:<hex id>') }),
});

const textOf = (rule) => Buffer.from(canonicalBytes(rule)).toString('utf8');

/** The entry's measurement → the rule (frozen, with its own text as `id`), or null when it is not exactly one. */
export function parseBuildRule(measurement) {
  if (typeof measurement !== 'string' || measurement.length > 4096) return null;
  try {
    const rule = check(Rule, JSON.parse(measurement), 'rule');
    if (textOf(rule) !== measurement) return null; // one form only: a doubled key or another order is not it
    if (new Set(rule.images.map((x) => x.image)).size !== rule.images.length || rule.images.length === 0) return null;
    if (![...rule.images, rule.files].every((x) => x.repository.startsWith(`${rule.owner}/`))) return null;
    return Object.freeze({ ...rule, id: measurement });
  } catch {
    return null;
  }
}

/** The one build rule of a list's entries, or null: none, more than one, or one that is not in the form. */
export function buildRuleOf(entries) {
  const found = (Array.isArray(entries) ? entries : []).filter((e) => e?.kind === BUILD_RULE_KIND);
  return found.length === 1 && found[0].provider === 'near' ? parseBuildRule(found[0].measurement) : null;
}

const COMPOSE_MANAGER = { repository: 'nearai/compose-manager', repository_id: '1149679494', workflow: '.github/workflows/build.yml', ref: 'refs/heads/master' };
/** The only sources a rule is signed for today (lintAcceptedList), as NEAR's proofs and its machines showed them on 2026-12-30. */
export const NEAR_BUILD_SOURCES = Object.freeze({
  v: 1,
  issuer: 'https://token.actions.githubusercontent.com',
  owner: 'nearai', owner_id: '29134221',
  images: [
    { image: 'nearaidev/cloud-api', repository: 'nearai/cloud-api', repository_id: '1058168140', workflow: '.github/workflows/build.yml', ref: 'refs/heads/main' },
    { image: 'nearaidev/cvm-ingress', repository: 'nearai/cvm-ingress', repository_id: '1179246402', workflow: '.github/workflows/build-push.yml', ref: 'refs/heads/main' },
    { image: 'nearaidev/compose-manager', ...COMPOSE_MANAGER },
    { image: 'nearaidev/compose-manager-otelcol', ...COMPOSE_MANAGER },
    { image: 'nearaidev/compose-manager-launcher', ...COMPOSE_MANAGER },
  ],
  files: { repository: 'nearai/cvm-compose-files', ref: 'refs/heads/main' },
  gateway_app_id: 'f550fdfb4eb8ad787c1bcd423f091cbb4a4431ae',
  model_app_id: '2c0a0c96cb6dbd659bf1446e2f3fce58172ff91b',
  key_service: {
    mr_kms: '22a6652c0ce74e50b549c0f9c21d53c5861598ec4d58cf3286d158104923bc56',
    key_provider: 'kms:3059301306072a8648ce3d020106082a8648ce3d03010703420004394aaed2c745e6a457cb835f7f47423f57ff3ead71b92abff6bdc14d905b319f2e13961b42c50740dae4498d9c51dd7a2e227660c9e5c504083cda06b6c11682',
  },
});

/** The list entry of a rule. */
export const buildRuleEntry = (sources = NEAR_BUILD_SOURCES) => ({ provider: 'near', kind: BUILD_RULE_KIND, measurement: textOf(sources) });

/** Sign-time check of the build rules among a list's entries → problems. Only the known sources. */
export function lintBuildRules(entries) {
  const out = [];
  const known = buildRuleEntry();
  const rules = (Array.isArray(entries) ? entries : []).map((e, i) => [e, i]).filter(([e]) => e?.kind === BUILD_RULE_KIND);
  for (const [e, i] of rules) {
    if (e.provider !== known.provider || e.measurement !== known.measurement) out.push(`entries[${i}]: ${BUILD_RULE_KIND}: ${e.provider !== 'near' || !parseBuildRule(e.measurement) ? 'not in the form of a build rule' : 'not the known sources, apps and key service'}`);
  }
  if (rules.length > 1) out.push(`entries: ${rules.length} build rules: at most one`);
  return out;
}

/** What the entry means, for the person who signs it: plain sentences, every field in them. */
export function buildRuleWords(rule) {
  const sources = new Map();
  for (const x of rule.images) {
    const from = `github.com/${x.repository} (no. ${x.repository_id}), ${x.workflow}, ${x.ref}`;
    sources.set(from, [...(sources.get(from) ?? []), x.image]);
  }
  return [
    'With this entry new code of NEAR is accepted WITHOUT YOUR SIGNATURE for each value, as long as this list is valid.',
    `Only images with a public build proof signed through ${rule.issuer} by ${rule.owner} (account no. ${rule.owner_id}), from exactly:`,
    ...[...sources].map(([from, images]) => `  ${from}: ${images.join(', ')}`),
    'Never an older build than the one it replaces. Images of others only as they stand in a configuration that you signed.',
    'The set-up of a machine is compared with one that you signed: a new service, setting, port, file, address or right, or logs changed, WAITS FOR YOU.',
    `Compose files of model machines: only as they lie on github.com/${rule.files.repository}, ${rule.files.ref}.`,
    `Only machines of the apps ${rule.gateway_app_id} (gateway) and ${rule.model_app_id} (models),`,
    `  with the key service ${rule.key_service.key_provider.slice(0, 12)}...${rule.key_service.key_provider.slice(-12)}, measured ${rule.key_service.mr_kms}.`,
    'The operating system and the processor rules stay as they are: only what the list names. You can switch the rule off at any time without a signature.',
  ];
}
