import {
  CameraGrantPurpose,
  CameraStationErrorCode,
  CheckinStatus,
  FACE_PHONE_SCAN_SPEC,
  FACE_PHONE_PRESENCE_SPEC,
  FaceRecognitionOutcomeCode,
  type CameraChallengeIssuedResponse,
  type CameraPhoneScanResponse,
} from '@gym/contracts';
import {
  PhoneCaptureValidationError,
  compressCanvasToVerifiedJpeg,
  computeScaledCaptureDimensions,
  extractCenterLumaAndSharpness,
  isPhoneVideoReady,
  type CaptureCanvasLike,
  type CaptureVideoSourceLike,
} from './phone-enrollment-capture';

export interface PreparedScanFrame {
  readonly blob: Blob;
  readonly byteLength: number;
  readonly width: number;
  readonly height: number;
  readonly qualityUsed: number;
  readonly sharpnessScore: number;
  readonly meanLuma: number;
  readonly lumaGrid: Float32Array;
}

export interface PendingScanEnvelope {
  readonly stationId: string;
  readonly deviceId: string;
  readonly requestId: string;
  challengeToken: string;
  /** Cleared to `null` once `maxUncertainFrameRetentionMs` elapses so raw JPEGs are never held indefinitely. */
  frameBlob: Blob | null;
  readonly lumaGrid: Float32Array;
  readonly createdAtMs: number;
  frameEvictedAtMs: number | null;
  uncertainAttempts: number;
  autoRetriesExhausted: boolean;
  refreshedChallengeOnce: boolean;
}

export type PhoneScanUiPhase =
  | 'IDLE'
  | 'WAITING_VISITOR'
  | 'CHECKING'
  | 'ACCEPTED'
  | 'REJECTED'
  | 'GUIDANCE'
  | 'RETRYING_NETWORK'
  | 'UNCERTAIN_RECOVERY';

export interface PhoneScanLoopStatusSnapshot {
  readonly phase: PhoneScanUiPhase;
  readonly message: string;
  readonly memberCode: string | null;
  readonly memberFullName: string | null;
  readonly lastOutcome: FaceRecognitionOutcomeCode | null;
  readonly checkinStatus: CheckinStatus | null;
  readonly inFlight: boolean;
  readonly pendingRequestId: string | null;
  readonly canRetrySameRequest: boolean;
}

const DEFINITIVE_GRANT_REVOCATION_CODES = new Set<string>([
  CameraStationErrorCode.AUTH_SESSION_REQUIRED,
  CameraStationErrorCode.AUTH_SESSION_INVALID,
  CameraStationErrorCode.CAMERA_GRANT_REQUIRED,
  CameraStationErrorCode.CAMERA_GRANT_INVALID,
  CameraStationErrorCode.CAMERA_GRANT_EXPIRED,
  CameraStationErrorCode.CAMERA_GRANT_REVOKED,
  CameraStationErrorCode.CAMERA_GRANT_PURPOSE_MISMATCH,
  CameraStationErrorCode.CAMERA_GRANT_DEVICE_MISMATCH,
  CameraStationErrorCode.CAMERA_GRANT_SESSION_MISMATCH,
  CameraStationErrorCode.CAMERA_GRANT_STATION_MISMATCH,
]);

function defaultCreateCanvas(): CaptureCanvasLike {
  return document.createElement('canvas') as unknown as CaptureCanvasLike;
}

function defaultWaitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createScanRequestId(
  getRandomBytes?: (size: number) => Uint8Array,
): string {
  const bytes = getRandomBytes
    ? getRandomBytes(12)
    : crypto.getRandomValues(new Uint8Array(12));
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `pscn_${hex}`;
}

export function computeLumaMeanAbsoluteDifference(
  left: Float32Array | null | undefined,
  right: Float32Array | null | undefined,
): number {
  if (!left || !right || left.length === 0 || left.length !== right.length) {
    return Number.POSITIVE_INFINITY;
  }
  let sum = 0;
  for (let i = 0; i < left.length; i++) {
    sum += Math.abs(left[i]! - right[i]!);
  }
  return sum / left.length;
}

/**
 * Scene-presence latch check: returns `true` for as long as the accepted visitor remains
 * stationary in front of the camera (`mad < departureMadThreshold`), regardless of elapsed
 * wall-clock time, so a visitor standing >60s/2min is never re-submitted for a second check-in.
 */
export function isPresenceStillStanding(params: {
  acceptedPresenceLumaGrid: Float32Array | null;
  currentLumaGrid: Float32Array;
  departureMadThreshold?: number;
}): boolean {
  if (!params.acceptedPresenceLumaGrid) {
    return false;
  }
  const mad = computeLumaMeanAbsoluteDifference(
    params.acceptedPresenceLumaGrid,
    params.currentLumaGrid,
  );
  return (
    mad <
    (params.departureMadThreshold ??
      FACE_PHONE_SCAN_SPEC.presenceDepartureMadThreshold)
  );
}

