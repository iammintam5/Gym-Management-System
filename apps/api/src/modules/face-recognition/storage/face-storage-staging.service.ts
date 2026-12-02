import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  EnrollmentCapturePose,
  FACE_ENROLLMENT_LOCK_ORDER,
  FACE_ENROLLMENT_MODEL_SPEC,
  FACE_ENROLLMENT_SAMPLE_RULES,
  FACE_STORAGE_RETENTION_POLICY,
  FaceEmbeddingMetric,
  FaceEmbeddingNormalization,
  FaceEnrollmentStatus,
  FaceStorageErrorCode,
  FaceStorageObjectStatus,
  type FaceEnrollmentSampleSummary,
  type FaceEnrollmentSummary,
} from '@gym/contracts';
import { Prisma } from '@gym/database';
import { DatabaseService } from '../../database/database.module';
import {
  assertPinnedModelMetadata,
  assertValidFaceEmbedding512,
  assertValidOwnedObjectKey,
  buildOwnedEnrollmentSampleKey,
  computeUnitCentroidEmbedding512,
  validateJpegSampleBytes,
} from '../v2/face-v2-domain.helpers';
import {
  FaceStorageException,
  PRIVATE_FACE_STORAGE_PORT,
  type PrivateFaceStoragePort,
} from './private-face-storage.interface';

const UUID_STRING_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createStagingConflict(
  code: FaceStorageErrorCode,
  message: string,
): ConflictException & { code: FaceStorageErrorCode } {
  const error = new ConflictException({
    statusCode: 409,
    code,
    message,
  }) as ConflictException & { code: FaceStorageErrorCode };
  error.code = code;
  return error;
}

interface LockedStagedObjectRow {
  id: string;
  member_id: string | null;
  owner_draft_ref: string | null;
  storage_bucket: string;
  object_key: string;
  content_type: string;
  byte_length: number;
  sha256: string;
  status: string;
  bound_enrollment_id: string | null;
  bound_sample_id: string | null;
  grace_expires_at: Date;
  cleanup_eligible_at: Date | null;
  claim_token: string | null;
  claim_generation: number;
  claimed_at: Date | null;
  claim_expires_at: Date | null;
  upload_completed_at: Date | null;
  attempt_count: number;
  max_attempts: number;
  next_attempt_at: Date | null;
  last_error_code: string | null;
  cleaned_at: Date | null;
}

type ClaimCandidateOutcome =
  | {
      outcome: 'CLAIMED';
      id: string;
      storageBucket: string;
      objectKey: string;
      claimToken: string;
      claimGeneration: number;
      claimedAt: Date;
      attemptCount: number;
      maxAttempts: number;
    }
  | { outcome: 'PROTECTED_SKIPPED' }
  | { outcome: 'TERMINAL_FAILED' }
  | { outcome: 'SKIPPED' };

export interface StageEnrollmentSampleInput {
  memberId?: string | null;
  ownerDraftRef?: string | null;
  enrollmentAttemptId: string;
  ordinal: number;
  jpegBytes: Buffer;
  expectedSha256?: string;
  actorId?: string | null;
  randomHex?: string;
  now?: Date;
}

export interface StagedSampleHandle {
  stagedObjectId: string;
  storageBucket: string;
  objectKey: string;
  ordinal: number;
  byteLength: number;
  sha256: string;
  graceExpiresAt: string;
}

export interface ActivateStagedSampleSpec {
  stagedObjectId: string;
  ordinal: number;
  pose?: EnrollmentCapturePose | null;
  imageWidth: number;
  imageHeight: number;
  detectionScore: number;
  blurScore?: number | null;
  faceBoxWidth?: number | null;
  faceBoxHeight?: number | null;
  embedding: readonly number[];
}

export interface ActivateStagedEnrollmentInput {
  memberId: string;
  ownerDraftRef?: string | null;
  modelPackName?: string;
  modelVersion: string;
  detectorModelVersion?: string;
  preprocessVersion: string;
  identityEmbedding?: readonly number[];
  consentAcceptedAt: Date;
  consentVersion?: string;
  consentActorId?: string | null;
  enrolledById?: string | null;
  samples: readonly ActivateStagedSampleSpec[];
  now?: Date;
  /** Test-only hook invoked inside the DB transaction right before commit to verify rollback safety. */
  beforeCommitHook?: (tx: Prisma.TransactionClient) => Promise<void>;
}

export interface ActivatedFaceEnrollmentResult {
  enrollment: FaceEnrollmentSummary;
  samples: FaceEnrollmentSampleSummary[];
  supersededEnrollmentId: string | null;
}

export interface RevokeActiveEnrollmentInput {
  memberId: string;
  revokedById?: string | null;
  reason?: string | null;
  now?: Date;
}

export interface BoundedOrphanCleanupOptions {
  signal?: AbortSignal;
  now?: Date;
  limit?: number;
  /** Optional override for lease duration in deterministic crash/lease-expiry tests (bounded >= 1000ms). */
  leaseDurationMs?: number;
}

export interface BoundedOrphanCleanupResult {
  evaluatedCount: number;
  cleanedUpCount: number;
  alreadyAbsentCount: number;
  protectedSkippedCount: number;
  retryScheduledCount: number;
  terminalFailedCount: number;
}

export interface CompensationOwnerScope {
  memberId?: string | null;
  ownerDraftRef?: string | null;
}

@Injectable()
export class FaceStorageStagingService {
  constructor(
    private readonly db: DatabaseService,
    @Inject(PRIVATE_FACE_STORAGE_PORT)
    private readonly storage: PrivateFaceStoragePort,
  ) {}

