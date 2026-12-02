import { createHash, randomBytes } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import {
  FACE_ENROLLMENT_MODEL_SPEC,
  FACE_ENROLLMENT_SAMPLE_RULES,
  FaceEmbeddingMetric,
  FaceEmbeddingNormalization,
  FaceStorageErrorCode,
} from '@gym/contracts';
import { FaceStorageException } from '../storage/private-face-storage.interface';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OWNED_OBJECT_KEY_REGEX =
  /^enrollments\/v1\/[a-zA-Z0-9._-]+(\/[a-zA-Z0-9._-]+)+\.jpg$/;
const BUCKET_NAME_REGEX = /^[a-z0-9][a-z0-9._-]{1,62}$/;

function hasForbiddenSegmentCharacters(segment: string): boolean {
  for (let i = 0; i < segment.length; i++) {
    const code = segment.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) {
      return true;
    }
  }
  return false;
}

export interface PinnedModelMetadataInput {
  modelPackName?: string;
  modelVersion: string;
  detectorModelVersion?: string;
  preprocessVersion: string;
  embeddingDimension?: number;
  embeddingMetric?: FaceEmbeddingMetric;
  embeddingNormalization?: FaceEmbeddingNormalization;
}

export function assertPinnedModelMetadata(
  input: PinnedModelMetadataInput,
): void {
  const packName =
    input.modelPackName ?? FACE_ENROLLMENT_MODEL_SPEC.modelPackName;
  const detectorVersion =
    input.detectorModelVersion ??
    FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion;
  const dimension =
    input.embeddingDimension ?? FACE_ENROLLMENT_MODEL_SPEC.embeddingDimension;
  const metric =
    input.embeddingMetric ?? FACE_ENROLLMENT_MODEL_SPEC.embeddingMetric;
  const normalization =
    input.embeddingNormalization ??
    FACE_ENROLLMENT_MODEL_SPEC.embeddingNormalization;

  if (
    packName !== FACE_ENROLLMENT_MODEL_SPEC.modelPackName ||
    input.modelVersion !== FACE_ENROLLMENT_MODEL_SPEC.modelVersion ||
    detectorVersion !== FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion ||
    input.preprocessVersion !== FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion ||
    dimension !== FACE_ENROLLMENT_MODEL_SPEC.embeddingDimension ||
    metric !== FACE_ENROLLMENT_MODEL_SPEC.embeddingMetric ||
    normalization !== FACE_ENROLLMENT_MODEL_SPEC.embeddingNormalization
  ) {
    throw new BadRequestException(
      'Face enrollment metadata does not match pinned v2 buffalo_m model/preprocessor specification.',
    );
  }
}

export function assertValidFaceEmbedding512(
  embedding: readonly number[],
  fieldName = 'embedding',
): number[] {
  if (
    !Array.isArray(embedding) ||
    embedding.length !== FACE_ENROLLMENT_MODEL_SPEC.embeddingDimension
  ) {
    throw new BadRequestException(
      `${fieldName} must contain exactly ${FACE_ENROLLMENT_MODEL_SPEC.embeddingDimension} elements.`,
    );
  }

  let normSquared = 0;
  const validated = new Array<number>(embedding.length);
  for (let i = 0; i < embedding.length; i++) {
    const value = embedding[i];
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < -1 ||
      value > 1
    ) {
      throw new BadRequestException(
        `${fieldName}[${i}] must be a finite number within [-1, 1].`,
      );
    }
    validated[i] = value;
    normSquared += value * value;
  }

  if (
    !Number.isFinite(normSquared) ||
    normSquared < FACE_ENROLLMENT_MODEL_SPEC.unitL2NormSquaredMin ||
    normSquared > FACE_ENROLLMENT_MODEL_SPEC.unitL2NormSquaredMax
  ) {
    throw new BadRequestException(
      `${fieldName} must be unit-L2 normalized (||v||^2 in [${FACE_ENROLLMENT_MODEL_SPEC.unitL2NormSquaredMin}, ${FACE_ENROLLMENT_MODEL_SPEC.unitL2NormSquaredMax}]).`,
    );
  }

  return validated;
}

