// What is seen while a picture is made, and how the finished one appears: fine gold threads, bent by the IDYL ring as by a
// lens; the picture is engraved in gold first, then takes its own colours inside the opening ring. Desktop uses this very file
// (prebuild.mjs copies it). Canvas 2D only; nothing is sent, stored or loaded.
//
//   createStage(id, { el, place, row, ... })   a picture that is being made: el holds place (its room, --ratio) and row (below it)
//   stageOf(id)                                the same one again: a message is drawn anew many times while its picture is made
//   stage.done(src, row)                       it is there: the reveal, or, when nobody saw it being made, just the picture
//   stage.gone(sentence)                       it does not come: the field dissolves, the sentence stays
//
// The plain <img> lies under the canvas from the start of the reveal, so whatever fails, taking the canvas away shows the picture.

const TAU = Math.PI * 2;
const GAP = Math.PI / 6; // the opening of the IDYL ring: 60 degrees, the point stands in it
const GOLD = '242,191,114';
const GOLD_2 = '255,216,154';
const GROUND = '#101318';
const REVEAL_MS = 1400;
const FADE_MS = 620;
const READY_MS = 4000; // the browser may take this long to unpack a picture; it is under the canvas already
const LONG_AFTER = 60; // seconds: a picture in best quality may take 45 by itself
const LOST_MS = 1000; // out of the page for so long: over, its memory is given back

const clamp = (x, a = 0, b = 1) => (x < a ? a : x > b ? b : x);
const mix = (a, b, k) => a + (b - a) * k;
const smooth = (a, b, x) => { const k = clamp((x - a) / (b - a)); return k * k * (3 - 2 * k); };
const inOut = (k) => (k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2);
const out = (k) => 1 - (1 - k) ** 3;
export const ease = Object.freeze({ clamp, mix, smooth, inOut, out });
export const RING = Object.freeze({ GAP, GOLD, GOLD_2 });
export const lessMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? true;

function random(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** The IDYL ring: thin, open, its point in the opening. turn: where the point stands. sweep: how much of the ring is drawn. */
export function drawRing(ctx, x, y, r, turn, { alpha = 1, sweep = 1, point = 1, width = 1.5, dot = 3 } = {}) {
  if (alpha <= 0.004 || r <= 0.5) return;
  ctx.lineCap = 'round';
  ctx.lineWidth = width;
  if (sweep > 0.004) {
    ctx.strokeStyle = `rgba(${GOLD},${alpha})`;
    ctx.beginPath();
    ctx.arc(x, y, r, turn + GAP, turn + GAP + (TAU - 2 * GAP) * sweep);
    ctx.stroke();
  }
  if (point > 0.01) {
    ctx.fillStyle = `rgba(${GOLD_2},${Math.min(1, alpha * 1.4) * Math.min(1, point)})`;
    ctx.beginPath();
    ctx.arc(x + Math.cos(turn) * r, y + Math.sin(turn) * r, dot * point, 0, TAU);
    ctx.fill();
  }
}

/**
 * How thick each thread is where: lightness on a small grid, stretched so that a pale or a dark picture still shows its forms, and
 * each spot against its surroundings, so that snow is not one sheet of gold.
 * @param {Uint8ClampedArray} d RGBA
 */
export function tonesOf(d, cols, rows) {
  const l = new Float32Array(cols * rows);
  for (let i = 0; i < l.length; i++) l[i] = (d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11) / 255;
  const s = Float32Array.from(l).sort();
  const lo = s[(s.length * 0.03) | 0];
  const hi = Math.max(lo + 0.08, s[(s.length * 0.97) | 0]);
  for (let i = 0; i < l.length; i++) l[i] = clamp((l[i] - lo) / (hi - lo));
  const wide = Math.max(2, Math.round(cols / 14));
  const tall = Math.max(2, Math.round(rows / 14));
  const n = cols + 1;
  const sum = new Float64Array(n * (rows + 1));
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) sum[(j + 1) * n + i + 1] = l[j * cols + i] + sum[j * n + i + 1] + sum[(j + 1) * n + i] - sum[j * n + i];
  const res = new Float32Array(l.length);
  for (let j = 0; j < rows; j++) {
    const y0 = Math.max(0, j - tall);
    const y1 = Math.min(rows, j + tall + 1);
    for (let i = 0; i < cols; i++) {
      const x0 = Math.max(0, i - wide);
      const x1 = Math.min(cols, i + wide + 1);
      const mean = (sum[y1 * n + x1] - sum[y0 * n + x1] - sum[y1 * n + x0] + sum[y0 * n + x0]) / ((x1 - x0) * (y1 - y0));
      const v = l[j * cols + i];
      res[j * cols + i] = clamp(0.1 + 0.42 * v ** 1.3 + 1.05 * (v - mean));
    }
  }
  return res;
}

