import type {
  FaceRecognitionOutcomeCode,
  CameraScanServerTiming,
} from '../checkins';
import type {
  EnrollmentCapturePose,
  EnrollmentCaptureTargetType,
} from '../members';

/**
 * Pinned InsightFace buffalo_m (SCRFD-2.5GF + ArcFace ResNet50@WebFace600K) specification
 * derived from accepted P1 docs/face-mobile-implementation-2026-11-27/poc/model-manifest.json.
 * Never mix with legacy 128-D Euclidean MemberFaceDescriptor vectors or thresholds.
 */
export enum FaceEmbeddingMetric {
  COSINE = 'COSINE',
}

export enum FaceEmbeddingNormalization {
  UNIT_L2 = 'UNIT_L2',
}

export const FACE_ENROLLMENT_MODEL_SPEC = {
  modelPackName: 'buffalo_m',
  packReleaseTag: 'v0.7',
  modelVersion: 'insightface-buffalo_m-v0.7-w600k_r50',
  detectorModelVersion: 'scrfd-det_2.5g-v0.7',
  preprocessVersion: 'scrfd640-umeyama112-rgb-norm127.5-v1',
  archiveSha256:
    'd98264bd8f2dc75cbc2ddce2a14e636e02bb857b3051c234b737bf3b614edca9',
  detectorOnnxSha256:
    '041f73f47371333d1d17a6fee6c8ab4e6aecabefe398ff32cca4e2d5eaee0af9',
  recognizerOnnxSha256:
    '4c06341c33c2ca1f86781dab0e829f88ad5b64be9fba56e56bc9ebdefc619e43',
  codeLicenseSpdx: 'MIT',
  weightsLicenseClassification:
    'Non-Commercial Research Only (InsightFace Model Zoo)',
  embeddingDimension: 512,
  embeddingMetric: FaceEmbeddingMetric.COSINE,
  embeddingNormalization: FaceEmbeddingNormalization.UNIT_L2,
  unitL2NormSquaredMin: 0.998,
  unitL2NormSquaredMax: 1.002,
  defaultConsentVersion: 'biometric-face-checkin-v1',
} as const;

export const FACE_ENROLLMENT_SAMPLE_RULES = {
  minActiveSampleCount: 1,
  targetSampleCount: 3,
  maxSampleCount: 5,
  allowedContentType: 'image/jpeg',
  maxSampleBytes: 512 * 1024,
  maxDecodedPixels: 1_000_000,
  minImageDimensionPx: 112,
  maxImageDimensionPx: 4096,
  ownedObjectKeyPrefix: 'enrollments/v1/',
} as const;

/**
 * Shared P4 on-phone JPEG compression & multipart transport specification.
 * Target 80-200 KiB is an operating range, never a mandate to shrink/blur a face below usable quality.
 */
export const FACE_PHONE_COMPRESSION_SPEC = {
  maxLongEdgePx: 960,
  initialJpegQuality: 0.85,
  minJpegQuality: 0.8,
  maxJpegQuality: 0.85,
  qualityCandidates: [0.85, 0.82, 0.8] as const,
  targetMinBytes: 80 * 1024,
  targetMaxBytes: 200 * 1024,
  hardMaxSampleBytes: 512 * 1024,
  hardMaxDecodedPixels: 1_000_000,
  minImageDimensionPx: 112,
  /** Safe multipart total cap under Next proxy's 2 MiB (2,097,152 B) hard limit. */
  maxMultipartBodyBytes: 1_900_000,
  nextProxyBodyCapBytes: 2 * 1024 * 1024,
  multipartUploadDeadlineMs: 15_000,
  maxMultipartParts: 12,
  maxMultipartTextFieldBytes: 256,
  targetSampleCount: 3,
  minSampleCount: 1,
  maxSampleCount: 5,
  recommendedPoses: ['FRONT', 'LEFT_SLIGHT', 'RIGHT_SLIGHT'] as const,
} as const;

/**
 * Shared P5 single-frame phone scan compression, binary multipart transport, and scan loop bounds.
 * Single JPEG <= 512 KiB, <= 960px long edge, <= 1,000,000 decoded pixels; Next proxy cap stays 2 MiB.
 */
