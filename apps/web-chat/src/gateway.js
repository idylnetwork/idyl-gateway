// The web chat's connection to IDYL's gateway: idyl-verify's own client (the one Desktop uses), run in the page.
//   - G0 before anything is sent (I2): release list signed by the release key in config.js, the TDX quote verified
//     with the DCAP library (vendored browser build) and the collateral the gateway bundles, TCB policy, event log,
//     release identity, code hash and keys in report_data. The TLS step is the one a browser cannot do (R-G4):
//     createClient's tlsUnobservable.
//   - Every op sealed with hybrid HPKE to the attested key, credential and request inside the envelope (R-G8).
//   - Answer frames, counters and the signed evidence bundle checked by the client before they reach the UI (I17).
// Transport: fetch to this page's own origin (the gateway serves the page). Store: verification state only, never a
// prompt or an answer: the highest release-list and AcceptedList versions persist in localStorage (R-G1: a list never
// goes back), the rest lives in this tab's memory.
import { createDictationReader } from '../../../packages/idyl-protocol/src/dictation.js';
import { readDictation } from './dictation.js';
import { createClient } from '../../../packages/idyl-verify/src/client.js';
import { dcapQuoteVerifier } from '../../../packages/idyl-verify/src/quote-verifier.js';
import { KEYS } from '../../../packages/idyl-verify/src/store.js';
import { parseFakeQuote } from '../../../packages/idyl-protocol/src/fake-quote.js';
import { ProtocolError } from '../../../packages/idyl-protocol/src/errors.js';
import { dcapQvl } from '../vendor/browser-deps.js';

const PERSISTED = new Set([KEYS.HIGHEST_LIST_VERSION, KEYS.HIGHEST_ACCEPTED_VERSION]);
const LS_PREFIX = 'idyl.verify.';

/** null where the browser blocks all site data: even naming it throws there. */
function localStore() {
  try { return globalThis.localStorage; } catch { return null; }
}

/** Verification state: versions in localStorage (raise-only), everything else in memory. Cross-tab lock: Web Locks. */
export function webStore({ storage = localStore(), locks = globalThis.navigator?.locks } = {}) {
  const mem = new Map();
  const clone = (v) => (v == null ? null : JSON.parse(JSON.stringify(v)));
  const ops = {
    async get(key) {
      if (PERSISTED.has(key)) {
        let raw = null;
        try { raw = storage?.getItem(LS_PREFIX + key) ?? null; } catch { raw = null; }
        if (raw === null) return mem.has(key) ? mem.get(key) : null;
        const n = Number(raw);
        if (!Number.isSafeInteger(n) || n < 0) throw Object.assign(new Error('store: corrupt version'), { code: 'store_corrupt' });
        return Math.max(n, mem.get(key) ?? 0);
      }
      return mem.has(key) ? clone(mem.get(key)) : null;
    },
    async set(key, value) {
      if (PERSISTED.has(key)) {
        if (value == null) return; // never lowered or removed (R-G1)
        mem.set(key, Math.max(value, mem.get(key) ?? 0));
        try { storage?.setItem(LS_PREFIX + key, String(mem.get(key))); } catch { /* private mode: this tab still holds it */ }
        return;
      }
      if (value == null) mem.delete(key);
      else mem.set(key, clone(value));
    },
  };
  let tail = Promise.resolve();
  const local = (fn) => { const run = tail.then(fn); tail = run.then(() => {}, () => {}); return run; };
  const transaction = (fn) => local(async () => {
    if (!locks?.request) return fn(ops);
    let held = false;
    try {
      return await locks.request('idyl-verify-store', () => { held = true; return fn(ops); });
    } catch (e) {
      if (held) throw e;
      return fn(ops); // site data blocked: no locks either, and nothing kept that another tab could change
    }
  });
  const store = { ...ops, transaction };
  store.raiseTo = (key, n) => transaction(async (tx) => { const cur = (await tx.get(key)) ?? 0; const max = Math.max(cur, n); if (max !== cur) await tx.set(key, max); return max; });
  return store;
}

/** fetch as idyl-verify's transport. tls is always null: a page cannot see it (R-G4). The body is handed over only by
 * onTls's return value, after the client's own check, as with every transport (transport.js). */
