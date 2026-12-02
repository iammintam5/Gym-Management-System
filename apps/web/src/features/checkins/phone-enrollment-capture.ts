import {
  EnrollmentCapturePose,
  FACE_ENROLLMENT_SAMPLE_RULES,
  FACE_PHONE_COMPRESSION_SPEC,
} from '@gym/contracts';

export interface PhoneCapturePoseStep {
  readonly ordinal: 1 | 2 | 3;
  readonly pose: EnrollmentCapturePose;
  readonly label: string;
  readonly instruction: string;
}

export const PHONE_CAPTURE_POSE_STEPS: readonly PhoneCapturePoseStep[] = [
  {
    ordinal: 1,
    pose: EnrollmentCapturePose.FRONT,
    label: 'Chính diện',
    instruction:
      'Nhìn thẳng vào camera trước, giữ khuôn mặt nằm trọn trong khung dẫn.',
  },
  {
    ordinal: 2,
    pose: EnrollmentCapturePose.LEFT_SLIGHT,
    label: 'Nghiêng nhẹ trái',
    instruction: 'Xoay nhẹ mặt sang trái khoảng 10–15°, vẫn giữ rõ cả hai mắt.',
  },
  {
    ordinal: 3,
    pose: EnrollmentCapturePose.RIGHT_SLIGHT,
    label: 'Nghiêng nhẹ phải',
    instruction:
      'Xoay nhẹ mặt sang phải khoảng 10–15°, giữ yên điện thoại khi bấm chụp.',
  },
] as const;

export type PhoneCompressionRejectCode =
  | 'VIDEO_NOT_READY'
  | 'FRAME_DIMENSIONS_TOO_SMALL'
  | 'FRAME_TOO_DARK'
  | 'FRAME_OVEREXPOSED'
  | 'FRAME_TOO_BLURRY'
  | 'FRAME_UNSTABLE_MOTION'
  | 'JPEG_ENCODE_FAILED'
  | 'SAMPLE_BYTES_OUT_OF_RANGE'
  | 'MULTIPART_BATCH_TOO_LARGE';

export class PhoneCaptureValidationError extends Error {
  constructor(
    public readonly code: PhoneCompressionRejectCode,
    message: string,
  ) {
    super(message);
    this.name = 'PhoneCaptureValidationError';
  }
}

export interface CaptureVideoSourceLike {
  readonly readyState: number;
  readonly videoWidth: number;
  readonly videoHeight: number;
  readonly ended?: boolean;
}