export const FACE_PHONE_SCAN_SPEC = {
  frameFieldName: 'frame',
  allowedContentType: 'image/jpeg',
  maxLongEdgePx: 960,
  minImageDimensionPx: 112,
  initialJpegQuality: 0.85,
  minJpegQuality: 0.8,
  maxJpegQuality: 0.85,
  qualityCandidates: [0.85, 0.82, 0.8] as const,
  targetMinBytes: 80 * 1024,
  targetMaxBytes: 200 * 1024,
  hardMaxFrameBytes: 512 * 1024,
  hardMaxDecodedPixels: 1_000_000,
  /** Safe multipart total cap for 1 <=512 KiB JPEG + text metadata, well under Next proxy's 2 MiB cap. */
  maxMultipartBodyBytes: 600 * 1024,
  nextProxyBodyCapBytes: 2 * 1024 * 1024,
  multipartUploadDeadlineMs: 15_000,
  maxMultipartParts: 6,
  maxMultipartTextFieldBytes: 256,
  scanCadenceMs: 1_500,
  acceptedDisplayHoldMs: 6_000,
  rejectedDisplayHoldMs: 3_000,
  presenceDepartureMadThreshold: 6.5,
  maxUncertainRetries: 2,
  retryBaseBackoffMs: 1_200,
  retryMaxBackoffMs: 3_000,
  /** Maximum duration raw JPEG bytes are retained on phone while an uncertain scan outcome awaits resolution. */
  maxUncertainFrameRetentionMs: 120_000,
  /** Short TTL for non-matched durable scan idempotency rows; matched business rows keep full 24h retention. */
  unmatchedDurableRetentionMs: 5 * 60 * 1000,
  /** Hard cap on non-matched durable scan idempotency rows so continuous scanning never grows unboundedly. */
  maxUnmatchedDurableRecords: 256,
} as const;

/**
 * Provisional P4 quality, intra-batch consistency, and enrollment duplicate thresholds.
 * Explicitly separated from P5 1:N scan matching thresholds (`FACE_SCAN_PROVISIONAL_THRESHOLDS`);
 * carries NO accuracy percentage claims prior to P7 multi-session volunteer calibration.
 */
export const FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS = {
  calibrationStatus: 'PROVISIONAL_PRE_P7_CALIBRATION',
  minDetectionScore: 0.6,
  minFaceBoxShortSidePx: 80,
  minAlignedLaplacianVar: 25.0,
  maxHeadRollDegrees: 35.0,
  minYawEyeRatio: 0.08,
  maxYawEyeRatio: 0.92,
  minIntraBatchPairwiseCosine: 0.55,
  minSampleToCentroidCosine: 0.65,
  /** Enrollment duplicate block threshold (cosine similarity on 512-D unit-L2 vectors). */
  enrollmentDuplicateCosineThreshold: 0.52,
  /** Enrollment grey-zone ambiguity threshold (fails closed as ambiguous conflict, never enrolls). */
  enrollmentAmbiguousCosineThreshold: 0.44,
  /** Separate provisional P5 scan thresholds (see FACE_SCAN_PROVISIONAL_THRESHOLDS). */
  provisionalScanMatchCosineThreshold: 0.5,
  provisionalScanTop2MarginMin: 0.08,
} as const;

/**
 * Provisional P5 1:N server-side scan quality, match, grey-zone, and distinct-member top-2 margin thresholds.
 * Explicitly separated from P4 enrollment duplicate thresholds; carries NO biometric accuracy or PAD claim
 * prior to P7 multi-session volunteer calibration.
 */
