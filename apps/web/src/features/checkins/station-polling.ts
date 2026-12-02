export interface StationPoller {
  start(): void;
  stop(): void;
  refresh(): Promise<void>;
}

/** Single-flight, abortable polling with a deadline and bounded exponential backoff. */
export function createStationPoller(options: {
  task: (signal: AbortSignal) => Promise<void>;
  intervalMs: number;
  timeoutMs?: number;
  maxBackoffMs?: number;
  onError?: (error: unknown) => void;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}): StationPoller {
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel =
    options.cancel ??
    ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let active = false;
  let generation = 0;
  let failures = 0;
  let timer: unknown = null;
  let flight: {
    controller: AbortController;
    promise: Promise<void>;
    generation: number;
  } | null = null;
  const clearTimer = () => {
    if (timer !== null) cancel(timer);
    timer = null;
  };
  const run = (): Promise<void> => {
    if (!active) return Promise.resolve();
    if (flight?.generation === generation) return flight.promise;
    clearTimer();
    const token = generation;
    const controller = new AbortController();
    let deadline: unknown;
    const timeout = new Promise<never>((_, reject) => {
      deadline = schedule(() => {
        const error = new DOMException('Connection timed out', 'TimeoutError');
        controller.abort(error);
        reject(error);
      }, options.timeoutMs ?? 10_000);
    });
    let removeAbortListener = () => {};
    const aborted = new Promise<never>((_, reject) => {
      const listener = () =>
        reject(
          controller.signal.reason ?? new DOMException('Aborted', 'AbortError'),
        );
      controller.signal.addEventListener('abort', listener, { once: true });
      removeAbortListener = () =>
        controller.signal.removeEventListener('abort', listener);
    });
    const promise = (async () => {
      try {
        await Promise.race([
          Promise.resolve().then(() => {
            controller.signal.throwIfAborted();
            return options.task(controller.signal);
          }),
          aborted,
          timeout,
        ]);
        if (active && token === generation) failures = 0;
      } catch (error) {
        if (active && token === generation) {
          failures += 1;
          options.onError?.(error);
        }
      } finally {
        cancel(deadline);
        removeAbortListener();
        if (flight?.controller === controller) flight = null;
        if (active && token === generation) {
          const delay = Math.min(
            options.maxBackoffMs ?? 30_000,
            options.intervalMs * 2 ** Math.min(failures, 5),
          );
          timer = schedule(() => {
            timer = null;
            void run();
          }, delay);
        }
      }
    })();
    flight = { controller, promise, generation: token };
    return promise;
  };
  return {
    start() {
      if (active) return;
      active = true;
      generation += 1;
      failures = 0;
      timer = schedule(() => {
        timer = null;
        void run();
      }, 0);
    },
    stop() {
      active = false;
      generation += 1;
      clearTimer();
      flight?.controller.abort();
    },
    refresh() {
      if (!active) return Promise.resolve();
      return run();
    },
  };
}
export async function withStationDeadline<T>(
  task: (signal: AbortSignal) => Promise<T>,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    schedule?: (fn: () => void, ms: number) => unknown;
    cancel?: (h: unknown) => void;
  } = {},
): Promise<T> {
  options.signal?.throwIfAborted();
  const controller = new AbortController();
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel =
    options.cancel ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const abort = () => controller.abort(options.signal?.reason);
  let removeListener = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    const listener = () =>
      reject(
        controller.signal.reason ?? new DOMException('Aborted', 'AbortError'),
      );
    controller.signal.addEventListener('abort', listener, { once: true });
    removeListener = () =>
      controller.signal.removeEventListener('abort', listener);
  });
  options.signal?.addEventListener('abort', abort, { once: true });
  const timer = schedule(
    () =>
      controller.abort(
        new DOMException('Connection timed out', 'TimeoutError'),
      ),
    options.timeoutMs ?? 10_000,
  );
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return task(controller.signal);
      }),
      cancelled,
    ]);
  } finally {
    cancel(timer);
    removeListener();
    options.signal?.removeEventListener('abort', abort);
  }
}
