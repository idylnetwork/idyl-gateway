// What the payment service says is due, per on-chain transfer, and what follows from it beside the ledger. Pure: no money moves
// here, nothing is written down, and everything in it comes from reading the service's stream from its first event.
//
// A transfer's `sum` is its credit and every correction of it. What the ledger gave for it (its credits less what was taken
// back) is compared with that each time before money moves (topup.js), so neither a stored note nor an older ledger can
// make it more or less than what is due.
//
// The value a transfer was first credited by stands (it is in the ledger's own entries). A service restored from a copy sends the event again
// with another price, and with its final amount at once instead of the corrections (contract 7.1): both are counted at
// the first rate, and never come to more than the first value.
import { ACCOUNT, AGAIN, DEPOSIT_ID, DIFFERS, DIGITS, EVENT_ID, GONE, aboutOf, contentOf, creditOf, fixOf, plain, str, transferOf, worth } from './events.js';

const DAY = 24 * 3_600_000;
const COMING_MAX = 10_000;
const ENDS = new Set(['deposit.credited', 'deposit.failed', 'deposit.ignored', 'deposit.reversed']); // no longer on its way
const FIXES_MAX = 200; // corrections of one transfer; more is not an honest service

/**
 * @param {object} o
 * @param {object} o.rules     events.js valueRules
 * @param {object} o.limits    the measured limits
 * @param {boolean} [o.strict] a payment is final only when its event says so in so many words
 * @param {number} o.openMax   transfers and incidents that wait here at most
 * @param {object} o.dismissed what an operator closed: `t:<identity>` → { amount, keep }, `e:<event id>` → { digest }
 */
