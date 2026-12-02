import {
  HttpStatus,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  EnrollmentCapturePose,
  FACE_ENROLLMENT_SAMPLE_RULES,
  FaceEnrollmentErrorCode,
} from '@gym/contracts';
import {
  PythonBuffaloMWorkerController,
  type PythonBuffaloMAnalyzeResult,
  type PythonBuffaloMWorkerStats,
} from '../runtime/buffalo_m/python-face-worker-controller.cjs';
import {
  assertPinnedModelMetadata,
  assertValidFaceEmbedding512,
} from './face-v2-domain.helpers';
import {
  throwFaceEnrollmentError,
  type FaceV2EmbeddingProviderPort,
  type FaceV2SampleAnalysisResult,
} from './face-v2-embedding-provider.interface';
import {
  resolveFaceV2RuntimeConfig,
  type ResolvedFaceV2RuntimeConfig,
} from './face-v2-runtime.config';

@Injectable()
export class PythonBuffaloMEmbeddingProvider
  implements
    FaceV2EmbeddingProviderPort,
    OnApplicationBootstrap,
    OnModuleDestroy
{
  private readonly logger = new Logger(PythonBuffaloMEmbeddingProvider.name);
  private readonly runtimeConfig: ResolvedFaceV2RuntimeConfig;
  private readonly controller: PythonBuffaloMWorkerController | null;

  constructor(configService: ConfigService) {
    this.runtimeConfig = resolveFaceV2RuntimeConfig(configService);
    if (!this.runtimeConfig.enabled) {
      this.controller = null;
      return;
    }

    this.controller = new PythonBuffaloMWorkerController({
      pythonPath: this.runtimeConfig.pythonPath,
      maxQueueSize: this.runtimeConfig.maxQueueSize,
      defaultTimeoutMs: this.runtimeConfig.inferenceTimeoutMs,
      startupTimeoutMs: this.runtimeConfig.startupTimeoutMs,
      maxImageBytes: FACE_ENROLLMENT_SAMPLE_RULES.maxSampleBytes,
      eagerStart: false,
      idleTimeoutMs: 0,
      workerEnv: {
        FACE_V2_MODEL_DIR: this.runtimeConfig.modelDir,
        FACE_V2_INTRA_THREADS: String(this.runtimeConfig.intraThreads),
        FACE_V2_MIN_FACE_PX: String(this.runtimeConfig.minFacePx),
        FACE_V2_MIN_DET_SCORE: String(this.runtimeConfig.minDetScore),
        FACE_V2_MIN_BLUR_VAR: String(this.runtimeConfig.minBlurVar),
        FACE_V2_MAX_ROLL_DEG: String(this.runtimeConfig.maxRollDeg),
      },
    });
  }

  isAvailable(): boolean {
    return this.controller !== null;
  }

  getWorkerStats(): PythonBuffaloMWorkerStats | null {
    return this.controller ? this.controller.getStats() : null;
  }

  onApplicationBootstrap(): void {
    if (!this.controller || !this.runtimeConfig.warmupOnBoot) {
      return;
    }
    // Warm up asynchronously in background without blocking app.listen().
    void this.warmup().catch((err: unknown) => {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code)
          : 'WARMUP_FAILED';
      this.logger.warn(
        `Background buffalo_m ONNX worker warm-up did not complete (${code}); legacy endpoints remain active while v2 enrollment fails closed until AI is ready.`,
      );
    });
  }

  async onModuleDestroy(): Promise<void> {
    if (this.controller) {
      await this.controller.shutdown().catch(() => undefined);
    }
  }

  async warmup(options?: { signal?: AbortSignal }): Promise<void> {
    if (!this.controller) {
      throwFaceEnrollmentError(
        HttpStatus.SERVICE_UNAVAILABLE,
        FaceEnrollmentErrorCode.FACE_AI_UNAVAILABLE,
        'Dịch vụ nhận diện khuôn mặt hiện chưa được cấu hình sẵn sàng.',
      );
    }
    try {
      const result = await this.controller.warmup({ signal: options?.signal });
      assertPinnedModelMetadata({
        modelPackName: result.modelPackName,
        modelVersion: result.modelVersion,
        detectorModelVersion: result.detectorModelVersion,
        preprocessVersion: result.preprocessVersion,
      });
    } catch (error) {
      this.rethrowMappedWorkerError(error);
    }
  }

  async analyzeSampleJpeg(
    jpegBytes: Buffer,
    options?: { signal?: AbortSignal },
  ): Promise<FaceV2SampleAnalysisResult> {
    if (!this.controller) {
      throwFaceEnrollmentError(
        HttpStatus.SERVICE_UNAVAILABLE,
        FaceEnrollmentErrorCode.FACE_AI_UNAVAILABLE,
        'Dịch vụ nhận diện khuôn mặt hiện chưa sẵn sàng. Vui lòng thử lại sau hoặc dùng đăng ký thường.',
      );
    }

    let raw: PythonBuffaloMAnalyzeResult;
    try {
      raw = await this.controller.analyzeJpeg(jpegBytes, {
        signal: options?.signal,
        maxBytes: FACE_ENROLLMENT_SAMPLE_RULES.maxSampleBytes,
        maxPixels: FACE_ENROLLMENT_SAMPLE_RULES.maxDecodedPixels,
        requireJpeg: true,
      });
    } catch (error) {
      this.rethrowMappedWorkerError(error);
    }

    assertPinnedModelMetadata({
      modelPackName: raw.modelPackName,
      modelVersion: raw.modelVersion,
      detectorModelVersion: raw.detectorModelVersion,
      preprocessVersion: raw.preprocessVersion,
    });

    const mappedPose: EnrollmentCapturePose | 'EXTREME' =
      raw.quality?.estimatedPose === 'FRONT'
        ? EnrollmentCapturePose.FRONT
        : raw.quality?.estimatedPose === 'LEFT_SLIGHT'
          ? EnrollmentCapturePose.LEFT_SLIGHT
          : raw.quality?.estimatedPose === 'RIGHT_SLIGHT'
            ? EnrollmentCapturePose.RIGHT_SLIGHT
            : 'EXTREME';

    const embedding =
      raw.status === 'OK' && raw.embedding
        ? assertValidFaceEmbedding512(Array.from(raw.embedding), 'embedding')
        : null;

    return {
      status: raw.status,
      faceCount: raw.faceCount,
      modelPackName: raw.modelPackName,
      modelVersion: raw.modelVersion,
      detectorModelVersion: raw.detectorModelVersion,
      preprocessVersion: raw.preprocessVersion,
      imageMeta: raw.imageMeta,
      quality: raw.quality
        ? {
            detScore: raw.quality.detScore,
            bboxWidthPx: raw.quality.bboxWidthPx,
            bboxHeightPx: raw.quality.bboxHeightPx,
            faceAreaRatio: raw.quality.faceAreaRatio,
            alignedLaplacianVar: raw.quality.alignedLaplacianVar,
            headRollDeg: raw.quality.headRollDeg,
            yawEyeRatio: raw.quality.yawEyeRatio,
            estimatedPose: mappedPose,
          }
        : null,
      embedding,
    };
  }

  private rethrowMappedWorkerError(error: unknown): never {
    if (
      error &&
      typeof error === 'object' &&
      'getStatus' in error &&
      typeof (error as { getStatus: unknown }).getStatus === 'function'
    ) {
      throw error;
    }

    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : 'UNKNOWN';

    if (code === 'OVERLOAD') {
      throwFaceEnrollmentError(
        HttpStatus.SERVICE_UNAVAILABLE,
        FaceEnrollmentErrorCode.FACE_AI_BUSY,
        'Bộ xử lý khuôn mặt đang bận. Vui lòng thử lại sau vài giây.',
      );
    }
    if (code === 'TIMEOUT') {
      throwFaceEnrollmentError(
        HttpStatus.SERVICE_UNAVAILABLE,
        FaceEnrollmentErrorCode.FACE_AI_TIMEOUT,
        'Quá thời gian phân tích ảnh khuôn mặt. Vui lòng thử lại.',
      );
    }
    if (
      code === 'EMPTY_PAYLOAD' ||
      code === 'INVALID_MIME' ||
      code === 'CORRUPT_IMAGE' ||
      code === 'ANIMATED_IMAGE'
    ) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.INVALID_IMAGE_FORMAT,
        'Ảnh tải lên phải là định dạng JPEG tĩnh hợp lệ.',
      );
    }
    if (code === 'PIXEL_LIMIT_EXCEEDED') {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.IMAGE_PIXEL_LIMIT_EXCEEDED,
        'Độ phân giải ảnh vượt quá giới hạn 1.000.000 điểm ảnh.',
      );
    }
    if (code === 'DIMENSIONS_OUT_OF_RANGE') {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.IMAGE_DIMENSIONS_OUT_OF_RANGE,
        'Kích thước ảnh không nằm trong phạm vi cho phép.',
      );
    }
    if (code === 'PAYLOAD_TOO_LARGE') {
      throwFaceEnrollmentError(
        HttpStatus.PAYLOAD_TOO_LARGE,
        FaceEnrollmentErrorCode.UPLOAD_PAYLOAD_TOO_LARGE,
        'Dung lượng ảnh vượt quá giới hạn 512 KiB mỗi tấm.',
      );
    }
    if (code === 'ALIGNMENT_FAILED') {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.FACE_POSE_INVALID,
        'Không thể căn chỉnh khuôn mặt rõ ràng. Vui lòng chụp lại chính diện.',
      );
    }

    this.logger.warn(`Python buffalo_m worker unavailable (${code})`);
    throwFaceEnrollmentError(
      HttpStatus.SERVICE_UNAVAILABLE,
      FaceEnrollmentErrorCode.FACE_AI_UNAVAILABLE,
      'Dịch vụ nhận diện khuôn mặt hiện chưa sẵn sàng.',
    );
  }
}