export function normalizeFaceEmbedding512(
  rawEmbedding: readonly number[],
  fieldName = 'embedding',
): number[] {
  if (
    !Array.isArray(rawEmbedding) ||
    rawEmbedding.length !== FACE_ENROLLMENT_MODEL_SPEC.embeddingDimension
  ) {
    throw new BadRequestException(
      `${fieldName} must contain exactly ${FACE_ENROLLMENT_MODEL_SPEC.embeddingDimension} elements.`,
    );
  }

  let normSquared = 0;
  for (let i = 0; i < rawEmbedding.length; i++) {
    const value = rawEmbedding[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new BadRequestException(
        `${fieldName}[${i}] must be a finite number.`,
      );
    }
    normSquared += value * value;
  }

  const norm = Math.sqrt(normSquared);
  if (!Number.isFinite(norm) || norm < 1e-6) {
    throw new BadRequestException(
      `${fieldName} has near-zero or non-finite L2 norm and cannot be normalized.`,
    );
  }

  const normalized = rawEmbedding.map((value) => value / norm);
  return assertValidFaceEmbedding512(normalized, fieldName);
}

export function computeUnitCentroidEmbedding512(
  sampleEmbeddings: readonly (readonly number[])[],
): number[] {
  if (
    sampleEmbeddings.length <
      FACE_ENROLLMENT_SAMPLE_RULES.minActiveSampleCount ||
    sampleEmbeddings.length > FACE_ENROLLMENT_SAMPLE_RULES.maxSampleCount
  ) {
    throw new BadRequestException(
      `Sample count must be between ${FACE_ENROLLMENT_SAMPLE_RULES.minActiveSampleCount} and ${FACE_ENROLLMENT_SAMPLE_RULES.maxSampleCount}.`,
    );
  }

  const dim = FACE_ENROLLMENT_MODEL_SPEC.embeddingDimension;
  const sum = new Array<number>(dim).fill(0);
  for (let s = 0; s < sampleEmbeddings.length; s++) {
    const validated = assertValidFaceEmbedding512(
      sampleEmbeddings[s]!,
      `samples[${s}].embedding`,
    );
    for (let i = 0; i < dim; i++) {
      sum[i]! += validated[i]!;
    }
  }
  return normalizeFaceEmbedding512(sum, 'identityEmbedding');
}

export function assertValidStorageBucketName(bucket: string): void {
  if (typeof bucket !== 'string' || !BUCKET_NAME_REGEX.test(bucket)) {
    throw new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_BUCKET_INVALID,
      'Configured private face storage bucket name is invalid.',
      503,
    );
  }
}

export function assertValidOwnedObjectKey(objectKey: string): void {
  if (
    typeof objectKey !== 'string' ||
    objectKey.length < 24 ||
    objectKey.length > 240 ||
    !objectKey.startsWith(FACE_ENROLLMENT_SAMPLE_RULES.ownedObjectKeyPrefix) ||
    !OWNED_OBJECT_KEY_REGEX.test(objectKey) ||
    objectKey.includes('..') ||
    objectKey.includes('//')
  ) {
    throw new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_OBJECT_KEY_INVALID,
      'Object key must be a valid opaque owned face enrollment path.',
      400,
    );
  }
}

/**
 * Validates and RFC-3986 encodes each `/` segment of a storage object path individually
 * while rejecting empty segments, dot-segments, backslashes, URL schemes, and control chars.
 */
export function encodeStorageObjectPath(objectKey: string): string {
  if (
    typeof objectKey !== 'string' ||
    objectKey.length === 0 ||
    objectKey.length > 512 ||
    objectKey.startsWith('/') ||
    objectKey.endsWith('/') ||
    objectKey.includes('//') ||
    objectKey.includes('\\') ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(objectKey)
  ) {
    throw new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_OBJECT_KEY_INVALID,
      'Storage object path contains forbidden delimiters or scheme.',
      400,
    );
  }

  const segments = objectKey.split('/');
  const encodedSegments: string[] = [];
  for (const segment of segments) {
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      hasForbiddenSegmentCharacters(segment)
    ) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_OBJECT_KEY_INVALID,
        'Storage object path contains an unsafe or traversal segment.',
        400,
      );
    }
    let decodedSegment = segment;
    if (segment.includes('%')) {
      try {
        decodedSegment = decodeURIComponent(segment);
      } catch {
        // Literal '%' is allowed to be encoded safely via encodeURIComponent below.
      }
      if (
        decodedSegment === '.' ||
        decodedSegment === '..' ||
        decodedSegment.includes('/') ||
        decodedSegment.includes('\\')
      ) {
        throw new FaceStorageException(
          FaceStorageErrorCode.FACE_STORAGE_OBJECT_KEY_INVALID,
          'Percent-encoded path traversal is forbidden.',
          400,
        );
      }
    }
    encodedSegments.push(encodeURIComponent(segment));
  }

  return encodedSegments.join('/');
}

