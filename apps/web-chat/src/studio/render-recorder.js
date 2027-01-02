import { OUTPUT_BYTES } from './render-plan.js';

const FPS = 30;
export const FRAME = 1000 / FPS;

// A source connected to a MediaStreamDestination never reaches the speaker output.
export async function mixer(scope, needed) {
  if (!needed) return null;
  if (!globalThis.AudioContext) throw new Error('This browser cannot mix audio.');
  const context = new AudioContext();
  scope.own(() => { context.close().catch(() => {}); });
  const bus = context.createMediaStreamDestination();
  scope.own(() => bus.stream.getTracks().forEach(t => t.stop()));
  await scope.wait(context.resume(), 5000);
  return {
    track: bus.stream.getAudioTracks()[0],
    connect(media, volume) {
      const node = context.createMediaElementSource(media);
      const gain = context.createGain();
      scope.own(() => { node.disconnect(); gain.disconnect(); });
      gain.gain.value = volume;
      node.connect(gain).connect(bus);
    },
  };
}

function recorderFor(stream, audio) {
  const formats = audio
    ? ['video/mp4;codecs=avc1.42E01F,mp4a.40.2', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus']
    : ['video/mp4;codecs=avc1.42E01F', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8'];
  for (const mimeType of formats) {
    if (!MediaRecorder.isTypeSupported(mimeType)) continue;
    try {
      return new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 5_000_000, audioBitsPerSecond: 160_000 });
    } catch { /* A browser can report a codec it cannot combine with this stream. */ }
  }
  throw new Error('This browser cannot encode the cut. Try a recent Chrome or IDYL Desktop.');
}

export function capture(scope, canvas, mix) {
  if (!canvas.captureStream || !globalThis.MediaRecorder) throw new Error('Video export is unavailable in this browser.');
  const stream = canvas.captureStream(FPS);
  scope.own(() => stream.getTracks().forEach(t => t.stop()));
  const video = stream.getVideoTracks()[0];
  if (!video) throw new Error('Could not start video capture.');
  if (mix) stream.addTrack(mix.track);
  const recorder = recorderFor(stream, Boolean(mix));
  const chunks = [];
  let bytes = 0;
  let finalizing = false;
  const flushed = new Promise(resolve => {
    recorder.ondataavailable = event => {
      if (!event.data?.size) return;
      bytes += event.data.size;
      if (bytes > OUTPUT_BYTES) scope.fail(new Error('The export is too large. Try a shorter cut.'));
      else chunks.push(event.data);
    };
    recorder.onerror = () => scope.fail(new Error('Video encoding failed. Close other exports and try again.'));
    recorder.onstop = () => {
      if (!finalizing) scope.fail(new Error('Video capture ended early.'));
      resolve();
    };
  });
  scope.own(() => {
    recorder.onerror = recorder.onstop = recorder.ondataavailable = null;
    if (recorder.state !== 'inactive') recorder.stop();
    chunks.length = 0;
  });
  // Chromium writes duration and cues only when it can finalize the whole WebM header.
  if (recorder.mimeType.startsWith('video/webm')) recorder.start();
  else recorder.start(1000);
  return {
    frame() { video.requestFrame?.(); },
    async finish() {
      scope.check();
      if (recorder.state !== 'recording') throw new Error('Video capture ended early.');
      finalizing = true;
      recorder.stop();
      await scope.wait(flushed, 10000);
      scope.check();
      if (!bytes) throw new Error('No video was recorded.');
      return new Blob(chunks, { type: recorder.mimeType.split(';')[0] });
    },
  };
}