export function fetchTransport({ fetchFn = globalThis.fetch.bind(globalThis), readIdleMs = 90_000, onDate = () => {} } = {}) {
  return {
    async request({ method, url, headers, signal, onTls }) {
      const body = onTls ? onTls(null) : undefined;
      let res;
      try {
        res = await fetchFn(url, { method, headers, body: method === 'POST' ? body : undefined, signal, cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
      } catch (e) {
        if (signal?.aborted) throw e;
        throw new ProtocolError('g0_unreachable', 'gateway unreachable');
      }
      const h = {};
      res.headers.forEach((v, k) => { h[k.toLowerCase()] = v; });
      onDate(Date.parse(h.date));
      return { status: res.status, headers: h, tls: null, body: chunks(res.body, readIdleMs, signal) };
    },
  };
}

async function* chunks(stream, idleMs, signal) {
  if (!stream) return;
  const reader = stream.getReader();
  try {
    for (;;) {
      let timer;
      const idle = new Promise((_, no) => { timer = setTimeout(() => no(new Error('read idle timeout')), idleMs); });
      let r;
      try { r = await Promise.race([reader.read(), idle]); } finally { clearTimeout(timer); }
      if (r.done) return;
      yield Buffer.from(r.value);
    }
  } finally {
    try { await reader.cancel(); } catch { /* already closed */ }
    if (signal?.aborted) { /* the fetch itself is aborted by the signal */ }
  }
}

/**
 * createWebGateway({ config, origin }) → { verify, record, op, chat }
 *   op(name, payload, { credential, signal }) → the result frame's d (throws { code } on a gateway error)
 *   chat(payload, { credential, signal, requestId }) → idyl-verify's frame iterator (.requestId)
 */
export function createWebGateway({ config, origin = globalThis.location?.origin, store = webStore(), transport = null, now = Date.now }) {
  // How far this device's clock is ahead of the gateway's answers (ms, below 0: behind). Not proven by anything, so it
  // only words a refusal that happened anyway; no check looks at it.
  let clockOff = null;
  const onDate = (at) => { if (Number.isFinite(at)) clockOff = now() - at; };
  const simulated = config.SIMULATED === true;
  const quoteVerifier = simulated
    ? async (quoteHex) => parseFakeQuote(quoteHex)
    : dcapQuoteVerifier({ now, qvl: dcapQvl });
  const client = createClient({
    gatewayUrl: origin,
    releaseKeys: config.RELEASE_KEYS,
    threshold: config.RELEASE_THRESHOLD,
    minListVersion: config.MIN_LIST_VERSION,
    store,
    transport: transport ?? fetchTransport({ onDate }),
    quoteVerifier,
    now,
    tlsUnobservable: true,
    openOfferings: true, // the page shows apart which models are not private, and asks before the first use (R-O2, R-O4)
  });
  let record = null;
  async function verify({ signal } = {}) {
    record = await client.verifyGateway({ signal });
    return record;
  }
  async function op(name, payload = {}, { credential = null, signal } = {}) {
    let result = null;
    let error = null;
    for await (const f of client.call(name, payload, { credential, signal })) {
      if (f.t === 'result') result = f.d;
      if (f.t === 'error') error = f.code;
    }
    if (error) throw Object.assign(new Error(error), { code: error });
    return result;
  }
  return {
    simulated,
    verify,
    clockOff: () => clockOff,
    get record() { return record; },
    op,
    chat: (payload, { credential, signal, requestId } = {}) => client.call('chat', payload, { credential, signal, ...(requestId ? { requestId } : {}) }),
    /** One picture (op image) → the same iterator. */
    image: (payload, { credential, signal } = {}) => client.call('image', payload, { credential, signal }),
    /** One web search (op search, R-WS2) → the same iterator. */
    search: (payload, { credential, signal } = {}) => client.call('search', payload, { credential, signal }),
    /** One recording (op transcribe; dictation.js `call`) → its text; throws { code }. */
    transcribe: ({ offering, audio, max_price, trial }, { credential, signal } = {}) => readDictation(client.call('transcribe', { offering, audio: { type: audio.type, data: Buffer.from(audio.bytes).toString('base64') }, max_price, ...(trial ? { trial } : {}) }, { credential, signal }), createDictationReader()),
    result: (requestId, { credential, signal, taskId } = {}) => client.call('result', { request_id: requestId }, { credential, signal, ...(taskId ? { taskId } : {}) }),
  };
}
