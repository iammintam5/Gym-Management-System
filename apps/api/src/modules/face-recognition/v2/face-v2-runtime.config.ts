import type { ConfigService } from '@nestjs/config';
import { HttpStatus } from '@nestjs/common';
import {
  FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS,
  FaceEnrollmentErrorCode,
} from '@gym/contracts';
import { throwFaceEnrollmentError } from './face-v2-embedding-provider.interface';

export interface ResolvedFaceV2RuntimeConfig {
  enabled: boolean;
  pythonPath: string;
  modelDir: string;
  warmupOnBoot: boolean;
  startupTimeoutMs: number;
  inferenceTimeoutMs: number;
  maxQueueSize: number;
  intraThreads: number;
  minFacePx: number;
  minDetScore: number;
  minBlurVar: number;
  maxRollDeg: number;
}

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throwFaceEnrollmentError(
      HttpStatus.SERVICE_UNAVAILABLE,
      FaceEnrollmentErrorCode.FACE_AI_UNAVAILABLE,
      'Face recognition AI runtime configuration is invalid.',
    );
  }
  return parsed;
}

export function resolveFaceV2RuntimeConfig(
  config: ConfigService,
): ResolvedFaceV2RuntimeConfig {
  for (const leakedKey of [
    'NEXT_PUBLIC_FACE_V2_PYTHON_PATH',
    'NEXT_PUBLIC_FACE_V2_MODEL_DIR',
  ]) {
    const leaked = config.get<string>(leakedKey);
    if (typeof leaked === 'string' && leaked.trim().length > 0) {
      throwFaceEnrollmentError(
        HttpStatus.SERVICE_UNAVAILABLE,
        FaceEnrollmentErrorCode.FACE_AI_UNAVAILABLE,
        `${leakedKey} must never be exposed in NEXT_PUBLIC_* client variables.`,
      );
    }
  }

  const modelDir = (config.get<string>('FACE_V2_MODEL_DIR') ?? '').trim();
  const pythonPath =
    (config.get<string>('FACE_V2_PYTHON_PATH') ?? '').trim() || 'python';
  const enabledFlag = (
    config.get<string>('FACE_V2_AI_ENABLED') ?? ''
  ).toLowerCase();
  const enabled =
    enabledFlag === 'false' ? false : Boolean(modelDir.length > 0);

  const warmupRaw = (
    config.get<string>('FACE_V2_WARMUP_ON_BOOT') ?? 'true'
  ).toLowerCase();
  const warmupOnBoot = enabled && warmupRaw !== 'false' && warmupRaw !== '0';

  return {
    enabled,
    pythonPath,
    modelDir,
    warmupOnBoot,
    startupTimeoutMs: parseBoundedInt(
      config.get<string>('FACE_V2_STARTUP_TIMEOUT_MS'),
      20_000,
      500,
      120_000,
    ),
    inferenceTimeoutMs: parseBoundedInt(
      config.get<string>('FACE_V2_INFERENCE_TIMEOUT_MS'),
      5_000,
      200,
      30_000,
    ),
    maxQueueSize: parseBoundedInt(
      config.get<string>('FACE_V2_QUEUE_SIZE'),
      4,
      0,
      32,
    ),
    intraThreads: parseBoundedInt(
      config.get<string>('FACE_V2_INTRA_THREADS'),
      4,
      1,
      16,
    ),
    minFacePx: FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS.minFaceBoxShortSidePx,
    minDetScore: FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS.minDetectionScore,
    minBlurVar: FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS.minAlignedLaplacianVar,
    maxRollDeg: FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS.maxHeadRollDegrees,
  };
}