export const FACE_SCAN_PROVISIONAL_THRESHOLDS = {
  calibrationStatus: 'PROVISIONAL_PRE_P7_CALIBRATION',
  minDetectionScore: 0.6,
  minFaceBoxShortSidePx: 80,
  minAlignedLaplacianVar: 25.0,
  maxHeadRollDegrees: 35.0,
  minYawEyeRatio: 0.08,
  maxYawEyeRatio: 0.92,
  /** Minimum 512-D unit-L2 cosine similarity required for top-1 distinct member match. */
  scanMatchCosineThreshold: 0.5,
  /** Grey-zone floor [0.43, 0.50): scores in this band fail closed as AMBIGUOUS_MATCH rather than matching. */
  scanAmbiguousFloorCosineThreshold: 0.43,
  /** Minimum margin (top1Score - top2DistinctMemberScore) required when >= 2 distinct members exist. */
  scanTop2MarginMin: 0.08,
} as const;

/**
 * Canonical lock hierarchy names for v2 enrollment, storage, and P5 scan check-in transactions.
 * Always acquire strictly in topological order:
 * Level 1 (durable operation idempotency) ->
 * Level 1.5 (users/auth_sessions/user_role_assignments FOR SHARE sorted ASC) ->
 * Level 2 (global index: EXCLUSIVE for enrollment/revoke/legacy-photo mutations, SHARED for P5 scan commits) ->
 * Level 3 (draft FOR UPDATE) ->
 * Level 4 (per-member face advisory + face_enrollments FOR NO KEY UPDATE) ->
 * Level 5 (staged objects FOR UPDATE sorted ASC) ->
 * Level 6 (member_profiles FOR UPDATE) ->
 * Level 7 (subscriptions FOR UPDATE) ->
 * Level 8 (subscription_quotas UPDATE).
 */
export const FACE_ENROLLMENT_LOCK_ORDER = {
  idempotencyLockPrefix: 'face-enrollment-v2:req:',
  globalEnrollmentLockKey: 'face-enrollment-v2:global',
  memberEnrollmentLockPrefix: 'face-enrollment-v2:',
  scanOperationName: 'PHONE_SCAN_CHECKIN_V2',
  onboardingDraftTtlMs: 15 * 60 * 1000,
  idempotencyRetentionMs: 24 * 60 * 60 * 1000,
  unmatchedScanRetentionMs: 5 * 60 * 1000,
} as const;

/**
 * Storage staging, replacement, revocation, and orphan-cleanup policy constants.
 * Object storage is outside PostgreSQL ACID; deletions only occur after grace periods
 * and explicit DB reference rechecks, never via broad blind bucket sweeps.
 */
export const FACE_STORAGE_RETENTION_POLICY = {
  /** Minimum age before an unbound STAGED/PENDING_UPLOAD/CLEANUP_PENDING object may be deleted. */
  stagingGracePeriodMs: 15 * 60 * 1000,
  /** Grace window before objects of an explicitly REVOKED enrollment may be scheduled for deletion. */
  revokedObjectGraceMs: 24 * 60 * 60 * 1000,
  /** Audit retention window for SUPERSEDED enrollments; objects remain retained during replacement. */
  supersededRetentionDays: 30,
  /** Bounded retry policy for non-ACID object deletion failures. */
  maxCleanupAttempts: 5,
  cleanupRetryBaseDelayMs: 60 * 1000,
  cleanupRetryMaxDelayMs: 30 * 60 * 1000,
  maxCleanupBatchSize: 25,
  /**
   * Lease duration for an active `CLEANUP_CLAIMED` worker before crash recovery may reclaim it.
   * Sized strictly above `2 * maxRequestTimeoutMs` (60s) + 30s safety margin so a bounded HTTP
   * delete operation finishes or aborts well before lease expiry; generation/token fencing further
   * prevents a paused worker from mutating state after lease loss, and claimed objects can never
   * return to `STAGED` or `BOUND`.
   */
  cleanupLeaseDurationMs: 90 * 1000,
  /** Short-lived server-issued signed read URL bounds; never public URLs. */
  defaultSignedUrlTtlSeconds: 60,
  minSignedUrlTtlSeconds: 15,
  maxSignedUrlTtlSeconds: 300,
  defaultRequestTimeoutMs: 8000,
  minRequestTimeoutMs: 1000,
  maxRequestTimeoutMs: 30000,
  /** Bounded upstream HTTP response body size for metadata, signed URLs, and error payloads. */
  defaultMaxResponseBytes: 64 * 1024,
  minMaxResponseBytes: 4 * 1024,
  maxMaxResponseBytes: 256 * 1024,
} as const;

