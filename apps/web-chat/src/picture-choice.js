// Which way a picture is drawn: "Best quality", by a service that is not private, or "Private" (R-PQ1 to R-PQ6). The same words drawn both
// ways stand side by side. No model is named (R-PQ1a). The page says when it is asked; this file only asks.
import { h } from './dom.js';
import { NOT_RECORDED } from './text.js';

/** Drawn from the same words by both ways, the first result each time (2026-12-31). `side`: which file; `words`: what was asked for. */
const EXAMPLES = Object.freeze([
  { file: 'sign', name: 'Text', words: 'A chalkboard in front of a small café, with three lines of text', alt: { best: 'A chalkboard, every word on it right', private: 'A chalkboard, some words on it misspelled' } },
  { file: 'portrait', name: 'Portrait', words: 'A portrait of a woman with copper curls and freckles', alt: { best: 'A portrait with fine skin and hair', private: 'A portrait, simpler in skin and hair' } },
  { file: 'story', name: 'Illustration', words: 'A fox chef cooking ramen in a street kitchen', alt: { best: 'A fox in a street kitchen full of detail', private: 'A fox in a kitchen, with fewer details' } },
]);

export const CHOICE_TEXT = Object.freeze({
  first: 'How should your pictures be drawn?',
  own: 'How should your own picture be used?',
  file: 'How should this picture be drawn?',
  about: 'This picture may use what is in your file.',
  best: { name: 'Best quality', tag: 'Not private', use: 'Use Best quality', first: `The picture service sees this request and keeps a record of it. ${NOT_RECORDED.request}`, own: `The picture service sees your picture and keeps it for up to 30 days. ${NOT_RECORDED.picture}` },
  private: { name: 'Private', tag: 'Less detail', use: 'Use Private', first: 'Drawn on verified machines that keep your request private.', own: 'Changed on verified machines that keep your picture private.' },
  dearer: 'Costs more', each: (p) => `${p} a picture`,
  same: 'The same words, drawn both ways',
  later: 'You can change this later in Settings.',
  mine: 'Best quality then also holds for your other files and photos. You can change this in Settings.',
});

const srcOf = (base, e, way) => `${base}${e.file}-${way}.webp`;
const early = []; // kept, so that the browser has them when the window opens
/** The examples before they are asked for, one pair after the other, for somebody who may see the window: it then opens with its pictures. Once; what fails is asked for again by the window. */
export async function loadExamples(base = 'examples/') {
  if (early.length) return;
  for (const e of EXAMPLES) {
    await Promise.all(['best', 'private'].map((way) => new Promise((done) => {
      const img = h('img', { decoding: 'async', fetchpriority: 'low', onload: done, onerror: done });
      img.src = srcOf(base, e, way);
      early.push(img);
    })));
  }
}

/** why: 'first' (a person's first picture) | 'own' (a picture of the person goes with it) | 'file' (the message or the answer has a file or picture of theirs, R-PQ7a); prices: { best: 'about $0.05', private: '$0.0144' },
 *  as the page writes money (R-PQ4a). mine: "Best quality" would be the default for their files and photos (picture-way.js bestForMine). signal: ends the question with the answer that waits for it. → 'best' | 'private' | null (closed) */
