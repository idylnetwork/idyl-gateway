// Evidence bundle (R-K2, I17): signed by the gateway's per-boot evidence key (sig_pub, bound in its quote).
//   body: { type: 'idyl.evidence', v: 1, request_id, request_hash, answer_hash, route, enclave_key,
//           provider_attestation_hash, checked_at, accepted_list_version, proof, boot_id }
//   request_hash = requestHash(request) (envelope.js); answer_hash = answerHasher() over the data frames' d in order;
//   provider_attestation_hash = sha256 of the provider evidence bytes (sent as provider_evidence in the frame);
//   checked_at = when the gateway checked the provider enclave (cached ≤ 1 h, G4);
//   proof_grade = the privacy grade of the route that served it (v0.13, R-C2): e2e or relay (ops.js PROOF_GRADES);
//   v0.23, proof_grade open (R-O7): a body of its own without the fields about a provider's enclave, which it has none of;
//   tcb_policy_version = version of the TCB policy the gateway applied (R-G6: one policy for G0 and G4).
import crypto from 'node:crypto';
import { canonicalBytes } from './canonical.js';
import { DOMAIN, LIMITS, PROTOCOL_MINOR, PROTO_ASSUMED_WHEN_ABSENT } from './constants.js';
import { ProtocolError } from './errors.js';
import { hybridSign, hybridVerify } from './hybrid-sig.js';
import { T, check } from './schema.js';
import { PROOF, OPEN_PROOF } from './frames.js';
import { PROOF_GRADES, OPEN_SINCE } from './ops.js';
import { hex, sha256, u32be } from './bytes.js';

/**
 * v0.4 (provider-tee values): how far the provider's encryption covered the tool calls of an answer that used tools.
 * e2e: definitions, arguments and results end to end (NEAR); channel: the attested channel to the provider enclave
 * (Tinfoil); relay_e2ee_args_channel_defs: arguments and results end to end, definitions over the attested channel
 * (Phala). Absent: the answer used no tools (or a v0.3 client).
 */
export const TOOL_COVERAGE = Object.freeze(['e2e', 'channel', 'relay_e2ee_args_channel_defs']);

const ProvenBody = T.obj({
  type: T.lit('idyl.evidence'), v: T.lit(1),
  request_id: T.hex(16), request_hash: T.hex(32), answer_hash: T.hex(32),
  route: T.nonEmpty(128), enclave_key: T.nonEmpty(4096), provider_attestation_hash: T.hex(32),
  checked_at: T.int(0), accepted_list_version: T.int(1),
  proof: T.oneOf(...PROOF.filter((x) => x !== 'none')), boot_id: T.hex(16), tcb_policy_version: T.int(1),
  phala_stable: T.opt(T.hex(32)), // v0.39: compose authorized by the signed release rule
  tool_coverage: T.opt(T.oneOf(...TOOL_COVERAGE)), // v0.4: present only for an answer that used tools
  proof_grade: T.opt(T.oneOf(...PROOF_GRADES)), // v0.13: absent = not stated (an older gateway), never read as e2e
});
/** v0.23 (R-O7): the record of an answer whose provider proves nothing: which request, which answer, and that. */
const OpenBody = T.obj({
  type: T.lit('idyl.evidence'), v: T.lit(1),
  request_id: T.hex(16), request_hash: T.hex(32), answer_hash: T.hex(32),
  route: T.nonEmpty(128), proof: T.oneOf(...OPEN_PROOF), boot_id: T.hex(16), proof_grade: T.lit('open'),
});
const isOpen = (body) => body?.proof_grade === 'open';
export const EvidenceBody = (v, p) => (isOpen(v) ? OpenBody : ProvenBody)(v, p);

/**
 * Compatibility rule: evidence body fields added after v0.3, with their version. The bundle is signed,
 * so a gateway builds the body for the client's version BEFORE signing (evidenceBodyFor); a client of version p
 * refuses a body with a later field (verifyEvidence → 'malformed').
 */
export const EVIDENCE_FIELDS_SINCE = Object.freeze([{ key: 'tool_coverage', since: 4 }, { key: 'proof_grade', since: 13 }, { key: 'phala_stable', since: 39 }]);
export function evidenceBodyFor(body, proto) {
  const out = { ...body };
  for (const f of EVIDENCE_FIELDS_SINCE) if (f.since > proto) delete out[f.key];
  return out;
}
const laterField = (body, proto) => (isOpen(body) && proto < OPEN_SINCE) || EVIDENCE_FIELDS_SINCE.some((f) => f.since > proto && Object.hasOwn(body ?? {}, f.key));
/** Whether a signed evidence body can be served to a client of version `proto` (recorded results: never re-signed). */
export const evidenceFitsProto = (body, proto) => !laterField(body, proto);

/**
 * opts.proto: the requesting client's version (requestProto(request)). The body is built for it (evidenceBodyFor);
 * a body carrying a field added after v0.3 is refused without proto, so a gateway cannot forget it (Compatibility rule).
 */
export function signEvidence(body0, evidenceKey, { deterministic = false, proto } = {}) {
  if (proto === undefined && laterField(body0, PROTO_ASSUMED_WHEN_ABSENT)) throw new ProtocolError('bad_request', 'evidence: a body with a v0.4+ field needs { proto } (the client\'s version)');
  if (isOpen(body0) && proto < OPEN_SINCE) throw new ProtocolError('bad_request', 'evidence: no record of grade open for a client before v0.23 (R-O12)');
  const body = proto === undefined ? body0 : evidenceBodyFor(body0, proto);
  check(EvidenceBody, body, 'evidence');
  return { body, sig: hybridSign(evidenceKey.secret, evidenceKey.publicKey, DOMAIN.EVIDENCE, canonicalBytes(body), { deterministic }) };
}