/** The field of threads for a room of w x h. light: fewer lines with fewer points, for a slow computer. */
function threads(w, h, rnd, light) {
  const rows = Math.max(8, Math.round(h / (light ? 7.4 : 5.4)));
  const pitch = h / rows;
  const cols = Math.max(8, Math.ceil(w / (light ? 7 : 4) / 4) * 4);
  const dx = w / cols;
  const n = cols + 1;
  const top = new Float32Array(n);
  const low = new Float32Array(n);
  const swell = new Float32Array(n);
  const a = rnd() * 9;
  let tone = null;
  let pic = null;

  function lines(ctx, s, eng, front, far) {
    const { x: cx, y: cy, r: R, t } = s;
    ctx.beginPath();
    for (let j = 0; j < rows; j++) {
      const y0 = (j + 0.5) * pitch;
      const ddy = y0 - cy;
      // forms that look for themselves: slow swellings, never a shape. Slow in x too, so every fourth point is enough.
      const s1 = y0 * 0.0125 + a + t * 0.21;
      const s2 = y0 * 0.021 - t * 0.17 + a;
      const s3 = s1 + 1.7 * Math.sin(s2);
      const s4 = 1.1 * Math.sin(s1 * 0.8) - s2 * 1.3;
      for (let i = 0; i < n; i += 4) {
        swell[i] = Math.sin(i * dx * 0.0135 + s3) * Math.sin(i * dx * 0.008 + s4);
        if (i) { const p = swell[i - 4]; const q = (swell[i] - p) / 4; swell[i - 3] = p + q; swell[i - 2] = p + 2 * q; swell[i - 1] = p + 3 * q; }
      }
      const by = eng <= 0 && Math.abs(ddy) > R * 2.2 ? 2 : 1; // far from the ring a thread bends little
      for (let i = 0; i < n; i += by) {
        const x = i * dx;
        const ddx = x - cx;
        const d = Math.sqrt(ddx * ddx + ddy * ddy);
        const k = d / R;
        const sw = swell[i];
        let th = 0.62 + (sw > 0 ? sw * 1.75 : 0);
        let y = y0 + sw * 2.4;
        if (k < 1) { const g = 1 - k * k; y += ddy * g * 0.42; th += g * 1.5; }
        else if (k < 6) { const q = Math.exp((1 - k) * 0.95); y += Math.sin(k * 5.2 - t * 2.6) * q * 2.7 * Math.min(1, (k - 1) * 4); th += q * 0.4; }
        th *= clamp((s.intro * far * 1.35 - d) / (far * 0.35)) * (1 - s.fade);
        if (s.fade > 0) y += s.fade * s.fade * 9 * Math.sin(x * 0.018 + j * 0.09);
        if (eng > 0) {
          const e = smooth(0, 1, (eng * far * 1.5 - d) / (far * 0.5));
          if (e > 0) {
            th = mix(th, pitch * (0.09 + 0.66 * (tone ? tone[j * n + i] : 0.5)), e);
            y = mix(y, y0, e);
            const c = clamp((front - d) / (far * 0.16));
            if (c > 0) th = mix(th, pitch * 1.3, c * c * (3 - 2 * c));
          }
        }
        top[i] = y - th / 2;
        low[i] = y + th / 2;
      }
      ctx.moveTo(0, top[0]);
      for (let i = by; i < n; i += by) ctx.lineTo(i * dx, top[i]);
      for (let i = n - 1; i >= 0; i -= by) ctx.lineTo(i * dx, low[i]);
    }
  }

  return {
    ready(cover) {
      pic = cover;
      try {
        const c = document.createElement('canvas');
        c.width = n;
        c.height = rows;
        const x = c.getContext('2d', { willReadFrequently: true });
        x.imageSmoothingQuality = 'high';
        x.drawImage(cover, 0, 0, n, rows);
        tone = tonesOf(x.getImageData(0, 0, n, rows).data, n, rows);
        c.width = 0;
      } catch { tone = null; } // evenly thick threads, then
    },
    /** p: how far the reveal is, 0 while waiting. Returns the ring's radius. */
    draw(ctx, s, p) {
      const far = Math.hypot(Math.max(s.x, w - s.x), Math.max(s.y, h - s.y));
      const eng = p > 0 ? smooth(0, 0.62, p) : 0;
      const opened = p > 0 ? inOut(clamp((p - 0.24) / 0.68)) : 0;
      const front = opened > 0 ? mix(s.r, far * 1.28, opened) : 0;
      ctx.clearRect(0, 0, w, h);
      lines(ctx, s, eng, front, far);
      const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, far);
      const at = Math.max(s.r, front) / far; // inside, the threads are solid: they are about to be the picture itself
      g.addColorStop(0, `rgba(${GOLD_2},1)`);
      g.addColorStop(clamp(at), `rgba(${GOLD},1)`);
      g.addColorStop(clamp(at * 1.12), `rgba(${GOLD},${mix(0.52, 0.86, eng)})`);
      g.addColorStop(clamp(at * 2.8), `rgba(${GOLD},${mix(0.29, 0.82, eng)})`);
      g.addColorStop(1, `rgba(${GOLD},${mix(0.26, 0.8, eng) * 0.72})`);
      ctx.fillStyle = g;
      ctx.fill();
      if (pic && p > 0) { // the threads are a mask: inside the ring they hold the real picture
        ctx.globalCompositeOperation = 'source-atop';
        const seen = smooth(0.04, 0.26, p);
        const r = Math.max(s.r, front);
        for (const [k, al] of [[1, 0.34], [0.96, 0.4], [0.92, 0.5], [0.87, 1]]) {
          ctx.save();
          ctx.beginPath();
          ctx.arc(s.x, s.y, r * k, 0, TAU);
          ctx.clip();
          ctx.globalAlpha = al * seen;
          ctx.drawImage(pic, 0, 0, w, h);
          ctx.restore();
        }
      }
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = GROUND;
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = 'source-over';
      return Math.max(s.r, front);
    },
  };
}

