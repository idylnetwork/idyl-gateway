// R-P3 "Release rule": a measurement that the AcceptedList does not list is accepted when it is the one named in a
// release of the rule's project, signed by exactly the rule's identity and present in the public transparency log.
//
// verifyDocument (tinfoil.js) has already had @tinfoilsh/verifier check, offline and against its embedded trust roots,
// every signature, certificate chain, log inclusion proof with its signed checkpoint, signature time and freshness of
// the release evidence inside the attestation document. releasesOf then reads, from the same bytes, WHO signed WHAT,
// and checks it again where that takes a few lines; releaseAdmits compares it with a signed rule, field by field.
//   tinfoil-config-digest: the config endorsement in collateral `tinfoil-config`: an in-toto statement naming
//     /<project>/<version> and the config's sha256, signed with a short-lived certificate for the registry scope that the
//     registry root issued, logged in Rekor. The document must carry the config itself: only then has the verifier also
//     checked the build provenance of the containers the config runs, and only then can anyone read what was accepted.
//   tinfoil-code-digest: the SLSA provenance in collateral `runtime`: signed by a GitHub Actions run (Fulcio
//     certificate: workflow, ref, OIDC issuer, repository and owner ids), logged in Rekor. The release tag is the one
//     the signed config names, without its build suffix (config v0.15.9+gpu: tag v0.15.9).
//     Tinfoil's router (kind `speech` routes) is judged under the same kind by its own release, in collateral `code`:
//     routerReleaseOf. The two never mix: a model machine's release may not name the router's repository, and the
//     router's may name nothing else.
// Pure, no network, Electron-safe. Anything missing, doubled or unexpected → no release, so nothing is admitted.
import crypto from 'node:crypto';
import { RELEASE_RULE_KIND, TINFOIL_ROUTER_IDENTITY } from '../../idyl-protocol/src/lists.js';

const stop = (why) => {
  throw new Error(why);
};
const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');

// ---- minimal DER reader: the Fulcio extensions of a certificate (node:crypto does not expose them) ----
function der(b, off, end) {
  if (off + 2 > end) stop('der');
  let len = b[off + 1];
  let start = off + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 3 || start + n > end) stop('der');
    len = b.readUIntBE(start, n);
    start += n;
  }
  if (start + len > end) stop('der');
  return { tag: b[off], start, end: start + len };
}
function children(b, t) {
  const out = [];
  for (let o = t.start; o < t.end; o = out.at(-1).end) out.push(der(b, o, t.end));
  return out;
}
/**
 * A certificate out of its DER bytes (base64), and only that. Node also takes PEM text that stands anywhere in the bytes, while the
 * library that checked the signature reads the DER: with a PEM in one of its names a certificate would be two, one for each reader.
 */
export function certificateOf(base64) {
  const bytes = Buffer.from(base64, 'base64');
  const cert = new crypto.X509Certificate(bytes);
  if (!cert.raw.equals(bytes)) stop('certificate');
  return cert;
}
/** Fulcio's v2 extensions (1.3.6.1.4.1.57264.1.N, N ≥ 8: DER UTF8String) → Map(N → string). */
export function fulcioExtensions(cert) {
  const b = cert.raw;
  const [tbs] = children(b, der(b, 0, b.length));
  const wrap = children(b, tbs).filter((t) => t.tag === 0xa3);
  if (wrap.length !== 1) stop('extensions');
  const [list] = children(b, wrap[0]);
  const out = new Map();
  for (const x of children(b, list)) {
    const parts = children(b, x);
    const oid = b.subarray(parts[0].start, parts[0].end).toString('hex');
    if (!/^2b0601040183bf3001[0-7][0-9a-f]$/.test(oid)) continue;
    const n = parseInt(oid.slice(-2), 16);
    if (n < 8) continue; // the deprecated raw-string forms
    const inner = der(b, parts.at(-1).start, parts.at(-1).end);
    if (parts.at(-1).tag !== 0x04 || inner.tag !== 0x0c || inner.end !== parts.at(-1).end || out.has(n)) stop('fulcio_extension');
    out.set(n, b.subarray(inner.start, inner.end).toString('utf8'));
  }
  return out;
}
const FULCIO = { issuer: 8, ref: 14, repositoryId: 15, ownerId: 17 };

/** The signed statement, leaf certificate and log entries of a collateral item's Sigstore bundle. */
function signedRelease(doc, id, digest) {
  const items = doc.collateral.filter((c) => c?.id === id);
  if (items.length !== 1) stop('collateral');
  const { data } = items[0];
  const { verificationMaterial: vm, dsseEnvelope } = data.sigstore_bundle;
  const statement = JSON.parse(Buffer.from(dsseEnvelope.payload, 'base64').toString('utf8'));
  // the release names exactly the digest the hardware evidence was judged against
  const subjects = statement.subject.filter((s) => s.digest?.sha256 === digest);
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest) || subjects.length !== 1) stop('digest');
  const log = vm.tlogEntries.map((t) => {
    const origin = t.inclusionProof?.checkpoint?.envelope?.split('\n')[0];
    if (!origin || !/^\d+$/.test(String(t.logIndex))) stop('no_log_entry');
    return { origin, index: String(t.logIndex) };
  });
  if (log.length === 0) stop('no_log_entry');
  return { data, statement, subject: subjects[0].name, cert: certificateOf(vm.certificate.rawBytes), log };
}