export function askPictureChoice({ why = 'first', prices = {}, mine = false, signal = null, base = 'examples/' } = {}) {
  let at = 0;
  let picked = null;
  let led = false; // by the person: nothing goes on by itself any more
  let over = false; // the mouse is on the pictures or the three buttons
  const coming = EXAMPLES.map(() => 2); // of each example: the pictures that are not here yet
  const asked = new Set(); // the examples whose pictures are on their way or here: the one that is seen first, then the next
  const good = new Set(EXAMPLES.keys()); // an example with a picture that did not come is left out
  const shown = EXAMPLES.map(() => []); // of each example: its two pictures and its sentence
  const card = (way) => {
    const t = CHOICE_TEXT[way];
    const pictures = EXAMPLES.map((e, i) => {
      const img = h('img', { alt: e.alt[way], width: 800, height: 800, decoding: 'async', onload: () => came(i, true, img), onerror: () => came(i, false, img) });
      img.dataset.src = srcOf(base, e, way);
      shown[i].push(img);
      return img;
    });
    return h('section', { class: `pq-card is-${way}`, 'aria-label': t.name },
      h('div', { class: 'pq-frame' }, pictures),
      h('div', { class: 'pq-head' }, h('h3', { text: t.name }), h('span', { class: 'pq-tag', text: t.tag })),
      prices[way] ? h('p', { class: 'pq-price' }, way === 'best' ? h('strong', { text: CHOICE_TEXT.dearer }) : null, CHOICE_TEXT.each(prices[way])) : null,
      h('p', { text: t[why] ?? t.first }),
      h('button', { type: 'button', class: way === 'best' ? 'btn-gold' : 'btn-ghost', text: t.use, onclick: () => { picked = way; d.close(); } }));
  };
  const words = h('div', { class: 'pq-words' }, EXAMPLES.map((e, i) => { const p = h('p', { text: `“${e.words}”` }); shown[i].push(p); return p; }));
  const times = EXAMPLES.map(() => h('span', { class: 'pq-time', 'aria-hidden': 'true' }));
  const tabs = EXAMPLES.map((e, i) => h('button', { type: 'button', class: 'pq-tab', onclick: () => { led = true; show(i); } }, e.name, times[i]));
  const d = h('dialog', { class: 'pq', id: 'picture-choice', 'aria-labelledby': 'pq-title' },
    h('header', {}, h('h2', { id: 'pq-title', tabindex: '-1', autofocus: true, text: CHOICE_TEXT[why] }), h('button', { type: 'button', class: 'pq-close', 'aria-label': 'Close', text: '×', onclick: () => d.close() })),
    why === 'file' ? h('p', { class: 'pq-about', text: CHOICE_TEXT.about }) : null,
    h('div', { class: 'pq-pair' }, card('best'), card('private')),
    h('div', { class: 'pq-turn' }, h('div', { class: 'pq-tabs', role: 'group', 'aria-label': CHOICE_TEXT.same }, tabs), words),
    h('p', { class: 'pq-later', text: mine ? CHOICE_TEXT.mine : CHOICE_TEXT.later }));

  // The examples go on by themselves (2027-01-01) until the person leads. The clock is the line in the pressed button, an animation of the style
  // sheet: its end shows the next example, it stands still while someone looks or the tab is hidden, where less motion is asked for there is none,
  // and it is gone with the window.
  function show(i) {
    at = i;
    load(i);
    shown.forEach((all, n) => { for (const el of all) { el.classList.toggle('is-on', n === i); el.setAttribute('aria-hidden', String(n !== i)); } });
    tabs.forEach((t, n) => t.setAttribute('aria-pressed', String(n === i)));
    look();
  }
  function look() {
    d.classList.toggle('is-going', !led && !coming[at] && after(1) !== at && !coming[after(1)]);
    d.classList.toggle('is-waiting', over || document.hidden || tabs.includes(document.activeElement));
  }
  const after = (by) => { let i = at; do i = (i + by + EXAMPLES.length) % EXAMPLES.length; while (i !== at && !good.has(i)); return i; };
  const step = (by) => show(after(by));
  /** One pair after the other; one that is pressed does not wait for its turn. */
  function load(i) {
    if (asked.has(i)) return;
    asked.add(i);
    for (const img of shown[i]) if (img.dataset.src) { img.src = img.dataset.src; if (img.complete && img.naturalWidth) img.dataset.here = ''; }
  }
  function came(i, whole, img) {
    coming[i]--;
    img.dataset.here = ''; // where none of the examples came, its words stand there
    if (!whole && good.delete(i)) { tabs[i].hidden = true; if (i === at) step(1); }
    const next = EXAMPLES.findIndex((e, n) => !asked.has(n));
    if ((!coming[i] || !good.has(i)) && next >= 0) load(next);
    look();
  }
  d.addEventListener('animationend', (e) => { if (e.target === times[at] && !document.hidden) step(1); });
  d.addEventListener('keydown', (e) => {
    const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!by || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    led = true;
    step(by);
    if (tabs.includes(document.activeElement)) tabs[at].focus();
  });
  for (const el of d.querySelectorAll('.pq-frame, .pq-tabs')) {
    for (const [name, on] of [['pointerenter', true], ['pointerleave', false]]) el.addEventListener(name, (e) => { if (e.pointerType !== 'touch') { over = on; look(); } });
    for (const name of ['focusin', 'focusout']) el.addEventListener(name, look);
  }
  for (const el of d.querySelectorAll('.pq-frame')) el.addEventListener('click', () => { led = true; step(1); }); // a press on what moves; the keyboard has the three buttons
  const back = () => { look(); if (!document.hidden) for (const a of times[at].getAnimations()) a.currentTime = 0; }; // from another tab: its whole time again
  show(0);
  if (signal?.aborted) return Promise.resolve(null);
  document.body.append(d);
  document.addEventListener('visibilitychange', back);
  const end = () => d.close();
  signal?.addEventListener('abort', end, { once: true });
  return new Promise((resolve) => {
    d.addEventListener('close', () => { document.removeEventListener('visibilitychange', back); signal?.removeEventListener('abort', end); d.remove(); resolve(picked); });
    d.showModal();
  });
}
