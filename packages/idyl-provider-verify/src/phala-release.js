// R-PH2. Offline, identical in the gateway and the client. A proof carries
// three signed envelopes and the exact measurement file. The quote supplies
// the other two files (the Docker text is embedded in the measured compose).
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { certificateOf, fulcioExtensions } from './release-rule.js';
import { PHALA_COMPOSE, compareStable, phalaRuleOf, phalaRuleEntry, stableVersion } from '../../idyl-protocol/src/phala-rule.js';

const project = 'Dstack-TEE/private-ai-gateway';
const url = 'https://github.com/' + project;
const releaseType = 'https://in-toto.io/attestation/release/v0.2';
export const measurementsType = url + '/gateway-measurements/v2';
export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const checked = new WeakSet();
function requireFact(ok, why) {
  if (!ok) throw new Error('phala_' + why);
}

// Match the exact raw byte template. Never reserialize YAML or normalize whitespace.
function fields(compose) {
  let template = compose;
  function one(pattern, name) {
    const matches = [...compose.matchAll(pattern)];
    requireFact(matches.length === 1, name);
    const [, prefix, value] = matches[0];
    template = template.replace(matches[0][0], prefix + '<' + name + '>');
    return value;
  }
  const commit = one(/(PRIVATE_AI_GATEWAY_REPO_COMMIT=)([0-9a-f]{40})(?=\\n)/g, 'commit');
  const source = one(/(PRIVATE_AI_GATEWAY_SOURCE_SHA256=)([0-9a-f]{64})(?=\\n)/g, 'source');
  one(/(private-ai-gateway\.config-rev: \\")([0-9]+)(?=\\")/g, 'revision');
  return { commit, source, template: digest(template) };
}
function pins(m) {
  const { mrtd, rtmr0, rtmr1, rtmr2 } = m.os;
  return {
    'phala-gateway-app': m.app.app_id,
    'phala-gateway-os': [mrtd, rtmr0, rtmr1, rtmr2].join(':'),
    'phala-gateway-kms': 'root:' + m.kms.k256_public_key + ';key-provider:kms:' + m.kms.ca_public_key,
  };
}
export function templateEntry(compose, m) {
  const { template, commit } = fields(compose);
  const image = m.app.launcher_image;
  requireFact(m.app.repo_url === url + '.git' && m.app.repo_commit === commit && m.app.compose_hash === digest(compose), 'source');
  requireFact(
    /^ghcr\.io\/redpill-ai\/private-ai-launcher@sha256:[0-9a-f]{64}$/.test(image) &&
      JSON.parse(compose)
        .docker_compose_file.split('\n')
        .filter((l) => l.trim() === 'image: ' + image).length === 1,
    'launcher',
  );
  return phalaRuleEntry({ minimum: m.release, template, launcher: image.slice(-64), identity: digest(JSON.stringify(pins(m))) });
}

