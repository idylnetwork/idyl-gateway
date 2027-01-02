// The side of the machine that serves now, when it hands over to the next one (R-U7 to R-U12, 2026-12-30). The operator's
// tool names the next machine (admin op `handover`, { to }) and later says { go: true }; everything between the two machines
// they do themselves (handover-channel.js), so from { go } on the tool may be gone.
//
// Phases: none → copying (files, while people work) → checking (the next one checks its providers) → ready → switching →
// moved (the next one has the epoch; here the running answers go on and their ends are reported) → empty (nothing runs here
// and nothing is left to report: the machine can go).
// stopped: it did not take place, with why; this machine serves as before, and the next try begins from the start.
//
// The switch, in the numbers of R-U8: (1) new requests wait at the door, top-ups stop; (3) the ledger writes its last
// version; (4) it goes over sealed, with what came since the copy; (5), (6) the next one takes the epoch and listens; (7)
// this one stops listening and sends the waiting ones there. Whatever happens in between, only the anchor's answer says who
// goes on (R-U9).
import { HANDOVER_CUT_MS } from '../../ledger/src/constants.js';
import { signInsOf } from '../../ledger/src/index.js';
import { HandoverError } from './handover-channel.js';
import { UNKNOWN_TO_41, filesOf, meaningOf, piecesOf } from './handover-files.js';

export const TIMES = Object.freeze({
  CHECK: 3 * 60_000, // the next machine's check of its providers
  LOOK: 250,
  HALF_DONE: 1_500, // for what has begun and is not sent yet; what is not ready then asks again by itself
  TOPUPS: 5_000,
  ORDERS: 3 * 60_000, // ST15 row 18: for an order that is being sent, before the last version for a release without orders; people are served meanwhile
  LAST: 20_000, // the answer to the last version; then only the anchor is asked
  PATIENCE: 3_000, // without an answer: so long the next one may still be asking for the epoch
  AGAIN: 500,
  READY: 10 * 60_000, // the operator's tool is gone when it has not said go by then
  CUT: HANDOVER_CUT_MS, // R-U10: counted from the last version; before the other machine gives up on what runs here
  NOTICED: 300, // measured: so long the entry may still bring people here after this machine stopped listening
});

const wait = (ms) => new Promise((r) => { setTimeout(r, ms).unref?.(); }); // never what keeps the program alive
const within = (p, ms) => {
  let timer;
  return Promise.race([p, new Promise((r) => { timer = setTimeout(r, ms); })]).finally(() => clearTimeout(timer));
};

/**
 * @param {object} o
 * @param {string} o.root         the data directory
 * @param {Function} o.connect    (url) → a channel to that machine (handover-channel.js connectNext)
 * @param {Function} o.seal       (version) → the version sealed with the app's key (backup.js sealVersion)
 * @param {object} o.tap          the records written since the copy (handover-files.js createTap)
 * @param {object} o.studio       studio.js, or null
 * @param {Function} o.routesUp   () → the ids of the routes that are up here
 * @param {Function} o.stopListening  no new connection comes here any more; what runs goes on
 * @param {Function} o.onMoved    another machine has the epoch: nothing here may act for the gateway any more
 * @param {object} o.taker        this machine's own taking side: it says where to look for this gateway from now on
 */
