// R-P3 "Build rule", point 2: an image of NEAR's comes from exactly the public source that the signed rule names for it.
// A build proof is the Sigstore bundle that GitHub's build put beside the image on Docker Hub: an in-toto statement with SLSA
// provenance, signed with a certificate that Fulcio gave to that one run of the workflow, and entered in the public log Rekor.
// readBuildProof checks it without any connection, against the root kept in sigstore-root.js: certificate chain and its own
// transparency entry (SCT), inclusion proof with the log's signed checkpoint, signature, and time; then WHO built (OIDC
// issuer, repository and owner by their numbers, workflow, branch, a runner of GitHub's own, a public repository) and WHAT (this
// very digest). A bundle that only promises a log entry, or has none, is refused. Pure; Electron-safe.
import { certificateOf, fulcioExtensions } from './release-rule.js';
import { SIGSTORE_ROOT } from './sigstore-root.js';

/** Why a value is not admitted, in a word of a fixed list (health and the operator's notice show it); `about`: what it is about. */
export class BuildRefused extends Error {
  constructor(reason, about = null) {
    super(reason);
    this.reason = reason;
    this.about = about;
  }
}
const refuse = (reason, about) => {
  throw new BuildRefused(reason, about);
};

export const PROOF_MAX_BYTES = 64 * 1024;
const FULCIO = { issuer: 8, runner: 11, commit: 13, ref: 14, repositoryId: 15, ownerId: 17, visibility: 22 };
const anySigner = { verify: async () => {} }; // who signed is compared below, field by field

let ready = null;
/** Loaded when the first proof is read (as in tinfoil.js): the operator's tools import this file without its packages. */
const verifier = () =>
  (ready ??= import('@freedomofpress/sigstore-browser')
    .then(async ({ SigstoreVerifier }) => {
      const v = new SigstoreVerifier(); // bundle versions 0.2 and 0.3: an inclusion proof is required
      await v.loadSigstoreRoot(structuredClone(SIGSTORE_ROOT));
      return v;
    })
    .catch((e) => {
      ready = null; // tried again at the next proof, never cached
      throw e;
    }));

/**
 * readBuildProof(rule, repo, digest, bytes) → { image, digest, repository, commit, built_at } or BuildRefused.
 *   repo: the image's name without docker.io/; digest: 'sha256:<hex>'; bytes: the bundle as it was fetched (or lies in evidence)
 *   built_at: when the build got its signing certificate (ms): the certificate's own start, which Fulcio signed
 */
export async function readBuildProof(rule, repo, digest, bytes) {
  const about = `${repo}@${digest}`;
  const source = rule.images.find((x) => x.image === repo);
  if (!source) refuse('image_without_source', about);
  const v = await verifier(); // cannot be loaded: an error of its own ("not checked"), never "proof invalid"
  let bundle;
  let payload;
  try {
    if (bytes.length > PROOF_MAX_BYTES) throw new Error('size');
    bundle = JSON.parse(Buffer.from(bytes).toString('utf8'));
    if (bundle.verificationMaterial.x509CertificateChain !== undefined || bundle.dsseEnvelope.payloadType !== 'application/vnd.in-toto+json') throw new Error('form');
    ({ payload } = await v.verifyDsse(bundle, anySigner));
  } catch {
    refuse('proof_invalid', about);
  }
  let x;
  let cert;
  let statement;
  try {
    cert = certificateOf(bundle.verificationMaterial.certificate.rawBytes);
    x = fulcioExtensions(cert);
    statement = JSON.parse(Buffer.from(payload).toString('utf8'));
  } catch {
    refuse('proof_invalid', about);
  }
  const s = statement?.subject;
  if (statement?._type !== 'https://in-toto.io/Statement/v1' || statement.predicateType !== 'https://slsa.dev/provenance/v1') refuse('proof_invalid', about);
  if (!Array.isArray(s) || s.length !== 1 || s[0]?.name !== `docker.io/${repo}` || `sha256:${s[0].digest?.sha256}` !== digest) refuse('proof_of_another_image', about);
  const commit = x.get(FULCIO.commit);
  const same = x.get(FULCIO.issuer) === rule.issuer && x.get(FULCIO.ownerId) === rule.owner_id && x.get(FULCIO.repositoryId) === source.repository_id && x.get(FULCIO.ref) === source.ref
    && cert.subjectAltName === `URI:https://github.com/${source.repository}/${source.workflow}@${source.ref}` && x.get(FULCIO.runner) === 'github-hosted' && x.get(FULCIO.visibility) === 'public';
  if (!same) refuse('proof_of_another_source', about);
  const built_at = Date.parse(cert.validFrom);
  if (!/^[0-9a-f]{40}$/.test(commit ?? '') || !Number.isSafeInteger(built_at)) refuse('proof_invalid', about);
  return { image: repo, digest, repository: source.repository, commit, built_at };
}