function configRelease(doc, f) {
  const c = f.config;
  if (c?.source !== 'endorsement') stop('not_endorsed');
  const r = signedRelease(doc, 'tinfoil-config', c.digest);
  const name = /^\/(tinfoil-inference\/[a-z0-9][a-z0-9.-]{0,99})\/([A-Za-z0-9][A-Za-z0-9.+_-]{0,99})$/.exec(c.name);
  if (!name || r.subject !== c.name) stop('name');
  if (typeof r.data.config_base64 !== 'string' || sha256hex(Buffer.from(r.data.config_base64, 'base64')) !== c.digest) stop('config_bytes');
  // signed under a certificate of the registry root (never the registry's older key-signed form, which names no scope)
  const root = certificateOf(r.data.issuer_certificate_der);
  if (!r.cert.checkIssued(root) || !r.cert.verify(root.publicKey)) stop('issuer');
  if (r.cert.subjectAltName !== `URI:${c.registryID}` || r.statement.predicate.scope !== c.registryID) stop('scope');
  return { project: name[1], version: name[2], digest: c.digest, signer: c.registryID, signer_root: sha256hex(root.publicKey.export({ type: 'spki', format: 'der' })), log: r.log };
}

function codeRelease(doc, f) {
  const c = f.runtime;
  if (c?.source !== 'endorsement' || c.digest !== f.codeDigest) stop('not_endorsed');
  const r = signedRelease(doc, 'runtime', c.digest);
  if (r.subject !== c.name || c.repo === TINFOIL_ROUTER_IDENTITY.project) stop('name');
  return { project: c.repo, version: c.tag, digest: c.digest, ...githubSigner(r) };
}

/** The router's release: the same provenance, for the document's `code` instead of a model machine's `runtime`. */
function routerRelease(doc, f) {
  const { project } = TINFOIL_ROUTER_IDENTITY;
  if (f.configRepo !== project || f.config || f.runtime) stop('not_the_router');
  const r = signedRelease(doc, 'code', f.codeDigest);
  if (r.data.repo !== project || r.data.tag !== f.codeTag || r.data.digest !== f.codeDigest || r.subject !== 'tinfoil-deployment.json') stop('name');
  return { project, version: f.codeTag, digest: f.codeDigest, ...githubSigner(r) };
}

function githubSigner(r) {
  const x = fulcioExtensions(r.cert);
  return {
    san: r.cert.subjectAltName, issuer: x.get(FULCIO.issuer), ref: x.get(FULCIO.ref), project_id: x.get(FULCIO.repositoryId), owner_id: x.get(FULCIO.ownerId),
    log: r.log,
  };
}

/**
 * releasesOf(doc, verifiedFacts) → { [measurement kind]: release }: the proven releases behind a verified Tinfoil
 * document (doc: the parsed JSON of the bytes the verifier accepted). A kind whose release cannot be read is left out.
 */
export function releasesOf(doc, f) {
  const out = {};
  for (const [kind, read] of [['tinfoil-config-digest', configRelease], ['tinfoil-code-digest', codeRelease]]) {
    try {
      out[kind] = read(doc, f);
    } catch {
      /* no proven release: only a listed measurement is accepted */
    }
  }
  return out;
}

/** The same for the router's document (verifyRouter, tinfoil.js): only its code digest exists. */
export function routerReleaseOf(doc, f) {
  try {
    return { 'tinfoil-code-digest': routerRelease(doc, f) };
  } catch {
    return {};
  }
}

/**
 * releaseAdmits(entries, provider, kind, value, release) → true only when a signed rule for `kind` names exactly the
 * project and signing identity of `release`, and `release` names exactly `value`. Tinfoil only (section 13), here as
 * well as in the list's schema.
 */
export function releaseAdmits(entries, provider, kind, value, release) {
  if (provider !== 'tinfoil' || typeof value !== 'string' || value.length === 0 || !release || release.digest !== value || !(release.log?.length > 0)) return false;
  return (entries ?? []).some((e) => {
    if (e?.kind !== RELEASE_RULE_KIND || e.provider !== provider || e.admits !== kind || !same(e.project, release.project)) return false;
    if (kind === 'tinfoil-config-digest') return same(e.signer, release.signer) && same(e.signer_root, release.signer_root);
    if (kind !== 'tinfoil-code-digest' || e.ref !== 'tag' || !same(e.issuer, release.issuer) || !same(e.project_id, release.project_id) || !same(e.owner_id, release.owner_id)) return false;
    const ref = `refs/tags/${release.version}`;
    return same(ref, release.ref) && same(`URI:https://github.com/${e.project}/${e.workflow}@${ref}`, release.san);
  });
}
const same = (a, b) => typeof a === 'string' && a.length > 0 && a === b;
