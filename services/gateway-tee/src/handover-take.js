// The next machine's side of a hand-over (R-U7, R-U8, R-U10, 2026-12-30): it takes the files, says when it is ready, takes the
// last version and, while the machine before it ends its answers, the reports of how they ended. The one that serves now
// asks for everything (handover-give.js); this side only answers, on its own port (own-port.js).
//
// Phases, in this order and never back: empty (an empty disk: nothing is served to people) → files (the first ones are here,
// the check of the providers runs) → ready → taking (the last version is here, the epoch is being asked for) → serving.
// failed: it can never serve; the operator's tool takes it away and the machine before it goes on.
import { randomBytes } from 'node:crypto';
import { APP_WORD, HANDOVER_PATH, HandoverError, checkEvidence, createNonces, evidenceOf, isAppWord } from './handover-channel.js';
import { PIECE, kindOf, writePiece } from './handover-files.js';

const SESSION_MS = 3 * 3_600_000; // longer than a hand-over can last (R-U12); a new hello gives another
const SESSIONS_MAX = 16;
const SMALL = 64 << 10;
const HELLO_MAX = 2 << 20; // evidence and the release list
const LAST_MAX = 512 << 20; // the ledger's whole state, sealed
const RECORDS_MAX = 64 << 20;

/** Whole checks of a quote: one at a time, and on the long run one in EVERY_MS. A hand-over needs one, and one more after a lost connection. */
export const CHECKS = Object.freeze({ BURST: 8, EVERY_MS: 5_000, LONGEST_MS: 20_000 });

const deferred = () => {
  const d = {};
  d.promise = new Promise((resolve, reject) => Object.assign(d, { resolve, reject }));
  return d;
};

/**
 * @param {object} o
 * @param {string} o.root        the data directory
 * @param {string} o.tlsSpki     sha256 of this machine's own TLS key (own-port.js), hex
 * @param {Buffer} o.appKey      the key of handover-channel.js appWord
 * @param {Function} o.openList  (doc) → { check, take }: a signed release list the other side brought (anchor-wiring.js broughtList)
 * @param {boolean} o.fresh      an empty disk: it waits for a hand-over; else it only takes reports
 */
