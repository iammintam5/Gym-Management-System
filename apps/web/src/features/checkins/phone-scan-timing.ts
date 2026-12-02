import {
  FaceRecognitionOutcomeCode,
  CAMERA_SCAN_SERVER_STAGES,
  type CameraScanServerTiming,
  type CameraPhoneScanResponse,
  type PhoneScanTimingSample,
} from '@gym/contracts';

/** Exact numeric projection of response JSON; unknown fields are never exported. */
export function sanitizeCameraScanServerTiming(
  value: unknown,
): CameraScanServerTiming | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const input = value as Record<string, unknown>;
  const duration = (n: unknown): n is number =>
    typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 300_000;
  if (
    input.scope !== 'CONTROLLER_BODY_EXCLUDES_AUTH_GUARDS' ||
    input.stagesInclusive !== true ||
    !duration(input.totalMs) ||
    !input.stages ||
    typeof input.stages !== 'object' ||
    Array.isArray(input.stages)
  )
    return undefined;
  const source = input.stages as Record<string, unknown>;
  const stages = {} as CameraScanServerTiming['stages'];
  for (const key of CAMERA_SCAN_SERVER_STAGES) {
    const raw = source[key];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const metric = raw as Record<string, unknown>;
    if (
      !duration(metric.totalMs) ||
      typeof metric.count !== 'number' ||
      !Number.isInteger(metric.count) ||
      metric.count < 0 ||
      metric.count > 1024
    )
      return undefined;
    stages[key] = { totalMs: metric.totalMs, count: metric.count };
  }
  return {
    scope: 'CONTROLLER_BODY_EXCLUDES_AUTH_GUARDS',
    stagesInclusive: true,
    totalMs: input.totalMs,
    stages,
  };
}

type Presence = 'PRESENT' | 'ABSENT' | 'PENDING' | 'UNAVAILABLE';
type Stage = 'probeMs' | 'captureMs' | 'challengeMs' | 'requestMs';
interface ActiveTiming {
  started: number;
  origin: PhoneScanTimingSample['origin'];
  probeMs: number;
  captureMs: number;
  challengeMs: number;
  requestMs: number;
  attempts: number;
  captured: boolean;
}

/** Device-local numbers only. This never stores a JPEG, grant or member identity in a sample. */
export function createPhoneScanTimingSession(options: {
  now?: () => number;
  onSample: (sample: PhoneScanTimingSample, handledAt: number) => void;
}) {
  const now = options.now ?? (() => performance.now());
  let active: ActiveTiming | null = null;
  let completed: FaceRecognitionOutcomeCode | null = null;
  let completedServerTiming: CameraScanServerTiming | undefined;
  let disposed = false;
  function begin(started: number, origin: ActiveTiming['origin']) {
    active = {
      started,
      origin,
      probeMs: 0,
      captureMs: 0,
      challengeMs: 0,
      requestMs: 0,
      attempts: 0,
      captured: false,
    };
    completed = null;
    completedServerTiming = undefined;
  }
  async function measure<T>(
    stage: Stage,
    operation: () => Promise<T>,
  ): Promise<T> {
    const owned = active;
    const start = now();
    try {
      return await operation();
    } finally {
      if (owned && !disposed) owned[stage] += Math.max(0, now() - start);
    }
  }
  return {
    async probe(operation: () => Promise<Presence>): Promise<Presence> {
      const start = now();
      const presence = await operation();
      if (disposed) return presence;
      if (presence === 'ABSENT' || presence === 'UNAVAILABLE') {
        active = null;
        completed = null;
      } else {
        if (!active || now() - active.started > 120_000)
          begin(start, 'FIRST_POSITIVE_PROBE');
        active!.probeMs += Math.max(0, now() - start);
      }
      return presence;
    },
    async capture<T>(operation: () => Promise<T>): Promise<T> {
      // A pending network retry never captures again. A new capture starts another candidate
      // if the previous candidate was stationary or its earlier operation failed definitively.
      if (!active || active.captured) begin(now(), 'CAPTURE_FALLBACK');
      active!.captured = true;
      try {
        return await measure('captureMs', operation);
      } catch (error) {
        active = null;
        completed = null;
        throw error;
      }
    },
    challenge<T>(operation: () => Promise<T>): Promise<T> {
      return measure('challengeMs', operation);
    },
    async request(
      operation: () => Promise<CameraPhoneScanResponse>,
    ): Promise<CameraPhoneScanResponse> {
      if (active) active.attempts++;
      const response = await measure('requestMs', operation);
      if (!disposed) {
        completed = response.outcome;
        try {
          completedServerTiming = sanitizeCameraScanServerTiming(
            response.serverTiming,
          );
        } catch {
          completedServerTiming = undefined;
        }
      }
      return response;
    },
    resultHandled(outcome: FaceRecognitionOutcomeCode | null) {
      if (disposed || !active || completed === null || completed !== outcome)
        return;
      const snapshot = active;
      const verifiedOutcome = completed;
      active = null;
      completed = null;
      const handledAt = now();
      const totalMs = Math.max(0, handledAt - snapshot.started);
      const sample: PhoneScanTimingSample = {
        origin: snapshot.origin,
        outcome: verifiedOutcome,
        totalMs,
        probeMs: snapshot.probeMs,
        captureMs: snapshot.captureMs,
        challengeMs: snapshot.challengeMs,
        requestMs: snapshot.requestMs,
        otherMs: Math.max(
          0,
          totalMs -
            snapshot.probeMs -
            snapshot.captureMs -
            snapshot.challengeMs -
            snapshot.requestMs,
        ),
        attempts: snapshot.attempts,
        uiDelayMs: null,
        ...(completedServerTiming
          ? { serverTiming: completedServerTiming }
          : {}),
      };
      completedServerTiming = undefined;
      // Diagnostics must never turn a committed scan into a client error or retry.
      try {
        options.onSample(sample, handledAt);
      } catch {
        /* local diagnostics only */
      }
    },
    dispose() {
      disposed = true;
      completedServerTiming = undefined;
      active = null;
      completed = null;
    },
  };
}

