// The ring that listens, for dictation (dictation-view.js). It grows out of the microphone button, a thread runs out of it with the
// voice, and on stop the thread folds into points that carry the written words into the text box. One source with Desktop.
//
//   const v = voiceRing(box, { button, onFail });      box: a positioned element around the button
//   v.level(x)      0..1, the loudness now, as often as it is known
//   v.state(s)      'asking' | 'listening' | 'writing' | 'idle' (after a stop without words, a refusal, an error, a cancel)
//   v.remaining(k)  1..0 in the last seconds before the limit, null otherwise: the ring itself runs out
//   v.words(list)   [{ x, y }] in the box, one for each word: the points fly there; resolves when the last has arrived
//   v.destroy()
// Draws only while something moves. onFail: it cannot be drawn; the button keeps its own look then.
import { drawRing, ease, RING, lessMotion } from './picture-motion.js';

const { clamp, mix, smooth, inOut, out } = ease;
const { GAP, GOLD, GOLD_2 } = RING;
const TAU = Math.PI * 2;
const SPEED = 84; // px a second the thread runs
const EACH = 1.5; // px between two kept samples
const FOLD = 0.62; // seconds

export function voiceRing(box, { button, left = 62, reduced, onFail = () => {} } = {}) {
  const still = reduced ?? lessMotion();
  const canvas = document.createElement('canvas');
  canvas.className = 'mo-canvas mo-voice';
  canvas.setAttribute('aria-hidden', 'true');
  const ctx = canvas.getContext('2d');
  if (ctx) box.append(canvas);
  else onFail();
  let w = 0; let h = 0; let dpr = 1;
  let bx = 0; let by = 0; // the middle of the button
  let raf = 0; let last = 0; let t = 0;
  let phase = 'idle';
  let since = 0;
  let target = 0; let loud = 0;
  let left5 = null;
  let ring = 0; // 0 the microphone is there, 1 the ring is
  let turn = -Math.PI / 2;
  const kept = []; // newest first: the thread
  let carry = 0;
  let dots = []; // the thread, folded
  let flights = null;
  let landed = null;
  let gone = false;
  const cost = { frames: 0, sum: 0, max: 0 };

  function measure() {
    const b = box.getBoundingClientRect();
    const r = button.getBoundingClientRect();
    const nd = Math.min(2, globalThis.devicePixelRatio || 1);
    const nw = box.clientWidth; const nh = box.clientHeight;
    if (nw !== w || nh !== h || nd !== dpr) { w = nw; h = nh; dpr = nd; canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
    const s = b.width / box.offsetWidth || 1;
    const y = (r.top + r.height / 2 - b.top) / s - box.clientTop;
    if (dots.length && by && y !== by) for (const d of dots) { d.y += y - by; d.y0 += y - by; }
    bx = (r.left + r.width / 2 - b.left) / s - box.clientLeft;
    by = y;
  }
  const start = () => bx - 25;
  const reach = () => Math.max(40, start() - left);
  const heightAt = (x) => { const i = (start() - x) / EACH; const a = i | 0; return a + 1 < kept.length ? mix(kept[a], kept[a + 1], i - a) : 0; };
  /** Loose at the ring, quiet at the far end. */
  const tamed = (x) => smooth(0, 26, start() - x) * smooth(0, 70, x - left);

  function fold() {
    dots = [];
    // Points in groups, as long as words are: this is going to be text.
    const spots = [];
    let x = left + 4;
    let q = 7;
    while (x < start() - 6) {
      q = (q * 16807) % 2147483647;
      const len = 2 + (q % 6);
      for (let i = 0; i < len && x < start() - 6; i++, x += 5.2) spots.push(x);
      x += 8;
    }
    for (let i = 0; i < spots.length; i++) {
      const x0 = left + ((i + 0.5) / spots.length) * reach();
      dots.push({ x0, y0: by + heightAt(x0) * tamed(x0), x1: spots[i], x: x0, y: by, a: 1 });
    }
  }

  function thread(k, alpha, width, pull) {
    const x0 = start();
    const x1 = mix(left, x0, pull);
    ctx.beginPath();
    for (let x = x0; x >= x1; x -= 2) {
      const y = by + heightAt(x) * k * tamed(x) * (1 - pull);
      if (x === x0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    const g = ctx.createLinearGradient(left, 0, x0, 0);
    g.addColorStop(0, `rgba(${GOLD},0)`);
    g.addColorStop(0.35, `rgba(${GOLD},${alpha * 0.7})`);
    g.addColorStop(1, `rgba(${GOLD_2},${alpha})`);
    ctx.strokeStyle = g;
    ctx.lineWidth = width;
    ctx.lineJoin = 'round';
    ctx.stroke();
  }

  /** The ring gives way to the voice: a soft closed curve, open at its point like the mark. */
  function alive(r, alpha) {
    const swell = loud * 1.9;
    const at = (a) => r + swell * (0.42 * Math.sin(3 * a + t * 3.1) + 0.34 * Math.sin(5 * a - t * 4.3) + 0.3 * Math.sin(2 * a + t * 1.9)) + loud * 2.2;
    const full = (TAU - 2 * GAP) * (left5 ?? 1);
    ctx.beginPath();
    for (let i = 0; i <= 56; i++) {
      const a = turn + GAP + full * (i / 56);
      const q = at(a);
      if (i) ctx.lineTo(bx + Math.cos(a) * q, by + Math.sin(a) * q); else ctx.moveTo(bx + Math.cos(a) * q, by + Math.sin(a) * q);
    }
    ctx.strokeStyle = `rgba(${GOLD},${alpha})`;
    ctx.lineWidth = 1.6 + loud * 0.7;
    ctx.lineCap = 'round';
    ctx.stroke();
    const q = at(turn) + loud * 1.5;
    ctx.fillStyle = `rgba(${GOLD_2},${alpha})`;
    ctx.beginPath();
    ctx.arc(bx + Math.cos(turn) * q, by + Math.sin(turn) * q, 2.7 + loud * 0.9, 0, TAU);
    ctx.fill();
  }

  function stopMark(alpha) {
    if (alpha <= 0) return;
    ctx.fillStyle = `rgba(241,242,244,${alpha})`;
    ctx.beginPath();
    ctx.roundRect(bx - 4.5, by - 4.5, 9, 9, 2);
    ctx.fill();
  }

  function paint(dt) {
    t += dt;
    since += dt;
    const on = phase === 'asking' || phase === 'listening' || phase === 'writing' || phase === 'words';
    ring = clamp(ring + (dt / (on ? 0.38 : 0.24)) * (on ? 1 : -1));
    if (phase === 'words' && flights && since > flights.end) ring = Math.max(0, 1 - (since - flights.end) / 0.24);
    const shown = inOut(ring);
    loud += (target - loud) * (1 - Math.exp(-dt * (target > loud ? 22 : 9)));
    if (phase !== 'listening') target = 0;
    ctx.setTransform(canvas.width / w, 0, 0, canvas.height / h, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const r = mix(8, 15, shown);

    if (phase === 'asking') {
      turn += dt * 2.1; // the point goes round and waits for the person
      drawRing(ctx, bx, by, r, turn, { alpha: 0.55 * shown + 0.2, sweep: shown, width: 1.4, dot: 2.6 });
    } else if (phase === 'listening') {
      turn += (Math.round((turn + Math.PI / 2) / TAU) * TAU - Math.PI / 2 - turn) * (1 - Math.exp(-dt * 6)); // the point back on top
      carry += dt * SPEED;
      while (carry >= EACH) {
        carry -= EACH;
        const at = t - carry / SPEED;
        kept.unshift(loud * 19 * (0.6 * Math.sin(at * 24) + 0.36 * Math.sin(at * 38.3 + 1) + 0.18 * Math.sin(at * 9.1)));
        if (kept.length > 900) kept.length = 900;
      }
      const born = 1 - out(clamp(since / 0.6));
      if (!still) { thread(-0.55, 0.26, 1, born); thread(0.55, 0.34, 1, born); }
      thread(still ? 0 : 1, 0.95, 1.5, born);
      if (still) loud = Math.min(loud, 0.45);
      alive(r, shown);
      stopMark(shown);
    } else if (phase === 'writing' || phase === 'words') {
      const k = inOut(clamp(since / FOLD));
      if (phase === 'writing' && k < 1) { ctx.globalAlpha = 1 - k; thread(1 - k, 0.95, 1.5, 0); ctx.globalAlpha = 1; }
      // The point has left the ring and reads along the points.
      const span = reach();
      const cycle = 2.3;
      const u = clamp(since - FOLD * 0.7, 0, 1e9) / cycle;
      const back = u % 2 > 1;
      const reader = left + span * (back ? inOut(u % 1) : 1 - inOut(u % 1));
      for (const d of dots) {
        if (phase === 'writing') { d.x = mix(d.x0, d.x1, k); d.y = mix(d.y0, by, k); }
        const near = Math.exp(-(((d.x - reader) / 26) ** 2));
        const z = 1.7 + (phase === 'writing' ? near * 1.5 * k : 0);
        let a = (0.42 + 0.58 * near) * k;
        let { x } = d; let { y } = d;
        if (phase === 'words') {
          const e = clamp((since - d.wait) / 0.5);
          const q = inOut(e);
          x = mix(d.fx, d.tx, q) + Math.sin(q * Math.PI) * d.bend;
          y = mix(d.fy, d.ty, q);
          a = mix(d.fa, 1, clamp(e * 3)) * (1 - smooth(0.82, 1, e));
        } else d.a = a;
        if (a <= 0.01) continue;
        ctx.fillStyle = `rgba(${near > 0.5 ? GOLD_2 : GOLD},${a})`;
        ctx.beginPath();
        ctx.arc(x, y, z / 1.6, 0, TAU);
        ctx.fill();
      }
      if (phase === 'writing') {
        ctx.fillStyle = `rgba(${GOLD_2},${k})`;
        ctx.beginPath();
        ctx.arc(mix(bx, reader, k), by - Math.sin(k * Math.PI) * 14, 2.7, 0, TAU);
        ctx.fill();
      }
      turn += dt * 1.4;
      drawRing(ctx, bx, by, r, turn, { alpha: 0.75 * shown, point: phase === 'writing' ? 0 : 1, width: 1.5, dot: 2.6 });
      if (phase === 'writing') stopMark(1 - smooth(0, 0.25, since));
      if (phase === 'words' && since > flights.end) { landed?.(); landed = null; if (ring <= 0) { rest(); return; } }
    } else { // back to the microphone; what is left of the thread runs home into the ring
      const pull = out(clamp(since / 0.3));
      if (kept.length && pull < 1) thread(1, 0.9 * (1 - pull), 1.5, pull);
      for (const d of dots) { const a = d.a * (1 - pull); if (a > 0.01) { ctx.fillStyle = `rgba(${GOLD},${a})`; ctx.fillRect(d.x - 1, d.y - 1 + pull * 6, 2, 2); } }
      drawRing(ctx, bx, by, r, turn, { alpha: shown, sweep: shown, point: shown, width: 1.5, dot: 2.6 });
      if (ring <= 0 && pull >= 1) rest();
    }
  }
  function rest() { phase = 'idle'; kept.length = 0; dots = []; flights = null; cancelAnimationFrame(raf); raf = 0; last = 0; ctx.clearRect(0, 0, w, h); canvas.width = 0; w = 0; asleep = true; }
  let asleep = true;
  function frame(now) {
    raf = 0;
    if (gone || asleep) return;
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60;
    last = now;
    const s = performance.now();
    try { measure(); if (w && h) paint(dt); else if (phase === 'idle') { rest(); return; } } catch (e) { fail(e); return; }
    const c = performance.now() - s;
    cost.frames++; cost.sum += c; if (c > cost.max) cost.max = c;
    run();
  }
  function fail(e) {
    console.warn('voice-ring:', e);
    api.destroy();
    onFail();
  }
  function run() { if (!raf && !gone && !asleep && !document.hidden) raf = requestAnimationFrame(frame); }
  const seen = () => { if (document.hidden) { cancelAnimationFrame(raf); raf = 0; last = 0; landed?.(); landed = null; } else run(); };
  document.addEventListener('visibilitychange', seen);

  const api = {
    cost,
    level(x) { target = clamp(x); },
    remaining(k) { left5 = k === null ? null : clamp(k); },
    state(next) {
      if (!ctx || gone) return;
      if (next === phase && next === 'idle') return;
      if (next === 'asking') { kept.length = 0; dots = []; turn = -Math.PI / 2; ring = 0; loud = 0; left5 = null; }
      if (landed) { landed(); landed = null; }
      if (next === 'writing') { measure(); fold(); left5 = null; }
      phase = next;
      since = 0;
      asleep = false;
      run();
    },
    words(list) {
      if (!ctx || gone || still || document.hidden || !list.length || !dots.length || phase !== 'writing') { api.state('idle'); return Promise.resolve(); }
      measure();
      const gap = Math.min(0.05, 0.9 / list.length);
      dots.forEach((d, i) => {
        const m = Math.min(list.length - 1, Math.floor((i / dots.length) * list.length));
        Object.assign(d, { fx: d.x, fy: d.y, fa: d.a, tx: list[m].x + (i % 4) * 4 - 6, ty: list[m].y + ((i % 3) - 1) * 2, wait: m * gap, bend: ((i % 5) - 2) * 5 });
      });
      flights = { end: (list.length - 1) * gap + 0.5 };
      phase = 'words';
      since = 0;
      run();
      return new Promise((r) => { landed = r; });
    },
    destroy() { gone = true; cancelAnimationFrame(raf); document.removeEventListener('visibilitychange', seen); landed?.(); canvas.remove(); canvas.width = 0; },
  };
  return api;
}