export enum FaceEnrollmentStatus {
  STAGING = 'STAGING',
  ACTIVE = 'ACTIVE',
  SUPERSEDED = 'SUPERSEDED',
  REVOKED = 'REVOKED',
  FAILED = 'FAILED',
}

export enum FaceStorageObjectStatus {
  PENDING_UPLOAD = 'PENDING_UPLOAD',
  STAGED = 'STAGED',
  BOUND = 'BOUND',
  CLEANUP_PENDING = 'CLEANUP_PENDING',
  CLEANUP_CLAIMED = 'CLEANUP_CLAIMED',
  CLEANED_UP = 'CLEANED_UP',
  CLEANUP_FAILED = 'CLEANUP_FAILED',
}

export type FaceStorageProviderKind = 'disabled' | 'supabase' | 'local-fake';

export enum FaceStorageErrorCode {
  FACE_STORAGE_UNAVAILABLE = 'FACE_STORAGE_UNAVAILABLE',
  FACE_STORAGE_MISCONFIGURED = 'FACE_STORAGE_MISCONFIGURED',
  FACE_STORAGE_BUCKET_NOT_PRIVATE = 'FACE_STORAGE_BUCKET_NOT_PRIVATE',
  FACE_STORAGE_BUCKET_INVALID = 'FACE_STORAGE_BUCKET_INVALID',
  FACE_STORAGE_PUBLIC_URL_FORBIDDEN = 'FACE_STORAGE_PUBLIC_URL_FORBIDDEN',
  FACE_STORAGE_OBJECT_KEY_INVALID = 'FACE_STORAGE_OBJECT_KEY_INVALID',
  FACE_STORAGE_OBJECT_CONFLICT = 'FACE_STORAGE_OBJECT_CONFLICT',
  FACE_STORAGE_OBJECT_CLAIMED_OR_EXPIRED = 'FACE_STORAGE_OBJECT_CLAIMED_OR_EXPIRED',
  FACE_STORAGE_OBJECT_NOT_FOUND = 'FACE_STORAGE_OBJECT_NOT_FOUND',
  FACE_STORAGE_PAYLOAD_INVALID = 'FACE_STORAGE_PAYLOAD_INVALID',
  FACE_STORAGE_PAYLOAD_TOO_LARGE = 'FACE_STORAGE_PAYLOAD_TOO_LARGE',
  FACE_STORAGE_RESPONSE_TOO_LARGE = 'FACE_STORAGE_RESPONSE_TOO_LARGE',
  FACE_STORAGE_TIMEOUT = 'FACE_STORAGE_TIMEOUT',
  FACE_STORAGE_UPSTREAM_ERROR = 'FACE_STORAGE_UPSTREAM_ERROR',
  FACE_STORAGE_REFERENCE_PROTECTED = 'FACE_STORAGE_REFERENCE_PROTECTED',
}

/**
 * Safe enrollment summary without raw 512-D embeddings, portrait bytes, or signed URLs.
 */
export interface FaceEnrollmentSampleSummary {
  id: string;
  enrollmentId: string;
  ordinal: number;
  pose: EnrollmentCapturePose | null;
  storageBucket: string;
  objectKey: string;
  contentType: string;
  byteLength: number;
  sha256: string;
  imageWidth: number;
  imageHeight: number;
  detectionScore: number;
  blurScore: number | null;
  faceBoxWidth: number | null;
  faceBoxHeight: number | null;
  modelVersion: string;
  preprocessVersion: string;
  embeddingDimension: number;
  createdAt: string;
}