export function buildOwnedEnrollmentSampleKey(params: {
  memberId?: string | null;
  ownerDraftRef?: string | null;
  enrollmentAttemptId: string;
  ordinal: number;
  randomHex?: string;
}): string {
  if (!UUID_REGEX.test(params.enrollmentAttemptId)) {
    throw new BadRequestException('enrollmentAttemptId must be a valid UUID.');
  }
  if (
    !Number.isInteger(params.ordinal) ||
    params.ordinal < 1 ||
    params.ordinal > FACE_ENROLLMENT_SAMPLE_RULES.maxSampleCount
  ) {
    throw new BadRequestException(
      `ordinal must be an integer between 1 and ${FACE_ENROLLMENT_SAMPLE_RULES.maxSampleCount}.`,
    );
  }

  let ownerSegment: string;
  if (params.memberId) {
    if (!UUID_REGEX.test(params.memberId)) {
      throw new BadRequestException('memberId must be a valid UUID.');
    }
    ownerSegment = `members/${params.memberId.toLowerCase()}`;
  } else if (params.ownerDraftRef && params.ownerDraftRef.trim().length > 0) {
    const draftDigest = createHash('sha256')
      .update(params.ownerDraftRef.trim())
      .digest('hex')
      .slice(0, 24);
    ownerSegment = `drafts/draft-${draftDigest}`;
  } else {
    throw new BadRequestException(
      'Either memberId or non-empty ownerDraftRef is required to scope object ownership.',
    );
  }

  const nonce = (
    params.randomHex ?? randomBytes(12).toString('hex')
  ).toLowerCase();
  if (!/^[0-9a-f]{16,64}$/.test(nonce)) {
    throw new BadRequestException(
      'randomHex must be 16..64 lowercase hex chars.',
    );
  }

  const key = `enrollments/v1/${ownerSegment}/${params.enrollmentAttemptId.toLowerCase()}/sample-${params.ordinal}-${nonce}.jpg`;
  assertValidOwnedObjectKey(key);
  return key;
}

export function validateJpegSampleBytes(
  bytes: Buffer,
  expectedSha256?: string,
): { byteLength: number; sha256: string } {
  if (!Buffer.isBuffer(bytes) || bytes.byteLength === 0) {
    throw new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_PAYLOAD_INVALID,
      'Sample image payload must be a non-empty binary buffer.',
      400,
    );
  }

  if (bytes.byteLength > FACE_ENROLLMENT_SAMPLE_RULES.maxSampleBytes) {
    throw new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_PAYLOAD_TOO_LARGE,
      `Sample image exceeds maximum size of ${FACE_ENROLLMENT_SAMPLE_RULES.maxSampleBytes} bytes.`,
      413,
    );
  }

  // JPEG SOI marker (FF D8 FF) and minimum plausible length check.
  if (
    bytes.byteLength < 16 ||
    bytes[0] !== 0xff ||
    bytes[1] !== 0xd8 ||
    bytes[2] !== 0xff
  ) {
    throw new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_PAYLOAD_INVALID,
      'Sample image must be a valid binary JPEG buffer.',
      400,
    );
  }

  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (expectedSha256 !== undefined && expectedSha256.toLowerCase() !== sha256) {
    throw new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_PAYLOAD_INVALID,
      'Sample image SHA-256 digest does not match expected checksum.',
      400,
    );
  }

  return { byteLength: bytes.byteLength, sha256 };
}