/** Where the ring is after k seconds of its way. It wanders over the field; in a long wait it keeps to the middle, where there is room for a second orbit. */
function wayOf(w, h, rnd) {
  const a = 0.75 + 0.25 * rnd();
  const m = Math.min(w, h);
  return (k, long) => {
    const go = clamp(k / 2.5) * (1 - 0.42 * long);
    return { x: w * (0.5 + 0.255 * Math.sin(k * 0.52) * a * go), y: h * (0.5 + 0.215 * Math.sin(k * 0.79) * go), r: m * (0.17 + 0.03 * long + 0.006 * Math.sin(k * 1.3)) };
  };
}

/** The picture at the exact size of its room, cut like object-fit: cover; off the main thread where the browser can. */
async function coverOf(img, W, H) {
  const z = Math.max(W / img.naturalWidth, H / img.naturalHeight);
  const [sw, sh] = [Math.min(img.naturalWidth, W / z), Math.min(img.naturalHeight, H / z)];
  const [sx, sy] = [(img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2];
  try { return await createImageBitmap(img, sx, sy, sw, sh, { resizeWidth: W, resizeHeight: H, resizeQuality: 'high' }); } catch { /* an older browser */ }
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const x = c.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.drawImage(img, sx, sy, sw, sh, 0, 0, W, H);
  return c;
}
const letGo = (cover) => { if (cover?.close) cover.close(); else if (cover) cover.width = 0; };

// How much this computer can do, learned from the first frames and kept while the page is open:
// 0 all of it, 1 fewer threads, 2 one still image and a fade.
const COUNT = 14; // frames looked at together
let level = 0;
/** The level after COUNT frames. script, apart: ms a frame, spent here and from one to the next. */
export function nextLevel(now, script, apart) { return now < 2 && (script > 6.5 || apart > 45) ? now + 1 : now; }
/** Tests only. */
export const setLevel = (n) => { level = n; };

/**
 * The field in a room that already has its size.
 * already: seconds it has been made for (a room that is drawn again). delay: ms until the point of the ring is here.
 */
export function makingPicture(place, { seed = (Math.random() * 1e9) | 0, delay = 0, already = 0 } = {}) {
  let still = lessMotion();
  const canvas = document.createElement('canvas');
  canvas.className = 'mo-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  let ctx = null;
  let field = null;
  let way = null;
  let cover = null;
  let built = -1; // the level the field was made for
  let w = 0;
  let h = 0;
  let raf = 0;
  let last = 0;
  let painted = 0; // when the last frame was drawn
  let t = already > 0 ? already : -delay / 1000; // below 0 the point is still on its way
  let k = Math.max(0, t);
  let turn = -Math.PI / 2;
  let phase = 'wait';
  let since = 0;
  let from = null;
  let inView = true;
  let guard = 0;
  let ended = false;
  let settle;
  const done = new Promise((r) => { settle = r; });
  const cost = { frames: 0, sum: 0, max: 0 };
  let seen = { n: 0, script: 0, apart: 0 };

  function build() {
    const nw = place.clientWidth;
    const nh = place.clientHeight;
    if (!nw || !nh || phase !== 'wait' || (nw === w && nh === h && built === level)) return;
    w = nw;
    h = nh;
    built = level;
    const dpr = Math.min(level ? 1.25 : 2, globalThis.devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const rnd = random(seed);
    way = wayOf(w, h, rnd);
    field = threads(w, h, rnd, level > 0);
  }

  function paint(dt) {
    t += dt;
    const long = smooth(LONG_AFTER, LONG_AFTER + 4, t);
    const intro = still ? 1 : out(clamp((t - 0.05) / 1.5));
    const begun = still ? 1 : out(clamp((t - 0.05) / 0.85));
    let p = 0;
    let fade = 0;
    if (phase === 'reveal') p = clamp((since += dt * 1000) / REVEAL_MS);
    else if (phase === 'fade') fade = out(clamp((since += dt * 1000) / FADE_MS));
    if (phase === 'wait' && t > 0) { k += dt * mix(1, 0.62, long); turn += dt * mix(1.15, 0.7, long); } else if (phase !== 'wait') turn += dt * 1.6;
    const at = way(k, long);
    if (phase === 'reveal') { // home, to the middle
      from ??= at;
      const g = inOut(clamp(p / 0.5));
      at.x = mix(from.x, w / 2, g);
      at.y = mix(from.y, h / 2, g);
      at.r = from.r;
    }
    ctx.setTransform(canvas.width / w, 0, 0, canvas.height / h, 0, 0);
    const r = field.draw(ctx, { ...at, t, intro, fade }, p);
    const left = phase === 'reveal' ? 1 - smooth(0.62, 0.95, p) : 1 - fade;
    drawRing(ctx, at.x, at.y, r, turn, { alpha: left * (still ? 1 : clamp(t * 6)), sweep: begun, point: phase === 'fade' ? 1 - smooth(0, 0.5, fade) : mix(1.6, 1, begun) });
    if (long > 0 && left > 0) drawRing(ctx, at.x, at.y, Math.max(at.r * 1.34, r * 1.12), 2 - turn * 0.6, { alpha: 0.42 * long * left, width: 1, dot: 2 });
    if (phase === 'reveal') canvas.style.opacity = String(1 - smooth(0.93, 1, p));
    else if (phase === 'fade') canvas.style.opacity = String(1 - smooth(0.45, 1, fade));
    if ((phase === 'reveal' && p >= 1) || (phase === 'fade' && since >= FADE_MS)) finish();
  }

  function frame(now) {
    raf = 0;
    if (ended) return;
    const apart = last ? now - last : 0;
    if (apart && apart < 11 && !still) return run(); // a fast screen: 60 to 90 a second are enough
    last = now;
    const began = performance.now();
    try {
      build();
      if (field) paint(apart ? Math.min(0.1, apart / 1000) : 1 / 60);
    } catch (e) { return finish(e); }
    painted = performance.now();
    const c = painted - began;
    cost.frames++;
    cost.sum += c;
    cost.max = Math.max(cost.max, c);
    if (phase === 'wait' && field && apart && cost.frames > 3) {
      seen.n++;
      seen.script += c;
      seen.apart += apart;
      if (seen.n === COUNT) {
        level = Math.max(level, nextLevel(level, seen.script / COUNT, seen.apart / COUNT));
        seen = { n: 0, script: 0, apart: 0 };
      }
    }
    if (level === 2 && phase === 'wait' && !still) { still = true; last = 0; } // one more, whole, and it rests
    else if (still) return undefined;
    return run();
  }
  function run() { if (!raf && !ended && inView && !document.hidden) raf = requestAnimationFrame(frame); }
  function pause() { cancelAnimationFrame(raf); raf = 0; last = 0; }
  /** Nobody is looking: what would be revealed is simply there. */
  function looked() {
    if (inView && !document.hidden) run();
    else { pause(); if (phase !== 'wait') finish(); }
  }
  function finish(problem = null) {
    if (ended) return;
    ended = true;
    if (problem) console.warn('picture-motion:', problem);
    pause();
    clearTimeout(guard);
    document.removeEventListener('visibilitychange', looked);
    sight?.disconnect();
    sized?.disconnect();
    canvas.remove();
    canvas.width = 0;
    letGo(cover);
    cover = field = way = ctx = null;
    settle();
  }

  let sight = null;
  let sized = null;
  try {
    still ||= level === 2;
    ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no canvas');
    place.classList.add('mo-place');
    place.append(canvas);
    sight = new IntersectionObserver((all) => { inView = all.at(-1).isIntersecting; looked(); });
    sight.observe(place);
    sized = new ResizeObserver(() => { if (still) run(); });
    sized.observe(place);
    document.addEventListener('visibilitychange', looked);
    run();
  } catch (e) { finish(e); }

  return {
    done,
    cost,
    get ended() { return ended; },
    /** Somebody could see it a moment ago. (A list that is drawn anew takes the element out and puts it back at once.) */
    get watched() { return !document.hidden && inView && (still ? place.isConnected : performance.now() - painted < 150); },
    /** Where in the room the point of the ring appears first. */
    get start() { const m = Math.min(place.clientWidth, place.clientHeight); return { x: place.clientWidth / 2, y: place.clientHeight / 2 - m * 0.17 }; },
    /** The picture takes its place: img is put under the canvas, and the canvas goes. */
    async reveal(img) {
      place.prepend(img);
      if (ended || phase !== 'wait') return done;
      phase = 'ready'; // the field goes on while the picture is unpacked; a second call changes nothing
      guard = setTimeout(finish, READY_MS);
      try {
        await img.decode();
        if (!ended && !still && w) cover = await coverOf(img, canvas.width, canvas.height);
      } catch (e) { finish(e); return done; }
      if (ended) { letGo(cover); return done; }
      if (!cover || document.hidden || !inView) {
        if (still && !document.hidden) img.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 260, easing: 'ease-out' });
        finish();
        return done;
      }
      try { field.ready(cover); } catch (e) { finish(e); return done; }
      phase = 'reveal';
      clearTimeout(guard);
      guard = setTimeout(finish, REVEAL_MS + 1500);
      run();
      return done;
    },
    fail() {
      if (ended || phase !== 'wait') return done;
      if (still || document.hidden || !inView) { finish(); return done; }
      phase = 'fade';
      guard = setTimeout(finish, FADE_MS + 900);
      return done;
    },
    destroy: () => finish(),
  };
}