export interface FaceEnrollmentSummary {
  id: string;
  memberId: string;
  revision: number;
  status: FaceEnrollmentStatus;
  modelPackName: string;
  modelVersion: string;
  detectorModelVersion: string;
  preprocessVersion: string;
  embeddingDimension: number;
  embeddingMetric: FaceEmbeddingMetric;
  embeddingNormalization: FaceEmbeddingNormalization;
  sampleCount: number;
  consentAcceptedAt: string;
  consentVersion: string;
  consentActorId: string | null;
  enrolledById: string | null;
  activatedAt: string | null;
  supersededAt: string | null;
  supersededById: string | null;
  revokedAt: string | null;
  revokedById: string | null;
  revocationReason: string | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export enum FaceMigrationConsentStatus {
  EXPLICIT_RECORDED = 'EXPLICIT_RECORDED',
  MISSING_EXPLICIT_CONSENT = 'MISSING_EXPLICIT_CONSENT',
  REVOKED = 'REVOKED',
}

export enum FaceMigrationModelSuitability {
  ALREADY_VERIFIED_V2 = 'ALREADY_VERIFIED_V2',
  UNASSESSED = 'UNASSESSED',
  NEEDS_REVIEW = 'NEEDS_REVIEW',
  ASSESSED_PASS = 'ASSESSED_PASS',
  ASSESSED_NEEDS_RETAKE = 'ASSESSED_NEEDS_RETAKE',
}

export enum FaceMigrationDryRunDisposition {
  ALREADY_ENROLLED_V2 = 'ALREADY_ENROLLED_V2',
  REVOKED_DO_NOT_BACKFILL = 'REVOKED_DO_NOT_BACKFILL',
  NO_LEGACY_PHOTO = 'NO_LEGACY_PHOTO',
  LEGACY_PHOTO_UNUSABLE_RETAKE_REQUIRED = 'LEGACY_PHOTO_UNUSABLE_RETAKE_REQUIRED',
  NEEDS_CONSENT_AND_REVIEW = 'NEEDS_CONSENT_AND_REVIEW',
}

export enum FaceMigrationDryRunReasonCode {
  ACTIVE_V2_ENROLLMENT_PRESENT = 'ACTIVE_V2_ENROLLMENT_PRESENT',
  V2_ENROLLMENT_MODEL_MISMATCH = 'V2_ENROLLMENT_MODEL_MISMATCH',
  V2_CONSENT_REVOKED = 'V2_CONSENT_REVOKED',
  NO_LEGACY_ID_PHOTO = 'NO_LEGACY_ID_PHOTO',
  EXTERNAL_URL_NOT_FETCHED = 'EXTERNAL_URL_NOT_FETCHED',
  MALFORMED_LEGACY_DATA_URI = 'MALFORMED_LEGACY_DATA_URI',
  LEGACY_IMAGE_DECODE_FAILED = 'LEGACY_IMAGE_DECODE_FAILED',
  LEGACY_IMAGE_DIMENSIONS_OUT_OF_RANGE = 'LEGACY_IMAGE_DIMENSIONS_OUT_OF_RANGE',
  LEGACY_DESCRIPTOR_128_INCOMPATIBLE_WITH_512 = 'LEGACY_DESCRIPTOR_128_INCOMPATIBLE_WITH_512',
  LEGACY_PHOTO_VERSION_DRIFT = 'LEGACY_PHOTO_VERSION_DRIFT',
  EXPLICIT_CONSENT_REQUIRED = 'EXPLICIT_CONSENT_REQUIRED',
  MODEL_SUITABILITY_UNASSESSED_NO_AI_RUNTIME = 'MODEL_SUITABILITY_UNASSESSED_NO_AI_RUNTIME',
  MODEL_SUITABILITY_NEEDS_RETAKE = 'MODEL_SUITABILITY_NEEDS_RETAKE',
  SINGLE_PORTRAIT_INSUFFICIENT_FOR_MULTI_SAMPLE_TARGET = 'SINGLE_PORTRAIT_INSUFFICIENT_FOR_MULTI_SAMPLE_TARGET',
}

/**
 * Redacted per-member dry-run audit entry.
 * Strictly excludes image bytes/URLs, 128-D/512-D vectors, emails, phones, and credentials.
 */
export interface FaceMigrationDryRunMemberItem {
  memberId: string;
  memberCode: string;
  isActive: boolean;
  legacyHasPhoto: boolean;
  legacyPhotoSourceKind:
    'NONE' | 'INLINE_DATA_URI' | 'EXTERNAL_URL_SKIPPED' | 'INVALID_FORMAT';
  legacyImageWidth: number | null;
  legacyImageHeight: number | null;
  legacyDescriptor128Present: boolean;
  legacyPhotoVersionMatches: boolean | null;
  v2ActiveRevision: number | null;
  consentStatus: FaceMigrationConsentStatus;
  modelSuitability: FaceMigrationModelSuitability;
  disposition: FaceMigrationDryRunDisposition;
  backfillEligibleNow: false;
  reasonCodes: FaceMigrationDryRunReasonCode[];
}

export interface FaceMigrationBackfillGateSpec {
  gateId: string;
  requiredBeforePhase: 'P4' | 'P5' | 'P8';
  satisfiedInP3: false;
  description: string;
}

export interface FaceMigrationDryRunReport {
  mode: 'DRY_RUN_ONLY';
  dataOrigin: 'LOCAL_FIXTURE' | 'DISPOSABLE_LOCAL_POSTGRES';
  realMemberDataUsed: false;
  writesPerformed: 0;
  generatedAt: string;
  targetModelVersion: string;
  targetPreprocessVersion: string;
  targetEmbeddingDimension: number;
  totals: {
    totalMembersScanned: number;
    activeUsers: number;
    inactiveUsers: number;
    withLegacyPhoto: number;
    withLegacy128Descriptor: number;
    alreadyEnrolledV2: number;
    revokedDoNotBackfill: number;
    noLegacyPhoto: number;
    legacyPhotoUnusableRetakeRequired: number;
    needsConsentAndReview: number;
    modelSuitabilityUnassessed: number;
  };
  reasonCounts: Partial<Record<FaceMigrationDryRunReasonCode, number>>;
  members: FaceMigrationDryRunMemberItem[];
  applyGates: FaceMigrationBackfillGateSpec[];
}

export enum FaceEnrollmentDraftStatus {
  OPEN = 'OPEN',
  CAPTURED = 'CAPTURED',
  CONSUMED = 'CONSUMED',
  CANCELLED = 'CANCELLED',
  EXPIRED = 'EXPIRED',
  FAILED = 'FAILED',
}

export enum FaceEnrollmentErrorCode {
  FACE_AI_UNAVAILABLE = 'FACE_AI_UNAVAILABLE',
  FACE_AI_BUSY = 'FACE_AI_BUSY',
  FACE_AI_TIMEOUT = 'FACE_AI_TIMEOUT',
  FACE_INDEX_NOT_READY = 'FACE_INDEX_NOT_READY',
  CONSENT_REQUIRED = 'CONSENT_REQUIRED',
  ENROLLMENT_TARGET_TAMPERED = 'ENROLLMENT_TARGET_TAMPERED',
  INVALID_MULTIPART_UPLOAD = 'INVALID_MULTIPART_UPLOAD',
  UPLOAD_PAYLOAD_TOO_LARGE = 'UPLOAD_PAYLOAD_TOO_LARGE',
  UPLOAD_TIMEOUT = 'UPLOAD_TIMEOUT',
  SAMPLE_COUNT_OUT_OF_BOUNDS = 'SAMPLE_COUNT_OUT_OF_BOUNDS',
  INVALID_IMAGE_FORMAT = 'INVALID_IMAGE_FORMAT',
  IMAGE_PIXEL_LIMIT_EXCEEDED = 'IMAGE_PIXEL_LIMIT_EXCEEDED',
  IMAGE_DIMENSIONS_OUT_OF_RANGE = 'IMAGE_DIMENSIONS_OUT_OF_RANGE',
  NO_FACE_DETECTED = 'NO_FACE_DETECTED',
  MULTIPLE_FACES_DETECTED = 'MULTIPLE_FACES_DETECTED',
  FACE_TOO_SMALL = 'FACE_TOO_SMALL',
  FACE_TOO_BLURRY = 'FACE_TOO_BLURRY',
  FACE_POSE_INVALID = 'FACE_POSE_INVALID',
  SAMPLE_IDENTITY_INCONSISTENT = 'SAMPLE_IDENTITY_INCONSISTENT',
  DUPLICATE_MEMBER_FACE = 'DUPLICATE_MEMBER_FACE',
  AMBIGUOUS_DUPLICATE_FACE = 'AMBIGUOUS_DUPLICATE_FACE',
  ENROLLMENT_DRAFT_NOT_FOUND = 'ENROLLMENT_DRAFT_NOT_FOUND',
  ENROLLMENT_DRAFT_INVALID_STATE = 'ENROLLMENT_DRAFT_INVALID_STATE',
  ENROLLMENT_DRAFT_SESSION_MISMATCH = 'ENROLLMENT_DRAFT_SESSION_MISMATCH',
  ENROLLMENT_OPERATION_CONFLICT = 'ENROLLMENT_OPERATION_CONFLICT',
}

/**
 * Distinct member conflict candidate returned on duplicate or ambiguous enrollment rejection.
 * Aggregated strictly by memberId (never duplicate sample rows for the same member).
 */
export interface FaceDuplicateCandidateSummary {
  memberId: string;
  memberCode: string;
  fullName: string;
  isActive: boolean;
  similarityScore: number;
  band: 'DUPLICATE' | 'AMBIGUOUS';
}

export interface FaceEnrollmentErrorBody {
  statusCode: number;
  code: FaceEnrollmentErrorCode;
  message: string;
  sampleOrdinal?: number;
  conflicts?: FaceDuplicateCandidateSummary[];
}

export interface CreateFaceEnrollmentDraftRequest {
  consentConfirmed: boolean;
  consentVersion?: string;
}

export interface FaceEnrollmentDraftSummary {
  draftId: string;
  draftReference: string;
  status: FaceEnrollmentDraftStatus;
  consentConfirmed: boolean;
  consentAcceptedAt: string;
  consentVersion: string;
  stationId: string | null;
  captureSessionId: string | null;
  sampleCount: number;
  modelVersion: string | null;
  consumedMemberId: string | null;
  consumedEnrollmentId: string | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Phone-safe acknowledgement returned to a paired ENROLL_CAPTURE device after multipart submission.
 * Intentionally omits memberId, portraits, embeddings, objectKeys, and signed URLs.
 */
export interface PhoneEnrollmentUploadResponse {
  requestId: string;
  stationId: string;
  captureSessionId: string;
  grantRevision: number;
  targetType: EnrollmentCaptureTargetType;
  outcome: 'ENROLLED_ACTIVE' | 'STAGED_FOR_DRAFT';
  enrollmentRevision: number | null;
  acceptedSampleCount: number;
  acceptedPoses: EnrollmentCapturePose[];
  modelVersion: string;
  completedAt: string;
}

export interface MemberFaceEnrollmentStatusResponse {
  memberId: string;
  hasActiveV2Enrollment: boolean;
  activeEnrollment: FaceEnrollmentSummary | null;
  latestRevokedAt: string | null;
  previewSignedUrl: string | null;
  previewExpiresAt: string | null;
  indexState: 'UNLOADED' | 'READY' | 'NOT_READY';
  indexEpoch: number;
}

export interface RevokeMemberFaceEnrollmentRequest {
  reason?: string;
  idempotencyKey?: string;
}

/** Client scheduling only: presence never authorizes identity or entry. */
export const FACE_PHONE_PRESENCE_SPEC = {
  inputSize: 320,
  scoreThreshold: 0.25,
  emptyPollMs: 1000,
  confirmPollMs: 250,
  consecutiveDetections: 2,
  modelTimeoutMs: 15000,
  inferenceTimeoutMs: 2000,
  fallbackPollMs: 10000,
} as const;

/** Opt-in, device-local diagnostics. No identifiers, portraits, grants or embeddings. */
export interface PhoneScanTimingSample {
  serverTiming?: CameraScanServerTiming;
  origin: 'FIRST_POSITIVE_PROBE' | 'CAPTURE_FALLBACK';
  outcome: FaceRecognitionOutcomeCode;
  totalMs: number;
  probeMs: number;
  captureMs: number;
  challengeMs: number;
  requestMs: number;
  otherMs: number;
  attempts: number;
  uiDelayMs: number | null;
}