/**
 * Captures a single scan frame in TRUE UNMIRRORED orientation (even when `<video>` preview
 * uses CSS `-scale-x-100`), checks motion stability & clarity across two quick samples,
 * scales aspect-preserving (`<=960px` long edge, `<=1,000,000` pixels), and encodes JPEG.
 * Never creates persistent object URLs.
 */
export async function captureScanCompressedFrame(params: {
  video: CaptureVideoSourceLike | null | undefined;
  createCanvas?: () => CaptureCanvasLike;
  waitMs?: (ms: number) => Promise<void>;
  frameIntervalMs?: number;
}): Promise<PreparedScanFrame> {
  const { video } = params;
  if (!isPhoneVideoReady(video)) {
    throw new PhoneCaptureValidationError(
      'VIDEO_NOT_READY',
      'Camera đang chuẩn bị hình ảnh. Vui lòng giữ yên trong giây lát.',
    );
  }

  const createCanvas = params.createCanvas ?? defaultCreateCanvas;
  const waitMs = params.waitMs ?? defaultWaitMs;
  const intervalMs = params.frameIntervalMs ?? 70;

  const dims = computeScaledCaptureDimensions(
    video.videoWidth,
    video.videoHeight,
  );
  const probeLongEdge = 96;
  const probeScale = Math.min(
    1,
    probeLongEdge / Math.max(dims.width, dims.height),
  );
  const probeWidth = Math.max(24, Math.round(dims.width * probeScale));
  const probeHeight = Math.max(24, Math.round(dims.height * probeScale));

  const probeCanvas = createCanvas();
  probeCanvas.width = probeWidth;
  probeCanvas.height = probeHeight;
  const probeCtx = probeCanvas.getContext('2d');

  const frameCanvas = createCanvas();
  frameCanvas.width = dims.width;
  frameCanvas.height = dims.height;
  const frameCtx = frameCanvas.getContext('2d');

  if (!probeCtx || !frameCtx) {
    throw new PhoneCaptureValidationError(
      'JPEG_ENCODE_FAILED',
      'Trình duyệt không hỗ trợ bộ đệm xử lý khung hình.',
    );
  }

  probeCtx.drawImage(video, 0, 0, probeWidth, probeHeight);
  const metricsA = extractCenterLumaAndSharpness(
    probeCtx.getImageData(0, 0, probeWidth, probeHeight),
    null,
  );

  await waitMs(intervalMs);

  if (!isPhoneVideoReady(video)) {
    throw new PhoneCaptureValidationError(
      'VIDEO_NOT_READY',
      'Luồng camera đã tạm dừng.',
    );
  }

  // Draw unmirrored source pixels regardless of CSS mirror preview on <video>
  frameCtx.drawImage(video, 0, 0, dims.width, dims.height);
  probeCtx.drawImage(frameCanvas, 0, 0, probeWidth, probeHeight);
  const metricsB = extractCenterLumaAndSharpness(
    probeCtx.getImageData(0, 0, probeWidth, probeHeight),
    metricsA.lumaGrid,
  );

  if (!metricsB.usable) {
    throw new PhoneCaptureValidationError(
      metricsB.rejectCode ?? 'FRAME_TOO_BLURRY',
      metricsB.message ??
        'Hình ảnh chưa rõ nét. Mời hội viên giữ yên trước camera.',
    );
  }

  const { blob, qualityUsed } = await compressCanvasToVerifiedJpeg(frameCanvas);
  if (blob.size > FACE_PHONE_SCAN_SPEC.hardMaxFrameBytes) {
    throw new PhoneCaptureValidationError(
      'SAMPLE_BYTES_OUT_OF_RANGE',
      'Dung lượng khung hình vượt giới hạn 512 KiB.',
    );
  }

  return {
    blob,
    byteLength: blob.size,
    width: dims.width,
    height: dims.height,
    qualityUsed,
    sharpnessScore: metricsB.sharpnessScore,
    meanLuma: metricsB.meanLuma,
    lumaGrid: metricsB.lumaGrid,
  };
}

/**
 * Builds the strict binary `multipart/form-data` payload for `POST /checkins/camera/v2/scan`.
 * Never includes client-chosen `memberId`, `memberCode`, `embedding`, `modelVersion`, or `revision`.
 */
export function buildScanMultipartFormData(params: {
  stationId: string;
  deviceId: string;
  requestId: string;
  challengeToken: string;
  frameBlob: Blob;
}): FormData {
  const formData = new FormData();
  formData.append('stationId', params.stationId);
  formData.append('deviceId', params.deviceId);
  formData.append('requestId', params.requestId);
  formData.append('challengeToken', params.challengeToken);
  formData.append(
    FACE_PHONE_SCAN_SPEC.frameFieldName,
    params.frameBlob,
    'scan-frame.jpg',
  );
  return formData;
}

export interface ScanTransportErrorInfo {
  readonly status?: number;
  readonly code?: string;
  readonly message?: string;
  readonly isAbort?: boolean;
}