export interface CaptureImageDataLike {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export interface CaptureCanvasContext2DLike {
  drawImage(
    source: unknown,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
  getImageData(
    sx: number,
    sy: number,
    sw: number,
    sh: number,
  ): CaptureImageDataLike;
}

export interface CaptureCanvasLike {
  width: number;
  height: number;
  getContext(contextId: '2d'): CaptureCanvasContext2DLike | null;
  toBlob(
    callback: (blob: Blob | null) => void,
    type?: string,
    quality?: number,
  ): void;
}

export interface PreparedPhoneCaptureSample {
  readonly ordinal: number;
  readonly pose: EnrollmentCapturePose;
  readonly blob: Blob;
  readonly byteLength: number;
  readonly width: number;
  readonly height: number;
  readonly qualityUsed: number;
  readonly sharpnessScore: number;
  readonly meanLuma: number;
  readonly previewUrl: string;
}

export interface ScaledDimensions {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

export interface FrameQualityMetrics {
  readonly usable: boolean;
  readonly rejectCode: PhoneCompressionRejectCode | null;
  readonly message: string | null;
  readonly meanLuma: number;
  readonly sharpnessScore: number;
  readonly motionDelta: number;
  readonly lumaGrid: Float32Array;
}

const MIN_DARK_LUMA = 24;
const MAX_BRIGHT_LUMA = 246;
const MIN_SHARPNESS_LAPLACIAN_VAR = 12;
const MAX_FRAME_MOTION_MAD = 18;
const MIN_VALID_JPEG_BYTES = 1024;
const MULTIPART_PART_HEADER_OVERHEAD_BYTES = 320;
const MULTIPART_BASE_METADATA_OVERHEAD_BYTES = 1536;

function defaultCreateCanvas(): CaptureCanvasLike {
  return document.createElement('canvas') as unknown as CaptureCanvasLike;
}

function defaultWaitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isPhoneVideoReady(
  video: CaptureVideoSourceLike | null | undefined,
): video is CaptureVideoSourceLike {
  return Boolean(
    video &&
    !video.ended &&
    video.readyState >= 2 &&
    video.videoWidth > 0 &&
    video.videoHeight > 0,
  );
}

/**
 * Scales source dimensions preserving exact aspect ratio while enforcing:
 * - max long edge <= 960px
 * - total decoded pixels <= 1,000,000
 * - minimum short edge >= 112px (never shrinks usable faces into tiny thumbnails)
 */
export function computeScaledCaptureDimensions(
  sourceWidth: number,
  sourceHeight: number,
): ScaledDimensions {
  if (
    !Number.isFinite(sourceWidth) ||
    !Number.isFinite(sourceHeight) ||
    sourceWidth < FACE_PHONE_COMPRESSION_SPEC.minImageDimensionPx ||
    sourceHeight < FACE_PHONE_COMPRESSION_SPEC.minImageDimensionPx
  ) {
    throw new PhoneCaptureValidationError(
      'FRAME_DIMENSIONS_TOO_SMALL',
      'Độ phân giải khung hình camera quá nhỏ để trích xuất khuôn mặt rõ nét.',
    );
  }

  const longEdge = Math.max(sourceWidth, sourceHeight);
  const scaleByLongEdge = FACE_PHONE_COMPRESSION_SPEC.maxLongEdgePx / longEdge;
  const scaleByPixels = Math.sqrt(
    FACE_PHONE_COMPRESSION_SPEC.hardMaxDecodedPixels /
      (sourceWidth * sourceHeight),
  );
  const scale = Math.min(1, scaleByLongEdge, scaleByPixels);

  const width = Math.max(1, Math.floor(sourceWidth * scale));
  const height = Math.max(1, Math.floor(sourceHeight * scale));

  if (
    width < FACE_PHONE_COMPRESSION_SPEC.minImageDimensionPx ||
    height < FACE_PHONE_COMPRESSION_SPEC.minImageDimensionPx ||
    width * height > FACE_PHONE_COMPRESSION_SPEC.hardMaxDecodedPixels ||
    Math.max(width, height) > FACE_PHONE_COMPRESSION_SPEC.maxLongEdgePx
  ) {
    throw new PhoneCaptureValidationError(
      'FRAME_DIMENSIONS_TOO_SMALL',
      'Tỷ lệ khung hình camera không phù hợp để giữ khuôn mặt đủ rõ nét.',
    );
  }

  return { width, height, scale };
}

export function extractCenterLumaAndSharpness(
  imageData: CaptureImageDataLike,
  previousLumaGrid?: Float32Array | null,
): FrameQualityMetrics {
  const { width, height, data } = imageData;
  const totalPixels = width * height;
  const lumaGrid = new Float32Array(totalPixels);

  let lumaSum = 0;
  for (let i = 0; i < totalPixels; i++) {
    const base = i * 4;
    const r = data[base] ?? 0;
    const g = data[base + 1] ?? 0;
    const b = data[base + 2] ?? 0;
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    lumaGrid[i] = y;
    lumaSum += y;
  }
  const meanLuma = totalPixels > 0 ? lumaSum / totalPixels : 0;

  // Measure discrete Laplacian variance over central 60% portrait ROI where face sits
  const x0 = Math.max(1, Math.floor(width * 0.2));
  const x1 = Math.min(width - 2, Math.ceil(width * 0.8));
  const y0 = Math.max(1, Math.floor(height * 0.15));
  const y1 = Math.min(height - 2, Math.ceil(height * 0.85));

  let lapSum = 0;
  let lapSqSum = 0;
  let lapCount = 0;
  for (let y = y0; y <= y1; y++) {
    const rowOffset = y * width;
    for (let x = x0; x <= x1; x++) {
      const idx = rowOffset + x;
      const center = lumaGrid[idx]!;
      const lap =
        lumaGrid[idx - width]! +
        lumaGrid[idx + width]! +
        lumaGrid[idx - 1]! +
        lumaGrid[idx + 1]! -
        4 * center;
      lapSum += lap;
      lapSqSum += lap * lap;
      lapCount += 1;
    }
  }

  const lapMean = lapCount > 0 ? lapSum / lapCount : 0;
  const sharpnessScore =
    lapCount > 0 ? Math.max(0, lapSqSum / lapCount - lapMean * lapMean) : 0;

  let motionDelta = 0;
  if (previousLumaGrid && previousLumaGrid.length === totalPixels) {
    let diffSum = 0;
    for (let i = 0; i < totalPixels; i++) {
      diffSum += Math.abs(lumaGrid[i]! - previousLumaGrid[i]!);
    }
    motionDelta = totalPixels > 0 ? diffSum / totalPixels : 0;
  }

  if (meanLuma < MIN_DARK_LUMA) {
    return {
      usable: false,
      rejectCode: 'FRAME_TOO_DARK',
      message:
        'Khung hình quá tối. Vui lòng hướng mặt về nơi đủ sáng trước khi chụp.',
      meanLuma,
      sharpnessScore,
      motionDelta,
      lumaGrid,
    };
  }

  if (meanLuma > MAX_BRIGHT_LUMA) {
    return {
      usable: false,
      rejectCode: 'FRAME_OVEREXPOSED',
      message:
        'Khung hình bị chói sáng. Vui lòng tránh đứng ngược nguồn sáng mạnh.',
      meanLuma,
      sharpnessScore,
      motionDelta,
      lumaGrid,
    };
  }

  if (motionDelta > MAX_FRAME_MOTION_MAD) {
    return {
      usable: false,
      rejectCode: 'FRAME_UNSTABLE_MOTION',
      message:
        'Khung hình đang rung hoặc chuyển động. Vui lòng giữ yên điện thoại rồi chụp lại.',
      meanLuma,
      sharpnessScore,
      motionDelta,
      lumaGrid,
    };
  }

  if (sharpnessScore < MIN_SHARPNESS_LAPLACIAN_VAR) {
    return {
      usable: false,
      rejectCode: 'FRAME_TOO_BLURRY',
      message:
        'Ảnh chưa đủ độ nét. Vui lòng giữ yên khuôn mặt trong khung dẫn rồi bấm chụp.',
      meanLuma,
      sharpnessScore,
      motionDelta,
      lumaGrid,
    };
  }

  return {
    usable: true,
    rejectCode: null,
    message: null,
    meanLuma,
    sharpnessScore,
    motionDelta,
    lumaGrid,
  };
}

async function encodeCanvasToBlob(
  canvas: CaptureCanvasLike,
  mimeType: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

async function hasValidJpegMagicBytes(blob: Blob): Promise<boolean> {
  if (blob.size < 4) return false;
  const header = new Uint8Array(await blob.slice(0, 3).arrayBuffer());
  return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
}

/**
 * Compresses an already-scaled unmirrored canvas to JPEG starting at quality 0.85,
 * stepping within [0.85, 0.82, 0.80] ONLY when byte size exceeds the 200 KiB soft target.
 * Never lowers quality below 0.80 and never shrinks dimensions to force smaller bytes.
 */
export async function compressCanvasToVerifiedJpeg(
  canvas: CaptureCanvasLike,
): Promise<{ blob: Blob; qualityUsed: number }> {
  const steps = FACE_PHONE_COMPRESSION_SPEC.qualityCandidates;
  const expectedMime = FACE_ENROLLMENT_SAMPLE_RULES.allowedContentType;
  let lastValidBlob: Blob | null = null;
  let lastQuality: number = FACE_PHONE_COMPRESSION_SPEC.initialJpegQuality;

  for (const quality of steps) {
    const candidate = await encodeCanvasToBlob(canvas, expectedMime, quality);
    if (
      !candidate ||
      candidate.type !== expectedMime ||
      !(await hasValidJpegMagicBytes(candidate))
    ) {
      throw new PhoneCaptureValidationError(
        'JPEG_ENCODE_FAILED',
        'Trình duyệt không thể xuất ảnh định dạng JPEG chuẩn. Vui lòng thử chụp lại.',
      );
    }

    lastValidBlob = candidate;
    lastQuality = quality;

    if (candidate.size <= FACE_PHONE_COMPRESSION_SPEC.targetMaxBytes) {
      break;
    }
  }

  if (
    !lastValidBlob ||
    lastValidBlob.size < MIN_VALID_JPEG_BYTES ||
    lastValidBlob.size > FACE_PHONE_COMPRESSION_SPEC.hardMaxSampleBytes
  ) {
    throw new PhoneCaptureValidationError(
      'SAMPLE_BYTES_OUT_OF_RANGE',
      lastValidBlob &&
        lastValidBlob.size > FACE_PHONE_COMPRESSION_SPEC.hardMaxSampleBytes
        ? 'Dung lượng ảnh vượt mức tối đa 512 KiB. Vui lòng chọn nền gọn hơn và chụp lại.'
        : 'Dữ liệu ảnh thu được không hợp lệ. Vui lòng chụp lại.',
    );
  }

  return {
    blob: lastValidBlob,
    qualityUsed: lastQuality,
  };
}

/**
 * Captures 2 consecutive frames from the front camera in TRUE UNMIRRORED pixel orientation
 * (even when the `<video>` preview uses CSS `-scale-x-100`), verifies motion stability & clarity,
 * selects the sharper frame, scales with aspect ratio preserved (max long edge 960px), and
 * encodes to verified JPEG (.80-.85).
 */
export async function captureStableCompressedSample(params: {
  video: CaptureVideoSourceLike | null | undefined;
  ordinal: number;
  pose: EnrollmentCapturePose;
  urlRegistry: ObjectUrlRegistry;
  createCanvas?: () => CaptureCanvasLike;
  waitMs?: (ms: number) => Promise<void>;
  frameIntervalMs?: number;
}): Promise<PreparedPhoneCaptureSample> {
  const { video } = params;
  if (!isPhoneVideoReady(video)) {
    throw new PhoneCaptureValidationError(
      'VIDEO_NOT_READY',
      'Camera chưa sẵn sàng khung hình. Vui lòng chờ hình ảnh hiện rõ rồi bấm chụp.',
    );
  }

  const createCanvas = params.createCanvas ?? defaultCreateCanvas;
  const waitMs = params.waitMs ?? defaultWaitMs;
  const intervalMs = params.frameIntervalMs ?? 85;

  const dims = computeScaledCaptureDimensions(
    video.videoWidth,
    video.videoHeight,
  );
  const probeLongEdge = 128;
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

  const frameCanvasA = createCanvas();
  frameCanvasA.width = dims.width;
  frameCanvasA.height = dims.height;
  const ctxA = frameCanvasA.getContext('2d');

  const frameCanvasB = createCanvas();
  frameCanvasB.width = dims.width;
  frameCanvasB.height = dims.height;
  const ctxB = frameCanvasB.getContext('2d');

  if (!probeCtx || !ctxA || !ctxB) {
    throw new PhoneCaptureValidationError(
      'JPEG_ENCODE_FAILED',
      'Không thể khởi tạo bộ đệm xử lý ảnh trên trình duyệt.',
    );
  }

  // Frame 1: draw directly at (0, 0, width, height) WITHOUT horizontal flip!
  ctxA.drawImage(video, 0, 0, dims.width, dims.height);
  probeCtx.drawImage(frameCanvasA, 0, 0, probeWidth, probeHeight);
  const metricsA = extractCenterLumaAndSharpness(
    probeCtx.getImageData(0, 0, probeWidth, probeHeight),
    null,
  );

  if (intervalMs > 0) {
    await waitMs(intervalMs);
  }

  if (!isPhoneVideoReady(video)) {
    throw new PhoneCaptureValidationError(
      'VIDEO_NOT_READY',
      'Luồng camera đã ngắt trong lúc chụp. Vui lòng mở lại camera.',
    );
  }

  // Frame 2: verify stability against Frame 1 and pick the clearer unmirrored frame
  ctxB.drawImage(video, 0, 0, dims.width, dims.height);
  probeCtx.drawImage(frameCanvasB, 0, 0, probeWidth, probeHeight);
  const metricsB = extractCenterLumaAndSharpness(
    probeCtx.getImageData(0, 0, probeWidth, probeHeight),
    metricsA.lumaGrid,
  );

  if (!metricsB.usable) {
    throw new PhoneCaptureValidationError(
      metricsB.rejectCode ?? 'FRAME_TOO_BLURRY',
      metricsB.message ?? 'Ảnh chụp chưa đạt độ ổn định và rõ nét.',
    );
  }

  const chooseFirst =
    metricsA.usable && metricsA.sharpnessScore > metricsB.sharpnessScore;
  const chosenCanvas = chooseFirst ? frameCanvasA : frameCanvasB;
  const chosenMetrics = chooseFirst ? metricsA : metricsB;

  const { blob, qualityUsed } =
    await compressCanvasToVerifiedJpeg(chosenCanvas);
  const previewUrl = params.urlRegistry.create(blob);

  return {
    ordinal: params.ordinal,
    pose: params.pose,
    blob,
    byteLength: blob.size,
    width: dims.width,
    height: dims.height,
    qualityUsed,
    sharpnessScore: Math.round(chosenMetrics.sharpnessScore * 10) / 10,
    meanLuma: Math.round(chosenMetrics.meanLuma * 10) / 10,
    previewUrl,
  };
}

export function estimateEnrollmentMultipartBytes(
  samples: ReadonlyArray<Pick<PreparedPhoneCaptureSample, 'byteLength'>>,
): number {
  let sum = MULTIPART_BASE_METADATA_OVERHEAD_BYTES;
  for (const sample of samples) {
    sum += sample.byteLength + MULTIPART_PART_HEADER_OVERHEAD_BYTES;
  }
  return sum;
}

/**
 * Builds binary `multipart/form-data` without Base64 JSON and without any client-selected
 * memberId/draftReference/actorId/model/vector fields. Enforces the 1.9 MB client budget
 * safely inside Next proxy's 2 MiB hard cap.
 */
export function buildEnrollmentMultipartFormData(params: {
  stationId: string;
  deviceId: string;
  captureSessionId: string;
  requestId: string;
  challengeToken: string;
  samples: ReadonlyArray<
    Pick<PreparedPhoneCaptureSample, 'ordinal' | 'pose' | 'blob' | 'byteLength'>
  >;
}): { formData: FormData; estimatedBytes: number } {
  const estimatedBytes = estimateEnrollmentMultipartBytes(params.samples);
  if (estimatedBytes > FACE_PHONE_COMPRESSION_SPEC.maxMultipartBodyBytes) {
    throw new PhoneCaptureValidationError(
      'MULTIPART_BATCH_TOO_LARGE',
      'Tổng dung lượng 3 ảnh vượt giới hạn truyền tải 1,9 MB. Vui lòng chụp lại ở khung nền gọn hơn.',
    );
  }

  const formData = new FormData();
  formData.append('stationId', params.stationId);
  formData.append('deviceId', params.deviceId);
  formData.append('captureSessionId', params.captureSessionId);
  formData.append('requestId', params.requestId);
  formData.append('challengeToken', params.challengeToken);
  formData.append(
    'poses',
    JSON.stringify(params.samples.map((sample) => sample.pose)),
  );

  params.samples.forEach((sample, index) => {
    const fileName = `sample-${index + 1}-${sample.pose.toLowerCase()}.jpg`;
    formData.append('samples', sample.blob, fileName);
  });

  return { formData, estimatedBytes };
}

export interface ObjectUrlApiLike {
  createObjectURL(obj: Blob): string;
  revokeObjectURL(url: string): void;
}

export interface ObjectUrlRegistry {
  create(blob: Blob): string;
  revoke(url: string | null | undefined): void;
  revokeAll(): void;
  activeCount(): number;
}

export function createObjectUrlRegistry(
  urlApi: ObjectUrlApiLike = URL,
): ObjectUrlRegistry {
  const activeUrls = new Set<string>();

  return {
    create(blob: Blob): string {
      const url = urlApi.createObjectURL(blob);
      activeUrls.add(url);
      return url;
    },
    revoke(url: string | null | undefined): void {
      if (!url || !activeUrls.has(url)) return;
      activeUrls.delete(url);
      try {
        urlApi.revokeObjectURL(url);
      } catch {
        // Ignore browser URL revocation noise
      }
    },
    revokeAll(): void {
      const urls = Array.from(activeUrls);
      activeUrls.clear();
      for (const url of urls) {
        try {
          urlApi.revokeObjectURL(url);
        } catch {
          // Ignore browser URL revocation noise
        }
      }
    },
    activeCount(): number {
      return activeUrls.size;
    },
  };
}

export function stopMediaStreamTracks(
  stream: { getTracks(): Array<{ stop(): void }> } | null | undefined,
  videoEl?: { srcObject: unknown } | null,
): void {
  if (stream) {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore already-stopped track
      }
    }
  }
  if (videoEl && videoEl.srcObject) {
    const attached = videoEl.srcObject as {
      getTracks?: () => Array<{ stop(): void }>;
    };
    if (typeof attached.getTracks === 'function') {
      for (const track of attached.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore already-stopped track
        }
      }
    }
    videoEl.srcObject = null;
  }
}

export function buildFrontCameraConstraints(): MediaStreamConstraints {
  return {
    audio: false,
    video: {
      facingMode: { ideal: 'user' },
      width: { ideal: 720, max: 1280 },
      height: { ideal: 960, max: 1280 },
    },
  };
}

export type PhoneCameraAccessErrorKind =
  | 'INSECURE_CONTEXT_HTTPS_REQUIRED'
  | 'PERMISSION_DENIED'
  | 'CAMERA_IN_USE'
  | 'CAMERA_UNAVAILABLE'
  | 'UNKNOWN_CAMERA_ERROR';

export interface ClassifiedPhoneCameraError {
  readonly kind: PhoneCameraAccessErrorKind;
  readonly title: string;
  readonly guidance: string;
}

export function classifyPhoneCameraError(
  error: unknown,
  env?: {
    isSecureContext?: boolean;
    protocol?: string;
    hostname?: string;
    hasMediaDevices?: boolean;
  },
): ClassifiedPhoneCameraError {
  const hostname = env?.hostname ?? '';
  const isLocalhost =
    hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  const secure =
    env?.isSecureContext ?? (env?.protocol === 'https:' || isLocalhost);

  if (!secure || env?.hasMediaDevices === false) {
    return {
      kind: 'INSECURE_CONTEXT_HTTPS_REQUIRED',
      title: 'Cần kết nối HTTPS để mở camera trên iPhone',
      guidance:
        'Safari trên iPhone khóa camera khi mở qua địa chỉ mạng nội bộ chưa có HTTPS tin cậy. Hãy mở trang qua địa chỉ HTTPS hợp lệ của quầy rồi bấm Mở camera.',
    };
  }

  const name =
    typeof error === 'object' && error !== null && 'name' in error
      ? String((error as { name?: unknown }).name)
      : '';

  if (
    name === 'NotAllowedError' ||
    name === 'PermissionDeniedError' ||
    name === 'SecurityError'
  ) {
    return {
      kind: 'PERMISSION_DENIED',
      title: 'Quyền truy cập camera đang bị tắt',
      guidance:
        'Trên Safari iPhone, chạm biểu tượng cài đặt trang trên thanh địa chỉ → chọn Camera → Cho phép, sau đó bấm Mở lại camera.',
    };
  }

  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return {
      kind: 'CAMERA_IN_USE',
      title: 'Camera đang bận ở ứng dụng khác',
      guidance:
        'Hãy đóng ứng dụng đang dùng máy ảnh trên điện thoại rồi bấm Mở lại camera.',
    };
  }