/**
 * I17, R-K2: verifyEvidence(bundle, sigPub, { request_id, request_hash, answer_hash, boot_id?, provider_evidence?,
 * partial? }) → { ok: true } | { ok: false, reason }. request_hash and answer_hash are required (the bundle belongs to
 * one answer) unless partial: true (a recorded result fetched by request_id, whose answer this client never saw).
 * reasons: 'malformed', 'expect', 'signature', 'request_id', 'boot_id', 'request_hash', 'answer_hash',
 * 'provider_evidence'. Never throws. expect.proto: the client's protocol minor version (default this code's): a body
 * with a field of a later version is 'malformed' (Compatibility rule).
 */
export function verifyEvidence(bundle, sigPub, expect = {}) {
  if (typeof expect.request_id !== 'string' || (!expect.partial && (typeof expect.request_hash !== 'string' || typeof expect.answer_hash !== 'string'))) return { ok: false, reason: 'expect' };
  try { check(EvidenceBody, bundle?.body, 'evidence'); } catch { return { ok: false, reason: 'malformed' }; }
  if (laterField(bundle.body, expect.proto ?? PROTOCOL_MINOR)) return { ok: false, reason: 'malformed' };
  let msg;
  try { msg = canonicalBytes(bundle.body); } catch { return { ok: false, reason: 'malformed' }; }
  if (!hybridVerify(sigPub, DOMAIN.EVIDENCE, msg, bundle.sig)) return { ok: false, reason: 'signature' };
  const b = bundle.body;
  if (b.request_id !== expect.request_id) return { ok: false, reason: 'request_id' };
  for (const k of ['boot_id', 'request_hash', 'answer_hash']) if (expect[k] != null && b[k] !== expect[k]) return { ok: false, reason: k };
  if (expect.provider_evidence != null && hex(sha256(Buffer.from(expect.provider_evidence, 'base64'))) !== b.provider_attestation_hash) return { ok: false, reason: 'provider_evidence' };
  return { ok: true };
}

/** Incremental answer hash: sha256(ANSWER_HASH ‖ 0x00 ‖ Σ u32be(len) ‖ canonical(d)) over data frames in order. */
export function answerHasher() {
  const h = crypto.createHash('sha256').update(DOMAIN.ANSWER_HASH).update(Buffer.from([0]));
  return {
    add(d) { const b = canonicalBytes(d); h.update(u32be(b.length)).update(b); },
    digest() { return h.copy().digest('hex'); },
  };
}

/**
 * v0.2, R-K2: provider evidence too large for one frame is served by op 'evidence.get' in parts.
 * Gateway: splitProviderEvidence(request_id, providerEvidenceB64) → the result payloads ('evidence.part' d) of
 * parts 0..n-1, each at most LIMITS.EVIDENCE_PART_BYTES raw bytes.
 */
export function splitProviderEvidence(request_id, providerEvidenceB64) {
  const raw = Buffer.from(providerEvidenceB64, 'base64');
  const parts = Math.max(1, Math.ceil(raw.length / LIMITS.EVIDENCE_PART_BYTES));
  if (raw.length === 0 || parts > LIMITS.EVIDENCE_PARTS_MAX) throw new ProtocolError('bad_request', 'provider evidence size');
  const provider_attestation_hash = hex(sha256(raw));
  return Array.from({ length: parts }, (_, part) => ({
    request_id, provider_attestation_hash, part, parts,
    data: raw.subarray(part * LIMITS.EVIDENCE_PART_BYTES, (part + 1) * LIMITS.EVIDENCE_PART_BYTES).toString('base64'),
  }));
}

/**
 * Client: createEvidenceAssembler(bundleBody) → { push(d) → number of the next part wanted | null when complete,
 * value() → provider evidence base64 }. Each d must be a checked 'evidence.part' result naming the bundle's
 * request_id and provider_attestation_hash, arrive in order 0..parts-1 with one constant parts, hold at most
 * EVIDENCE_PART_BYTES (all but the last exactly that); the joined bytes must hash to the signed
 * provider_attestation_hash, so the evidence stays bound to the bundle (and through it to request and answer).
 * Throws ProtocolError('bad_evidence').
 */
export function createEvidenceAssembler(body) {
  const chunks = [];
  let parts = null;
  let out = null;
  const bad = (why) => { throw new ProtocolError('bad_evidence', `evidence part: ${why}`); };
  return {
    push(d) {
      if (out) bad('after the last part');
      if (!d || typeof d !== 'object' || typeof d.data !== 'string' || !Number.isSafeInteger(d.part) || !Number.isSafeInteger(d.parts) || d.parts < 1 || d.parts > LIMITS.EVIDENCE_PARTS_MAX) bad('shape');
      if (d.request_id !== body?.request_id) bad('request_id');
      if (d.provider_attestation_hash !== body.provider_attestation_hash) bad('provider_attestation_hash');
      if (d.part !== chunks.length) bad('order');
      if (parts === null) parts = d.parts; else if (d.parts !== parts) bad('parts changed');
      if (d.part >= parts) bad('part beyond parts');
      const raw = Buffer.from(d.data, 'base64');
      if (raw.toString('base64') !== d.data) bad('base64');
      const last = d.part === parts - 1;
      if (raw.length === 0 || raw.length > LIMITS.EVIDENCE_PART_BYTES || (!last && raw.length !== LIMITS.EVIDENCE_PART_BYTES)) bad('size');
      chunks.push(raw);
      if (!last) return chunks.length;
      const all = Buffer.concat(chunks);
      if (hex(sha256(all)) !== body.provider_attestation_hash) bad('hash');
      out = all.toString('base64');
      return null;
    },
    value() { if (!out) bad('incomplete'); return out; },
  };
}