export const MAX_PHONE_TIMING_SAMPLES = 20;
export function appendPhoneScanTiming(
  samples: readonly PhoneScanTimingSample[],
  sample: PhoneScanTimingSample,
): PhoneScanTimingSample[] {
  // Explicit projection prevents accidentally copying identity/transport fields into diagnostics.
  const clean: PhoneScanTimingSample = {
    origin: sample.origin,
    outcome: sample.outcome,
    totalMs: sample.totalMs,
    probeMs: sample.probeMs,
    captureMs: sample.captureMs,
    challengeMs: sample.challengeMs,
    requestMs: sample.requestMs,
    otherMs: sample.otherMs,
    attempts: sample.attempts,
    uiDelayMs: sample.uiDelayMs,
    ...(sanitizeCameraScanServerTiming(sample.serverTiming)
      ? { serverTiming: sanitizeCameraScanServerTiming(sample.serverTiming) }
      : {}),
  };
  const durations = [
    clean.totalMs,
    clean.probeMs,
    clean.captureMs,
    clean.challengeMs,
    clean.requestMs,
    clean.otherMs,
    ...(clean.uiDelayMs === null ? [] : [clean.uiDelayMs]),
  ];
  if (
    !['FIRST_POSITIVE_PROBE', 'CAPTURE_FALLBACK'].includes(clean.origin) ||
    durations.some(
      (value) => !Number.isFinite(value) || value < 0 || value > 300_000,
    ) ||
    !Number.isInteger(clean.attempts) ||
    clean.attempts < 1 ||
    clean.attempts > 20 ||
    !Object.values(FaceRecognitionOutcomeCode).includes(clean.outcome)
  )
    return [...samples].slice(-MAX_PHONE_TIMING_SAMPLES);
  return [...samples, clean].slice(-MAX_PHONE_TIMING_SAMPLES);
}
export function formatPhoneScanTimings(
  samples: readonly PhoneScanTimingSample[],
): string {
  const rows = samples
    .slice(-MAX_PHONE_TIMING_SAMPLES)
    .map((s, i) =>
      [
        i + 1,
        s.origin,
        s.outcome,
        s.totalMs,
        s.probeMs,
        s.captureMs,
        s.challengeMs,
        s.requestMs,
        s.otherMs,
        s.uiDelayMs,
        s.attempts,
        s.serverTiming?.totalMs,
        ...CAMERA_SCAN_SERVER_STAGES.map(
          (key) => s.serverTiming?.stages[key].totalMs,
        ),
        ...(['AUTH_READ', 'AUTH_LOCKS', 'TRANSACTION'] as const).map(
          (key) => s.serverTiming?.stages[key].count,
        ),
      ]
        .map((v) => (typeof v === 'number' ? Math.round(v) : (v ?? '')))
        .join(','),
    );
  return [
    'PHONE_LOCAL_TIMING_MS; starts at first positive probe or capture; excludes visitor-entry wait and earlier success hold; UI delay is two animation frames, not guaranteed physical paint. Server stages are inclusive and overlap; server total is controller wall time, excludes auth guards and pre-controller work, and may include waiting for the request body.',
    'trial,origin,outcome,total_ms,probe_ms,capture_ms,challenge_ms,request_ms,other_ms,ui_delay_ms,attempts,server_total_ms,server_auth_read_ms,server_auth_locks_ms,server_jpeg_ms,server_gallery_load_ms,server_gallery_recheck_ms,server_ai_ms,server_transaction_ms,server_auth_read_calls,server_auth_lock_calls,server_transaction_calls',
    ...rows,
  ].join('\n');
}

/** Approximate UI commit delay via two frames. Hidden/unmounted pages never publish a delay. */
export function observePhoneTimingUiDelay(
  handledAt: number,
  onMeasured: (delayMs: number) => void,
): () => void {
  if (
    document.visibilityState === 'hidden' ||
    typeof window.requestAnimationFrame !== 'function'
  )
    return () => undefined;
  let active = true;
  let firstFrame = 0;
  let secondFrame = 0;
  const cancel = () => {
    active = false;
    window.cancelAnimationFrame(firstFrame);
    window.cancelAnimationFrame(secondFrame);
    document.removeEventListener('visibilitychange', onVisibility);
  };
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') cancel();
  };
  document.addEventListener('visibilitychange', onVisibility);
  firstFrame = window.requestAnimationFrame(() => {
    if (!active || document.visibilityState === 'hidden') {
      cancel();
      return;
    }
    secondFrame = window.requestAnimationFrame(() => {
      try {
        const delayMs = performance.now() - handledAt;
        if (
          active &&
          document.visibilityState !== 'hidden' &&
          Number.isFinite(delayMs) &&
          delayMs >= 0 &&
          delayMs <= 300_000
        )
          onMeasured(delayMs);
      } finally {
        cancel();
      }
    });
  });
  return cancel;
}
