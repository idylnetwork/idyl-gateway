// Browser-only Studio renderer shared by the web console and Electron.
import { dimensions, exportScope, lookFilter, snapshotCut, source } from './render-plan.js';
import { capture, FRAME, mixer } from './render-recorder.js';
export { LIMIT_SECONDS, lookFilter } from './render-plan.js';

function objectURL(scope, blob) {
  const url = URL.createObjectURL(blob);
  scope.own(() => URL.revokeObjectURL(url));
  return url;
}

function surface(scope, width, height) {
  const canvas = document.createElement('canvas');
  scope.own(() => { canvas.width = canvas.height = 0; });
  canvas.width = width;
  canvas.height = height;
  const pen = canvas.getContext('2d', { alpha: false });
  if (!pen) throw new Error('This device cannot draw the export.');
  return pen;
}

function paint(pen, visual, { filter, motion }, progress = 0) {
  const { width: w, height: h } = pen.canvas;
  const sw = visual.videoWidth || visual.naturalWidth;
  const sh = visual.videoHeight || visual.naturalHeight;
  const pan = motion === 'left' || motion === 'right';
  const zoom = pan ? 1 : motion === 'in' ? progress : motion === 'out' ? 1 - progress : 0;
  const scale = Math.max(w / sw, h / sh) * (1 + 0.14 * zoom);
  const width = Math.min(sw, w / scale);
  const height = Math.min(sh, h / scale);
  const offset = pan ? (progress - 0.5) * (motion === 'left' ? 1 : -1) * width * 0.14 : 0;
  const x = Math.max(0, Math.min(sw - width, (sw - width) / 2 + offset));
  if (filter !== 'none' && !('filter' in pen)) throw new Error('This device only supports the natural look.');
  pen.filter = filter;
  pen.fillStyle = '#000';
  pen.fillRect(0, 0, w, h);
  pen.drawImage(visual, x, (sh - height) / 2, width, height, 0, 0, w, h);
}

async function picture(scope, blob) {
  const image = new Image();
  image.src = objectURL(scope, blob);
  scope.own(() => image.removeAttribute('src'));
  await scope.wait(image.decode());
  if (image.naturalWidth * image.naturalHeight > 48_000_000) throw new Error('Choose a picture below 48 megapixels.');
  return image;
}

/** Crop to fill and apply the same colour transform as the clip preview. */
export async function renderImage({ blob, ratio, look, signal }) {
  const scope = exportScope(signal);
  try {
    scope.check();
    source(blob, 'image');
    const filter = lookFilter(look);
    const { width, height } = dimensions(ratio);
    const image = await picture(scope, blob);
    const pen = surface(scope, width * 1.5, height * 1.5);
    paint(pen, image, { filter });
    const file = await scope.wait(new Promise(resolve => pen.canvas.toBlob(resolve, 'image/jpeg', 0.94)));
    scope.check();
    if (!file?.size) throw new Error('The image could not be encoded.');
    return file;
  } finally {
    scope.close();
  }
}

async function timedMedia(scope, clip, mix) {
  const kind = clip.kind ?? 'audio';
  const media = document.createElement(kind);
  media.preload = 'auto';
  media.playsInline = true;
  media.muted = clip.volume === 0;
  media.onerror = () => scope.fail(new Error('A ' + kind + ' file could not be decoded.'));
  const url = objectURL(scope, clip.blob);
  scope.own(() => {
    media.pause();
    media.onerror = null;
    media.removeAttribute('src');
    media.load();
  });
  const event = name => new Promise(resolve => media.addEventListener(name, resolve, { once: true }));
  const ready = event('loadeddata');
  media.src = url;
  await scope.wait(ready);
  if (kind === 'video' && (!media.videoWidth || media.videoWidth * media.videoHeight > 16_777_216)) {
    throw new Error('Choose a video up to 4K.');
  }
  if (clip.start >= media.duration || clip.start + (clip.duration ?? 0) > media.duration + 0.12) {
    throw new Error('The trim exceeds the source length. Shorten the clip.');
  }
  if (clip.start > 0) {
    const seeked = event('seeked');
    media.currentTime = clip.start;
    await scope.wait(seeked);
    if (Math.abs(clip.start - media.currentTime) > 0.12) throw new Error('This source cannot seek to the trim point.');
  }
  if (!media.muted) mix.connect(media, clip.volume);
  return media;
}

/**
 * Real-time capture. A stall, cancellation or incomplete recording is a failure.
 * All inputs are local Blobs. The caller controls the project revision and the final save.
 */
export async function renderCut({ clips, audio, ratio, signal, onProgress }) {
  const scope = exportScope(signal);
  try {
    scope.check();
    const plan = snapshotCut({ clips, audio, ratio });
    const audible = plan.audio?.volume > 0 || plan.clips.some(c => c.kind === 'video' && c.volume > 0);
    const mix = await mixer(scope, audible);
    scope.check();
    const pen = surface(scope, plan.width, plan.height);
    const track = plan.audio?.volume > 0 ? await timedMedia(scope, plan.audio, mix) : null;
    const visuals = await Promise.all(plan.clips.map(clip => clip.kind === 'image'
      ? picture(scope, clip.blob) : timedMedia(scope, clip, mix)));
    scope.check();
    let done = 0;
    let lastReport = 0;
    onProgress?.(0);
    scope.check();
    paint(pen, visuals[0], plan.clips[0]);
    const output = capture(scope, pen.canvas, mix);
    const started = performance.now();
    if (track) await scope.wait(track.play(), 5000);
    for (const [index, clip] of plan.clips.entries()) {
      const visual = visuals[index];
      const movie = clip.kind === 'video';
      if (movie) await scope.wait(visual.play(), 5000);
      let now = performance.now();
      const end = started + (done + clip.duration) * 1000;
      do {
        scope.check();
        const elapsed = (now - started) / 1000;
        if (movie && (visual.ended && end - now > 150 || Math.abs(visual.currentTime - clip.start - elapsed + done) > 0.35)) {
          throw new Error('Playback stalled. Try a shorter clip.');
        }
        paint(pen, visual, clip, Math.min(1, (elapsed - done) / clip.duration));
        output.frame();
        if (elapsed - lastReport >= 0.1) {
          onProgress?.(Math.min(0.99, elapsed / plan.total));
          lastReport = elapsed;
        }
        const delay = Math.min(FRAME, end - performance.now());
        if (delay > 0) await scope.wait(new Promise(resolve => setTimeout(resolve, delay)));
        const next = performance.now();
        if (next - now > 500) throw new Error('Export paused. Keep Studio visible and try again.');
        now = next;
      } while (now < end);
      if (movie) visual.pause();
      done += clip.duration;
    }
    track?.pause();
    const blob = await output.finish();
    scope.check();
    onProgress?.(1);
    scope.check();
    return blob;
  } finally {
    scope.close();
  }
}
