import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import {
  CAMERA_SCAN_SERVER_STAGES,
  type CameraPhoneScanResponse,
  type CameraScanServerStage,
  type CameraScanServerTiming,
} from '@gym/contracts';

interface Collector {
  now: () => number;
  closed: boolean;
  stages: CameraScanServerTiming['stages'];
}
const storage = new AsyncLocalStorage<Collector>();
const boundedMs = (ms: number) =>
  Number.isFinite(ms)
    ? Math.min(300_000, Math.max(0, Math.round(ms * 1000) / 1000))
    : 0;

/** Disabled requests use the original operation directly, with no collector or payload copy. */
export function measureCameraScanStage<T>(
  stage: CameraScanServerStage,
  work: () => Promise<T>,
): Promise<T> {
  const collector = storage.getStore();
  if (!collector || collector.closed) return work();
  const started = collector.now();
  const record = () => {
    if (collector.closed) return;
    const metric = collector.stages[stage];
    if (metric.count >= 1024) return;
    metric.count++;
    metric.totalMs = boundedMs(
      metric.totalMs + boundedMs(collector.now() - started),
    );
  };
  try {
    return work().finally(record);
  } catch (error) {
    record();
    throw error;
  }
}

/** Only decorate asynchronous internal methods; SQL, ordering, arguments and results stay intact. */
export function CameraScanStage(stage: CameraScanServerStage) {
  return function <T extends (...args: never[]) => Promise<unknown>>(
    _target: object,
    _key: string | symbol,
    descriptor: TypedPropertyDescriptor<T>,
  ): void {
    const original = descriptor.value;
    if (!original) return;
    descriptor.value = function (this: unknown, ...args: never[]) {
      return measureCameraScanStage(stage, () => original.apply(this, args));
    } as T;
  };
}

/** Attaches a fresh projection after security/replay completion; cached/durable results are never mutated. */
export function withCameraScanServerTiming(
  enabled: boolean,
  work: () => Promise<CameraPhoneScanResponse>,
  now: () => number = () => performance.now(),
): Promise<CameraPhoneScanResponse> {
  if (!enabled) return work();
  const collector: Collector = {
    now,
    closed: false,
    stages: Object.fromEntries(
      CAMERA_SCAN_SERVER_STAGES.map((stage) => [
        stage,
        { totalMs: 0, count: 0 },
      ]),
    ) as CameraScanServerTiming['stages'],
  };
  return storage.run(collector, async (): Promise<CameraPhoneScanResponse> => {
    const started = now();
    try {
      const response = await work();
      collector.closed = true;
      return {
        ...response,
        serverTiming: {
          scope: 'CONTROLLER_BODY_EXCLUDES_AUTH_GUARDS',
          stagesInclusive: true,
          totalMs: boundedMs(now() - started),
          stages: Object.fromEntries(
            CAMERA_SCAN_SERVER_STAGES.map((stage) => [
              stage,
              { ...collector.stages[stage] },
            ]),
          ) as CameraScanServerTiming['stages'],
        },
      };
    } finally {
      collector.closed = true;
    }
  });
}