export function createTaker({ root, tlsSpki, quoter, appId, appKey, claimed, verifyEvidence, openList, fresh, now = Date.now, log = () => {} }) {
  let phase = fresh ? 'empty' : 'serving';
  let why = null;
  let routes = null; // { id: up }: what the check found (R-U7)
  let to = null; // where this machine itself handed over to
  let service = null; // { ledger, takeRecords } once it serves
  const nonces = createNonces({ now });
  const sessions = new Map(); // word → until
  const checks = { left: CHECKS.BURST, at: now(), last: Promise.resolve() };
  /** One whole check after the other. → what it throws, or `busy` when there were too many */
  function inTurn(check) {
    const t = now();
    checks.left = Math.min(CHECKS.BURST, checks.left + Math.max(0, t - checks.at) / CHECKS.EVERY_MS);
    checks.at = t;
    if (checks.left < 1) throw new HandoverError('busy');
    checks.left--;
    const mine = checks.last.then(check);
    let timer;
    checks.last = Promise.race([mine.catch(() => {}), new Promise((r) => { timer = setTimeout(r, CHECKS.LONGEST_MS); })]).finally(() => clearTimeout(timer)); // one that hangs does not hold up the next for ever
    return mine;
  }
  const first = deferred();
  const all = deferred();
  const last = deferred();
  const early = { records: [], evidence: [] }; // records that came before the gateway was made
  const step = (p, reason = null) => {
    phase = p;
    why = reason;
    log('handover', { handover: p });
  };
  const state = () => ({ phase, orders: true, // ST15 row 18: this release knows orders
    ...(why ? { why } : {}), ...(routes ? { routes } : {}) });

  const ops = {
    file({ query, raw }) {
      const name = query.get('name');
      const at = Number(query.get('at'));
      const kind = kindOf(name);
      if (!kind || !Number.isSafeInteger(at) || at < 0) throw new HandoverError('bad_request');
      // what is read at the start only before it; what grew since the copy also when everything is ready: it is read with the ledger
      const open = phase === 'empty' || (phase === 'files' && kind !== 'first') || (phase === 'ready' && kind === 'grows');
      if (!open) throw new HandoverError(phase);
      writePiece(root, name, at, raw);
      return { end: at + raw.length };
    },
    first({ json }) {
      if (phase === 'empty') {
        step('files');
        first.resolve(json?.stable ?? null);
      }
      return state();
    },
    all() {
      if (phase === 'files') all.resolve();
      return state();
    },
    state,
    records({ json }) {
      if (!Array.isArray(json?.records) || !Array.isArray(json.evidence)) throw new HandoverError('bad_request');
      if (service) service.takeRecords(json);
      else {
        early.records.push(...json.records);
        early.evidence.push(...json.evidence);
      }
      return { taken: json.records.length + json.evidence.length };
    },
    async last({ json }) {
      if (phase !== 'ready') throw new HandoverError(phase === 'serving' ? 'serving' : 'not_ready');
      step('taking');
      early.records.push(...(json.records ?? []));
      early.evidence.push(...(json.evidence ?? []));
      const done = deferred();
      last.resolve({ given: json, done });
      await done.promise;
      return state();
    },
    async report({ json }) {
      if (to) throw new HandoverError('handed_over', { to });
      if (!service) throw new HandoverError('no_service');
      try {
        return await service.ledger.takeReport(json);
      } catch (e) {
        throw e?.code === 'handed_over' && to ? new HandoverError('handed_over', { to }) : e;
      }
    },
  };
  const LIMITS = { file: PIECE, records: RECORDS_MAX, last: LAST_MAX };

  /** Answers a request of the channel. → false: not one. */
  async function handle(req, res, url) {
    if (!url.pathname.startsWith(HANDOVER_PATH)) return false;
    const name = url.pathname.slice(HANDOVER_PATH.length);
    const say = (status, body) => {
      const b = Buffer.from(JSON.stringify(body));
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': b.length, 'cache-control': 'no-store' });
      res.end(b);
    };
    try {
      if (req.method !== 'POST') return say(404, { code: 'not_found' }), true;
      if (name === 'evidence') {
        const { nonce } = await jsonOf(req, SMALL);
        if (!/^[0-9a-f]{64}$/.test(nonce ?? '')) throw new HandoverError('bad_request');
        return say(200, { evidence: await evidenceOf({ quoter, side: 'next', tls_spki: tlsSpki, nonce }), nonce: nonces.make() }), true;
      }
      if (name === 'hello') {
        const nonce = url.searchParams.get('nonce');
        // From the cheapest to the dearest, and nothing is kept or passed on before all of it has been accepted. Before anything is read:
        if (!nonces.good(nonce)) throw new HandoverError('bad_evidence');
        if (!isAppWord(req.headers[APP_WORD], appKey, { tls_spki: tlsSpki, nonce })) throw new HandoverError('other_app');
        req.socket?.idylKnown?.();
        const { evidence, release_list } = await jsonOf(req, HELLO_MAX);
        const list = openList(release_list ?? null);
        await checkEvidence(evidence, { side: 'now', tls_spki: tlsSpki, nonce, appId, claimed, verifyEvidence: (ev) => inTurn(() => verifyEvidence(ev)), releaseCheck: list.check });
        await list.take();
        for (const [k, until] of sessions) if (until <= now() || sessions.size >= SESSIONS_MAX) sessions.delete(k);
        const session = randomBytes(32).toString('hex');
        sessions.set(session, now() + SESSION_MS);
        return say(200, { session, ...state() }), true;
      }
      const word = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '')?.[1];
      if (!word || !(sessions.get(word) > now())) return say(401, { code: 'no_session' }), true;
      req.socket?.idylKnown?.();
      if (!Object.hasOwn(ops, name)) return say(404, { code: 'not_found' }), true;
      const o = { query: url.searchParams };
      if (name === 'file') o.raw = await bodyOf(req, LIMITS.file);
      else o.json = await jsonOf(req, LIMITS[name] ?? SMALL);
      say(200, await ops[name](o));
    } catch (e) {
      const code = typeof e?.code === 'string' && /^[a-z_]{1,40}$/.test(e.code) ? e.code : 'internal';
      if (!res.headersSent) say(code === 'internal' ? 500 : 409, { code, ...(e?.to ? { to: e.to } : {}) });
      else res.destroy();
    }
    return true;
  }

  return {
    handle,
    state,
    get phase() {
      return phase;
    },
    /** The files that are read at the start are here; then the rest of what is copied ahead. */
    first: first.promise,
    all: all.promise,
    /** R-U7: the check is over. found: { route id: up }. */
    ready(found) {
      routes = found;
      step('ready');
      return last.promise;
    },
    /** Records that came before the stores were read, into them: { replay: store, own: store }. → more pairs [id, v] per store. */
    early(stores) {
      const more = Object.fromEntries(Object.keys(stores).map((k) => [k, []]));
      for (const [h, b64] of early.evidence) stores.replay.putEvidence(h, b64);
      for (const [which, id, v] of early.records) {
        if (!Object.hasOwn(stores, which)) continue;
        stores[which].append(id, v);
        more[which].push([id, v]);
      }
      early.records = [];
      early.evidence = [];
      return more;
    },
    serve(s) {
      service = s;
      step('serving');
    },
    fail(reason) {
      step('failed', reason);
    },
    /** This machine handed over itself: a report that still comes here belongs there. */
    movedTo(url) {
      to = url;
    },
  };
}

async function bodyOf(req, most) {
  if (Number(req.headers['content-length'] ?? 0) > most) throw new HandoverError('too_large');
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    if ((size += c.length) > most) throw new HandoverError('too_large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
async function jsonOf(req, most) {
  const b = await bodyOf(req, most);
  try {
    return JSON.parse(b.toString('utf8') || '{}') ?? {};
  } catch {
    throw new HandoverError('bad_request');
  }
}
