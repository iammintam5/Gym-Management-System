'use strict';

/**
 * Production Node.js controller for the persistent Python buffalo_m ONNX face worker.
 *
 * Operational & security guarantees:
 * - Single persistent child process (cpu_worker_count = 1), stdio framed IPC only (zero open sockets).
 * - Resolves packaged Python worker script and manifest via __dirname so cwd changes never break asset resolution.
 * - Separate startupTimeoutMs vs warm defaultTimeoutMs, bounded queue, and real OS process termination
 *   of both workerPid and launcherPid on timeout, abort, protocol error, or shutdown.
 * - Validates pinned model/preprocessor metadata and 512-D finite unit-L2 Float32 embeddings.
 * - Exposes no simulate_hang/crash or test backdoor commands.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout, clearTimeout } = require('node:timers');

const DEFAULT_MAX_IMAGE_BYTES = 512 * 1024;
const DEFAULT_MAX_IPC_HEADER_BYTES = 64 * 1024;
const DEFAULT_MAX_IPC_PAYLOAD_BYTES = 16 * 1024;
const EXPECTED_EMBEDDING_DIM = 512;
const MAX_VALID_OS_PID = 0x7fffffff;
const PACKAGED_MANIFEST_PATH = path.join(__dirname, 'buffalo-m-manifest.json');
const PACKAGED_WORKER_SCRIPT_PATH = path.join(
  __dirname,
  'python_face_worker.py',
);

const ALLOWED_ANALYZE_STATUSES = new Set([
  'OK',
  'NO_FACE',
  'MULTI_FACE',
  'FACE_TOO_SMALL',
  'FACE_TOO_BLURRY',
  'FACE_POSE_INVALID',
  'LOW_DETECTION_SCORE',
]);

function noop() {}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveSafePid(value) {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= MAX_VALID_OS_PID
  );
}

function isPidAlive(pid) {
  if (!isPositiveSafePid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

class PythonFaceWorkerError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'PythonFaceWorkerError';
    this.code = code;
  }
}

function createAbortError(reason) {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  if (typeof globalThis.DOMException === 'function') {
    return new globalThis.DOMException(
      typeof reason === 'string' && reason.length > 0
        ? reason
        : 'The operation was aborted.',
      'AbortError',
    );
  }
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function loadPackagedBuffaloMManifest(manifestPath = PACKAGED_MANIFEST_PATH) {
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

class PythonBuffaloMWorkerController {
  constructor(options = {}) {
    this.pythonPath = options.pythonPath ?? 'python';
    this.scriptPath = options.scriptPath ?? PACKAGED_WORKER_SCRIPT_PATH;
    this.manifestPath = options.manifestPath ?? PACKAGED_MANIFEST_PATH;
    this.scriptArgs = Array.isArray(options.scriptArgs)
      ? [...options.scriptArgs]
      : [];
    this.workerEnv = options.workerEnv ?? {};
    this.maxQueueSize = options.maxQueueSize ?? 4;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 5000;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 20000;
    this.terminationTimeoutMs = options.terminationTimeoutMs ?? 2000;
    this.maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
    this.maxIpcHeaderBytes =
      options.maxIpcHeaderBytes ?? DEFAULT_MAX_IPC_HEADER_BYTES;
    this.maxIpcPayloadBytes =
      options.maxIpcPayloadBytes ?? DEFAULT_MAX_IPC_PAYLOAD_BYTES;
    this.maxIpcBufferBytes =
      options.maxIpcBufferBytes ??
      8 + this.maxIpcHeaderBytes + this.maxIpcPayloadBytes;
    this.expectedEmbeddingDim =
      options.expectedEmbeddingDim ?? EXPECTED_EMBEDDING_DIM;
    this.eagerStart = options.eagerStart ?? false;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 0;
    this._spawnFn = options._spawnFn ?? spawn;
    this._killPidFn =
      options._killPidFn ?? ((pid, sig) => process.kill(pid, sig));
    this._isPidAliveFn = options._isPidAliveFn ?? isPidAlive;

    if (!Number.isInteger(this.maxQueueSize) || this.maxQueueSize < 0) {
      throw new RangeError('maxQueueSize must be a non-negative integer');
    }
    if (!Number.isFinite(this.defaultTimeoutMs) || this.defaultTimeoutMs <= 0) {
      throw new RangeError('defaultTimeoutMs must be positive and finite');
    }
    if (!Number.isFinite(this.startupTimeoutMs) || this.startupTimeoutMs <= 0) {
      throw new RangeError('startupTimeoutMs must be positive and finite');
    }
    if (
      !Number.isFinite(this.terminationTimeoutMs) ||
      this.terminationTimeoutMs <= 0
    ) {
      throw new RangeError('terminationTimeoutMs must be positive and finite');
    }
    if (!Number.isFinite(this.idleTimeoutMs) || this.idleTimeoutMs < 0) {
      throw new RangeError('idleTimeoutMs must be finite and non-negative');
    }
    if (!Number.isInteger(this.maxImageBytes) || this.maxImageBytes <= 0) {
      throw new RangeError('maxImageBytes must be a positive integer');
    }

    this.manifest = loadPackagedBuffaloMManifest(this.manifestPath);

    this._idleTimer = null;
    this._nextGeneration = 0;
    this._nextTaskId = 0;
    this._currentWorker = null;
    this._activeTask = null;
    this._queue = [];
    this._activeTimers = new Set();
    this._pendingTerminations = new Set();
    this._restartingPromise = null;
    this._pendingRestartIncrement = false;
    this._unrecoverableError = null;

    this._restartCount = 0;
    this._terminatedCount = 0;
    this._protocolErrorCount = 0;
    this._spawnFailureCount = 0;
    this._ignoredLateMessages = 0;
    this._shuttingDown = false;
    this._closed = false;
    this._shutdownPromise = null;

    if (this.eagerStart) {
      this._spawnWorker();
    }
  }

  getStats() {
    return {
      workerGeneration: this._currentWorker
        ? this._currentWorker.generation
        : 0,
      launcherPid: this._currentWorker?.launcherPid ?? null,
      workerPid: this._currentWorker?.workerPid ?? null,
      workerReady: Boolean(this._currentWorker?.ready),
      runtimeLoaded: Boolean(this._currentWorker?.runtimeLoaded),
      hasLiveWorker: Boolean(
        this._currentWorker &&
        !this._currentWorker.terminating &&
        this._currentWorker.launcherPid !== null,
      ),
      activeTaskCount: this._activeTask ? 1 : 0,
      queuedCount: this._queue.length,
      maxQueueSize: this.maxQueueSize,
      restartCount: this._restartCount,
      terminatedCount: this._terminatedCount,
      protocolErrorCount: this._protocolErrorCount,
      spawnFailureCount: this._spawnFailureCount,
      ignoredLateMessages: this._ignoredLateMessages,
      activeTimerCount: this._activeTimers.size,
      isShutdown: this._shuttingDown || this._closed,
    };
  }

  warmup(options = {}) {
    return this.submit({ type: 'warmup' }, null, {
      timeoutMs: this.startupTimeoutMs,
      ...options,
    });
  }

  ping(options = {}) {
    return this.submit({ type: 'ping' }, null, options);
  }

  analyzeJpeg(jpegBuffer, options = {}) {
    if (this._shuttingDown || this._closed) {
      return Promise.reject(
        new PythonFaceWorkerError(
          'SHUTDOWN',
          'Python face worker controller is shut down.',
        ),
      );
    }
    if (options.signal?.aborted) {
      return Promise.reject(createAbortError(options.signal.reason));
    }
    if (!Buffer.isBuffer(jpegBuffer) || jpegBuffer.length === 0) {
      return Promise.reject(
        new PythonFaceWorkerError(
          'EMPTY_PAYLOAD',
          'Image input must be a non-empty Buffer.',
        ),
      );
    }
    if (jpegBuffer.length > this.maxImageBytes) {
      return Promise.reject(
        new PythonFaceWorkerError(
          'PAYLOAD_TOO_LARGE',
          `Image buffer (${jpegBuffer.length} bytes) exceeds limit (${this.maxImageBytes} bytes).`,
        ),
      );
    }
    return this.submit(
      {
        type: 'analyze',
        maxBytes: options.maxBytes ?? this.maxImageBytes,
        maxPixels: options.maxPixels ?? 1_000_000,
        requireJpeg: options.requireJpeg ?? true,
      },
      jpegBuffer,
      options,
    );
  }

  submit(headerPayload, binaryPayload = null, options = {}) {
    if (this._shuttingDown || this._closed) {
      return Promise.reject(
        new PythonFaceWorkerError(
          'SHUTDOWN',
          'Python face worker controller is shut down.',
        ),
      );
    }
    if (this._unrecoverableError) {
      return Promise.reject(this._unrecoverableError);
    }
    const signal = options.signal;
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason));
    }
    if (
      !isPlainObject(headerPayload) ||
      typeof headerPayload.type !== 'string'
    ) {
      return Promise.reject(
        new PythonFaceWorkerError(
          'INVALID_INPUT',
          'IPC headerPayload must be a plain object with a string type.',
        ),
      );
    }

    const mustQueue =
      this._activeTask !== null || this._restartingPromise !== null;
    if (mustQueue && this._queue.length >= this.maxQueueSize) {
      return Promise.reject(
        new PythonFaceWorkerError(
          'OVERLOAD',
          `Face worker queue is full (maxQueueSize=${this.maxQueueSize}).`,
        ),
      );
    }

    const isColdRuntimeNeed =
      (headerPayload.type === 'warmup' || headerPayload.type === 'analyze') &&
      !this._currentWorker?.runtimeLoaded;
    const timeoutMs =
      options.timeoutMs ??
      (isColdRuntimeNeed ? this.startupTimeoutMs : this.defaultTimeoutMs);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return Promise.reject(
        new RangeError('timeoutMs must be positive and finite'),
      );
    }

    return new Promise((resolve, reject) => {
      const task = {
        id: ++this._nextTaskId,
        headerPayload,
        binaryPayload: binaryPayload
          ? Buffer.from(binaryPayload)
          : Buffer.alloc(0),
        state: 'queued',
        dispatched: false,
        assignedGeneration: null,
        timeoutHandle: null,
        signal,
        onAbort: null,
        resolve,
        reject,
      };

      const timer = setTimeout(() => {
        this._onTaskTimeout(task, timeoutMs);
      }, timeoutMs);
      this._activeTimers.add(timer);
      task.timeoutHandle = timer;

      if (signal) {
        const onAbort = () => this._onTaskAbort(task, signal.reason);
        task.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this._queue.push(task);
      this._pumpQueue();
    });
  }

  async shutdown() {
    if (this._shutdownPromise) return this._shutdownPromise;
    this._shuttingDown = true;
    clearTimeout(this._idleTimer);
    this._idleTimer = null;

    this._shutdownPromise = (async () => {
      const err = new PythonFaceWorkerError(
        'SHUTDOWN',
        'Python face worker controller shut down.',
      );
      if (this._activeTask) {
        const active = this._activeTask;
        this._activeTask = null;
        this._settleTask(active, { ok: false, error: err });
      }
      for (const waiter of this._queue.splice(0)) {
        this._settleTask(waiter, { ok: false, error: err });
      }

      let terminationError = null;
      if (this._currentWorker) {
        const record = this._currentWorker;
        this._currentWorker = null;
        try {
          await this._terminateWorkerRecord(record);
        } catch (termErr) {
          terminationError = termErr;
        }
      }
      while (this._pendingTerminations.size > 0) {
        const results = await Promise.allSettled([
          ...this._pendingTerminations,
        ]);
        for (const r of results) {
          if (r.status === 'rejected' && !terminationError) {
            terminationError = r.reason;
          }
        }
      }
      this._closed = true;
      if (terminationError || this._unrecoverableError) {
        throw terminationError ?? this._unrecoverableError;
      }
    })();
    return this._shutdownPromise;
  }

  _clearRecordStartupTimer(record) {
    if (record.startupTimer !== null) {
      clearTimeout(record.startupTimer);
      this._activeTimers.delete(record.startupTimer);
      record.startupTimer = null;
    }
  }

  _cleanupTask(task) {
    if (task.timeoutHandle !== null) {
      clearTimeout(task.timeoutHandle);
      this._activeTimers.delete(task.timeoutHandle);
      task.timeoutHandle = null;
    }
    if (task.signal && task.onAbort) {
      task.signal.removeEventListener('abort', task.onAbort);
      task.onAbort = null;
    }
  }

  _settleTask(task, outcome) {
    if (task.state === 'settled') return false;
    task.state = 'settled';
    this._cleanupTask(task);
    if (outcome.ok) task.resolve(outcome.value);
    else task.reject(outcome.error);
    return true;
  }

  _onTaskTimeout(task, timeoutMs) {
    if (task.state === 'settled') return;
    const err = new PythonFaceWorkerError(
      'TIMEOUT',
      `Face worker task timed out after ${timeoutMs}ms.`,
    );
    if (task.state === 'queued') {
      const idx = this._queue.indexOf(task);
      if (idx !== -1) this._queue.splice(idx, 1);
      this._settleTask(task, { ok: false, error: err });
      return;
    }
    this._interruptActiveTask(task, err);
  }

  _onTaskAbort(task, reason) {
    if (task.state === 'settled') return;
    const err = createAbortError(reason);
    if (task.state === 'queued') {
      const idx = this._queue.indexOf(task);
      if (idx !== -1) this._queue.splice(idx, 1);
      this._settleTask(task, { ok: false, error: err });
      return;
    }
    this._interruptActiveTask(task, err);
  }

  _interruptActiveTask(task, error) {
    task.state = 'settled';
    this._cleanupTask(task);
    if (this._activeTask === task) this._activeTask = null;

    const record =
      this._currentWorker &&
      this._currentWorker.generation === task.assignedGeneration
        ? this._currentWorker
        : null;

    if (!record) {
      const pending = this._restartingPromise;
      if (!pending) {
        task.reject(error);
        return;
      }
      void pending.finally(() => task.reject(error));
      return;
    }

    this._currentWorker = null;
    if (record.everOnline) {
      this._pendingRestartIncrement = true;
    }
    const termPromise = this._terminateWorkerRecord(record);
    const retireFlow = termPromise.catch(noop);
    this._restartingPromise = retireFlow;

    void (async () => {
      let termError = null;
      try {
        await termPromise;
      } catch (err) {
        termError = err;
      }
      if (this._restartingPromise === retireFlow) {
        this._restartingPromise = null;
      }
      if (
        !this._shuttingDown &&
        !this._closed &&
        !this._unrecoverableError &&
        this._queue.length > 0
      ) {
        this._pumpQueue();
      }
      if (termError && error?.name !== 'AbortError') {
        task.reject(termError);
      } else {
        task.reject(error);
      }
    })();
  }

  _waitForLifecycleOrDelay(record, delayMs) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._activeTimers.delete(timer);
        const idx = record.onLifecycleChange.indexOf(finish);
        if (idx !== -1) record.onLifecycleChange.splice(idx, 1);
        resolve();
      };
      const timer = setTimeout(finish, delayMs);
      timer.unref?.();
      this._activeTimers.add(timer);
      record.onLifecycleChange.push(finish);
    });
  }

  _terminateWorkerRecord(record) {
    this._clearRecordStartupTimer(record);
    if (!record.terminating) {
      record.terminating = true;
      if (record.launcherPid !== null || record.workerPid !== null) {
        this._terminatedCount += 1;
      }
    }
    if (record.terminatePromise) {
      return record.terminatePromise;
    }

    const p = (async () => {
      record.detachStreamDataListeners();
      if (record.child) {
        try {
          record.child.stdin?.destroy();
        } catch {
          // ignore
        }
        try {
          record.child.stdout?.destroy();
        } catch {
          // ignore
        }
        try {
          record.child.stderr?.destroy();
        } catch {
          // ignore
        }
      }

      if (record.launcherPid === null && record.workerPid === null) {
        return;
      }

      const sendKillSignals = () => {
        if (
          record.workerPid !== null &&
          record.workerPid !== record.launcherPid
        ) {
          try {
            this._killPidFn(record.workerPid, 'SIGKILL');
          } catch {
            // already exited
          }
        }
        if (record.child && !record.exited) {
          try {
            record.child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
        if (record.launcherPid !== null) {
          try {
            this._killPidFn(record.launcherPid, 'SIGKILL');
          } catch {
            // already exited
          }
        }
      };

      sendKillSignals();
      const deadline = Date.now() + this.terminationTimeoutMs;

      while (Date.now() < deadline) {
        const launcherAlive = this._isPidAliveFn(record.launcherPid);
        const workerAlive = this._isPidAliveFn(record.workerPid);
        const handleDone = record.exited || record.closed || !launcherAlive;
        if (handleDone && !launcherAlive && !workerAlive) {
          break;
        }
        sendKillSignals();
        const remaining = Math.max(1, Math.min(15, deadline - Date.now()));
        await this._waitForLifecycleOrDelay(record, remaining);
      }

      const launcherSurviving = this._isPidAliveFn(record.launcherPid);
      const workerSurviving = this._isPidAliveFn(record.workerPid);
      if (launcherSurviving || workerSurviving) {
        const termErr = new PythonFaceWorkerError(
          'WORKER_TERMINATION_FAILED',
          `Failed to terminate Python worker generation ${record.generation} within ${this.terminationTimeoutMs}ms.`,
        );
        this._unrecoverableError = termErr;
        throw termErr;
      }
    })().finally(() => {
      record.detachAllActiveListeners();
      this._pendingTerminations.delete(p);
    });

    record.terminatePromise = p;
    this._pendingTerminations.add(p);
    return p;
  }

  _retireAndFailGeneration(record, error) {
    if (record.terminating || this._currentWorker !== record) return;
    this._currentWorker = null;
    if (record.everOnline) {
      this._pendingRestartIncrement = true;
    }

    const tasksToFail = [];
    if (this._activeTask) {
      const active = this._activeTask;
      this._activeTask = null;
      active.state = 'settled';
      this._cleanupTask(active);
      tasksToFail.push(active);
    }
    for (const waiter of this._queue.splice(0)) {
      waiter.state = 'settled';
      this._cleanupTask(waiter);
      tasksToFail.push(waiter);
    }

    const termPromise = this._terminateWorkerRecord(record);
    const retireFlow = termPromise.catch(noop);
    this._restartingPromise = retireFlow;

    void (async () => {
      let termError = null;
      try {
        await termPromise;
      } catch (err) {
        termError = err;
      }
      if (this._restartingPromise === retireFlow) {
        this._restartingPromise = null;
      }
      if (
        !this._shuttingDown &&
        !this._closed &&
        !this._unrecoverableError &&
        this._queue.length > 0
      ) {
        this._pumpQueue();
      }
      const finalError = termError ?? error;
      for (const t of tasksToFail) {
        t.reject(finalError);
      }
    })();
  }

  _handleProtocolFailure(record, message, cause) {
    if (record.terminating || this._currentWorker !== record) return;
    this._protocolErrorCount += 1;
    const err = new PythonFaceWorkerError(
      'WORKER_PROTOCOL_ERROR',
      message,
      cause ? { cause } : undefined,
    );
    this._retireAndFailGeneration(record, err);
  }

  _assertPinnedWorkerMetadata(resultMeta) {
    if (
      resultMeta.modelPackName !== this.manifest.modelPackName ||
      resultMeta.modelVersion !== this.manifest.modelVersion ||
      resultMeta.detectorModelVersion !== this.manifest.detectorModelVersion ||
      resultMeta.preprocessVersion !== this.manifest.preprocessVersion
    ) {
      throw new Error(
        'Worker returned model/preprocessor metadata inconsistent with packaged buffalo_m manifest.',
      );
    }
  }

  _validateAndDecodeAnalyzeSuccess(record, resultMeta, payloadBuf) {
    if (!ALLOWED_ANALYZE_STATUSES.has(resultMeta.status)) {
      throw new Error(`Invalid analyze status: ${String(resultMeta.status)}.`);
    }
    if (resultMeta.pid !== record.workerPid) {
      throw new Error(
        `Worker response PID mismatch (expected ${record.workerPid}, got ${String(resultMeta.pid)}).`,
      );
    }
    this._assertPinnedWorkerMetadata(resultMeta);

    if (
      !Number.isInteger(resultMeta.faceCount) ||
      resultMeta.faceCount < 0 ||
      resultMeta.faceCount > 1000
    ) {
      throw new Error(
        `Invalid analyze faceCount: ${String(resultMeta.faceCount)}.`,
      );
    }
    if (resultMeta.status === 'NO_FACE' && resultMeta.faceCount !== 0) {
      throw new Error('NO_FACE result must report faceCount === 0.');
    }
    if (resultMeta.status === 'MULTI_FACE' && resultMeta.faceCount < 2) {
      throw new Error('MULTI_FACE result must report faceCount >= 2.');
    }
    if (
      resultMeta.status !== 'NO_FACE' &&
      resultMeta.status !== 'MULTI_FACE' &&
      resultMeta.faceCount !== 1
    ) {
      throw new Error(
        `${resultMeta.status} result must report faceCount === 1.`,
      );
    }

    const meta = resultMeta.imageMeta;
    if (
      !isPlainObject(meta) ||
      typeof meta.format !== 'string' ||
      meta.format.length === 0 ||
      !Number.isInteger(meta.byteLength) ||
      meta.byteLength <= 0 ||
      !Number.isInteger(meta.width) ||
      meta.width <= 0 ||
      !Number.isInteger(meta.height) ||
      meta.height <= 0 ||
      !Number.isInteger(meta.decodedPixels) ||
      meta.decodedPixels !== meta.width * meta.height
    ) {
      throw new Error('Invalid analyze imageMeta fields.');
    }

    if (resultMeta.status !== 'OK') {
      if (payloadBuf.length !== 0) {
        throw new Error(
          `Non-OK status (${resultMeta.status}) must not carry binary embedding bytes.`,
        );
      }
      return { ...resultMeta, embedding: null };
    }

    if (resultMeta.embeddingDim !== this.expectedEmbeddingDim) {
      throw new Error(
        `Unexpected embeddingDim metadata (expected ${this.expectedEmbeddingDim}, got ${String(resultMeta.embeddingDim)}).`,
      );
    }
    const expectedBytes = this.expectedEmbeddingDim * 4;
    if (payloadBuf.length !== expectedBytes) {
      throw new Error(
        `Unexpected binary embedding byte length (expected ${expectedBytes}, got ${payloadBuf.length}).`,
      );
    }
    if (!Number.isFinite(resultMeta.l2Norm)) {
      throw new Error('Missing or non-finite l2Norm in OK analyze result.');
    }

    const view = new DataView(
      payloadBuf.buffer,
      payloadBuf.byteOffset,
      payloadBuf.byteLength,
    );
    const embedding = new Float32Array(this.expectedEmbeddingDim);
    let sumSq = 0;
    for (let i = 0; i < this.expectedEmbeddingDim; i++) {
      const val = view.getFloat32(i * 4, true);
      if (!Number.isFinite(val)) {
        throw new Error(`Non-finite float32 value in embedding at index ${i}.`);
      }
      embedding[i] = val;
      sumSq += val * val;
    }
    const actualNorm = Math.sqrt(sumSq);
    if (!Number.isFinite(actualNorm) || Math.abs(actualNorm - 1.0) > 1e-3) {
      throw new Error(
        `Embedding failed unit-L2 normalization check (actual l2Norm=${actualNorm}).`,
      );
    }

    return { ...resultMeta, embedding };
  }

  _validateTaskResult(record, task, resultMeta, payloadBuf) {
    if (!isPlainObject(resultMeta)) {
      throw new Error('IPC ok response result must be a plain object.');
    }
    const cmdType = task.headerPayload.type;
    if (cmdType === 'analyze') {
      return this._validateAndDecodeAnalyzeSuccess(
        record,
        resultMeta,
        payloadBuf,
      );
    }
    if (payloadBuf.length !== 0) {
      throw new Error(
        `Unexpected binary payload (${payloadBuf.length} bytes) for command '${cmdType}'.`,
      );
    }
    if (cmdType === 'ping') {
      if (
        resultMeta.pid !== record.workerPid ||
        typeof resultMeta.loaded !== 'boolean'
      ) {
        throw new Error('Invalid ping response metadata.');
      }
      return { ...resultMeta, embedding: null };
    }
    if (cmdType === 'warmup') {
      this._assertPinnedWorkerMetadata(resultMeta);
      const expectedDetSha =
        this.manifest.selectedRuntimeModels['det_2.5g.onnx'].sha256;
      const expectedRecSha =
        this.manifest.selectedRuntimeModels['w600k_r50.onnx'].sha256;
      if (
        resultMeta.pid !== record.workerPid ||
        typeof resultMeta.wasLoaded !== 'boolean' ||
        resultMeta.embeddingDim !== this.expectedEmbeddingDim ||
        resultMeta.detectorSha256 !== expectedDetSha ||
        resultMeta.recognizerSha256 !== expectedRecSha ||
        !Number.isFinite(resultMeta.coldLoadMs) ||
        resultMeta.coldLoadMs < 0 ||
        !Number.isInteger(resultMeta.rssBytes) ||
        resultMeta.rssBytes < 0
      ) {
        throw new Error('Invalid warmup response metadata.');
      }
      return { ...resultMeta, embedding: null };
    }
    return { ...resultMeta, embedding: null };
  }

  _writeTaskFrame(record, task) {
    if (
      record.terminating ||
      this._currentWorker !== record ||
      task.state !== 'active' ||
      task.dispatched
    ) {
      return;
    }
    try {
      const headerJson = Buffer.from(
        JSON.stringify({ taskId: task.id, ...task.headerPayload }),
        'utf8',
      );
      if (headerJson.length > this.maxIpcHeaderBytes) {
        throw new PythonFaceWorkerError(
          'IPC_HEADER_TOO_LARGE',
          `Outbound IPC header (${headerJson.length} bytes) exceeds limit (${this.maxIpcHeaderBytes} bytes).`,
        );
      }
      const prefix = Buffer.allocUnsafe(8);
      prefix.writeUInt32BE(headerJson.length, 0);
      prefix.writeUInt32BE(task.binaryPayload.length, 4);
      task.dispatched = true;
      record.child.stdin.write(prefix);
      record.child.stdin.write(headerJson);
      if (task.binaryPayload.length > 0) {
        record.child.stdin.write(task.binaryPayload);
      }
    } catch (err) {
      if (
        err instanceof PythonFaceWorkerError &&
        err.code === 'IPC_HEADER_TOO_LARGE'
      ) {
        if (this._activeTask === task) this._activeTask = null;
        this._settleTask(task, { ok: false, error: err });
        this._pumpQueue();
        return;
      }
      const writeErr = new PythonFaceWorkerError(
        'WORKER_WRITE_FAILED',
        err?.message || 'Failed to write IPC frame to Python worker.',
        { cause: err },
      );
      this._retireAndFailGeneration(record, writeErr);
    }
  }

  _spawnWorker() {
    if (
      this._shuttingDown ||
      this._closed ||
      this._unrecoverableError ||
      this._currentWorker
    ) {
      return this._currentWorker;
    }

    const generation = ++this._nextGeneration;
    if (this._pendingRestartIncrement) {
      this._pendingRestartIncrement = false;
      this._restartCount += 1;
    }

    let child = null;
    let syncSpawnError = null;
    try {
      child = this._spawnFn(
        this.pythonPath,
        ['-u', this.scriptPath, ...this.scriptArgs],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false,
          env: {
            ...process.env,
            PYTHONUTF8: '1',
            OMP_NUM_THREADS: String(
              this.workerEnv.FACE_V2_INTRA_THREADS ?? '4',
            ),
            FACE_V2_MANIFEST_PATH: this.manifestPath,
            ...this.workerEnv,
          },
        },
      );
    } catch (err) {
      syncSpawnError = err;
    }

    const initialPid = isPositiveSafePid(child?.pid) ? child.pid : null;
    let rxBuf = Buffer.alloc(0);

    const record = {
      generation,
      child,
      launcherPid: initialPid,
      workerPid: null,
      ready: false,
      runtimeLoaded: false,
      everOnline: false,
      spawnFailed: syncSpawnError !== null,
      terminating: false,
      exited: syncSpawnError !== null,
      closed: syncSpawnError !== null,
      exitCode: null,
      exitSignal: null,
      startupTimer: null,
      terminatePromise: null,
      onLifecycleChange: [],
      detachStreamDataListeners: noop,
      detachAllActiveListeners: noop,
    };

    if (syncSpawnError !== null) {
      this._currentWorker = record;
      this._spawnFailureCount += 1;
      const spawnErr = new PythonFaceWorkerError(
        'WORKER_SPAWN_FAILED',
        `Failed to spawn Python face worker (${this.pythonPath}): ${syncSpawnError.message}`,
        { cause: syncSpawnError },
      );
      void Promise.resolve().then(() => {
        this._retireAndFailGeneration(record, spawnErr);
      });
      return record;
    }

    child.stdin?.on('error', noop);
    child.stdout?.on('error', noop);
    child.stderr?.on('error', noop);
    child.on('error', noop);

    const notifyLifecycle = () => {
      for (const fn of [...record.onLifecycleChange]) {
        fn();
      }
    };

    const onFrame = (header, payloadBuf) => {
      if (record.terminating || this._currentWorker !== record) {
        this._ignoredLateMessages += 1;
        return;
      }
      if (!isPlainObject(header)) {
        this._handleProtocolFailure(
          record,
          'IPC header must be a JSON object.',
        );
        return;
      }

      if (!record.ready) {
        if (
          header.type !== 'ready' ||
          header.taskId !== 0 ||
          payloadBuf.length !== 0 ||
          !isPositiveSafePid(header.pid)
        ) {
          this._handleProtocolFailure(record, 'Invalid worker ready banner.');
          return;
        }
        this._clearRecordStartupTimer(record);
        record.ready = true;
        record.everOnline = true;
        record.workerPid = header.pid;

        if (
          this._activeTask &&
          this._activeTask.assignedGeneration === record.generation &&
          this._activeTask.state === 'active' &&
          !this._activeTask.dispatched
        ) {
          this._writeTaskFrame(record, this._activeTask);
        }
        return;
      }

      if (header.type === 'ready') {
        this._handleProtocolFailure(
          record,
          'Duplicate ready banner received from Python worker.',
        );
        return;
      }

      if (
        typeof header.taskId !== 'number' ||
        !Number.isInteger(header.taskId) ||
        typeof header.ok !== 'boolean'
      ) {
        this._handleProtocolFailure(record, 'Malformed IPC response header.');
        return;
      }

      if (
        !this._activeTask ||
        this._activeTask.assignedGeneration !== record.generation ||
        this._activeTask.id !== header.taskId ||
        this._activeTask.state !== 'active'
      ) {
        this._handleProtocolFailure(
          record,
          `Unexpected or out-of-sync IPC response taskId=${header.taskId}.`,
        );
        return;
      }

      if (!header.ok) {
        if (
          payloadBuf.length !== 0 ||
          !isPlainObject(header.error) ||
          typeof header.error.code !== 'string' ||
          header.error.code.length === 0 ||
          typeof header.error.message !== 'string'
        ) {
          this._handleProtocolFailure(
            record,
            'Malformed IPC error frame from Python worker.',
          );
          return;
        }
        const task = this._activeTask;
        this._activeTask = null;
        this._settleTask(task, {
          ok: false,
          error: new PythonFaceWorkerError(
            header.error.code,
            header.error.message,
          ),
        });
        this._pumpQueue();
        return;
      }

      const task = this._activeTask;
      let validatedResult;
      try {
        validatedResult = this._validateTaskResult(
          record,
          task,
          header.result,
          payloadBuf,
        );
      } catch (validationErr) {
        this._handleProtocolFailure(
          record,
          `Invalid worker response for '${task.headerPayload.type}': ${validationErr.message}`,
          validationErr,
        );
        return;
      }

      this._activeTask = null;
      if (
        task.headerPayload.type === 'warmup' ||
        task.headerPayload.type === 'analyze'
      ) {
        record.runtimeLoaded = true;
      }
      this._settleTask(task, { ok: true, value: validatedResult });
      this._pumpQueue();
    };

    const onStdout = (chunk) => {
      if (record.terminating || this._currentWorker !== record) {
        this._ignoredLateMessages += 1;
        return;
      }
      if (!Buffer.isBuffer(chunk) || chunk.length === 0) return;

      if (rxBuf.length + chunk.length > this.maxIpcBufferBytes) {
        this._handleProtocolFailure(
          record,
          `IPC receive buffer exceeded limit (${this.maxIpcBufferBytes} bytes).`,
        );
        return;
      }

      rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);

      while (rxBuf.length >= 8) {
        const headerLen = rxBuf.readUInt32BE(0);
        const payloadLen = rxBuf.readUInt32BE(4);
        if (headerLen === 0 || headerLen > this.maxIpcHeaderBytes) {
          this._handleProtocolFailure(
            record,
            `Invalid IPC header length (${headerLen} bytes).`,
          );
          return;
        }
        if (payloadLen > this.maxIpcPayloadBytes) {
          this._handleProtocolFailure(
            record,
            `Oversized IPC binary payload (${payloadLen} bytes).`,
          );
          return;
        }
        const totalLen = 8 + headerLen + payloadLen;
        if (totalLen > this.maxIpcBufferBytes) {
          this._handleProtocolFailure(
            record,
            `IPC frame size (${totalLen} bytes) exceeds buffer limit.`,
          );
          return;
        }
        if (rxBuf.length < totalLen) break;

        const headerBytes = rxBuf.subarray(8, 8 + headerLen);
        const payloadBytes = rxBuf.subarray(8 + headerLen, totalLen);
        rxBuf = rxBuf.subarray(totalLen);

        let parsed;
        try {
          parsed = JSON.parse(headerBytes.toString('utf8'));
        } catch (err) {
          this._handleProtocolFailure(
            record,
            `Malformed UTF-8 JSON in IPC header: ${err.message}`,
            err,
          );
          return;
        }
        onFrame(parsed, payloadBytes);
        if (record.terminating || this._currentWorker !== record) return;
      }
    };

    const onStdoutEnd = () => {
      if (record.terminating || this._currentWorker !== record) return;
      if (rxBuf.length > 0) {
        this._handleProtocolFailure(
          record,
          `Truncated IPC frame on worker stdout EOF (${rxBuf.length} trailing bytes).`,
        );
      }
    };

    const onSpawn = () => {
      if (isPositiveSafePid(child.pid)) {
        record.launcherPid = child.pid;
      }
      notifyLifecycle();
    };

    const onError = (err) => {
      if (record.launcherPid === null && !isPositiveSafePid(child.pid)) {
        record.spawnFailed = true;
      }
      notifyLifecycle();
      if (record.terminating || this._currentWorker !== record) return;

      if (record.spawnFailed) {
        this._spawnFailureCount += 1;
        this._retireAndFailGeneration(
          record,
          new PythonFaceWorkerError(
            'WORKER_SPAWN_FAILED',
            `Failed to spawn Python face worker (${this.pythonPath}): ${err?.message || 'spawn error'}`,
            { cause: err },
          ),
        );
      } else {
        this._retireAndFailGeneration(
          record,
          new PythonFaceWorkerError(
            'WORKER_CRASHED',
            err?.message || 'Python face worker process error.',
            { cause: err },
          ),
        );
      }
    };

    const onExit = (code, signalName) => {
      record.exited = true;
      record.exitCode = code;
      record.exitSignal = signalName;
      notifyLifecycle();
    };

    const onClose = (code, signalName) => {
      record.closed = true;
      if (record.exitCode === null) record.exitCode = code;
      if (record.exitSignal === null) record.exitSignal = signalName;
      notifyLifecycle();
      if (record.terminating || this._currentWorker !== record) return;

      if (rxBuf.length > 0) {
        this._handleProtocolFailure(
          record,
          `Truncated IPC frame before worker close (${rxBuf.length} buffered bytes).`,
        );
        return;
      }
      this._retireAndFailGeneration(
        record,
        new PythonFaceWorkerError(
          'WORKER_CRASHED',
          `Python worker exited unexpectedly (code=${code ?? record.exitCode}, signal=${signalName ?? record.exitSignal}).`,
        ),
      );
    };

    let streamListenersDetached = false;
    record.detachStreamDataListeners = () => {
      if (streamListenersDetached) return;
      streamListenersDetached = true;
      child.stdout?.removeListener('data', onStdout);
      child.stdout?.removeListener('end', onStdoutEnd);
    };

    let allListenersDetached = false;
    record.detachAllActiveListeners = () => {
      record.detachStreamDataListeners();
      if (allListenersDetached) return;
      allListenersDetached = true;
      child.removeListener('spawn', onSpawn);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
      child.removeListener('close', onClose);
    };

    const startupTimer = setTimeout(() => {
      record.startupTimer = null;
      this._activeTimers.delete(startupTimer);
      if (
        record.ready ||
        record.terminating ||
        this._currentWorker !== record
      ) {
        return;
      }
      this._retireAndFailGeneration(
        record,
        new PythonFaceWorkerError(
          'STARTUP_TIMEOUT',
          `Python face worker did not emit a valid ready banner within ${this.startupTimeoutMs}ms.`,
        ),
      );
    }, this.startupTimeoutMs);
    startupTimer.unref?.();
    this._activeTimers.add(startupTimer);
    record.startupTimer = startupTimer;

    child.stdout.on('data', onStdout);
    child.stdout.on('end', onStdoutEnd);
    child.stderr.resume();
    child.on('spawn', onSpawn);
    child.on('error', onError);
    child.on('exit', onExit);
    child.on('close', onClose);

    this._currentWorker = record;
    return record;
  }

  _pumpQueue() {
    clearTimeout(this._idleTimer);
    this._idleTimer = null;
    if (
      !this._shuttingDown &&
      !this._closed &&
      !this._unrecoverableError &&
      !this._activeTask &&
      !this._restartingPromise &&
      this._queue.length === 0 &&
      this._currentWorker &&
      this.idleTimeoutMs > 0
    ) {
      this._idleTimer = setTimeout(() => {
        this._idleTimer = null;
        const record = this._currentWorker;
        if (!record || this._activeTask || this._queue.length) return;
        this._currentWorker = null;
        const term = this._terminateWorkerRecord(record);
        const idleFlow = term.catch(noop);
        this._restartingPromise = idleFlow;
        void idleFlow.finally(() => {
          if (this._restartingPromise === idleFlow) {
            this._restartingPromise = null;
          }
          if (
            !this._shuttingDown &&
            !this._closed &&
            !this._unrecoverableError
          ) {
            this._pumpQueue();
          }
        });
      }, this.idleTimeoutMs);
      this._idleTimer.unref?.();
    }

    if (
      this._shuttingDown ||
      this._closed ||
      this._unrecoverableError ||
      this._activeTask !== null ||
      this._restartingPromise !== null ||
      this._queue.length === 0
    ) {
      return;
    }

    const record = this._currentWorker ?? this._spawnWorker();
    if (!record || record.terminating) return;

    const nextTask = this._queue.shift();
    if (!nextTask || nextTask.state !== 'queued') return;

    nextTask.state = 'active';
    nextTask.assignedGeneration = record.generation;
    this._activeTask = nextTask;

    if (record.ready) {
      this._writeTaskFrame(record, nextTask);
    }
  }
}

module.exports = {
  PythonBuffaloMWorkerController,
  PythonFaceWorkerError,
  loadPackagedBuffaloMManifest,
  PACKAGED_MANIFEST_PATH,
  PACKAGED_WORKER_SCRIPT_PATH,
  DEFAULT_MAX_IMAGE_BYTES,
  EXPECTED_EMBEDDING_DIM,
};
