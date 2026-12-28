// Dictation in the message box: its steps, the words the person reads, and the way the text comes in. What it looks like is
// voice-ring.js and styles/dictation.css; recording and asking for the text is dictation.js. One source with Desktop.
//
//   const d = dictationView({ box, button, text, line, dictation, offer });
//     box        positioned, holds everything below; class mo-yield on what makes room while it listens, mo-wait on Send
//     button     micButton(), in the last row of the controls; text: the <textarea>; line: what usually stands below it, or null:
//                ours takes its place while there is something to say
//     dictation  { listen() -> { level(): 0..1, stop(), gone() }, write(sound, { signal }) -> text, forget(sound) }; errors carry a
//                sentence in .message, .again when the same recording may be sent again, and .settings when openSettings() helps
//     offer()    null (no dictation: no button) or { available, line, price }: dictationState() of dictation.js
//     limit()    how many seconds a recording may last
//     carry      an object of the app's that outlives this view, or null: what is recorded or being written when the view goes is
//                taken up by the next one
//
// The first press records. What it costs is in the button's name and tip. At the box stands only what is going on, an error or a choice
// (2026-12-28). The text goes in at the cursor, over a selection, as one step of undo, and is never sent from here.
//
// Nothing is recorded while the person cannot see this page: hidden, minimised, locked or asleep ends the recording. It is kept, and only
// "Write it down" sends it. A page that is seen but has no focus goes on.
import { voiceRing } from './voice-ring.js';
import { lessMotion } from './picture-motion.js';

export const DICTATION_TEXT = Object.freeze({
  name: 'Dictate',
  stop: 'Stop dictation',
  cancel: 'Cancel dictation',
  asking: 'Allow the microphone.',
  hears: 'Listening',
  writes: 'Writing it down',
  drop: 'Cancel',
  // For a screen reader only, down to `done`.
  listening: 'Listening. Press the ring or Enter when done, Esc to cancel.',
  touch: 'Listening. Press the ring when done.', // no keys
  silence: 'Nothing heard yet. Still listening.',
  quiet: 'Quiet. Still listening.',
  last: 'Almost at the limit. What you said will be written down.',
  writing: 'Writing it down.',
  cancelled: 'Cancelled. Nothing was sent.',
  cancelledLate: 'Cancelled. If it was already written down, it is charged.',
  done: 'Check the words, then send.',
  nothing: 'No speech was heard. You were not charged.',
  error: 'The recording could not be written down.',
  again: 'Try again',
  gone: 'The microphone is gone. What it heard is kept.',
  goneEmpty: 'The microphone is gone. Nothing was sent.',
  paused: 'Recording stopped. What was heard is kept.',
  writeIt: 'Write it down',
  settings: 'Open settings',
  priced: (price) => `The price of dictation is now ${price}. Nothing was charged.`,
  at: (label, price) => `${label} for ${price}`,
});
const LAST = 5; // seconds before the limit from which it is counted down
const ASLEEP = 5000; // ms without a step of our clock: the computer slept, or the page was frozen
const BEAT = 700; // ms a button that has just changed what it does takes no key: that press was meant for what it did before
const SENT_NOTE = 15_000; // ms a sentence about a text already sent stays
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const NS = 'http://www.w3.org/2000/svg';

export function micButton() {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'mo-mic';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, o] of [['rect', { x: 9, y: 3.5, width: 6, height: 11, rx: 3 }], ['path', { d: 'M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3' }]]) {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(o)) e.setAttribute(k, String(v));
    svg.append(e);
  }
  b.append(svg);
  return b;
}

/** What goes in between the text before and after the cursor, with the spaces it needs. */
export const fitted = (before, words, after) => (before && !/\s$/.test(before) ? ' ' : '') + words + (after && !/^[\s.,;:!?)\]}]/.test(after) ? ' ' : '');