  if (
    name === 'NotFoundError' ||
    name === 'DevicesNotFoundError' ||
    name === 'OverconstrainedError'
  ) {
    return {
      kind: 'CAMERA_UNAVAILABLE',
      title: 'Không tìm thấy camera trước phù hợp',
      guidance:
        'Kiểm tra thiết bị có camera trước hoạt động bình thường rồi thử mở lại.',
    };
  }

  return {
    kind: 'UNKNOWN_CAMERA_ERROR',
    title: 'Chưa thể khởi động camera',
    guidance:
      'Vui lòng kiểm tra quyền truy cập máy ảnh trên trình duyệt và bấm Mở lại camera.',
  };
}

function isTransientUploadFailure(error: unknown): boolean {
  if (error instanceof TypeError) {
    return true;
  }
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = Number((error as { status?: unknown }).status);
    return status === 502 || status === 504;
  }
  return false;
}

/**
 * Enforces strictly one upload request in flight and at most one bounded retry
 * with backoff on transient network drops using the exact same idempotent request.
 */
export function createSingleFlightEnrollmentUploader(options?: {
  maxRetries?: number;
  retryDelayMs?: number;
  waitMs?: (ms: number) => Promise<void>;
}) {
  const maxRetries = Math.min(2, Math.max(0, options?.maxRetries ?? 1));
  const retryDelayMs = Math.max(100, options?.retryDelayMs ?? 600);
  const waitMs = options?.waitMs ?? defaultWaitMs;
  let inFlight = false;

  return {
    isInFlight(): boolean {
      return inFlight;
    },
    async run<T>(sendOnce: () => Promise<T>): Promise<T> {
      if (inFlight) {
        throw new Error('Đang gửi mẫu ảnh, vui lòng chờ phản hồi.');
      }
      inFlight = true;
      try {
        let attempt = 0;
        for (;;) {
          try {
            return await sendOnce();
          } catch (error) {
            if (attempt < maxRetries && isTransientUploadFailure(error)) {
              attempt += 1;
              await waitMs(retryDelayMs * attempt);
              continue;
            }
            throw error;
          }
        }
      } finally {
        inFlight = false;
      }
    },
  };
}