let libraries;
async function load() {
  const [{ Verifier, toTrustMaterial, toSignedEntity }, { bundleFromJSON }, { TrustedRoot }, { ROOTS }] = await Promise.all([
    import('@sigstore/verify'),
    import('@sigstore/bundle'),
    import('@sigstore/protobuf-specs'),
    import('./phala-roots.js'),
  ]);
  const roots = ROOTS.map((r) => toTrustMaterial(TrustedRoot.fromJSON(r)));
  // GitHub timestamps releases with its TSA. The public workflow must prove
  // both certificate transparency and Rekor inclusion against separate roots.
  return {
    workflow: new Verifier(roots[0]),
    github: new Verifier(roots[1], { ctlogThreshold: 0, tlogThreshold: 0, timestampThreshold: 1 }),
    entity: (b) => toSignedEntity(bundleFromJSON(b)),
  };
}
function statement(lib, b, github, at) {
  const vm = b.verificationMaterial;
  requireFact(
    b.mediaType === 'application/vnd.dev.sigstore.bundle.v0.3+json' &&
      vm.certificate &&
      !vm.publicKey &&
      !vm.x509CertificateChain &&
      !b.messageSignature &&
      b.dsseEnvelope.payloadType === 'application/vnd.in-toto+json' &&
      b.dsseEnvelope.signatures.length === 1,
    'bundle',
  );
  const entity = lib.entity(b);
  const ts = entity.timestamps;
  requireFact(ts.length === 1 && ts[0].$case === (github ? 'timestamp-authority' : 'transparency-log'), 'timestamp');
  if (!github) requireFact(entity.tlogEntries.length === 1 && entity.tlogEntries[0].inclusionProof?.checkpoint, 'inclusion');
  (github ? lib.github : lib.workflow).verify(entity);
  const time = github ? ts[0].timestamp.signingTime.getTime() : Number(ts[0].tlogEntry.integratedTime) * 1000;
  requireFact(Number.isSafeInteger(time) && time <= at, 'future');
  const cert = certificateOf(vm.certificate.rawBytes);
  const doc = JSON.parse(Buffer.from(b.dsseEnvelope.payload, 'base64').toString('utf8'));
  requireFact(doc._type === 'https://in-toto.io/Statement/v1', 'statement');
  return { doc, cert };
}
export function workflow(cert, tag, commit) {
  const x = fulcioExtensions(cert),
    ref = 'refs/tags/' + tag;
  const name = url + '/.github/workflows/gateway-release.yml@' + ref;
  const expected = {
    8: 'https://token.actions.githubusercontent.com',
    9: name,
    10: commit,
    11: 'github-hosted',
    12: url,
    13: commit,
    14: ref,
    15: '1244047930',
    16: 'https://github.com/Dstack-TEE',
    17: '187594727',
    18: name,
    19: commit,
    20: 'release',
    22: 'public',
  };
  requireFact(cert.subjectAltName === 'URI:' + name && Object.entries(expected).every(([k, v]) => x.get(Number(k)) === v), 'workflow');
  const run = x.get(21);
  requireFact(run?.startsWith(url + '/actions/runs/') && /^\d+\/attempts\/\d+$/.test(run.slice((url + '/actions/runs/').length)), 'run');
  return run;
}
function assets(doc, files, extra) {
  requireFact(
    doc.subject.length === 3 + extra &&
      Object.entries(files).every(([name, bytes]) =>
        doc.subject.some((x) => x.name === name && !x.uri && x.digest.sha256 === digest(bytes)),
      ),
    'asset',
  );
}
export async function verifyStable({ compose, proof, at, entries, measurements, deployment }) {
  requireFact(typeof compose === 'string' && Buffer.byteLength(compose) <= 128 * 1024 && Number.isSafeInteger(at), 'input');
  // Snapshot before any await. The caller cannot replace an envelope during verification.
  const text = JSON.stringify(proof);
  requireFact(text && text.length <= 160 * 1024, 'size');
  const { measurements: raw, bundles } = JSON.parse(text);
  requireFact(typeof raw === 'string' && bundles?.length === 3, 'proof');
  const m = JSON.parse(raw),
    tag = m.release,
    commit = m.app.repo_commit;
  requireFact(
    m.schema === 'gateway-measurements/v2' && stableVersion(tag) && Array.isArray(m.domains) && m.domains.includes('inference.phala.com'),
    'channel',
  );
  requireFact(
    deployment?.url === 'https://inference.phala.com' &&
      deployment.spki === m.tls['inference.phala.com'] &&
      deployment.os === m.os.image_hash &&
      deployment.repo === m.app.repo_url &&
      deployment.commit === commit,
    'deployment',
  );
  const rule = phalaRuleOf(entries);
  const actual = phalaRuleOf([templateEntry(compose, m)]);
  requireFact(
    rule &&
      actual &&
      rule.launcher === actual.launcher &&
      rule.template === actual.template &&
      rule.identity === actual.identity &&
      compareStable(tag, rule.minimum) > 0,
    'template',
  );
  requireFact(
    measurements[PHALA_COMPOSE] === m.app.compose_hash &&
      Object.entries(pins(m)).every(
        ([kind, v]) => measurements[kind] === v && entries.some((e) => e.provider === 'phala' && e.kind === kind && e.measurement === v),
      ),
    'pins',
  );
  const lib = await (libraries ??= load());
  const [{ doc: g, cert: gc }, { doc: r, cert: rc }, { doc: a, cert: ac }] = bundles.map((b, i) => statement(lib, b, i === 0, at));
  requireFact(
    gc.subjectAltName === 'URI:https://dotcom.releases.github.com' &&
      g.predicateType === releaseType &&
      r.predicateType === releaseType &&
      a.predicateType === measurementsType &&
      isDeepStrictEqual(a.predicate, m),
    'predicate',
  );
  const p = g.predicate;
  requireFact(
    p.repository === project &&
      p.repositoryId === '1244047930' &&
      p.ownerId === '187594727' &&
      p.tag === tag &&
      p.purl === 'pkg:github/' + project + '@' + tag &&
      g.subject.some((x) => x.uri === p.purl && x.digest.sha1 === commit) &&
      isDeepStrictEqual(r.predicate, { ...p, commit }) &&
      workflow(rc, tag, commit) === workflow(ac, tag, commit),
    'release',
  );
  const files = { 'app_compose.json': compose, 'measurements.json': raw, 'docker-compose.yml': JSON.parse(compose).docker_compose_file };
  assets(g, files, 1);
  assets(r, files, 0);
  assets(a, files, 0);
  const release = Object.freeze({ project, version: tag, hash: m.app.compose_hash, rule: rule.id });
  checked.add(release);
  return release;
}
export function stableAdmits(entries, provider, kind, value, release) {
  return (
    provider === 'phala' &&
    kind === PHALA_COMPOSE &&
    checked.has(release) &&
    release.hash === value &&
    phalaRuleOf(entries)?.id === release.rule
  );
}
