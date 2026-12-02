import { HttpException, HttpStatus } from '@nestjs/common';
import {
  FaceEnrollmentErrorCode,
  type EnrollmentCapturePose,
  type FaceDuplicateCandidateSummary,
  type FaceEnrollmentErrorBody,
} from '@gym/contracts';

export const FACE_V2_EMBEDDING_PROVIDER = Symbol('FACE_V2_EMBEDDING_PROVIDER');

export type FaceV2SampleAnalysisStatus =
  | 'OK'
  | 'NO_FACE'
  | 'MULTI_FACE'
  | 'FACE_TOO_SMALL'
  | 'FACE_TOO_BLURRY'
  | 'FACE_POSE_INVALID'
  | 'LOW_DETECTION_SCORE';

export interface FaceV2SampleQualityMetrics {
  detScore: number;
  bboxWidthPx: number;
  bboxHeightPx: number;
  faceAreaRatio: number;
  alignedLaplacianVar: number;
  headRollDeg: number;
  yawEyeRatio: number;
  estimatedPose: EnrollmentCapturePose | 'EXTREME';
}

export interface FaceV2SampleAnalysisResult {
  status: FaceV2SampleAnalysisStatus;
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
  quality: FaceV2SampleQualityMetrics | null;
  embedding: number[] | null;
}

export interface FaceV2EmbeddingProviderPort {
  isAvailable(): boolean;
  warmup(options?: { signal?: AbortSignal }): Promise<void>;
  analyzeSampleJpeg(
    jpegBytes: Buffer,
    options?: { signal?: AbortSignal },
  ): Promise<FaceV2SampleAnalysisResult>;
}

export function throwFaceEnrollmentError(
  status: HttpStatus,
  code: FaceEnrollmentErrorCode,
  message: string,
  extra?: {
    sampleOrdinal?: number;
    conflicts?: FaceDuplicateCandidateSummary[];
  },
): never {
  const body: FaceEnrollmentErrorBody = {
    statusCode: status,
    code,
    message,
    ...(extra?.sampleOrdinal !== undefined
      ? { sampleOrdinal: extra.sampleOrdinal }
      : {}),
    ...(extra?.conflicts !== undefined ? { conflicts: extra.conflicts } : {}),
  };
  throw new HttpException(body, status);
}