export function createBooks({ rules, limits, strict = false, openMax, dismissed, now }) {
  const b = {
    after: 0, last: null, // the last event read
    tx: new Map(), // identity → transfer, in the order of the stream
    evts: new Map(), // event id of a credit → identity
    said: new Map(), // account → the sum of its credits and corrections as the service sent them, whatever became of them here
    notes: new Map(), // event id → what is no transfer: unreadable, by hand, frozen, of another account
    skipped: false, // there was no room for one: read again when there is
    coming: new Map(), // deposit id → a payment in IDYL's own token that is on its way: { account, network, contract, decimals, atomic, identity, at }. For the pages only, no money follows it
    dropped: new Set(), // accounts of which a payment was gone from its network once, also if it came back
  };
  let tidied = false;
  let loose = 0; // transfers the ledger has nothing of

  /** Counts what waits; over the limit it forgets transfers that ended with nothing due and nothing given. */
  function recount(applied, tidy = false) {
    loose = 0;
    for (const [identity, t] of b.tx) {
      if (applied.of.has(identity)) continue;
      if (tidy && (t.gone || t.sum <= 0)) {
        b.tx.delete(identity);
        b.evts.delete(t.evt);
        tidied = true;
      } else loose++;
    }
    loose += b.notes.size;
  }
  const room = (applied) => {
    if (loose >= openMax) recount(applied, true);
    if (loose < openMax) return true;
    b.skipped = true;
    return false;
  };
  const when = (ev) => {
    const at = typeof ev.created_at === 'string' ? Date.parse(ev.created_at) : NaN;
    return Number.isSafeInteger(at) && at >= 0 ? Math.min(at, now()) : now();
  };

  function note(ev, id, reason, about, digest, applied, say, apart = false) {
    const seen = b.notes.get(id);
    if (seen) {
      if (seen.digest !== digest) Object.assign(seen, { digest, reason: 'changed_event' });
      return;
    }
    const over = Object.hasOwn(dismissed, `e:${id}`) ? dismissed[`e:${id}`] : null;
    if (over?.digest === digest) return;
    if (!room(applied)) return void say('topup_holds_full');
    loose++;
    b.notes.set(id, { id, seq: Number(ev.seq), at: when(ev), reason: over ? 'changed_event' : reason, digest, account: null, amount: null, network: null, txid: null, deposit: null, ...about, apart });
  }

  function credit(ev, id, applied, say) {
    // written down as unreadable before, or closed by the operator as that: it is never a credit after all
    if (b.notes.has(id) || Object.hasOwn(dismissed, `e:${id}`)) return note(ev, id, 'malformed', aboutOf(ev), contentOf(ev), applied, say);
    const c = creditOf(ev);
    const known = b.evts.get(id);
    if (!c && known) return void (b.tx.get(known).changed = true);
    if (!c) return note(ev, id, 'malformed', null, contentOf(ev), applied, say);
    if (known) {
      const t = b.tx.get(known);
      if (t.digest !== c.digest || t.said !== c.atomic) t.changed = true;
      return undefined;
    }
    const given = applied.of.get(c.identity);
    if (b.tx.has(c.identity) || (given && given.evt !== id)) return say('topup_duplicate', true); // one transfer, one credit: the first one stands
    if (applied.evts.has(id) && applied.evts.get(id) !== c.identity) return note(ev, id, 'changed_event', aboutOf(ev), c.digest, applied, say);
    const said = c.atomic;
    const kept = given?.value && given.digest === c.digest && Number.isSafeInteger(c.decimals) && c.decimals >= 0 && c.decimals <= 36 ? given.value : null;
    if (kept) {
      const now_ = worth(c.atomic, c.decimals, kept.rate);
      Object.assign(c, { rate: kept.rate, amount: Math.abs(now_ - kept.amount) <= 1 ? kept.amount : now_ });
    }
    const t = {
      ...c, said, kept, evt: id, seq: Number(ev.seq), at: when(ev), final: strict ? ev.data.deposit.final === true : ev.data.deposit.final !== false,
      bad: rules.assetOf(c) ? rules.problem(c) : 'price_out_of_range',
      sum: c.amount, // what is due, with every correction; below 0 counts as nothing
      terms: 1, refused: 0, // what was taken away again after the payment was final: no balance follows that, a person looks
      gone: null, // it is not on the chain now: { atomic, amount, refused, late } of the correction that said so. Nothing is due then
      pair: null, // back since: was it final when it went? What the service says with its return is meant for the same time
      by: null, fixes: new Map(), changed: false, amended: false,
    };
    if (!given) {
      if (!rules.assetOf(c)) return say('topup_unknown_token'); // not accepted, and nothing kept: a config that has it later credits it at the next full reading
      if (t.bad === null && c.amount < limits.dust_usd_micro) return undefined; // not accepted: the page says so
      if (Object.hasOwn(dismissed, `t:${c.identity}`)) return undefined;
      if (!room(applied)) return say('topup_holds_full');
      loose++;
    }
    b.tx.set(c.identity, t);
    b.evts.set(id, c.identity);
    return undefined;
  }

  function corrected(ev, id, applied, say) {
    const digest = contentOf(ev);
    const f = fixOf(ev);
    if (b.notes.has(id)) return note(ev, id, null, null, digest, applied, say);
    if (!f) return ev.data?.correction?.usd_micros === '0' ? undefined : note(ev, id, 'correction', aboutOf(ev), digest, applied, say);
    const t = b.tx.get(f.of.identity);
    if (!t) {
      const { of } = f;
      if (tidied) b.skipped = true; // perhaps of one that was forgotten: the next full reading knows it
      if (!b.skipped && rules.assetOf(of) && of.amount >= limits.dust_usd_micro && !Object.hasOwn(dismissed, `t:${of.identity}`)) say('topup_correction_unmatched', true);
      return undefined; // of a credit that is not here: nothing to do and nothing kept
    }
    const seen = t.fixes.get(id);
    if (seen !== undefined) {
      if (seen !== digest) t.changed = true;
      return undefined;
    }
    if (t.account !== f.of.account) return note(ev, id, 'take_back', aboutOf(ev), digest, applied, say);
    if (id === t.evt || t.fixes.size >= FIXES_MAX) {
      t.changed = true;
      return undefined;
    }
    // on the chain again only after it was gone, and by the same amount of the token (its price may have changed); gone, or another amount, only while it is there
    if (f.reason === AGAIN ? t.gone?.atomic !== -f.atomic : t.gone !== null) return say('topup_correction_unmatched', true);
    // final by the service's word now, or by what it said before: then it is not carried out
    const late = f.late || (t.pair ?? t.final);
    if (f.reason === DIFFERS && f.amount > 0 && late) return note(ev, id, 'correction', aboutOf(ev), digest, applied, say, true); // only this is held up
    t.fixes.set(id, digest);
    // Its value is the difference the token amount makes at the first rate, the same whether it is read now or after a restart. The
    // service's own figure is rounded another way: one micro-USD between the two readings would be money still to be moved.
    const valued = Number.isSafeInteger(t.decimals) && t.decimals >= 0 && t.decimals <= 36;
    const amount = f.reason === AGAIN ? -t.gone.amount : valued ? worth(t.atomic + f.atomic, t.decimals, t.rate) - worth(t.atomic, t.decimals, t.rate) : f.amount;
    if (f.reason === AGAIN) {
      t.pair = t.gone.late || f.late;
      t.refused -= t.gone.refused; // one that was refused comes back as refused: neither changed a balance
      t.gone = null; // another amount may still follow at once, then finality
    } else {
      t.by = id;
      const refused = !late ? 0 : f.reason === GONE ? Math.max(0, t.sum) : Math.max(0, -amount);
      t.refused += refused;
      if (f.reason === GONE) {
        b.dropped.add(t.account);
        t.gone = { atomic: f.atomic, amount, refused, late };
        t.pair = null;
      }
    }
    t.sum += amount;
    t.atomic += f.atomic;
    t.terms += 2;
    return undefined;
  }

  /** The service's own ledger has each credit and each correction once. */
  const counted = new Set();
  function sum(ev, id) {
    const c = ev.data?.correction;
    const usd = ev.type === 'deposit.credited' ? ev.data?.deposit?.usd?.usd_micros : ev.type === 'deposit.corrected' ? c?.usd_micros : null;
    const account = ev.data?.customer_external_id;
    if (counted.has(id) || !str(usd, /^(0|-?[1-9][0-9]{0,30})$/) || !str(account, ACCOUNT)) return;
    counted.add(id);
    b.said.set(account, (b.said.get(account) ?? 0n) + BigInt(usd));
  }

  /** A deposit the service has seen and not credited yet, from its stream or its list. */
  b.arriving = (d, at = now()) => {
    if (!plain(d) || !str(d.id, DEPOSIT_ID) || !transferOf(d) || !str(d.customer_external_id, ACCOUNT) || !str(d.token_contract, /^[A-Za-z0-9:_-]{1,128}$/) || !str(d.amount_atomic, DIGITS)) return;
    const c = { account: d.customer_external_id, network: d.network, contract: d.token_contract, decimals: d.decimals, atomic: BigInt(d.amount_atomic), identity: transferOf(d), at: b.coming.get(d.id)?.at ?? at };
    if (!rules.isOwn(c) || !rules.assetOf(c) || b.tx.has(c.identity)) return;
    b.coming.set(d.id, c);
    if (b.coming.size > COMING_MAX) b.coming.delete(b.coming.keys().next().value);
  };

  /** One event. `fresh`: it is read for the first time as far as this process knows. `alert(name)`. */
  b.apply = (ev, applied, fresh, alert) => {
    const say = (what, onlyFresh = false) => { if (!onlyFresh || fresh || now() - when(ev) < DAY) alert(what); };
    const known = str(ev.id, EVENT_ID) && !(ev.id in Object.prototype);
    const id = known ? ev.id : `seq-${ev.seq}`;
    sum(ev, id);
    if (['deposit.detected', 'deposit.confirmed', 'deposit.review'].includes(ev.type)) b.arriving(ev.data?.deposit, when(ev));
    else if (ENDS.has(ev.type) && typeof ev.data?.deposit?.id === 'string') b.coming.delete(ev.data.deposit.id);
    if (!known) note(ev, id, 'malformed', null, contentOf(ev), applied, say);
    else if (ev.type === 'deposit.credited') credit(ev, id, applied, say);
    else if (ev.type === 'deposit.corrected') corrected(ev, id, applied, say);
    else if (ev.type === 'deposit.frozen') note(ev, id, 'deposit_frozen', aboutOf(ev), contentOf(ev), applied, say);
    else if (ev.type === 'deposit.final') {
      const t = b.tx.get(transferOf(ev.data?.deposit));
      if (t) {
        t.final = true;
        if (!t.gone) t.pair = null;
      }
    } // anything else is display (deposit.reversed too: its money is in the correction before it), or a type of a later contract
  };

  /** Is there room again for what was left out? */
  b.wantsMore = (applied) => {
    if (!b.skipped) return false;
    recount(applied);
    return loose < openMax * 0.9;
  };

  /** The service put the value of a deposit right after it had sent the event (the event itself never changes). */
  b.amend = (t, amount, rate) => {
    t.sum += amount - t.amount;
    Object.assign(t, { amount, rate, amended: true });
    t.bad = rules.problem(t);
  };

  const level = (t) => (t.gone ? 0 : Math.max(0, t.sum)); // what a person at the service corrected in between is not in the sum
  /**
   * What is still to be done, in the order of the stream. Of each transfer: `net`, what the ledger gave less what it took back;
   * `credit`, more is due; `takes`, less is due, with the ledger's entries it can come from.
   * `finals`, `drops`: entries that are final now, or no longer asked back. `takeable(part)`: may the ledger still take from this one?
   * `waits(t, amount, doubted)`: why this much cannot be credited before the payment is final, or null; asked in the order of the stream.
   */
  b.open = (applied, takeable, waits = () => null) => {
    const x = { credits: [], takes: [], incidents: [], finals: [], drops: [] };
    const doubted = new Set();
    for (const n of b.notes.values()) if (n.deposit && !n.apart) doubted.add(n.deposit);
    for (const t of b.tx.values()) {
      const given = applied.of.get(t.identity) ?? null;
      const net = given ? given.sum - given.taken : 0;
      const over = Object.hasOwn(dismissed, `t:${t.identity}`) ? dismissed[`t:${t.identity}`] : null;
      const due = over ? Math.min(level(t), over.amount) : level(t);
      const e = { t, net, due, amount: due - net, reason: 'limit', takes: null };
      if (t.changed || (given && (given.odd || given.account !== t.account || given.digest !== t.digest))) {
        if (!over?.keep) x.incidents.push({ ...e, reason: 'changed_event' });
        continue;
      }
      const need = over?.keep ? 0 : net - level(t) - t.refused;
      if (need <= 0 && given) {
        for (const p of given.parts) {
          if (t.final && p.before_final) x.finals.push(p);
          else if (p.asked_back) x.drops.push(p); // it is there again
        }
      }
      if (net < due && t.kept && t.amount > t.kept.amount) { // the event says more than it did: up to the first value, and no more by itself
        e.due = Math.min(due, t.kept.amount);
        e.amount = e.due - net;
        if (e.amount <= 0) {
          x.incidents.push({ ...e, due, amount: due - net, reason: 'changed_event' });
          continue;
        }
      }
      if (net < due) {
        const unclear = doubted.has(t.deposit);
        const wait = t.final ? null : waits(t, e.amount, unclear);
        if (wait !== null) x.credits.push({ ...e, reason: 'final', wait });
        else x.credits.push(unclear ? { ...e, reason: 'doubted' } : e);
        continue;
      }
      if (need > 0) {
        if (t.by === null) { // no correction asks for it: the value of the credit itself is in question
          if (t.bad !== null) x.credits.push(e);
          else x.incidents.push({ ...e, reason: 'changed_event' });
          continue;
        }
        if (t.bad !== null && !t.gone) { // how much is due is not known
          x.credits.push(e);
          continue;
        }
        const takes = [];
        let left = need;
        for (const p of given.parts.filter(takeable).sort((a, b) => b.n - a.n)) {
          if (left <= 0) break;
          takes.push([p, Math.min(left, p.amount - p.taken_back)]);
          left -= takes.at(-1)[1];
        }
        if (left > 0) x.incidents.push({ ...e, reason: 'take_back' });
        else x.takes.push({ ...e, amount: -need, reason: 'settle', takes });
        continue;
      }
      if (!over?.keep && net > level(t)) x.incidents.push({ ...e, reason: 'take_back' });
    }
    for (const n of b.notes.values()) (n.reason === 'deposit_frozen' ? x.credits : x.incidents).push({ n, reason: n.reason });
    return x;
  };
  return b;
}