export function dictationView({ box, button, text, line, dictation, offer, limit = () => 120, carry = null, reduced }) {
  const T = DICTATION_TEXT;
  const still = reduced ?? lessMotion();
  const touch = globalThis.matchMedia?.('(hover: none) and (pointer: coarse)').matches === true;
  const listening = touch ? T.touch : T.listening;
  const key = (name, k) => (touch ? name : `${name} (${k})`);
  const time = document.createElement('span');
  time.className = 'mo-time';
  time.setAttribute('aria-hidden', 'true');
  const again = document.createElement('button');
  again.type = 'button';
  again.className = 'mo-again';
  again.hidden = true;
  // At the box stands only a word for the state or what has to be done now; the whole sentence is for a screen reader.
  const words = document.createElement('span');
  words.setAttribute('aria-hidden', 'true');
  const heard = document.createElement('span');
  heard.className = 'mo-heard';
  heard.setAttribute('role', 'status');
  const own = document.createElement('p');
  own.className = 'mo-say';
  own.hidden = true;
  own.append(words, ' ', again);
  if (line) line.after(heard, own);
  else box.append(heard, own);
  button.parentElement.classList.add('mo-controls');
  button.parentElement.append(time);
  box.classList.add('mo-dictates');
  let ring = null;
  let phase = 'idle';
  let run = 0; // a number for each dictation: late answers of an earlier one are dropped
  let sound = null; // the recording that runs, is written down, or may be sent again
  let asked = null; // AbortController of the request
  let ticker = 0;
  let calm = 0;
  let arriving = null;
  let opening = false; // the microphone is being asked for: also after a cancel, until the system has answered
  let any = false; // the recording that runs has heard something
  let coming = null; // the text that is on its way
  let kept = null; // note(): a sentence about the text that was put in
  let brief = false; // it goes by itself after a while
  let went = false; // the text that was put in has been sent
  let inserting = false;
  let agreed = null; // the price the person was shown before the recording that is there was made or sent
  let changed = -Infinity; // when the button beside the sentence changed what it does while a keyboard was on it

  /** The one thing to do beside the sentence: { label, go }, or null. A price that is not the one agreed to is on the button that sends. */
  let act = null;
  let sends = null; // the label of a button that sends the recording
  function offerTo(name, go) {
    act = name ? go : null;
    sends = go === retry ? name : null;
    const now = sends && agreed ? offer()?.price : null;
    const label = now && now !== agreed ? T.at(name, now) : name;
    if (!label && document.activeElement === again) button.focus({ preventScroll: true }); // a keyboard keeps its place
    again.hidden = !label;
    if (label && again.textContent !== label) {
      if (document.activeElement === again) changed = performance.now();
      again.textContent = label;
    }
    again.title = label === T.drop && !touch ? `${label} (Esc)` : '';
  }
  /** seen: what stands at the box, null: nothing */
  function say(sentence, seen = sentence) {
    for (const [el, s] of [[heard, sentence], [words, seen]]) if (el.textContent !== (s ?? '')) el.textContent = s ?? '';
    own.hidden = !seen;
    line?.classList.toggle('mo-away', Boolean(seen));
  }
  function show(next, sentence, seen = sentence) {
    phase = next;
    box.dataset.voice = next;
    const busy = next !== 'idle';
    button.hidden = !busy && !offer(); // switched off meanwhile: it stays until this one is over
    box.classList.toggle('is-voice', busy);
    if (busy) {
      button.setAttribute('aria-label', next === 'listening' ? T.stop : T.cancel);
      button.title = next === 'listening' ? key(T.stop, 'Enter') : key(T.cancel, 'Esc');
    } else named();
    say(sentence, seen);
  }
  /** What a dictation costs, or why there is none now, is in the button's name and tip. */
  function named() {
    const name = `${T.name}. ${offer()?.line ?? ''}`.trim();
    button.setAttribute('aria-label', name);
    button.title = name;
  }
  /** Idle again, with one sentence for as long as it takes to read it; ms = null: it stays. seen: as in say() */
  function rest(sentence, ms = 5000, seen = sentence) {
    clearInterval(ticker);
    clearTimeout(calm);
    time.textContent = '';
    box.classList.remove('is-last');
    if (kept && (!sentence || sentence === T.done)) show('idle', kept);
    else show('idle', sentence, seen);
    if (sentence && ms) calm = setTimeout(() => { if (phase === 'idle') sayNote(); }, ms);
    if (kept && words.textContent === kept) sayNote();
  }
  function sayNote() {
    clearTimeout(calm);
    say(kept);
    if (kept && brief) calm = setTimeout(() => note(null), SENT_NOTE);
  }
  /**
   * A sentence about the text that was put in: it stays below the box until the person edits, sends or dictates again. ifSent: what to
   * say when that text was sent before; it goes by itself after a while.
   */
  function note(sentence, ifSent = null) {
    if (sentence && !went && phase === 'idle' && !text.value.trim()) return; // deleted before it was sent: nothing to warn of
    const before = kept;
    brief = Boolean(sentence && went && ifSent);
    kept = brief ? ifSent : sentence;
    if (phase === 'idle' && !act && (kept || words.textContent === before)) sayNote();
  }
  /** The app sent what was in the box. → undo(), when that failed and the text is back in the box */
  function sent() {
    const before = brief ? null : kept;
    const had = went;
    went = true;
    note(null);
    return () => { went = had; if (before) note(before); };
  }
  const edited = () => { if (kept && !inserting) note(null); };
  const seen = () => !document.hidden && box.getClientRects().length > 0;
  function drop() {
    if (sound) dictation.forget(sound);
    sound = null;
    offerTo(null);
  }

  const newRing = () => voiceRing(box, { button, reduced: still, onFail: () => box.classList.add('mo-plain') });
  async function start() {
    const o = offer();
    if (!o) return;
    if (!o.available) { rest(o.line); return; }
    if (opening) { rest(T.asking); return; }
    finishWords();
    drop();
    kept = null;
    agreed = o.price ?? null;
    const me = ++run;
    clearTimeout(calm);
    ring ??= newRing();
    show('asking', T.asking);
    ring.state('asking');
    let got;
    opening = true;
    try { got = await dictation.listen().finally(() => { opening = false; }); } catch (e) {
      if (me !== run) return;
      ring.state('idle');
      if (e?.settings) offerTo(T.settings, () => dictation.openSettings());
      rest(e?.message || T.error, e?.settings ? null : 8000);
      return;
    }
    if (me !== run) { dictation.forget(got); return; }
    sound = got;
    show('listening', listening, T.hears);
    any = false;
    if (!seen()) { hold(T.paused, null); return; }
    offerTo(T.drop, cancel);
    ring.state('listening');
    const begun = performance.now();
    let spoke = begun;
    let step = Date.now(); // goes on while the computer sleeps, which performance.now() may not
    const most = limit();
    ticker = setInterval(() => {
      const now = performance.now();
      const s = (now - begun) / 1000;
      const slept = Date.now() - step > ASLEEP;
      step = Date.now();
      if (slept) { leave(); return; }
      if (sound.gone?.()) { hold(T.gone, T.goneEmpty); return; }
      const x = sound.level();
      ring.level(x);
      if (x > 0.12) { spoke = now; any = true; }
      const left = most - s;
      const last = left <= LAST;
      time.textContent = last ? `0:0${Math.max(0, Math.ceil(left))}` : clock(s);
      box.classList.toggle('is-last', last);
      ring.remaining(last ? left / LAST : null);
      say(last ? T.last : now - spoke > 2500 ? (any ? T.quiet : T.silence) : listening, T.hears);
      if (left <= 0) { if (seen()) stop(); else leave(); }
    }, 33);
  }

  function stop() {
    if (phase !== 'listening') return undefined;
    clearInterval(ticker);
    const now = offer()?.price;
    if (agreed && now && Number(now.slice(1)) > Number(agreed.slice(1))) return hold(T.priced(now)); // dearer than when it began: the button says it
    sound.stop();
    ring.state('writing');
    return ask();
  }
  /** The recording ends without the person's word: it is kept, and only their word sends it. empty: said instead when nothing was heard; none: kept all the same, writing it down looks for a voice. */
  function hold(sentence, empty) {
    sound.stop();
    ring.state('idle');
    if (!any && empty !== undefined) { drop(); rest(empty, 8000); return; }
    offerTo(T.writeIt, retry);
    rest(sentence, null);
  }
  /** Asks for the text of the recording that is there: after a stop, or once more. going: it was asked for by an earlier view. */
  async function ask(going = null) {
    const me = run;
    went = false;
    box.classList.remove('is-last');
    offerTo(T.drop, cancel);
    clearTimeout(calm);
    show('writing', T.writing, T.writes);
    if (!going) agreed = offer()?.price ?? null;
    asked = going?.asked ?? new AbortController();
    coming = going ?? { asked, text: dictation.write(sound, { signal: asked.signal }) };
    let written;
    try { written = await coming.text; } catch (e) {
      if (me !== run) return;
      ring.state('idle');
      const now = offer()?.price;
      const priced = e?.code === 'price_changed' && now && now !== agreed;
      if (priced) agreed = now; // the sentence says it
      if (e?.again) offerTo(T.again, retry); // it is kept until this button, a new recording or Esc
      else drop();
      rest(priced ? T.priced(now) : e?.message || T.error, e?.again ? null : 8000);
      return;
    }
    if (me !== run) return;
    sound = null; // written down: let go of by dictation.js
    offerTo(null);
    if (!written) { ring.state('idle'); rest(T.nothing); return; }
    await arrive(written);
  }
  function retry() {
    if (phase !== 'idle' || !sound) return;
    ring ??= newRing();
    run++;
    button.focus({ preventScroll: true });
    ring.state('asking'); // the ring is there again; without a thread there is nothing to fold
    ask();
  }

  /** In the box at once, for a screen reader and for whoever goes on typing; seen as it arrives. */
  async function arrive(written) {
    const at = text.selectionStart ?? text.value.length;
    const end = text.selectionEnd ?? at;
    const before = text.value.slice(0, at);
    const after = text.value.slice(end);
    const add = fitted(before, written, after);
    const busy = document.activeElement;
    const elsewhere = busy && busy !== text && !box.contains(busy) && busy.matches('input, textarea, select, [contenteditable]');
    let typed = false;
    inserting = true;
    if (!elsewhere) text.focus({ preventScroll: true });
    if (document.activeElement === text) { // not behind an open dialog, nor in a section that is not shown
      typed = document.execCommand('insertText', false, add); // the one way that keeps undo
    }
    if (!typed || text.value !== before + add + after) {
      text.value = before + add + after;
      text.setSelectionRange(at + add.length, at + add.length);
      text.dispatchEvent(new Event('input', { bubbles: true }));
    }
    inserting = false;
    rest(T.done, 6000, null); // a good end needs no word
    if (still || document.hidden || !box.getClientRects().length || box.classList.contains('mo-plain')) { ring.state('idle'); return; }
    const veil = document.createElement('div'); // the same words over the box, each on its own
    veil.className = 'mo-words';
    veil.setAttribute('aria-hidden', 'true');
    const looks = getComputedStyle(text);
    for (const k of ['font', 'letterSpacing', 'padding', 'textAlign', 'tabSize']) veil.style[k] = looks[k];
    veil.append(before);
    const spans = add.split(/(\s+)/).filter(Boolean).map((w) => { if (!w.trim()) { veil.append(w); return null; } const s = document.createElement('span'); s.textContent = w; veil.append(s); return s; }).filter(Boolean);
    veil.append(after);
    const b = box.getBoundingClientRect();
    const r = text.getBoundingClientRect();
    for (const [k, v] of [['left', r.left - b.left - box.clientLeft + text.clientLeft], ['top', r.top - b.top - box.clientTop + text.clientTop], ['width', text.clientWidth], ['height', text.clientHeight]]) veil.style[k] = `${v}px`;
    box.append(veil);
    veil.scrollTop = text.scrollTop;
    text.classList.add('is-arriving');
    box.classList.add('is-landing');
    const spots = spans.map((s) => { const q = s.getBoundingClientRect(); return { x: q.left + q.width / 2 - b.left, y: Math.max(r.top, Math.min(q.top + q.height / 2, r.bottom)) - b.top }; });
    const gap = Math.min(0.05, 0.9 / spots.length) * 1000;
    const shown = spans.map((s, i) => s.animate([{ opacity: 0, transform: 'translateY(3px)' }, { opacity: 1, transform: 'none' }], { duration: 260, delay: i * gap + 330, easing: 'ease-out', fill: 'both' }));
    const mine = { end() { for (const a of shown) a.cancel(); veil.remove(); text.classList.remove('is-arriving'); box.classList.remove('is-landing'); text.removeEventListener('beforeinput', finishWords); text.removeEventListener('scroll', finishWords); if (arriving === mine) arriving = null; } };
    arriving = mine;
    text.addEventListener('beforeinput', finishWords);
    requestAnimationFrame(() => { if (arriving === mine) text.addEventListener('scroll', finishWords); });
    await Promise.all([ring.words(spots), ...shown.map((a) => a.finished.catch(() => {}))]);
    mine.end();
  }
  function finishWords() { arriving?.end(); }

  function cancel() {
    if (phase === 'idle') {
      if (!act) return false;
      const had = sound;
      drop();
      rest(had ? T.cancelled : null, 2500, null);
      return true;
    }
    run++;
    const late = phase === 'writing';
    asked?.abort();
    drop();
    ring.state('idle');
    rest(late ? T.cancelledLate : T.cancelled, late ? 5000 : 2500, null);
    return true;
  }
  const press = (ev) => { if (ev.detail > 1) return; if (phase === 'idle') start(); else if (phase === 'listening') stop(); else cancel(); };
  /** Before the page's own keys: Enter must not send what is in the box while it listens. */
  const keys = (ev) => {
    if (ev.repeat && ev.key === 'Enter' && (ev.target === button || ev.target === again)) { ev.preventDefault(); ev.stopPropagation(); return; } // held: one press
    if (ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return;
    if (ev.target.closest?.('dialog, [role="menu"], [role="listbox"], [role="dialog"], [data-ask-card]')) return; // these have keys of their own
    const here = ev.target === text || ev.target === button || ev.target === again || ev.target === document.body;
    const mine = ev.key === 'Escape' ? (phase !== 'idle' || here) && cancel() : ev.key === 'Enter' && here && ev.target !== again && (phase === 'listening' ? (stop(), true) : phase === 'writing' && ev.target === text); // Enter waits, as Send does
    if (mine) { ev.preventDefault(); ev.stopPropagation(); }
  };
  button.addEventListener('click', press);
  const doIt = (ev) => {
    if (ev.detail > 1) return; // a double click is one press: the button may say something else by now
    if (ev.detail === 0 && performance.now() - changed < BEAT) return;
    act?.();
  };
  again.addEventListener('click', doIt);
  document.addEventListener('keydown', keys, true);
  const away = () => { if (document.hidden) leave(); };
  document.addEventListener('visibilitychange', away);
  text.addEventListener('input', edited);

  /** The catalog was read again: there is dictation, or none. */
  function refresh() {
    const o = offer();
    button.hidden = !o && phase === 'idle';
    if (phase === 'idle') named();
    if (sends) offerTo(sends, retry); // the price may be another one now
  }
  /** The person goes where this box is not seen: no recording runs unseen. */
  function leave() {
    if (phase === 'asking') cancel();
    else if (phase === 'listening') hold(T.paused, null);
  }
  show('idle', null);
  refresh();
  if (carry?.sound) {
    ({ sound } = carry);
    kept = carry.note ?? null;
    agreed = carry.price ?? null;
    const { coming: going } = carry;
    carry.sound = carry.coming = carry.note = null;
    ring = newRing();
    if (going) { ring.state('asking'); ask(going); } else { offerTo(T.writeIt, retry); rest(T.paused, null); }
  }
  if (carry?.late) { went = true; note(...carry.late); }
  if (carry) { carry.late = null; carry.went = false; }
  return {
    cancel,
    leave,
    refresh,
    note,
    sent,
    get phase() { return phase; },
    get cost() { return ring?.cost; },
    destroy() {
      leave();
      run++;
      if (carry && sound) Object.assign(carry, { sound, price: agreed, coming: phase === 'writing' ? coming : null, note: phase === 'writing' ? kept : null });
      else { asked?.abort(); drop(); }
      if (carry) carry.went = went;
      finishWords();
      kept = null;
      rest(null);
      ring?.destroy();
      button.removeEventListener('click', press);
      again.removeEventListener('click', doIt);
      document.removeEventListener('keydown', keys, true);
      document.removeEventListener('visibilitychange', away);
      text.removeEventListener('input', edited);
      own.remove();
      heard.remove();
      time.remove();
      box.classList.remove('mo-dictates');
    },
  };
}