// ---- a picture in a conversation --------------------------------------------------------------------------------------------------

const live = new Map(); // picture id -> its stage, from the request until its motion is over

/** The stage of a picture that is on the screen now. */
export const stageOf = (id) => live.get(id) ?? null;

const span = (cls, text, more = {}) => { const e = document.createElement('span'); if (cls) e.className = cls; e.textContent = text; for (const [k, v] of Object.entries(more)) e.setAttribute(k, v); return e; };
const seconds = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };
const rise = (e, ms, delay, y = 0) => { if (!lessMotion()) e.animate?.([{ opacity: 0, transform: `translateY(${y}px)` }, { opacity: 1, transform: 'none' }], { duration: ms, delay, easing: 'cubic-bezier(.2,.7,.1,1)', fill: 'backwards' }); };

/** The point leaves the Send button and becomes the point of the ring: two easings, one for each direction, so its way is a curve. */
function fly(a, place, to) {
  if (!place.isConnected) return;
  const b = place.getBoundingClientRect();
  const el = document.createElement('div');
  el.className = 'mo-spark';
  el.setAttribute('aria-hidden', 'true');
  const dot = document.createElement('i');
  el.append(dot);
  document.body.append(el);
  const way = { duration: 620, fill: 'both' };
  el.animate([{ transform: `translateX(${a.left + a.width / 2}px)` }, { transform: `translateX(${b.left + 1 + to.x}px)` }], { ...way, easing: 'cubic-bezier(.45,0,.2,1)' });
  const up = dot.animate([{ transform: `translateY(${a.top + a.height / 2}px) scale(.6)` }, { transform: `translateY(${b.top + 1 + to.y}px) scale(1)` }], { ...way, easing: 'cubic-bezier(.1,.6,.3,1)' });
  const over = () => el.remove();
  up.finished.then(over, over);
}