export function createGiver({ root, ledger, gateway, topup = null, studio = null, tap, connect, seal, routesUp, stopListening, onMoved = () => {}, taker = null, saveSpeed = () => {}, times = {}, now = Date.now, log = () => {}, alert = () => {} }) {
  const T = { ...TIMES, ...times };
  let phase = 'none';
  let why = null;
  let to = null;
  let next = null; // the channel, as a promise: what is said at the same time opens one, not one each
  let stable = null;
  let routes = {}; // what the next one's check found
  let first = new Map(); // name → what it said when it was copied
  let stays = []; // files that the next release does not know: they stay here
  let ends = new Map(); // name of a growing file → how far it is copied
  let turn = 0; // a new try leaves the one before behind
  let at = {}; // phase → when
  let wake = () => {};
  const step = (p, reason = null) => {
    phase = p;
    why = reason;
    at[p] = now();
    log('handover', { handover: p });
  };

  /** One call to the next machine; a lost connection or session is made again once. */
  async function talk(name, o) {
    for (let again = false; ; again = true) {
      const mine = (next ??= connect(to));
      let here;
      try {
        here = await mine;
      } catch (e) {
        if (next === mine) next = null;
        throw e;
      }
      try {
        return await here.call(name, o);
      } catch (e) {
        if (e.code !== 'no_session' && e.code !== 'unreachable') throw e;
        here.close();
        if (next === mine) next = null;
        if (again || name === 'last') throw e; // the last version is sent once: it may have arrived
      }
    }
  }
  const leave = () => {
    next?.then((c) => c.close(), () => {});
    next = null;
  };
  const stop = (reason) => {
    tap.off();
    leave();
    step('stopped', reason);
  };

  async function sendFile(name, from = 0) {
    let end = from;
    for (const p of piecesOf(root, name, from)) {
      await talk('file', { raw: p.bytes, query: { name, at: String(p.at) }, timeoutMs: 60_000 });
      end = p.end;
    }
    return end;
  }

  async function copy(mine) {
    const still = () => {
      if (mine !== turn) throw new HandoverError('left');
    };
    tap.on(); // before the first look at the records, so none is missed; one that goes over twice is one
    const { orders } = await talk('state');
    still();
    stays = orders === true ? [] : UNKNOWN_TO_41;
    for (const name of filesOf(root, 'first').filter((n) => !stays.includes(n))) {
      first.set(name, meaningOf(root, name));
      await sendFile(name);
    }
    still();
    stable = ledger.phalaState?.() ?? null;
    await talk('first', { json: { stable } });
    saveSpeed();
    for (const kind of ['whole', 'grows', 'records']) {
      for (const name of filesOf(root, kind)) {
        still();
        const end = await sendFile(name);
        if (kind === 'grows') ends.set(name, end);
      }
    }
    await talk('all');
    still();
    step('checking');
    const until = now() + T.CHECK;
    for (;;) {
      const s = await talk('state');
      still();
      if (s.phase === 'ready') {
        routes = s.routes ?? {};
        step('ready');
        setTimeout(() => { // what is kept for the next machine since the copy would grow for ever
          if (mine === turn && phase === 'ready') stop('not_used');
        }, T.READY).unref?.();
        return undefined;
      }
      if (s.phase === 'failed') throw new HandoverError('next_failed');
      if (now() > until) throw new HandoverError('check_late');
      await wait(T.LOOK);
    }
  }

  /** What came since the copy: outside the switch as pieces, in it (`inline`) as part of the last version's message. */
  async function since({ inline = false } = {}) {
    const files = [];
    const whole = inline ? filesOf(root, 'whole') : [];
    for (const name of [...filesOf(root, 'grows'), ...whole]) {
      const from = whole.includes(name) ? 0 : ends.get(name) ?? 0;
      if (!inline) ends.set(name, await sendFile(name, from));
      else for (const p of piecesOf(root, name, from)) if (p.bytes.length) files.push({ name, at: p.at, b64: p.bytes.toString('base64') });
    }
    if (inline) return { files, ...(tap.take() ?? { records: [], evidence: [] }) };
    const some = tap.take();
    try {
      if (some) await talk('records', { json: some, timeoutMs: 60_000 });
    } catch (e) {
      tap.back(some);
      throw e;
    }
    return null;
  }

  /** R-U7, and what was copied still holds. → null, or why it cannot go on. */
  function notNow() {
    if (JSON.stringify(ledger.phalaState?.() ?? null) !== JSON.stringify(stable)) return 'files_changed';
    const down = routesUp().filter((id) => routes[id] === false);
    if (down.length) return 'routes_down';
    const names = new Set([...first.keys(), ...filesOf(root, 'first')]);
    for (const name of names) if (!stays.includes(name) && meaningOf(root, name) !== first.get(name)) return 'files_changed';
    return null;
  }

  /** ST15 row 18: the next release knows no orders, so none may be on its way out when the last version is written. */
  async function noneSent() {
    if (!studio) return;
    studio.hold(true);
    for (const until = now() + T.ORDERS; studio.sending > 0; await wait(T.LOOK)) if (now() > until) throw new HandoverError('orders_sending');
  }

  async function change() {
    step('switching');
    let sent = null; // what the next one said; null: no answer, or the last version never left
    let left = false;
    let reason = null;
    try {
      await since();
      const s = await talk('state');
      if (s.phase !== 'ready') throw new HandoverError('next_failed'); // gone since its check: nobody waits for it
      const orders = s.orders === true;
      if (!orders) {
        await noneSent(); // ST15 row 18
        const no = notNow(); // that took up to minutes, in which people were served and the operator could change something (R-U7, R-PH3)
        if (no) throw new HandoverError(no);
      }
      gateway.hold(); // (1)
      if (topup) await within(topup.stop(), T.TOPUPS);
      await gateway.halfDone(T.HALF_DONE);
      const v = await ledger.handOff({ orders }); // (3)
      saveSpeed();
      const last = { version: seal(v), sign_ins: signInsOf(ledger), ...(await since({ inline: true })) };
      left = true;
      sent = await talk('last', { json: last, timeoutMs: T.LAST }); // (4) to (6)
      if (sent.phase !== 'serving') reason = 'next_failed';
    } catch (e) {
      reason = e.code ?? 'internal';
      if (reason !== 'unreachable') left = false; // it said no: it will not take the epoch
    }
    const until = now() + (left && !sent ? T.PATIENCE : 0);
    for (;;) { // R-U9
      const over = now() >= until;
      try {
        if (await ledger.handedOver()) return moved(sent?.phase === 'serving');
        if (over && (await ledger.openAgain())) break;
        if (over) return moved(false); // the next one was faster
      } catch { /* the anchor does not answer: nobody goes on before it does */ }
      await wait(over ? T.AGAIN : T.LOOK);
    }
    topup?.start();
    studio?.hold(false);
    gateway.release(false);
    alert('update_stopped');
    stop(reason ?? 'not_taken');
    return undefined;
  }

  async function moved(serving) {
    step('moved');
    onMoved();
    taker?.movedTo(to);
    const cut = setTimeout(() => gateway.cutAll(), Math.max(0, ledger.handing.at + T.CUT - now()));
    cut.unref?.();
    deliver().finally(() => clearTimeout(cut));
    while (!serving) { // it has the epoch and did not say that it listens: until then nobody is sent there
      serving = await talk('state').then((s) => s.phase === 'serving', () => false);
      if (!serving) await wait(T.AGAIN);
    }
    stopListening(); // (7)
    await wait(T.NOTICED);
    gateway.release(true);
  }

  /** R-U10: every end is reported until it is answered; the record of an ended request follows it. */
  async function deliver() {
    ledger.onReport = () => wake();
    for (;;) {
      let failed = false;
      const some = tap.take();
      if (some) {
        await talk('records', { json: some, timeoutMs: 60_000 }).catch((e) => {
          tap.back(some);
          failed = e;
        });
      }
      await Promise.all(ledger.reports().map(async (r) => {
        try {
          ledger.reportTaken(r.request_id, (await talk('report', { json: { report: r.report, by: r.by, sig: r.sig } })).settlement);
        } catch (e) {
          if (e.code === 'bad_request' || e.code === 'unknown_request') { // it will never be taken: the request ends without a settlement
            alert('report_refused');
            ledger.reportRefused(r.request_id, e.code);
          } else failed = e;
        }
      }));
      if (failed?.code === 'handed_over' && typeof failed.answer?.to === 'string') { // the next one has handed over itself
        leave();
        to = failed.answer.to;
        continue;
      }
      if (gateway.inflight === 0 && ledger.reports().length === 0 && ledger.ordersHere() === 0 && tap.waiting === 0) break; // ST15c: one that is being sent has something to say yet
      await new Promise((r) => {
        const timer = setTimeout(r, failed ? T.AGAIN : T.LOOK);
        timer.unref?.();
        wake = () => {
          if (failed) return;
          clearTimeout(timer);
          r();
        };
      });
    }
    leave();
    step('empty');
  }

  const status = () => ({ phase, ...(why ? { why } : {}), to, answers: gateway.answers, reports: ledger.reports().length, at: { ...at }, ...(why === 'routes_down' ? { routes: routesUp().filter((id) => routes[id] === false) } : {}) });

  return {
    status,
    /** The admin op: {} asks, { to } begins, { go: true } switches. The same said twice changes nothing. */
    admin({ to: url, go } = {}) {
      const over = ['switching', 'moved', 'empty'].includes(phase);
      if (url !== undefined && !over && !(url === to && ['copying', 'checking', 'ready'].includes(phase))) {
        const mine = ++turn;
        leave();
        [to, routes, first, stays, ends, at] = [url, {}, new Map(), [], new Map(), {}];
        step('copying');
        copy(mine).catch((e) => {
          if (mine === turn) stop(e.code ?? 'internal');
        });
      }
      if (go && !over) {
        if (phase !== 'ready') throw new HandoverError('not_ready');
        const no = notNow();
        if (no) stop(no);
        else change().catch(() => alert('update_stopped'));
      }
      return status();
    },
  };
}
