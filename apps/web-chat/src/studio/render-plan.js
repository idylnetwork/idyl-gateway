// ST5. Freeze the export before yielding to decoding, including the identities of immutable Blobs.
export const LIMIT_SECONDS = 120;
export const OUTPUT_BYTES = 160 * 1024 * 1024;
const RATIOS = new Map([
  ['16:9', [1280, 720]], ['9:16', [720, 1280]], ['1:1', [960, 960]],
  ['4:5', [864, 1080]], ['5:4', [1080, 864]], ['3:2', [1152, 768]], ['2:3', [768, 1152]],
  ['4:3', [1024, 768]], ['3:4', [768, 1024]], ['21:9', [1344, 576]],
]);
const LOOKS = new Map([
  ['natural', 'none'],
  ['cinema', 'contrast(1.16) saturate(0.86) brightness(0.96)'],
  ['mono', 'grayscale(1) contrast(1.12)'],
  ['warm', 'sepia(0.3) saturate(1.24) contrast(1.04)'],
  ['cool', 'saturate(0.92) hue-rotate(12deg) contrast(1.09)'],
]);
export function lookFilter(look = 'natural') {
  if (!LOOKS.has(look)) throw new Error('Choose a supported look.');
  return LOOKS.get(look);
}

export function dimensions(ratio = '16:9') {
  if (!RATIOS.has(ratio)) throw new Error('Choose a supported aspect ratio.');
  const [width, height] = RATIOS.get(ratio);
  return { width, height };
}

export function source(blob, kind) {
  if (!(blob instanceof Blob) || !blob.size) throw new Error('A media source is missing.');
  if (blob.size > 256 * 1024 * 1024) throw new Error('Choose a media file under 256 MB.');
  if (kind === 'image' && !/^image\/(png|jpeg|webp|avif|gif)$/i.test(blob.type)) {
    throw new Error('Choose a PNG, JPEG, WebP, AVIF or GIF image.');
  }
  if (kind !== 'image' && blob.type && !blob.type.startsWith(kind + '/')) throw new Error('Check the source media type.');
  return blob;
}

function sound({ start = 0, volume = 1 }) {
  if (!Number.isFinite(start) || start < 0) throw new Error('Check the trim point.');
  if (!Number.isFinite(volume) || volume < 0 || volume > 1) throw new Error('Check the volume.');
  return { start, volume };
}

export function snapshotCut({ clips, audio, ratio }) {
  if (!Array.isArray(clips) || !clips.length) throw new Error('Add a clip to the cut.');
  if (clips.length > 60) throw new Error('Export up to 60 clips at a time.');
  let total = 0;
  const track = audio ? Object.freeze({ blob: source(audio.blob, 'audio'), ...sound(audio) }) : null;
  let bytes = track?.blob.size ?? 0;
  const ordered = Array.from(clips, c => {
    if (!c || !['image', 'video'].includes(c.kind)) throw new Error('Choose a picture or video for each clip.');
    const { kind, duration, motion = 'still', look = 'natural' } = c;
    if (!Number.isFinite(duration) || duration < 0.1) throw new Error('Each clip needs at least 0.1 seconds.');
    if (!['still', 'in', 'out', 'left', 'right'].includes(motion)) throw new Error('Choose a supported motion.');
    total += duration;
    if (total > LIMIT_SECONDS + 1e-6) throw new Error('Shorten the cut to ' + LIMIT_SECONDS + ' seconds.');
    const blob = source(c.blob, kind);
    bytes += blob.size;
    if (bytes > 512 * 1024 * 1024) throw new Error('Reduce the media size to 512 MB.');
    return Object.freeze({ blob, kind, duration, motion, look, filter: lookFilter(look), ...sound(c) });
  });
  return Object.freeze({ ...dimensions(ratio), clips: Object.freeze(ordered), audio: track, total });
}

// Cancellation and decoder failure share one stop path. Even a promise whose event never fires is bounded.
export function exportScope(signal) {
  const cancel = new AbortController();
  const stop = cancel.signal;
  const release = [];
  let closed = false;
  const fail = error => cancel.abort(error);
  const abort = () => fail(new DOMException('Export cancelled.', 'AbortError'));
  const check = () => { if (stop.aborted) throw stop.reason; };
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  function wait(promise, ms = 15000) {
    return new Promise((resolve, reject) => {
      const onStop = () => reject(stop.reason);
      const timeout = setTimeout(() => fail(new Error('Export timed out. Try a smaller file.')), ms);
      const cleanup = () => {
        clearTimeout(timeout);
        stop.removeEventListener('abort', onAbort);
      };
      const onAbort = () => { cleanup(); onStop(); };
      stop.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(promise).then(value => {
        cleanup();
        if (stop.aborted) onStop();
        else resolve(value);
      }, error => { cleanup(); reject(error); });
      if (stop.aborted) onAbort();
    });
  }
  function close() {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort', abort);
    abort();
    for (const dispose of release.reverse()) {
      try { dispose(); } catch { /* Continue closing independent media resources. */ }
    }
    release.length = 0;
  }
  return { own: dispose => release.push(dispose), fail, wait, check, close };
}