function readNestedErrorCode(container: unknown): string | undefined {
  if (!container || typeof container !== 'object' || !('code' in container)) {
    return undefined;
  }
  const raw = (container as { code?: unknown }).code;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function readNestedErrorMessage(container: unknown): string | undefined {
  if (
    !container ||
    typeof container !== 'object' ||
    !('message' in container)
  ) {
    return undefined;
  }
  const raw = (container as { message?: unknown }).message;
  if (typeof raw === 'string' && raw.length > 0) {
    return raw;
  }
  if (Array.isArray(raw)) {
    const joined = raw.filter((v) => typeof v === 'string').join(', ');
    return joined.length > 0 ? joined : undefined;
  }
  return undefined;
}

/**
 * Extracts structured HTTP status and error code from real `ApiClientError` (`err.details.code`),
 * direct error objects (`err.code`), or legacy transport wrappers (`err.data.code`).
 */
export function extractScanTransportError(
  err: unknown,
): ScanTransportErrorInfo {
  if (!err || typeof err !== 'object') {
    return { message: String(err ?? '') };
  }
  const rec = err as {
    name?: unknown;
    status?: unknown;
    code?: unknown;
    message?: unknown;
    details?: unknown;
    data?: unknown;
  };
  const name = typeof rec.name === 'string' ? rec.name : '';
  const status = typeof rec.status === 'number' ? rec.status : undefined;
  const directCode =
    typeof rec.code === 'string' && rec.code.length > 0 ? rec.code : undefined;
  const code =
    directCode ??
    readNestedErrorCode(rec.details) ??
    readNestedErrorCode(rec.data);
  const directMessage =
    typeof rec.message === 'string' && rec.message.length > 0
      ? rec.message
      : undefined;
  const message =
    directMessage ??
    readNestedErrorMessage(rec.details) ??
    readNestedErrorMessage(rec.data);

  return {
    status,
    code,
    message,
    isAbort: name === 'AbortError',
  };
}

export function isDefinitiveGrantInvalidationError(
  info: ScanTransportErrorInfo,
): boolean {
  if (info.code && DEFINITIVE_GRANT_REVOCATION_CODES.has(info.code)) {
    return true;
  }
  if (info.code === CameraStationErrorCode.CHALLENGE_INVALID_OR_EXPIRED) {
    return false;
  }
  return info.status === 401 || info.status === 403;
}

export function isUncertainRetryableScanError(
  info: ScanTransportErrorInfo,
): boolean {
  if (info.isAbort) {
    return false;
  }
  if (info.code === CameraStationErrorCode.CHALLENGE_INVALID_OR_EXPIRED) {
    // Even a renewed challenge can expire after an earlier attempt committed.
    return true;
  }
  if (info.status === undefined) {
    // Fetch network / socket drop (including post-commit TCP response loss)
    return true;
  }
  return (
    info.status === 408 ||
    info.status === 429 ||
    // Any server failure may occur after a committed check-in. Keep the same request.
    (info.status >= 500 && info.status <= 599)
  );
}

/** Low-resolution scene probe only; no JPEG encoding or network traffic. */
export function captureScanPresenceLuma(
  video: CaptureVideoSourceLike,
): Float32Array {
  const dims = computeScaledCaptureDimensions(
    video.videoWidth,
    video.videoHeight,
  );
  const scale = Math.min(1, 96 / Math.max(dims.width, dims.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(24, Math.round(dims.width * scale));
  canvas.height = Math.max(24, Math.round(dims.height * scale));
  try {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Scene probe unavailable');
    context.drawImage(
      video as HTMLVideoElement,
      0,
      0,
      canvas.width,
      canvas.height,
    );
    return extractCenterLumaAndSharpness(
      context.getImageData(0, 0, canvas.width, canvas.height),
      null,
    ).lumaGrid;
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export interface AutomaticPhoneScanControllerDeps {
  readonly stationId: string;
  readonly deviceId: string;
  readonly getVideo: () => CaptureVideoSourceLike | null;
  readonly isDocumentHidden?: () => boolean;
  readonly captureFrame?: (
    video: CaptureVideoSourceLike,
  ) => Promise<PreparedScanFrame>;
  readonly readPresenceLumaGrid?: (
    video: CaptureVideoSourceLike,
  ) => Float32Array;
  readonly probePresence?: (
    video: CaptureVideoSourceLike,
    signal: AbortSignal,
  ) => Promise<'PRESENT' | 'ABSENT' | 'PENDING' | 'UNAVAILABLE'>;
  readonly issueChallenge: (
    signal: AbortSignal,
  ) => Promise<CameraChallengeIssuedResponse>;
  readonly submitScanMultipart: (
    formData: FormData,
    signal: AbortSignal,
  ) => Promise<CameraPhoneScanResponse>;
  readonly onStatusChange: (status: PhoneScanLoopStatusSnapshot) => void;
  readonly onGrantInvalidated: (reasonMessage: string) => void;
  readonly now?: () => number;
  readonly scheduleTimer?: (fn: () => void, delayMs: number) => unknown;
  readonly clearScheduledTimer?: (handle: unknown) => void;
  readonly createRequestId?: () => string;
  readonly scanCadenceMs?: number;
  readonly acceptedDisplayHoldMs?: number;
  readonly rejectedDisplayHoldMs?: number;
  readonly departureMadThreshold?: number;
  readonly maxUncertainRetries?: number;
  readonly retryBaseBackoffMs?: number;
  readonly retryMaxBackoffMs?: number;
  readonly maxUncertainFrameRetentionMs?: number;
}

export interface AutomaticPhoneScanController {
  start(): void;
  stopAndAbort(): void;
  isRunning(): boolean;
  isInFlight(): boolean;
  isHaltedByUncertainty(): boolean;
  getPendingEnvelope(): PendingScanEnvelope | null;
  /**
   * Re-sends the exact unresolved `requestId` + `frameBlob` after uncertain retry exhaustion
   * (if within `maxUncertainFrameRetentionMs`), refreshing an expired one-use challenge if needed.
   */
  retryUnresolvedOperation(): Promise<boolean>;
  /**
   * Explicit operator reset after verifying the reception log when an uncertain scan outcome
   * cannot be resolved automatically. Latches current scene luma if a visitor is still standing.
   */
  acknowledgeUncertaintyAndReset(): Promise<void>;
  runSingleTickForTest(): Promise<void>;
}

/**
 * Single-flight automatic mobile scan loop controller:
 * - Never allows >1 scan request in flight.
 * - Reuses the exact `(requestId, challengeToken, frameBlob)` envelope across bounded uncertain
 *   retries; on retry exhaustion, halts safely in `UNCERTAIN_RECOVERY` rather than minting a new
 *   `requestId`/visit while the prior outcome is unknown, and evicts raw `frameBlob` after a bounded TTL.
 * - Latches scene luma after accepted check-in until genuine visitor departure (`mad >= threshold`)
 *   or `NO_FACE`, never re-submitting a stationary visitor solely because wall-clock time elapsed.
 * - Aborts active HTTP requests and cancels timers immediately on `stopAndAbort()` / hidden / revoke.
 */
export function createAutomaticPhoneScanController(
  deps: AutomaticPhoneScanControllerDeps,
): AutomaticPhoneScanController {
  const nowFn = deps.now ?? (() => Date.now());
  const scheduleTimer = deps.scheduleTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearScheduledTimer =
    deps.clearScheduledTimer ??
    ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const createReqId = deps.createRequestId ?? (() => createScanRequestId());
  const captureFrame =
    deps.captureFrame ?? ((video) => captureScanCompressedFrame({ video }));

  const cadenceMs = deps.scanCadenceMs ?? FACE_PHONE_SCAN_SPEC.scanCadenceMs;
  const acceptedHoldMs =
    deps.acceptedDisplayHoldMs ?? FACE_PHONE_SCAN_SPEC.acceptedDisplayHoldMs;
  const rejectedHoldMs =
    deps.rejectedDisplayHoldMs ?? FACE_PHONE_SCAN_SPEC.rejectedDisplayHoldMs;
  const departureMadThreshold =
    deps.departureMadThreshold ??
    FACE_PHONE_SCAN_SPEC.presenceDepartureMadThreshold;
  const maxRetries =
    deps.maxUncertainRetries ?? FACE_PHONE_SCAN_SPEC.maxUncertainRetries;
  const baseBackoffMs =
    deps.retryBaseBackoffMs ?? FACE_PHONE_SCAN_SPEC.retryBaseBackoffMs;
  const maxBackoffMs =
    deps.retryMaxBackoffMs ?? FACE_PHONE_SCAN_SPEC.retryMaxBackoffMs;
  const frameRetentionMs =
    deps.maxUncertainFrameRetentionMs ??
    FACE_PHONE_SCAN_SPEC.maxUncertainFrameRetentionMs;

  let running = false;
  let inFlight = false;
  let timerHandle: unknown = null;
  let frameEvictionTimerHandle: unknown = null;
  let activeAbortController: AbortController | null = null;
  let pendingEnvelope: PendingScanEnvelope | null = null;
  let holdUntilMs = 0;
  let acceptedPresenceLumaGrid: Float32Array | null = null;
  let lastSnapshot: PhoneScanLoopStatusSnapshot = {
    phase: 'IDLE',
    message: 'Bấm bật camera để bắt đầu quét tự động.',
    memberCode: null,
    memberFullName: null,
    lastOutcome: null,
    checkinStatus: null,
    inFlight: false,
    pendingRequestId: null,
    canRetrySameRequest: false,
  };

  const emitStatus = (patch: Partial<PhoneScanLoopStatusSnapshot>) => {
    const canRetrySame = Boolean(
      pendingEnvelope &&
      pendingEnvelope.autoRetriesExhausted &&
      pendingEnvelope.frameBlob !== null,
    );
    lastSnapshot = {
      ...lastSnapshot,
      ...patch,
      inFlight,
      pendingRequestId: pendingEnvelope?.requestId ?? null,
      canRetrySameRequest:
        patch.canRetrySameRequest !== undefined
          ? patch.canRetrySameRequest
          : canRetrySame,
    };
    deps.onStatusChange(lastSnapshot);
  };

  const cancelTimer = () => {
    if (timerHandle !== null) {
      clearScheduledTimer(timerHandle);
      timerHandle = null;
    }
  };

  const cancelFrameEvictionTimer = () => {
    if (frameEvictionTimerHandle !== null) {
      clearScheduledTimer(frameEvictionTimerHandle);
      frameEvictionTimerHandle = null;
    }
  };

  const evictExpiredUncertainFrameIfNeeded = (
    currentNowMs: number,
  ): boolean => {
    if (!pendingEnvelope || pendingEnvelope.frameBlob === null) {
      return false;
    }
    if (currentNowMs - pendingEnvelope.createdAtMs < frameRetentionMs) {
      return false;
    }
    pendingEnvelope.frameBlob = null;
    pendingEnvelope.frameEvictedAtMs = currentNowMs;
    cancelFrameEvictionTimer();
    if (pendingEnvelope.autoRetriesExhausted) {
      emitStatus({
        phase: 'UNCERTAIN_RECOVERY',
        message:
          'Lượt quét trước bị mất phản hồi quá thời hạn giữ ảnh tạm. Vui lòng kiểm tra màn hình lễ tân trước khi tiếp tục.',
        canRetrySameRequest: false,
      });
    }
    return true;
  };

  const armFrameEvictionTimer = (envelope: PendingScanEnvelope) => {
    cancelFrameEvictionTimer();
    const remainingMs = Math.max(
      1,
      envelope.createdAtMs + frameRetentionMs - nowFn(),
    );
    frameEvictionTimerHandle = scheduleTimer(() => {
      frameEvictionTimerHandle = null;
      evictExpiredUncertainFrameIfNeeded(nowFn());
    }, remainingMs);
  };

  const scheduleNext = (delayMs: number) => {
    cancelTimer();
    if (!running) return;
    if (pendingEnvelope?.autoRetriesExhausted) {
      // Do not schedule automatic ticks while halted on an unresolved uncertain operation.
      return;
    }
    timerHandle = scheduleTimer(
      () => {
        timerHandle = null;
        void tick();
      },
      Math.max(0, delayMs),
    );
  };

  const stopAndAbort = () => {
    running = false;
    cancelTimer();
    if (activeAbortController) {
      activeAbortController.abort();
      activeAbortController = null;
    }
    inFlight = false;
    // Evict any expired frame immediately; if still within retention, arm bounded eviction so raw bytes never linger.
    if (pendingEnvelope) {
      if (
        !evictExpiredUncertainFrameIfNeeded(nowFn()) &&
        pendingEnvelope.frameBlob
      ) {
        armFrameEvictionTimer(pendingEnvelope);
      }
    } else {
      cancelFrameEvictionTimer();
    }
  };

  const submitEnvelopeOnce = async (
    envelope: PendingScanEnvelope,
    signal: AbortSignal,
  ): Promise<CameraPhoneScanResponse> => {
    if (!envelope.frameBlob) {
      throw new Error('Uncertain scan frame bytes were already evicted.');
    }
    const formData = buildScanMultipartFormData({
      stationId: envelope.stationId,
      deviceId: envelope.deviceId,
      requestId: envelope.requestId,
      challengeToken: envelope.challengeToken,
      frameBlob: envelope.frameBlob,
    });
    return deps.submitScanMultipart(formData, signal);
  };

  const handleScanResponse = (
    res: CameraPhoneScanResponse,
    capturedLumaGrid: Float32Array,
    completedNowMs: number,
  ): number => {
    if (res.outcome === FaceRecognitionOutcomeCode.MATCHED_MEMBER) {
      if (res.checkinStatus === CheckinStatus.ACCEPTED) {
        holdUntilMs = completedNowMs + acceptedHoldMs;
        acceptedPresenceLumaGrid = Float32Array.from(capturedLumaGrid);
        emitStatus({
          phase: 'ACCEPTED',
          message: res.message || 'Đã ghi nhận check-in. Mời hội viên vào tập.',
          memberCode: res.memberCode,
          memberFullName: res.memberFullName,
          lastOutcome: res.outcome,
          checkinStatus: CheckinStatus.ACCEPTED,
        });
        return acceptedHoldMs;
      }

      holdUntilMs = completedNowMs + rejectedHoldMs;
      acceptedPresenceLumaGrid = null;
      emitStatus({
        phase: 'REJECTED',
        message:
          res.rejectionReason ||
          res.message ||
          'Chưa đủ điều kiện vào tập. Vui lòng liên hệ lễ tân.',
        memberCode: res.memberCode,
        memberFullName: res.memberFullName,
        lastOutcome: res.outcome,
        checkinStatus: CheckinStatus.REJECTED,
      });
      return rejectedHoldMs;
    }

    if (res.outcome === FaceRecognitionOutcomeCode.NO_FACE) {
      acceptedPresenceLumaGrid = null;
      emitStatus({
        phase: 'WAITING_VISITOR',
        message: 'Mời hội viên đứng vào khung hình để tự động check-in.',
        memberCode: null,
        memberFullName: null,
        lastOutcome: res.outcome,
        checkinStatus: null,
      });
      return cadenceMs;
    }

    acceptedPresenceLumaGrid = null;
    const guidanceHoldMs = Math.min(2_200, rejectedHoldMs);
    holdUntilMs = completedNowMs + guidanceHoldMs;
    emitStatus({
      phase: 'GUIDANCE',
      message:
        res.message ||
        'Mời hội viên nhìn thẳng vào camera hoặc liên hệ lễ tân.',
      memberCode: null,
      memberFullName: null,
      lastOutcome: res.outcome,
      checkinStatus: null,
    });
    return guidanceHoldMs;
  };

  const enterUncertainRecoveryHold = (currentNowMs: number) => {
    if (!pendingEnvelope) return;
    pendingEnvelope.autoRetriesExhausted = true;
    evictExpiredUncertainFrameIfNeeded(currentNowMs);
    if (pendingEnvelope.frameBlob !== null) {
      armFrameEvictionTimer(pendingEnvelope);
      emitStatus({
        phase: 'UNCERTAIN_RECOVERY',
        message:
          'Mất phản hồi mạng nên chưa xác nhận được kết quả lượt vừa quét. Bấm kiểm tra lại lượt vừa quét hoặc đối chiếu tại quầy.',
        canRetrySameRequest: true,
      });
    } else {
      emitStatus({
        phase: 'UNCERTAIN_RECOVERY',
        message:
          'Lượt quét trước bị mất phản hồi quá thời hạn giữ ảnh tạm. Vui lòng kiểm tra màn hình lễ tân trước khi tiếp tục.',
        canRetrySameRequest: false,
      });
    }
  };

  let nextFallbackAtMs = 0;
  let consecutiveAbsentTicks = 0;

  const tick = async (): Promise<void> => {
    if (!running || inFlight) {
      return;
    }
    if (deps.isDocumentHidden?.()) {
      stopAndAbort();
      return;
    }

    const tickStartMs = nowFn();
    evictExpiredUncertainFrameIfNeeded(tickStartMs);

    // Never silently mint a new requestId/visit while an earlier uncertain operation is unresolved.
    if (pendingEnvelope?.autoRetriesExhausted) {
      return;
    }

    if (pendingEnvelope && pendingEnvelope.frameBlob === null) {
      enterUncertainRecoveryHold(tickStartMs);
      return;
    }

    if (!pendingEnvelope && tickStartMs < holdUntilMs) {
      scheduleNext(holdUntilMs - tickStartMs);
      return;
    }

    const video = deps.getVideo();
    if (!pendingEnvelope && !isPhoneVideoReady(video)) {
      emitStatus({
        phase: 'WAITING_VISITOR',
        message: 'Đang chờ khung hình camera sẵn sàng…',
      });
      scheduleNext(cadenceMs);
      return;
    }

    inFlight = true;
    const abortController = new AbortController();
    activeAbortController = abortController;
    let nextDelayMs = cadenceMs;

    try {
      if (!pendingEnvelope) {
        if (deps.probePresence) {
          let presence: 'PRESENT' | 'ABSENT' | 'PENDING' | 'UNAVAILABLE';
          try {
            presence = await deps.probePresence(video!, abortController.signal);
          } catch {
            presence = 'UNAVAILABLE';
          }
          if (!running || abortController.signal.aborted) return;
          consecutiveAbsentTicks =
            presence === 'ABSENT' ? consecutiveAbsentTicks + 1 : 0;
          if (
            presence === 'ABSENT' &&
            consecutiveAbsentTicks >= 2 &&
            acceptedPresenceLumaGrid
          ) {
            try {
              const scene = (
                deps.readPresenceLumaGrid ?? captureScanPresenceLuma
              )(video!);
              // A stable empty scene can release the latch; a detector miss on the same face cannot.
              if (
                scene.length === acceptedPresenceLumaGrid.length &&
                computeLumaMeanAbsoluteDifference(
                  acceptedPresenceLumaGrid,
                  scene,
                ) >= departureMadThreshold
              ) {
                acceptedPresenceLumaGrid = null;
              }
            } catch {
              /* Preserve the latch if a local scene probe fails. */
            }
          }
          if (presence === 'ABSENT' || presence === 'PENDING') {
            nextDelayMs =
              presence === 'ABSENT'
                ? FACE_PHONE_PRESENCE_SPEC.emptyPollMs
                : FACE_PHONE_PRESENCE_SPEC.confirmPollMs;
            // Keep the accepted-scene latch: a detector miss must not create another visit.
            emitStatus({
              phase: 'WAITING_VISITOR',
              message:
                presence === 'ABSENT'
                  ? 'Mời hội viên tiếp theo nhìn vào camera.'
                  : 'Mời giữ yên khuôn mặt trong khung hình.',
              memberCode: null,
              memberFullName: null,
              checkinStatus: null,
            });
            return;
          }
          if (presence === 'UNAVAILABLE') {
            nextDelayMs = FACE_PHONE_PRESENCE_SPEC.fallbackPollMs;
            if (nowFn() < nextFallbackAtMs) return;
            nextFallbackAtMs =
              nowFn() + FACE_PHONE_PRESENCE_SPEC.fallbackPollMs;
          }
        }
        let captured: PreparedScanFrame;
        try {
          captured = await captureFrame(video!);
        } catch (captureErr) {
          if (!running || abortController.signal.aborted) return;
          const msg =
            captureErr instanceof PhoneCaptureValidationError
              ? captureErr.message
              : 'Mời giữ yên khuôn mặt trong khung dẫn.';
          if (nowFn() >= holdUntilMs && !acceptedPresenceLumaGrid) {
            emitStatus({
              phase: 'GUIDANCE',
              message: msg,
              memberCode: null,
              memberFullName: null,
              checkinStatus: null,
            });
          }
          return;
        }

        if (!running || abortController.signal.aborted) return;

        // Scene-presence latch: never re-submit a stationary accepted visitor even after 60s/2min+.
        // Only clear once the scene genuinely changes (visitor departs or new visitor enters).
        if (
          isPresenceStillStanding({
            acceptedPresenceLumaGrid,
            currentLumaGrid: captured.lumaGrid,
            departureMadThreshold,
          })
        ) {
          if (
            nowFn() >= holdUntilMs &&
            lastSnapshot.phase !== 'WAITING_VISITOR'
          ) {
            emitStatus({
              phase: 'WAITING_VISITOR',
              message:
                'Đã ghi nhận lượt vào tập. Mời hội viên di chuyển qua cổng để đón khách tiếp theo.',
              memberCode: null,
              memberFullName: null,
              checkinStatus: null,
            });
          }
          return;
        }
        acceptedPresenceLumaGrid = null;

        emitStatus({
          phase: 'CHECKING',
          message: 'Đang xác nhận khuôn mặt…',
        });

        const issuedChallenge = await deps.issueChallenge(
          abortController.signal,
        );
        if (!running || abortController.signal.aborted) return;
        if (issuedChallenge.purpose !== CameraGrantPurpose.SCAN) {
          stopAndAbort();
          deps.onGrantInvalidated(
            'Trạm điện thoại không ở chế độ quét ra vào. Vui lòng ghép nối lại tại quầy.',
          );
          return;
        }

        const createdMs = nowFn();
        pendingEnvelope = {
          stationId: deps.stationId,
          deviceId: deps.deviceId,
          requestId: createReqId(),
          challengeToken: issuedChallenge.challengeToken,
          frameBlob: captured.blob,
          lumaGrid: Float32Array.from(captured.lumaGrid),
          createdAtMs: createdMs,
          frameEvictedAtMs: null,
          uncertainAttempts: 0,
          autoRetriesExhausted: false,
          refreshedChallengeOnce: false,
        };
        armFrameEvictionTimer(pendingEnvelope);
      } else {
        emitStatus({
          phase: 'RETRYING_NETWORK',
          message: 'Đang xác nhận lại lượt vừa quét…',
        });
      }

      const activeEnvelope = pendingEnvelope;
      let response: CameraPhoneScanResponse;
      try {
        response = await submitEnvelopeOnce(
          activeEnvelope,
          abortController.signal,
        );
      } catch (submitErr) {
        const info = extractScanTransportError(submitErr);
        const challengeReusableRefresh =
          (info.code === CameraStationErrorCode.CHALLENGE_INVALID_OR_EXPIRED ||
            info.code === CameraStationErrorCode.CHALLENGE_ALREADY_USED) &&
          !activeEnvelope.refreshedChallengeOnce &&
          activeEnvelope.frameBlob !== null &&
          running &&
          !abortController.signal.aborted;

        if (challengeReusableRefresh) {
          // Preserve exact requestId + frameBlob while refreshing expired/spent one-use challenge once
          const freshChallenge = await deps.issueChallenge(
            abortController.signal,
          );
          activeEnvelope.challengeToken = freshChallenge.challengeToken;
          activeEnvelope.refreshedChallengeOnce = true;
          response = await submitEnvelopeOnce(
            activeEnvelope,
            abortController.signal,
          );
        } else {
          throw submitErr;
        }
      }

      if (!running || abortController.signal.aborted) return;

      const resolvedLumaGrid = activeEnvelope.lumaGrid;
      pendingEnvelope = null;
      cancelFrameEvictionTimer();
      nextDelayMs = handleScanResponse(response, resolvedLumaGrid, nowFn());
    } catch (err) {
      if (!running || abortController.signal.aborted) {
        return;
      }
      const info = extractScanTransportError(err);

      if (isDefinitiveGrantInvalidationError(info)) {
        pendingEnvelope = null;
        cancelFrameEvictionTimer();
        stopAndAbort();
        deps.onGrantInvalidated(
          'Phiên ghép nối điện thoại đã hết hạn hoặc được thu hồi tại quầy. Vui lòng nhập mã mới.',
        );
        return;
      }

      if (pendingEnvelope && isUncertainRetryableScanError(info)) {
        const failNowMs = nowFn();
        evictExpiredUncertainFrameIfNeeded(failNowMs);

        if (
          pendingEnvelope.frameBlob !== null &&
          pendingEnvelope.uncertainAttempts < maxRetries
        ) {
          pendingEnvelope.uncertainAttempts += 1;
          const backoff = Math.min(
            maxBackoffMs,
            baseBackoffMs * Math.pow(2, pendingEnvelope.uncertainAttempts - 1),
          );
          nextDelayMs = backoff;
          emitStatus({
            phase: 'RETRYING_NETWORK',
            message: 'Kết nối chập chờn, đang tự gửi lại lượt vừa quét…',
          });
        } else {
          // Bounded automatic retry cap reached: hold unresolved requestId in UNCERTAIN_RECOVERY
          // so we NEVER silently mint a new requestId/visit while prior commit status is unknown!
          enterUncertainRecoveryHold(failNowMs);
        }
      } else {
        // Definitive non-retryable 4xx response from server (e.g. validation or stale replay refusal):
        // server authoritatively answered this requestId, so clear envelope and resume clean frame.
        pendingEnvelope = null;
        cancelFrameEvictionTimer();
        nextDelayMs = rejectedHoldMs;
        emitStatus({
          phase: 'GUIDANCE',
          message:
            info.message ||
            'Không xử lý được khung hình vừa rồi. Mời giữ yên để quét lại.',
          memberCode: null,
          memberFullName: null,
          checkinStatus: null,
        });
      }
    } finally {
      if (activeAbortController === abortController) {
        activeAbortController = null;
      }
      inFlight = false;
      if (running && !pendingEnvelope?.autoRetriesExhausted) {
        scheduleNext(nextDelayMs);
      }
    }
  };

  return {
    start() {
      if (running) return;
      running = true;
      if (pendingEnvelope?.autoRetriesExhausted) {
        enterUncertainRecoveryHold(nowFn());
        return;
      }
      emitStatus({
        phase: 'WAITING_VISITOR',
        message: 'Mời hội viên đứng vào khung hình để tự động check-in.',
        memberCode: null,
        memberFullName: null,
        checkinStatus: null,
      });
      scheduleNext(0);
    },
    stopAndAbort,
    isRunning: () => running,
    isInFlight: () => inFlight,
    isHaltedByUncertainty: () => Boolean(pendingEnvelope?.autoRetriesExhausted),
    getPendingEnvelope: () => pendingEnvelope,
    async retryUnresolvedOperation(): Promise<boolean> {
      if (!pendingEnvelope) {
        return false;
      }
      const retryNowMs = nowFn();
      evictExpiredUncertainFrameIfNeeded(retryNowMs);
      if (!pendingEnvelope.frameBlob) {
        enterUncertainRecoveryHold(retryNowMs);
        return false;
      }
      running = true;
      cancelTimer();
      pendingEnvelope.autoRetriesExhausted = false;
      pendingEnvelope.refreshedChallengeOnce = false;
      pendingEnvelope.uncertainAttempts = maxRetries;
      await tick();
      return pendingEnvelope === null;
    },
    async acknowledgeUncertaintyAndReset(): Promise<void> {
      cancelTimer();
      cancelFrameEvictionTimer();
      const video = deps.getVideo();
      if (isPhoneVideoReady(video)) {
        try {
          const probe = await captureFrame(video!);
          acceptedPresenceLumaGrid = Float32Array.from(probe.lumaGrid);
        } catch {
          acceptedPresenceLumaGrid = null;
        }
      } else {
        acceptedPresenceLumaGrid = null;
      }
      pendingEnvelope = null;
      if (running) {
        emitStatus({
          phase: 'WAITING_VISITOR',
          message:
            'Đã xác nhận đối chiếu tại quầy. Mời hội viên tiếp theo vào khung hình.',
          memberCode: null,
          memberFullName: null,
          checkinStatus: null,
          canRetrySameRequest: false,
        });
        scheduleNext(cadenceMs);
      }
    },
    async runSingleTickForTest() {
      running = true;
      cancelTimer();
      await tick();
      cancelTimer();
    },
  };
}
