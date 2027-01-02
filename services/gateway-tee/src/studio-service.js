// The service that makes Studio's videos (ST15): an estimate, an order, questions about it and its file, each one call. What becomes of an order, and
// who pays, is studio.js and the ledger; nothing here is remembered.
//
// What it gets: the words, the frames and the settings of the video, and IDYL's key. No account, no id of the app's order, no header of the client.
// The same service, key and connection as the best-quality pictures (picture-service.js speakTo). One host of a model, never its fallback: it bills both.
// Never logged: the words, a frame, an address, an error text of the service.
import { P } from './protocol.js';
import { BEFORE_WRITE_CODES } from '../../provider-tee/src/pq-transport.js';
import { speakTo, costOfAnswer, isDeclined, isNumber, inPath, formOf, PictureFailed } from './picture-service.js';

/** Technical bounds, all of our own. */
export const STUDIO_SERVICE = Object.freeze({
  /** Silence on the connection of an order: a broken one is an order in doubt, so it is given time. On any other connection, and for the whole file. */
  ORDER_MS: 130_000,
  SHORT_MS: 30_000,
  FILE_MS: 300_000,
  POLL_MOST_MS: 30_000,
  ANSWER_BYTES: 262_144,
  FILE_BYTES: P.STUDIO.FILE_BYTES,
});
/** A cost beyond this for one video is no count but a mistake: micro-USD. */
const COST_MOST = 100_000_000;
const WELL = new Set(['completed', 'succeeded']);
const FAILED = new Set(['failed', 'cancelled', 'canceled', 'expired', 'error']);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);

/** What it bills → micro-USD with its fee, 0 when it says so; null: it names none. At videos its fee is in the count already, other than at pictures: measured at three of
 * them on 2027-01-02 (the balance fell by $0.0598, $0.0684 and $0.5412, as the bills said).
 * `usage.cost` was not measured at a video: where only that is named, the fee comes on top, as at pictures. */
export function billOf(json) {
  const named = json?.cost_usd;
  const usd = named ?? json?.usage?.cost;
  return usd === 0 ? 0 : costOfAnswer(usd, { most: COST_MOST, ...(named == null ? {} : { fee: 0 }) });
}

/**
 * nothing: it is certain that nothing was ordered, and code says why: 'declined' (what was asked for) | 'out' (our key or balance) | 'busy' | 'refused' |
 * 'failed' (never connected). Else code is 'doubt': it may have been.
 */
export class NotOrdered extends Error {
  constructor(code) {
    super(code);
    Object.assign(this, { code, nothing: code !== 'doubt' });
  }
}

/** A file that did not come. final: another try brings the same, so it is none for us: 'large', 'kind'. 'address': at a name this release does not know. Else 'later'. */
export class NoFile extends Error {
  constructor(code) {
    super(code);
    Object.assign(this, { code, final: code === 'large' || code === 'kind' });
  }
}

/**
 * @param {object} o
 * @param {string} o.host     the service, one fixed name
 * @param {string[]} o.files  the names its files may lie at
 * @param {string} o.key
 * unread: the operator's trial alone: the form of an answer about an order that look() cannot read
 * connect, lookup, limits: tests only
 */