  private ensureStorageConfigured(): string {
    if (!this.storage.isAvailable() || !this.storage.configuredBucket) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_UNAVAILABLE,
        'Private face enrollment storage is unavailable.',
        503,
      );
    }
    return this.storage.configuredBucket;
  }

  /**
   * Records durable PENDING_UPLOAD intent outside the activation transaction,
   * uploads under an opaque owned key, and atomically promotes to STAGED only if
   * the staging window has not expired and no cleanup worker has claimed the row.
   * Never revives a claimed or cleaned object back into STAGED.
   */
  async stageSampleObject(
    input: StageEnrollmentSampleInput,
  ): Promise<StagedSampleHandle> {
    const bucket = this.ensureStorageConfigured();
    const startNow = input.now ?? new Date();
    const startedMonoMs = performance.now();
    const objectKey = buildOwnedEnrollmentSampleKey({
      memberId: input.memberId,
      ownerDraftRef: input.ownerDraftRef,
      enrollmentAttemptId: input.enrollmentAttemptId,
      ordinal: input.ordinal,
      randomHex: input.randomHex,
    });
    const { byteLength, sha256 } = validateJpegSampleBytes(
      input.jpegBytes,
      input.expectedSha256,
    );
    const graceExpiresAt = new Date(
      startNow.getTime() + FACE_STORAGE_RETENTION_POLICY.stagingGracePeriodMs,
    );

    const staged = await this.db.client.faceStorageStagedObject.create({
      data: {
        memberId: input.memberId ?? null,
        ownerDraftRef: input.ownerDraftRef?.trim() || null,
        storageBucket: bucket,
        objectKey,
        contentType: FACE_ENROLLMENT_SAMPLE_RULES.allowedContentType,
        byteLength,
        sha256,
        status: FaceStorageObjectStatus.PENDING_UPLOAD,
        actorId: input.actorId ?? null,
        graceExpiresAt,
        maxAttempts: FACE_STORAGE_RETENTION_POLICY.maxCleanupAttempts,
      },
    });

    try {
      await this.storage.putObject({
        bucket,
        objectKey,
        contentType: FACE_ENROLLMENT_SAMPLE_RULES.allowedContentType,
        body: input.jpegBytes,
        expectedSha256: sha256,
      });
    } catch (error) {
      const elapsedMs = Math.max(
        0,
        Math.round(performance.now() - startedMonoMs),
      );
      const failureNow = new Date(startNow.getTime() + elapsedMs);
      const errorCode =
        error instanceof FaceStorageException ? error.code : 'UPLOAD_EXCEPTION';
      await this.markStagedObjectsForCompensation(
        [staged.id],
        errorCode,
        failureNow,
      );
      throw error;
    }

    const elapsedUploadMs = Math.max(
      0,
      Math.round(performance.now() - startedMonoMs),
    );
    const completionNow = new Date(startNow.getTime() + elapsedUploadMs);

    const promoted = await this.db.client.faceStorageStagedObject.updateMany({
      where: {
        id: staged.id,
        status: FaceStorageObjectStatus.PENDING_UPLOAD,
        claimGeneration: 0,
        claimToken: null,
        boundSampleId: null,
        boundEnrollmentId: null,
        cleanupEligibleAt: null,
        graceExpiresAt: { gt: completionNow },
      },
      data: {
        status: FaceStorageObjectStatus.STAGED,
        uploadCompletedAt: completionNow,
      },
    });

    if (promoted.count !== 1) {
      await this.recordLateUploadForCleanup(staged.id, completionNow);
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_OBJECT_CLAIMED_OR_EXPIRED,
        'Staged upload completed after staging grace window expired or cleanup claimed the object.',
        409,
      );
    }

    return {
      stagedObjectId: staged.id,
      storageBucket: bucket,
      objectKey,
      ordinal: input.ordinal,
      byteLength,
      sha256,
      graceExpiresAt: graceExpiresAt.toISOString(),
    };
  }

  private async recordLateUploadForCleanup(
    stagedObjectId: string,
    completionNow: Date,
  ): Promise<void> {
    try {
      await this.db.client.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<LockedStagedObjectRow[]>`
          SELECT *
          FROM "face_storage_staged_objects"
          WHERE "id" = ${stagedObjectId}::uuid
          FOR UPDATE
        `;
        const row = rows[0];
        if (!row || row.status === FaceStorageObjectStatus.BOUND) {
          return;
        }

        if (row.status === FaceStorageObjectStatus.PENDING_UPLOAD) {
          await tx.faceStorageStagedObject.update({
            where: { id: row.id },
            data: {
              status: FaceStorageObjectStatus.CLEANUP_PENDING,
              cleanupEligibleAt: completionNow,
              nextAttemptAt: completionNow,
              uploadCompletedAt: completionNow,
              lastErrorCode: 'STAGING_GRACE_EXPIRED_DURING_UPLOAD',
            },
          });
          return;
        }

        if (row.status === FaceStorageObjectStatus.CLEANUP_CLAIMED) {
          // Do not clobber an active claim lease; recording uploadCompletedAt >= claimedAt
          // forces finalizeClaimedCleanup to schedule one more delete pass after the in-flight delete returns.
          await tx.faceStorageStagedObject.update({
            where: { id: row.id },
            data: {
              uploadCompletedAt: completionNow,
            },
          });
          return;
        }

        if (
          row.status === FaceStorageObjectStatus.CLEANED_UP ||
          row.status === FaceStorageObjectStatus.CLEANUP_FAILED ||
          row.status === FaceStorageObjectStatus.CLEANUP_PENDING
        ) {
          await tx.faceStorageStagedObject.update({
            where: { id: row.id },
            data: {
              status: FaceStorageObjectStatus.CLEANUP_PENDING,
              cleanedAt: null,
              attemptCount: 0,
              cleanupEligibleAt: completionNow,
              nextAttemptAt: completionNow,
              uploadCompletedAt: completionNow,
              lastErrorCode: 'LATE_UPLOAD_AFTER_CLEANUP',
            },
          });
        }
      });
    } catch {
      // Best-effort durable compensation hint; row is already outside STAGED/BOUND so it can never be activated.
    }
  }

  /**
   * Uploads 1..5 samples for a single enrollment attempt; if any upload fails,
   * schedules grace-period cleanup for all objects in the attempt without touching
   * any existing ACTIVE enrollment.
   */
  async stageSampleBatch(params: {
    memberId?: string | null;
    ownerDraftRef?: string | null;
    enrollmentAttemptId: string;
    actorId?: string | null;
    now?: Date;
    samples: ReadonlyArray<{
      ordinal: number;
      jpegBytes: Buffer;
      expectedSha256?: string;
      randomHex?: string;
    }>;
  }): Promise<StagedSampleHandle[]> {
    this.assertContiguousSampleOrdinals(params.samples.map((s) => s.ordinal));
    const now = params.now ?? new Date();
    const handles: StagedSampleHandle[] = [];

    try {
      for (const sample of params.samples) {
        const handle = await this.stageSampleObject({
          memberId: params.memberId,
          ownerDraftRef: params.ownerDraftRef,
          enrollmentAttemptId: params.enrollmentAttemptId,
          ordinal: sample.ordinal,
          jpegBytes: sample.jpegBytes,
          expectedSha256: sample.expectedSha256,
          actorId: params.actorId,
          randomHex: sample.randomHex,
          now,
        });
        handles.push(handle);
      }
      return handles;
    } catch (error) {
      if (handles.length > 0) {
        await this.markStagedObjectsForCompensation(
          handles.map((h) => h.stagedObjectId),
          'BATCH_STAGE_ABORTED',
          now,
          {
            memberId: params.memberId ?? null,
            ownerDraftRef: params.ownerDraftRef ?? null,
          },
        );
      }
      throw error;
    }
  }

  /**
   * Atomically activates a staged 512-D enrollment inside PostgreSQL ACID:
   * - Acquires `FOR UPDATE` row locks on all target `face_storage_staged_objects` rows,
   *   serializing strictly against `runBoundedOrphanCleanup` claim transactions.
   * - Rejects any expired (`grace_expires_at <= now`), claimed (`claim_generation > 0`),
   *   or non-STAGED object before touching any existing ACTIVE enrollment.
   * - Supersedes any prior ACTIVE enrollment while retaining its historical objects/samples.
   * - Inserts STAGING enrollment -> 1..5 samples -> binds staged objects -> promotes to ACTIVE.
   * - If the transaction rolls back, the prior ACTIVE enrollment and its objects remain untouched,
   *   and owned uncommitted STAGED objects are marked CLEANUP_PENDING for post-grace cleanup.
   */
  /**
   * Participates directly in a caller-owned PostgreSQL `$transaction` (e.g., atomic new-member
   * creation + face enrollment activation, or global duplicate-locked replacement) so there is
   * never a nested independent transaction that could leave an orphan member or enrollment.
   * Caller must invoke `compensateFailedActivation` in its outer `catch` after `$transaction` rolls back.
   */
  async activateStagedEnrollmentInTransaction(
    tx: Prisma.TransactionClient,
    input: ActivateStagedEnrollmentInput,
  ): Promise<ActivatedFaceEnrollmentResult> {
    const bucket = this.ensureStorageConfigured();
    const now = input.now ?? new Date();

    if (!UUID_STRING_REGEX.test(input.memberId)) {
      throw new BadRequestException('memberId must be a valid UUID.');
    }

    if (
      !(input.consentAcceptedAt instanceof Date) ||
      Number.isNaN(input.consentAcceptedAt.getTime())
    ) {
      throw new BadRequestException(
        'Explicit biometric consent timestamp is required.',
      );
    }

    const consentVersion = (
      input.consentVersion ?? FACE_ENROLLMENT_MODEL_SPEC.defaultConsentVersion
    ).trim();
    if (!consentVersion || consentVersion.length > 64) {
      throw new BadRequestException('consentVersion must be 1..64 characters.');
    }

    assertPinnedModelMetadata({
      modelPackName: input.modelPackName,
      modelVersion: input.modelVersion,
      detectorModelVersion: input.detectorModelVersion,
      preprocessVersion: input.preprocessVersion,
    });

    const sortedSamples = [...input.samples].sort(
      (left, right) => left.ordinal - right.ordinal,
    );
    this.assertContiguousSampleOrdinals(sortedSamples.map((s) => s.ordinal));

    const validatedSampleEmbeddings = sortedSamples.map((sample, idx) => {
      if (!UUID_STRING_REGEX.test(sample.stagedObjectId)) {
        throw new BadRequestException(
          `samples[${idx}].stagedObjectId must be a valid UUID.`,
        );
      }
      this.assertValidSampleMetadata(sample, idx);
      return assertValidFaceEmbedding512(
        sample.embedding,
        `samples[${idx}].embedding`,
      );
    });

    const identityEmbedding = input.identityEmbedding
      ? assertValidFaceEmbedding512(
          input.identityEmbedding,
          'identityEmbedding',
        )
      : computeUnitCentroidEmbedding512(validatedSampleEmbeddings);

    const stagedIds = sortedSamples.map((s) => s.stagedObjectId);
    if (new Set(stagedIds).size !== stagedIds.length) {
      throw new BadRequestException(
        'Each sample must reference a distinct stagedObjectId.',
      );
    }

    const sortedStagedIdsForLock = [...stagedIds].sort();

    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${FACE_ENROLLMENT_LOCK_ORDER.memberEnrollmentLockPrefix}${input.memberId}`}, 0))::text`;

    const member = await tx.memberProfile.findUnique({
      where: { id: input.memberId },
      select: { id: true },
    });
    if (!member) {
      throw new NotFoundException('Member profile not found.');
    }

    const uuidFragments = sortedStagedIdsForLock.map(
      (id) => Prisma.sql`${id}::uuid`,
    );
    const lockedRows = await tx.$queryRaw<LockedStagedObjectRow[]>(
      Prisma.sql`
        SELECT *
        FROM "face_storage_staged_objects"
        WHERE "id" IN (${Prisma.join(uuidFragments)})
        ORDER BY "id" ASC
        FOR UPDATE
      `,
    );

    if (lockedRows.length !== stagedIds.length) {
      throw createStagingConflict(
        FaceStorageErrorCode.FACE_STORAGE_OBJECT_NOT_FOUND,
        'One or more staged face objects could not be found.',
      );
    }

    const stagedById = new Map(lockedRows.map((row) => [row.id, row]));
    for (const spec of sortedSamples) {
      const row = stagedById.get(spec.stagedObjectId)!;

      const matchesMember = row.member_id === input.memberId;
      const matchesDraft =
        row.member_id === null &&
        Boolean(input.ownerDraftRef?.trim()) &&
        row.owner_draft_ref === input.ownerDraftRef?.trim();
      if (!matchesMember && !matchesDraft) {
        throw createStagingConflict(
          FaceStorageErrorCode.FACE_STORAGE_OBJECT_CONFLICT,
          'Staged face object ownership does not match target member.',
        );
      }

      if (row.storage_bucket !== bucket) {
        throw createStagingConflict(
          FaceStorageErrorCode.FACE_STORAGE_BUCKET_INVALID,
          'Staged face object bucket does not match configured private bucket.',
        );
      }

      if (
        row.status !== FaceStorageObjectStatus.STAGED ||
        row.claim_generation !== 0 ||
        row.claim_token !== null ||
        row.bound_sample_id !== null ||
        row.bound_enrollment_id !== null ||
        row.cleaned_at !== null ||
        row.cleanup_eligible_at !== null ||
        row.grace_expires_at.getTime() <= now.getTime()
      ) {
        throw createStagingConflict(
          FaceStorageErrorCode.FACE_STORAGE_OBJECT_CLAIMED_OR_EXPIRED,
          'Staged face object has expired or been claimed for cleanup and cannot be activated.',
        );
      }
    }

    const [previousActive, maxRevisionAgg] = await Promise.all([
      tx.faceEnrollment.findFirst({
        where: {
          memberId: input.memberId,
          status: FaceEnrollmentStatus.ACTIVE,
        },
        select: { id: true, revision: true },
      }),
      tx.faceEnrollment.aggregate({
        where: { memberId: input.memberId },
        _max: { revision: true },
      }),
    ]);

    const nextRevision = (maxRevisionAgg._max.revision ?? 0) + 1;

    if (previousActive) {
      await tx.faceEnrollment.update({
        where: { id: previousActive.id },
        data: {
          status: FaceEnrollmentStatus.SUPERSEDED,
          supersededAt: now,
        },
      });
    }

    const stagingEnrollment = await tx.faceEnrollment.create({
      data: {
        memberId: input.memberId,
        revision: nextRevision,
        status: FaceEnrollmentStatus.STAGING,
        modelPackName: FACE_ENROLLMENT_MODEL_SPEC.modelPackName,
        modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
        detectorModelVersion: FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion,
        preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
        embeddingDimension: FACE_ENROLLMENT_MODEL_SPEC.embeddingDimension,
        embeddingMetric: FACE_ENROLLMENT_MODEL_SPEC.embeddingMetric,
        embeddingNormalization:
          FACE_ENROLLMENT_MODEL_SPEC.embeddingNormalization,
        identityEmbedding,
        sampleCount: sortedSamples.length,
        consentAcceptedAt: input.consentAcceptedAt,
        consentVersion,
        consentActorId: input.consentActorId ?? null,
        enrolledById: input.enrolledById ?? null,
      },
    });

    const createdSamples: FaceEnrollmentSampleSummary[] = [];
    for (let i = 0; i < sortedSamples.length; i++) {
      const spec = sortedSamples[i]!;
      const stagedRow = stagedById.get(spec.stagedObjectId)!;
      const sampleRow = await tx.faceEnrollmentSample.create({
        data: {
          enrollmentId: stagingEnrollment.id,
          ordinal: spec.ordinal,
          pose: spec.pose ?? null,
          storageBucket: stagedRow.storage_bucket,
          objectKey: stagedRow.object_key,
          contentType: stagedRow.content_type,
          byteLength: stagedRow.byte_length,
          sha256: stagedRow.sha256,
          imageWidth: spec.imageWidth,
          imageHeight: spec.imageHeight,
          detectionScore: spec.detectionScore,
          blurScore: spec.blurScore ?? null,
          faceBoxWidth: spec.faceBoxWidth ?? null,
          faceBoxHeight: spec.faceBoxHeight ?? null,
          modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
          preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
          embeddingDimension: FACE_ENROLLMENT_MODEL_SPEC.embeddingDimension,
          embedding: validatedSampleEmbeddings[i]!,
        },
      });

      const boundResult = await tx.faceStorageStagedObject.updateMany({
        where: {
          id: stagedRow.id,
          status: FaceStorageObjectStatus.STAGED,
          claimGeneration: 0,
          claimToken: null,
          boundSampleId: null,
          boundEnrollmentId: null,
          cleanupEligibleAt: null,
          graceExpiresAt: { gt: now },
        },
        data: {
          memberId: input.memberId,
          status: FaceStorageObjectStatus.BOUND,
          boundEnrollmentId: stagingEnrollment.id,
          boundSampleId: sampleRow.id,
          cleanupEligibleAt: null,
          nextAttemptAt: null,
          lastErrorCode: null,
        },
      });

      if (boundResult.count !== 1) {
        throw createStagingConflict(
          FaceStorageErrorCode.FACE_STORAGE_OBJECT_CLAIMED_OR_EXPIRED,
          'Staged face object could not be atomically bound during activation.',
        );
      }

      createdSamples.push(this.mapSampleSummary(sampleRow));
    }

    const activeEnrollment = await tx.faceEnrollment.update({
      where: { id: stagingEnrollment.id },
      data: {
        status: FaceEnrollmentStatus.ACTIVE,
        activatedAt: now,
      },
    });

    if (previousActive) {
      await tx.faceEnrollment.update({
        where: { id: previousActive.id },
        data: { supersededById: activeEnrollment.id },
      });
    }

    await tx.auditLog.create({
      data: {
        actorId: input.enrolledById ?? null,
        action: previousActive
          ? 'FACE_ENROLLMENT_V2_REPLACED'
          : 'FACE_ENROLLMENT_V2_ACTIVATED',
        entityType: 'FACE_ENROLLMENT_V2',
        entityId: activeEnrollment.id,
        metadata: {
          memberId: input.memberId,
          revision: activeEnrollment.revision,
          sampleCount: activeEnrollment.sampleCount,
          modelVersion: activeEnrollment.modelVersion,
          preprocessVersion: activeEnrollment.preprocessVersion,
          supersededEnrollmentId: previousActive?.id ?? null,
        },
      },
    });

    if (input.beforeCommitHook) {
      await input.beforeCommitHook(tx);
    }

    return {
      enrollment: this.mapEnrollmentSummary(activeEnrollment),
      samples: createdSamples,
      supersededEnrollmentId: previousActive?.id ?? null,
    };
  }

  async compensateStagedObjectsAfterRollback(
    stagedIds: readonly string[],
    errorCode: string,
    now: Date,
    ownerScope?: CompensationOwnerScope,
  ): Promise<void> {
    await this.markStagedObjectsForCompensation(
      stagedIds,
      errorCode,
      now,
      ownerScope,
    );
  }

  async activateStagedEnrollment(
    input: ActivateStagedEnrollmentInput,
  ): Promise<ActivatedFaceEnrollmentResult> {
    const now = input.now ?? new Date();
    const stagedIds = input.samples.map((s) => s.stagedObjectId);
    const ownerScope: CompensationOwnerScope = {
      memberId: input.memberId,
      ownerDraftRef: input.ownerDraftRef ?? null,
    };

    try {
      return await this.db.client.$transaction(async (tx) =>
        this.activateStagedEnrollmentInTransaction(tx, input),
      );
    } catch (error) {
      await this.markStagedObjectsForCompensation(
        stagedIds,
        'ACTIVATION_TX_ROLLED_BACK',
        now,
        ownerScope,
      );
      throw error;
    }
  }

  /**
   * Explicitly revokes a member's ACTIVE v2 enrollment inside a caller transaction
   * following canonical lock order (global -> member) without touching legacy photos/descriptors.
   */
  async revokeActiveEnrollmentInTransaction(
    tx: Prisma.TransactionClient,
    input: RevokeActiveEnrollmentInput,
  ): Promise<FaceEnrollmentSummary> {
    const now = input.now ?? new Date();
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${FACE_ENROLLMENT_LOCK_ORDER.globalEnrollmentLockKey}, 0))::text`;
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${FACE_ENROLLMENT_LOCK_ORDER.memberEnrollmentLockPrefix}${input.memberId}`}, 0))::text`;

    const active = await tx.faceEnrollment.findFirst({
      where: {
        memberId: input.memberId,
        status: FaceEnrollmentStatus.ACTIVE,
      },
    });
    if (!active) {
      throw new NotFoundException(
        'No active v2 face enrollment exists for this member.',
      );
    }

    const revoked = await tx.faceEnrollment.update({
      where: { id: active.id },
      data: {
        status: FaceEnrollmentStatus.REVOKED,
        revokedAt: now,
        revokedById: input.revokedById ?? null,
        revocationReason: input.reason?.trim() || null,
      },
    });

    await tx.auditLog.create({
      data: {
        actorId: input.revokedById ?? null,
        action: 'FACE_ENROLLMENT_V2_REVOKED',
        entityType: 'FACE_ENROLLMENT_V2',
        entityId: revoked.id,
        metadata: {
          memberId: input.memberId,
          revision: revoked.revision,
          reason: revoked.revocationReason,
        },
      },
    });

    return this.mapEnrollmentSummary(revoked);
  }

  /**
   * Explicitly revokes a member's ACTIVE v2 enrollment without touching legacy
   * `idPhotoUrl` or `MemberFaceDescriptor` records and without deleting retained objects synchronously.
   */
  async revokeActiveEnrollment(
    input: RevokeActiveEnrollmentInput,
  ): Promise<FaceEnrollmentSummary> {
    return this.db.client.$transaction(async (tx) =>
      this.revokeActiveEnrollmentInTransaction(tx, input),
    );
  }

  /**
   * Bounded, multi-worker-safe orphan cleanup using short atomic DB claim leases (`CLEANUP_CLAIMED`)
   * and monotonic `claim_generation` + `claim_token` fencing:
   * - Claim phase runs inside a short `FOR UPDATE SKIP LOCKED` transaction (zero network I/O),
   *   verifies bucket/key ownership and absence of `face_enrollment_samples` references, and
   *   transitions the row to `CLEANUP_CLAIMED` so concurrent `activateStagedEnrollment` cannot bind it.
   * - `storage.deleteObject` runs outside any DB transaction.
   * - Finalization updates only if `(status = 'CLEANUP_CLAIMED', claim_token, claim_generation)` still
   *   match, preventing a delayed worker whose lease expired from overwriting newer worker state.
   */
  async runBoundedOrphanCleanup(
    options: BoundedOrphanCleanupOptions = {},
  ): Promise<BoundedOrphanCleanupResult> {
    const configuredBucket = this.ensureStorageConfigured();
    const now = options.now ?? new Date();
    const limit = Math.min(
      Math.max(
        1,
        options.limit ?? FACE_STORAGE_RETENTION_POLICY.maxCleanupBatchSize,
      ),
      FACE_STORAGE_RETENTION_POLICY.maxCleanupBatchSize,
    );
    const leaseDurationMs = Math.max(
      1000,
      options.leaseDurationMs ??
        FACE_STORAGE_RETENTION_POLICY.cleanupLeaseDurationMs,
    );

    const candidates = await this.db.client.faceStorageStagedObject.findMany({
      where: {
        boundSampleId: null,
        boundEnrollmentId: null,
        OR: [
          {
            status: {
              in: [
                FaceStorageObjectStatus.PENDING_UPLOAD,
                FaceStorageObjectStatus.STAGED,
                FaceStorageObjectStatus.CLEANUP_PENDING,
              ],
            },
            AND: [
              {
                OR: [
                  { cleanupEligibleAt: { not: null, lte: now } },
                  { cleanupEligibleAt: null, graceExpiresAt: { lte: now } },
                ],
              },
              {
                OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
              },
            ],
          },
          {
            status: FaceStorageObjectStatus.CLEANUP_CLAIMED,
            claimExpiresAt: { not: null, lte: now },
          },
        ],
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });

    const summary: BoundedOrphanCleanupResult = {
      evaluatedCount: 0,
      cleanedUpCount: 0,
      alreadyAbsentCount: 0,
      protectedSkippedCount: 0,
      retryScheduledCount: 0,
      terminalFailedCount: 0,
    };

    for (const candidate of candidates) {
      if (options.signal?.aborted) break;
      const claimResult = await this.claimCandidateForCleanup({
        candidateId: candidate.id,
        configuredBucket,
        now,
        leaseDurationMs,
      });

      if (options.signal?.aborted) break; // Lease recovery owns an interrupted claim.
      if (claimResult.outcome === 'SKIPPED') {
        continue;
      }

      summary.evaluatedCount += 1;

      if (claimResult.outcome === 'PROTECTED_SKIPPED') {
        summary.protectedSkippedCount += 1;
        continue;
      }

      if (claimResult.outcome === 'TERMINAL_FAILED') {
        summary.terminalFailedCount += 1;
        continue;
      }

      try {
        const deleteResult = await this.storage.deleteObject({
          bucket: claimResult.storageBucket,
          objectKey: claimResult.objectKey,
        });

        if (options.signal?.aborted) break;
        await this.finalizeClaimedCleanupSuccess(
          claimResult,
          deleteResult.alreadyAbsent,
          now,
          summary,
        );
      } catch (error) {
        if (options.signal?.aborted) break;
        const errorCode =
          error instanceof FaceStorageException
            ? error.code
            : 'DELETE_ATTEMPT_FAILED';
        await this.finalizeClaimedCleanupFailure(
          claimResult,
          errorCode,
          now,
          summary,
        );
      }
    }

    return summary;
  }

  private async claimCandidateForCleanup(params: {
    candidateId: string;
    configuredBucket: string;
    now: Date;
    leaseDurationMs: number;
  }): Promise<ClaimCandidateOutcome> {
    const { candidateId, configuredBucket, now, leaseDurationMs } = params;

    return this.db.client.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<LockedStagedObjectRow[]>`
        SELECT *
        FROM "face_storage_staged_objects"
        WHERE "id" = ${candidateId}::uuid
        FOR UPDATE SKIP LOCKED
      `;
      const row = locked[0];
      if (!row) {
        return { outcome: 'SKIPPED' };
      }

      if (
        row.status === FaceStorageObjectStatus.BOUND ||
        row.bound_sample_id !== null ||
        row.bound_enrollment_id !== null ||
        row.status === FaceStorageObjectStatus.CLEANED_UP ||
        row.status === FaceStorageObjectStatus.CLEANUP_FAILED
      ) {
        return { outcome: 'SKIPPED' };
      }

      if (row.status === FaceStorageObjectStatus.CLEANUP_CLAIMED) {
        if (
          row.claim_expires_at === null ||
          row.claim_expires_at.getTime() > now.getTime()
        ) {
          return { outcome: 'SKIPPED' };
        }
      } else if (
        row.status === FaceStorageObjectStatus.PENDING_UPLOAD ||
        row.status === FaceStorageObjectStatus.STAGED ||
        row.status === FaceStorageObjectStatus.CLEANUP_PENDING
      ) {
        const eligibleByTime =
          (row.cleanup_eligible_at !== null &&
            row.cleanup_eligible_at.getTime() <= now.getTime()) ||
          (row.cleanup_eligible_at === null &&
            row.grace_expires_at.getTime() <= now.getTime());
        const retryReady =
          row.next_attempt_at === null ||
          row.next_attempt_at.getTime() <= now.getTime();
        if (!eligibleByTime || !retryReady) {
          return { outcome: 'SKIPPED' };
        }
      } else {
        return { outcome: 'SKIPPED' };
      }

      if (row.attempt_count >= row.max_attempts) {
        if (row.status === FaceStorageObjectStatus.CLEANUP_CLAIMED) {
          await tx.faceStorageStagedObject.update({
            where: { id: row.id },
            data: {
              status: FaceStorageObjectStatus.CLEANUP_FAILED,
              claimToken: null,
              claimExpiresAt: null,
              nextAttemptAt: null,
              lastErrorCode:
                row.last_error_code ?? 'CLEANUP_LEASE_EXPIRED_MAX_ATTEMPTS',
            },
          });
          return { outcome: 'TERMINAL_FAILED' };
        }
        return { outcome: 'SKIPPED' };
      }

      // Guard 1: Never touch foreign buckets or non-owned object keys.
      let keyValid = row.storage_bucket === configuredBucket;
      if (keyValid) {
        try {
          assertValidOwnedObjectKey(row.object_key);
        } catch {
          keyValid = false;
        }
      }
      if (!keyValid) {
        await tx.faceStorageStagedObject.update({
          where: { id: row.id },
          data: {
            status: FaceStorageObjectStatus.CLEANUP_FAILED,
            claimToken: null,
            claimExpiresAt: null,
            nextAttemptAt: null,
            lastErrorCode: 'UNOWNED_BUCKET_OR_KEY_BLOCKED',
          },
        });
        return { outcome: 'TERMINAL_FAILED' };
      }

      // Guard 2: Recheck live DB sample references inside the row lock before claiming.
      const referencedSample = await tx.faceEnrollmentSample.findFirst({
        where: {
          storageBucket: row.storage_bucket,
          objectKey: row.object_key,
        },
        select: { id: true, enrollmentId: true },
      });

      if (referencedSample) {
        if (
          row.status === FaceStorageObjectStatus.STAGED &&
          row.claim_generation === 0
        ) {
          await tx.faceStorageStagedObject.update({
            where: { id: row.id },
            data: {
              status: FaceStorageObjectStatus.BOUND,
              boundEnrollmentId: referencedSample.enrollmentId,
              boundSampleId: referencedSample.id,
              cleanupEligibleAt: null,
              nextAttemptAt: null,
              lastErrorCode: null,
            },
          });
        } else {
          await tx.faceStorageStagedObject.update({
            where: { id: row.id },
            data: {
              status: FaceStorageObjectStatus.CLEANUP_FAILED,
              claimToken: null,
              claimExpiresAt: null,
              nextAttemptAt: null,
              lastErrorCode:
                FaceStorageErrorCode.FACE_STORAGE_REFERENCE_PROTECTED,
            },
          });
        }
        return { outcome: 'PROTECTED_SKIPPED' };
      }

      const claimToken = randomUUID();
      const claimGeneration = row.claim_generation + 1;
      const attemptCount = row.attempt_count + 1;
      const claimExpiresAt = new Date(now.getTime() + leaseDurationMs);

      await tx.faceStorageStagedObject.update({
        where: { id: row.id },
        data: {
          status: FaceStorageObjectStatus.CLEANUP_CLAIMED,
          claimToken,
          claimGeneration,
          claimedAt: now,
          claimExpiresAt,
          attemptCount,
          nextAttemptAt: null,
        },
      });

      return {
        outcome: 'CLAIMED',
        id: row.id,
        storageBucket: row.storage_bucket,
        objectKey: row.object_key,
        claimToken,
        claimGeneration,
        claimedAt: now,
        attemptCount,
        maxAttempts: row.max_attempts,
      };
    });
  }

  private async finalizeClaimedCleanupSuccess(
    claim: Extract<ClaimCandidateOutcome, { outcome: 'CLAIMED' }>,
    alreadyAbsent: boolean,
    now: Date,
    summary: BoundedOrphanCleanupResult,
  ): Promise<void> {
    await this.db.client.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<LockedStagedObjectRow[]>`
        SELECT *
        FROM "face_storage_staged_objects"
        WHERE "id" = ${claim.id}::uuid
        FOR UPDATE
      `;
      const row = locked[0];
      if (
        !row ||
        row.status !== FaceStorageObjectStatus.CLEANUP_CLAIMED ||
        row.claim_token !== claim.claimToken ||
        row.claim_generation !== claim.claimGeneration
      ) {
        return;
      }

      const lateUploadArrivedDuringClaim =
        row.upload_completed_at !== null &&
        row.upload_completed_at.getTime() >= claim.claimedAt.getTime();

      if (lateUploadArrivedDuringClaim) {
        const exhausted = claim.attemptCount >= claim.maxAttempts;
        await tx.faceStorageStagedObject.update({
          where: { id: claim.id },
          data: {
            status: exhausted
              ? FaceStorageObjectStatus.CLEANUP_FAILED
              : FaceStorageObjectStatus.CLEANUP_PENDING,
            claimToken: null,
            claimExpiresAt: null,
            cleanupEligibleAt: now,
            nextAttemptAt: exhausted ? null : now,
            lastErrorCode: 'LATE_UPLOAD_DURING_CLEANUP_CLAIM',
          },
        });
        if (exhausted) {
          summary.terminalFailedCount += 1;
        } else {
          summary.retryScheduledCount += 1;
        }
        return;
      }

      await tx.faceStorageStagedObject.update({
        where: { id: claim.id },
        data: {
          status: FaceStorageObjectStatus.CLEANED_UP,
          cleanedAt: now,
          claimToken: null,
          claimExpiresAt: null,
          nextAttemptAt: null,
          lastErrorCode: null,
        },
      });

      if (alreadyAbsent) {
        summary.alreadyAbsentCount += 1;
      } else {
        summary.cleanedUpCount += 1;
      }
    });
  }

  private async finalizeClaimedCleanupFailure(
    claim: Extract<ClaimCandidateOutcome, { outcome: 'CLAIMED' }>,
    errorCode: string,
    now: Date,
    summary: BoundedOrphanCleanupResult,
  ): Promise<void> {
    const exhausted = claim.attemptCount >= claim.maxAttempts;
    const backoffMs = Math.min(
      FACE_STORAGE_RETENTION_POLICY.cleanupRetryBaseDelayMs *
        2 ** (claim.attemptCount - 1),
      FACE_STORAGE_RETENTION_POLICY.cleanupRetryMaxDelayMs,
    );

    const updated = await this.db.client.faceStorageStagedObject.updateMany({
      where: {
        id: claim.id,
        status: FaceStorageObjectStatus.CLEANUP_CLAIMED,
        claimToken: claim.claimToken,
        claimGeneration: claim.claimGeneration,
      },
      data: {
        status: exhausted
          ? FaceStorageObjectStatus.CLEANUP_FAILED
          : FaceStorageObjectStatus.CLEANUP_PENDING,
        claimToken: null,
        claimExpiresAt: null,
        nextAttemptAt: exhausted ? null : new Date(now.getTime() + backoffMs),
        lastErrorCode: errorCode.slice(0, 120),
      },
    });

    if (updated.count === 1) {
      if (exhausted) {
        summary.terminalFailedCount += 1;
      } else {
        summary.retryScheduledCount += 1;
      }
    }
  }

  async markStagedObjectsForCompensation(
    stagedObjectIds: readonly string[],
    reasonCode: string,
    now = new Date(),
    ownerScope?: CompensationOwnerScope,
  ): Promise<void> {
    const validIds = stagedObjectIds.filter((id) => UUID_STRING_REGEX.test(id));
    if (validIds.length === 0) return;

    const cleanupEligibleAt = new Date(
      now.getTime() + FACE_STORAGE_RETENTION_POLICY.stagingGracePeriodMs,
    );

    const ownerFilter: Prisma.FaceStorageStagedObjectWhereInput = ownerScope
      ? ownerScope.memberId && ownerScope.ownerDraftRef?.trim()
        ? {
            OR: [
              { memberId: ownerScope.memberId },
              {
                memberId: null,
                ownerDraftRef: ownerScope.ownerDraftRef.trim(),
              },
            ],
          }
        : ownerScope.memberId
          ? { memberId: ownerScope.memberId }
          : ownerScope.ownerDraftRef?.trim()
            ? {
                memberId: null,
                ownerDraftRef: ownerScope.ownerDraftRef.trim(),
              }
            : {}
      : {};

    try {
      await this.db.client.faceStorageStagedObject.updateMany({
        where: {
          id: { in: validIds },
          ...ownerFilter,
          status: {
            in: [
              FaceStorageObjectStatus.PENDING_UPLOAD,
              FaceStorageObjectStatus.STAGED,
            ],
          },
          claimGeneration: 0,
          claimToken: null,
          boundSampleId: null,
          boundEnrollmentId: null,
        },
        data: {
          status: FaceStorageObjectStatus.CLEANUP_PENDING,
          cleanupEligibleAt,
          lastErrorCode: reasonCode.slice(0, 120),
        },
      });
    } catch {
      // Best-effort durable hint: even if the DB is temporarily unavailable,
      // unbound PENDING_UPLOAD/STAGED rows still become eligible at `graceExpiresAt`.
    }
  }

  private assertContiguousSampleOrdinals(ordinals: readonly number[]): void {
    if (
      ordinals.length < FACE_ENROLLMENT_SAMPLE_RULES.minActiveSampleCount ||
      ordinals.length > FACE_ENROLLMENT_SAMPLE_RULES.maxSampleCount
    ) {
      throw new BadRequestException(
        `Sample count must be between ${FACE_ENROLLMENT_SAMPLE_RULES.minActiveSampleCount} and ${FACE_ENROLLMENT_SAMPLE_RULES.maxSampleCount}.`,
      );
    }
    const sorted = [...ordinals].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i] !== i + 1) {
        throw new BadRequestException(
          'Sample ordinals must be contiguous integers starting at 1.',
        );
      }
    }
  }

  private assertValidSampleMetadata(
    sample: ActivateStagedSampleSpec,
    idx: number,
  ): void {
    if (
      !Number.isInteger(sample.imageWidth) ||
      !Number.isInteger(sample.imageHeight) ||
      sample.imageWidth < FACE_ENROLLMENT_SAMPLE_RULES.minImageDimensionPx ||
      sample.imageWidth > FACE_ENROLLMENT_SAMPLE_RULES.maxImageDimensionPx ||
      sample.imageHeight < FACE_ENROLLMENT_SAMPLE_RULES.minImageDimensionPx ||
      sample.imageHeight > FACE_ENROLLMENT_SAMPLE_RULES.maxImageDimensionPx ||
      sample.imageWidth * sample.imageHeight >
        FACE_ENROLLMENT_SAMPLE_RULES.maxDecodedPixels
    ) {
      throw new BadRequestException(
        `samples[${idx}] dimensions exceed allowed [112..4096] or 1,000,000 decoded pixel bounds.`,
      );
    }

    if (
      !Number.isFinite(sample.detectionScore) ||
      sample.detectionScore <= 0 ||
      sample.detectionScore > 1
    ) {
      throw new BadRequestException(
        `samples[${idx}].detectionScore must be a finite number in (0, 1].`,
      );
    }

    if (
      sample.blurScore !== undefined &&
      sample.blurScore !== null &&
      (!Number.isFinite(sample.blurScore) || sample.blurScore < 0)
    ) {
      throw new BadRequestException(
        `samples[${idx}].blurScore must be a non-negative finite number.`,
      );
    }

    if (
      sample.faceBoxWidth !== undefined &&
      sample.faceBoxWidth !== null &&
      (!Number.isFinite(sample.faceBoxWidth) ||
        sample.faceBoxWidth <= 0 ||
        sample.faceBoxWidth > sample.imageWidth)
    ) {
      throw new BadRequestException(
        `samples[${idx}].faceBoxWidth must be in (0, imageWidth].`,
      );
    }

    if (
      sample.faceBoxHeight !== undefined &&
      sample.faceBoxHeight !== null &&
      (!Number.isFinite(sample.faceBoxHeight) ||
        sample.faceBoxHeight <= 0 ||
        sample.faceBoxHeight > sample.imageHeight)
    ) {
      throw new BadRequestException(
        `samples[${idx}].faceBoxHeight must be in (0, imageHeight].`,
      );
    }
  }

  private mapEnrollmentSummary(row: {
    id: string;
    memberId: string;
    revision: number;
    status: string;
    modelPackName: string;
    modelVersion: string;
    detectorModelVersion: string;
    preprocessVersion: string;
    embeddingDimension: number;
    embeddingMetric: string;
    embeddingNormalization: string;
    sampleCount: number;
    consentAcceptedAt: Date;
    consentVersion: string;
    consentActorId: string | null;
    enrolledById: string | null;
    activatedAt: Date | null;
    supersededAt: Date | null;
    supersededById: string | null;
    revokedAt: Date | null;
    revokedById: string | null;
    revocationReason: string | null;
    failureReason: string | null;
    createdAt: Date;
    updatedAt: Date;
  }): FaceEnrollmentSummary {
    return {
      id: row.id,
      memberId: row.memberId,
      revision: row.revision,
      status: row.status as FaceEnrollmentStatus,
      modelPackName: row.modelPackName,
      modelVersion: row.modelVersion,
      detectorModelVersion: row.detectorModelVersion,
      preprocessVersion: row.preprocessVersion,
      embeddingDimension: row.embeddingDimension,
      embeddingMetric: row.embeddingMetric as FaceEmbeddingMetric,
      embeddingNormalization:
        row.embeddingNormalization as FaceEmbeddingNormalization,
      sampleCount: row.sampleCount,
      consentAcceptedAt: row.consentAcceptedAt.toISOString(),
      consentVersion: row.consentVersion,
      consentActorId: row.consentActorId,
      enrolledById: row.enrolledById,
      activatedAt: row.activatedAt ? row.activatedAt.toISOString() : null,
      supersededAt: row.supersededAt ? row.supersededAt.toISOString() : null,
      supersededById: row.supersededById,
      revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
      revokedById: row.revokedById,
      revocationReason: row.revocationReason,
      failureReason: row.failureReason,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private mapSampleSummary(row: {
    id: string;
    enrollmentId: string;
    ordinal: number;
    pose: string | null;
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
    createdAt: Date;
  }): FaceEnrollmentSampleSummary {
    return {
      id: row.id,
      enrollmentId: row.enrollmentId,
      ordinal: row.ordinal,
      pose: row.pose ? (row.pose as EnrollmentCapturePose) : null,
      storageBucket: row.storageBucket,
      objectKey: row.objectKey,
      contentType: row.contentType,
      byteLength: row.byteLength,
      sha256: row.sha256,
      imageWidth: row.imageWidth,
      imageHeight: row.imageHeight,
      detectionScore: row.detectionScore,
      blurScore: row.blurScore,
      faceBoxWidth: row.faceBoxWidth,
      faceBoxHeight: row.faceBoxHeight,
      modelVersion: row.modelVersion,
      preprocessVersion: row.preprocessVersion,
      embeddingDimension: row.embeddingDimension,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
