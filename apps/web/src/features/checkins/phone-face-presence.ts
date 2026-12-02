import { FACE_PHONE_PRESENCE_SPEC as SPEC } from '@gym/contracts';
import type { CaptureVideoSourceLike } from './phone-enrollment-capture';

type Presence = 'PRESENT' | 'ABSENT' | 'PENDING' | 'UNAVAILABLE';
interface PresenceRuntime {
  detect(video: CaptureVideoSourceLike): Promise<boolean>;
  dispose(): void;
}

/** Owns only a small detector; never loads descriptors or a member gallery. */
async function loadRuntime(): Promise<PresenceRuntime> {
  const faceapi = await import('@vladmandic/face-api');
  const tf = faceapi.tf as unknown as {
    ready(): Promise<void>;
  };
  await tf.ready();
  const net = new faceapi.TinyFaceDetector();
  try {
    await net.loadFromUri('/models/face-api');
  } catch (error) {
    if (net.isLoaded) net.dispose();
    throw error;
  }
  const canvas = document.createElement('canvas');
  const options = new faceapi.TinyFaceDetectorOptions({
    inputSize: SPEC.inputSize,
    scoreThreshold: SPEC.scoreThreshold,
  });
  return {
    async detect(video) {
      const scale =
        SPEC.inputSize / Math.max(video.videoWidth, video.videoHeight);
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Camera canvas unavailable');
      context.drawImage(
        video as HTMLVideoElement,
        0,
        0,
        canvas.width,
        canvas.height,
      );
      return (await net.locateFaces(canvas, options)).length > 0;
    },
    dispose() {
      net.dispose();
      canvas.width = canvas.height = 0;
    },
  };
}

/** Timeouts stop awaiting, not GPU execution: never queue a second local inference. */
export function createPhoneFacePresenceDetector(
  load: () => Promise<PresenceRuntime> = loadRuntime,
) {
  let disposed = false;
  let unavailable = false;
  let consecutive = 0;
  let runtime: PresenceRuntime | null = null;
  let loading: Promise<PresenceRuntime> | null = null;
  let busy = false;
  let deferredDispose = false;

  const release = () => {
    runtime?.dispose();
    runtime = null;
  };
  function bounded<T>(
    operation: Promise<T>,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      };
      const abort = () => {
        finish();
        reject(new Error('Presence probe aborted'));
      };
      const timer = setTimeout(() => {
        finish();
        reject(new Error('Presence probe timed out'));
      }, timeoutMs);
      signal.addEventListener('abort', abort, { once: true });
      operation.then(
        (value) => {
          finish();
          resolve(value);
        },
        (error) => {
          finish();
          reject(error);
        },
      );
      if (signal.aborted) abort();
    });
  }

  return {
    async probe(
      video: CaptureVideoSourceLike,
      signal: AbortSignal,
    ): Promise<Presence> {
      if (disposed || unavailable) return 'UNAVAILABLE';
      if (busy) return 'PENDING';
      busy = true;
      // Keep busy until actual inference settles, even after a timeout or cancellation.
      const operation = (async () => {
        if (!runtime) {
          loading ??= load();
          const loaded = await loading;
          runtime = loaded;
          if (disposed || unavailable || signal.aborted) {
            deferredDispose = true;
            return false;
          }
        }
        return runtime.detect(video);
      })();
      void operation
        .finally(() => {
          busy = false;
          if (disposed || deferredDispose || unavailable) release();
        })
        .catch(() => undefined);
      try {
        const detected = await bounded(
          operation,
          runtime ? SPEC.inferenceTimeoutMs : SPEC.modelTimeoutMs,
          signal,
        );
        if (disposed || signal.aborted) return 'UNAVAILABLE';
        consecutive = detected ? consecutive + 1 : 0;
        return !detected
          ? 'ABSENT'
          : consecutive >= SPEC.consecutiveDetections
            ? 'PRESENT'
            : 'PENDING';
      } catch {
        unavailable = true;
        deferredDispose = true;
        if (!busy) release();
        return 'UNAVAILABLE';
      }
    },
    dispose() {
      disposed = true;
      deferredDispose = true;
      if (!busy) release();
    },
  };
}