/**
 * A picture that is being made.
 * @param {string} id
 * @param {{ el: HTMLElement, place: HTMLElement, row: HTMLElement, startedAt?: number, words: { doing: string, late: string, stopping?: string },
 *   price: string, from?: HTMLElement|null }} o from: the Send button, when the person has just asked for this very picture
 */
export function createStage(id, { el, place, row, startedAt = Date.now(), words, price, from = null }) {
  const time = span('tnum', seconds(Date.now() - startedAt), { 'aria-hidden': 'true' });
  const late = span('mo-late', '');
  const state = span('mo-state', '');
  state.append(span('mo-doing', words.doing, { role: 'status' }), time, span('tnum', price), late);
  row.classList.add('mo-row');
  row.replaceChildren(state);
  el.classList.add('is-making');
  const age = Date.now() - startedAt;
  const button = from?.getBoundingClientRect(); // now: a moment later it may be another button
  const asked = button?.width > 0 && age < 1500 && !lessMotion() && level < 2;
  const motion = makingPicture(place, { delay: asked ? 520 : 0, already: age > 1500 ? age / 1000 : 0 });
  if (age < 1500 && !lessMotion()) place.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 420, easing: 'ease-out' });
  if (asked) requestAnimationFrame(() => { if (!motion.ended) fly(button, place, motion.start); });

  let lost = 0;
  let over = null; // 'done' | 'gone'
  let overAt = 0;
  let leaving = null; // the room's own fade
  let stopped = false;
  const clock = setInterval(() => {
    if (!place.isConnected) { // another conversation is open, or the list has let go of this row
      if ((lost += 250) >= LOST_MS) end();
      return;
    }
    lost = 0;
    if (stopped) return;
    const ms = Date.now() - startedAt;
    time.textContent = seconds(ms);
    if (ms >= LONG_AFTER * 1000 && !late.textContent) { late.textContent = words.late; rise(late, 500, 0); }
  }, 250);
  function end() {
    clearInterval(clock);
    motion.destroy();
    if (live.get(stage.id) === stage) live.delete(stage.id);
  }

  const stage = {
    id,
    el,
    motion,
    startedAt,
    /** The picture has got its real id. */
    rename(to) { live.delete(stage.id); stage.id = el.dataset.picture = to; live.set(to, stage); },
    /** Somebody sees it: what comes is revealed. Else the caller drops it and shows the plain picture or sentence. */
    get watched() { return motion.watched; },
    drop: end,
    /** Stop was pressed; until the answer is over, which can take seconds, only the words change. */
    stopping() {
      if (over || stopped) return;
      stopped = true;
      state.firstChild.textContent = words.stopping;
      time.textContent = late.textContent = '';
    },
    /**
     * @param {Promise<string|null>|string} src the picture's data URL
     * @param {{ img: HTMLImageElement, row: Node[], missing: () => void }} o row: what stands below a finished picture. Called again
     *   with a newer row while the reveal still runs (its price, its label): only the row changes then.
     */
    done(src, { img, row: below, missing }) {
      const first = over !== 'done';
      if (over === 'gone') { // it came after all: a real picture always wins, and is simply there
        leaving?.cancel();
        motion.destroy();
      }
      if (first) overAt = performance.now();
      row.replaceChildren(...below);
      below.forEach((e, i) => rise(e, 320, 420 + i * 60 - (performance.now() - overAt), 3));
      if (!first) return el;
      over = 'done';
      clearInterval(clock);
      el.classList.remove('is-making');
      Promise.resolve(src).then((url) => {
        if (!url) { end(); return missing(); }
        img.src = url;
        motion.reveal(img);
        return motion.done; // also when the browser never answers for the picture
      }).catch(() => {}).finally(end);
      return el;
    },
    /** @param {HTMLElement} sentence why there is none: said at once below the dissolving field, and alone in its place after it */
    gone(sentence) {
      if (over === 'done') return el; // the picture is there
      row.replaceChildren(sentence);
      if (over) return el;
      over = 'gone';
      clearInterval(clock);
      rise(sentence, 300, 0);
      if (!lessMotion()) leaving = place.animate?.([{ opacity: 1 }, { opacity: 0 }], { duration: 380, delay: 260, fill: 'forwards', easing: 'ease-in' });
      motion.fail().then(() => { if (over !== 'gone') return; end(); close(el, row.firstElementChild ?? sentence); });
      return el;
    },
  };
  live.set(id, stage);
  return stage;
}

/** The room of a picture that did not come closes; what is around it glides to its new place. */
function close(el, sentence) {
  if (!el.isConnected) return;
  const rows = [];
  for (let e = el; e.parentElement && rows.length < 60; e = e.parentElement) {
    for (const x of e.parentElement.children) if (x !== e) rows.push(x);
    if (e.parentElement.scrollHeight > e.parentElement.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(e.parentElement).overflowY)) break;
  }
  const was = new Map([...rows, sentence].map((x) => [x, x.getBoundingClientRect().top]));
  el.replaceWith(sentence);
  if (lessMotion()) return;
  requestAnimationFrame(() => { // the list has found its new end by then
    for (const [x, y] of was) {
      const by = y - x.getBoundingClientRect().top;
      if (Math.abs(by) > 1 && Math.abs(by) < 900) x.animate?.([{ transform: `translateY(${by}px)` }, { transform: 'none' }], { duration: 420, easing: 'cubic-bezier(.2,.7,.1,1)' });
    }
  });
}