export function createStudioService({ host, files, key, connect, lookup, limits = {}, unread = null }) {
  const L = { ...STUDIO_SERVICE, ...limits };
  const { said, auth, refused, balance, fetched } = speakTo({ host, key, connect, lookup, limits: L });
  const at = (path) => `https://${host}/v1/${path}`;
  const post = (path, body, headers, idleTimeoutMs) => said(at(path), { method: 'POST', headers: { ...auth, 'content-type': 'application/json', ...headers }, body: Buffer.from(JSON.stringify(body)), idleTimeoutMs });
  // with a first frame the shape is the frame's. `store` is not sent: a file that is not kept could not be fetched later
  const bodyOf = (o) => ({
    model: o.model, prompt: o.prompt, duration_secs: o.seconds, strict_duration: true, resolution: o.resolution, ...(o.reference ? { start_image_url: o.reference } : { aspect_ratio: o.ratio }),
    ...(o.lastFrame ? { end_image_url: o.lastFrame } : {}), provider: { only: [o.at], allow_fallbacks: false },
  });

  return {
    balance,
    /**
     * What an order would cost at most; free, and nothing is made. → micro-USD with the fee | 'declined' (it would leave something out, change it, or not
     * take it) | null (no answer, or one that does not say)
     */
    async estimate(order) {
      const body = bodyOf(order);
      let got = null;
      try {
        got = await post('pricing/estimate', { ...body, type: 'video' }, {}, L.SHORT_MS);
      } catch { /* as an answer that says nothing */ }
      if (got?.status !== 200) return [400, 413, 415, 422].includes(got?.status) ? 'declined' : null;
      const { request_check: check, currency, max_cost_usd } = got.json ?? {};
      if (!isObj(check) || currency !== 'USD') return null;
      const [one, ...more] = list(check.hosts);
      const same = more.length === 0 && one?.id === body.model && one.resolution === body.resolution && one.duration_secs === body.duration_secs;
      if (check.accepted !== true || list(check.ignored_fields).length || list(check.adjusted).length || !same) return 'declined';
      const micro = typeof max_cost_usd === 'number' ? Math.ceil(Number((max_cost_usd * 1e6).toFixed(3))) : 0; // an estimate has the fee in it, as its docs say
      return micro > 0 && micro <= COST_MOST ? micro : null;
    },

    /**
     * Orders one, once. idempotencyKey: one of this order alone; again: it was sent before with the same key, so no answer but a number says anything certain.
     * → its number. Throws NotOrdered.
     */
    async order(order, { idempotencyKey, again = false }) {
      const doubt = (seen) => Object.assign(new NotOrdered('doubt'), seen ? { seen } : {});
      let got;
      try {
        got = await post('videos', bodyOf(order), { 'idempotency-key': idempotencyKey }, L.ORDER_MS);
      } catch (e) {
        throw !again && BEFORE_WRITE_CODES.has(e?.code) ? new NotOrdered('failed') : doubt({ broke: String(e?.code ?? e?.name).slice(0, 40) });
      }
      const { status, json } = got;
      if (status >= 200 && status < 300 && isNumber(json?.id)) return json.id;
      if (again || status < 400 || status >= 500 || status === 408 || status === 409) throw doubt({ status, number: formOf(json?.id), fields: isObj(json) ? Object.keys(json).slice(0, 20).map((k) => k.slice(0, 40)) : 'no JSON object' });
      throw new NotOrdered((await refused(got)).code);
    },

    /**
     * Asks about an order by its number; only reads.
     * → { state: 'runs' | 'made' | 'failed', cost: micro-USD | 0 | null, declined?, file?: address } | null: silence, whatever stands behind it (ST15k)
     */
    async look(number) {
      let got;
      try {
        got = await said(at(`videos/${inPath(number)}`), { headers: auth, idleTimeoutMs: L.SHORT_MS });
      } catch {
        return null;
      }
      const { status, json } = got;
      if (json?.id !== number || typeof json.status !== 'string') {
        unread?.({ status, number: formOf(json?.id), same: json?.id === number });
        return null;
      }
      const cost = billOf(json);
      if (FAILED.has(json.status)) return { state: 'failed', cost, declined: isDeclined(json) };
      if (status !== 200) return null;
      if (!WELL.has(json.status)) return { state: 'runs', cost: null };
      const url = list(json.data)[0]?.url;
      return { state: 'made', cost, file: typeof url === 'string' ? url : null };
    },

    /** The bytes behind the address that look() gave. Throws NoFile. */
    async file(address) {
      let bytes;
      try {
        bytes = await fetched(address, { signal: AbortSignal.timeout(L.FILE_MS), hops: [[host, ...files], files], accept: 'video/mp4', most: L.FILE_BYTES });
      } catch (e) {
        throw new NoFile(e?.code === 'too_large' ? 'large' : e instanceof PictureFailed ? 'address' : 'later');
      }
      if (bytes.subarray(4, 8).toString('latin1') !== 'ftyp') throw new NoFile('kind');
      return bytes;
    },
  };
}
