export interface PythonBuffaloMWarmupResult {
  pid: number;
  wasLoaded: boolean;
  modelPackName: string;
  modelVersion: string;
  detectorModelVersion: string;
  preprocessVersion: string;
  detectorSha256: string;
  recognizerSha256: string;
  embeddingDim: number;
  nativeImportMs: number;
  coldLoadMs: number;
  detLoadMs: number;
  recLoadMs: number;
  intraThreads: number;
  rssBytes: number;
  embedding: null;
}

export type PythonBuffaloMAnalyzeStatus =
  | 'OK'
  | 'NO_FACE'
  | 'MULTI_FACE'
  | 'FACE_TOO_SMALL'
  | 'FACE_TOO_BLURRY'
  | 'FACE_POSE_INVALID'
  | 'LOW_DETECTION_SCORE';

export interface PythonBuffaloMAnalyzeQuality {
  detScore: number;
  bboxWidthPx: number;
  bboxHeightPx: number;
  faceAreaRatio: number;
  alignedLaplacianVar: number;
  headRollDeg: number;
  yawEyeRatio: number;
  estimatedPose: 'FRONT' | 'LEFT_SLIGHT' | 'RIGHT_SLIGHT' | 'EXTREME';
  rawEmbeddingNorm?: number;
}

export interface PythonBuffaloMAnalyzeResult {
  pid: number;
  status: PythonBuffaloMAnalyzeStatus;
  faceCount: number;
  modelPackName: string;
  modelVersion: string;
  detectorModelVersion: string;
  preprocessVersion: string;
  imageMeta: {
    format: string;
    byteLength: number;
    width: number;
    height: number;
    decodedPixels: number;
  };
  quality: PythonBuffaloMAnalyzeQuality | null;
  embeddingDim?: number;
  l2Norm?: number;
  embedding: Float32Array | null;
  rssBytes: number;
}

export interface PythonBuffaloMWorkerStats {
  workerGeneration: number;
  launcherPid: number | null;
  workerPid: number | null;
  workerReady: boolean;
  runtimeLoaded: boolean;
  hasLiveWorker: boolean;
  activeTaskCount: number;
  queuedCount: number;
  maxQueueSize: number;
  restartCount: number;
  terminatedCount: number;
  protocolErrorCount: number;
  spawnFailureCount: number;
  ignoredLateMessages: number;
  activeTimerCount: number;
  isShutdown: boolean;
}

export interface PythonBuffaloMWorkerOptions {
  pythonPath?: string;
  scriptPath?: string;
  manifestPath?: string;
  scriptArgs?: string[];
  workerEnv?: Record<string, string>;
  maxQueueSize?: number;
  defaultTimeoutMs?: number;
  startupTimeoutMs?: number;
  terminationTimeoutMs?: number;
  maxImageBytes?: number;
  eagerStart?: boolean;
  idleTimeoutMs?: number;
}

export declare class PythonFaceWorkerError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown });
}

export declare class PythonBuffaloMWorkerController {
  constructor(options?: PythonBuffaloMWorkerOptions);
  getStats(): PythonBuffaloMWorkerStats;
  warmup(options?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<PythonBuffaloMWarmupResult>;
  ping(options?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{ pid: number; loaded: boolean; embedding: null }>;
  analyzeJpeg(
    jpegBuffer: Buffer,
    options?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      maxBytes?: number;
      maxPixels?: number;
      requireJpeg?: boolean;
    },
  ): Promise<PythonBuffaloMAnalyzeResult>;
  submit(
    headerPayload: Record<string, unknown>,
    binaryPayload?: Buffer | null,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<Record<string, unknown>>;
  shutdown(): Promise<void>;
}

export declare const PACKAGED_MANIFEST_PATH: string;
export declare const PACKAGED_WORKER_SCRIPT_PATH: string;
export declare function loadPackagedBuffaloMManifest(
  manifestPath?: string,
): Record<string, unknown>;
