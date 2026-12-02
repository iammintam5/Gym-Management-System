import { CameraScanStage } from '../../../common/diagnostics/camera-scan-timing';
import { createHash } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import type { Prisma } from '@gym/database';
import {
  FACE_ENROLLMENT_MODEL_SPEC,
  FACE_SCAN_PROVISIONAL_THRESHOLDS,
  FaceEnrollmentErrorCode,
  FaceEnrollmentStatus,
  FaceRecognitionOutcomeCode,
} from '@gym/contracts';
import { DatabaseService } from '../../database/database.module';
import { assertValidFaceEmbedding512 } from './face-v2-domain.helpers';
import { throwFaceEnrollmentError } from './face-v2-embedding-provider.interface';

export interface VersionedMemberIdentityEntry {
  memberId: string;
  enrollmentId: string;
  revision: number;
  modelVersion: string;
  preprocessVersion: string;
  identityEmbedding: Float32Array;
  sampleEmbeddings: Float32Array[];
  activatedAt: string;
}

export interface ReadyFaceIdentityIndexSnapshot {
  indexEpoch: number;
  galleryDigest: string;
  modelVersion: string;
  preprocessVersion: string;
  memberCount: number;
  entries: ReadonlyArray<VersionedMemberIdentityEntry>;
}

export function computeCanonicalGalleryDigest(
  entries: ReadonlyArray<{
    enrollmentId: string;
    memberId: string;
    revision: number;
    modelVersion: string;
    preprocessVersion: string;
  }>,
): string {
  const canonicalTokens = entries
    .map((entry) => ({
      sortKey: entry.enrollmentId.toLowerCase(),
      token: `${entry.enrollmentId.toLowerCase()}:${entry.memberId.toLowerCase()}:${entry.revision}:${entry.modelVersion}:${entry.preprocessVersion}`,
    }))
    .sort((a, b) =>
      a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0,
    )
    .map((item) => item.token);

  return createHash('sha256')
    .update(canonicalTokens.join('|'), 'utf8')
    .digest('hex');
}

export interface CachedSignedPreviewUrl {
  memberId: string;
  enrollmentId?: string;
  revision: number;
  storageBucket?: string;
  objectKey?: string;
  signedUrl: string;
  expiresAtMs: number;
}

export interface MatchedScanIdentityCandidate {
  memberId: string;
  enrollmentId: string;
  revision: number;
  modelVersion: string;
  preprocessVersion: string;
  indexEpoch: number;
  galleryDigest: string;
}

export type FaceScan1ToNMatchDecision =
  | {
      outcome: FaceRecognitionOutcomeCode.MATCHED_MEMBER;
      match: MatchedScanIdentityCandidate;
    }
  | {
      outcome:
        | FaceRecognitionOutcomeCode.UNKNOWN_PERSON
        | FaceRecognitionOutcomeCode.AMBIGUOUS_MATCH
        | FaceRecognitionOutcomeCode.INDEX_NOT_READY;
      reason:
        | 'EMPTY_GALLERY'
        | 'BELOW_AMBIGUOUS_FLOOR'
        | 'GREY_ZONE'
        | 'INSUFFICIENT_TOP2_MARGIN'
        | 'SNAPSHOT_MODEL_MISMATCH'
        | 'ENTRY_INVARIANT_INVALID'
        | 'ENROLLMENT_FENCED';
    };

function cosineSimilarity512Typed(
  left: readonly number[] | Float32Array,
  right: readonly number[] | Float32Array,
): number {
  let dot = 0;
  for (let i = 0; i < 512; i++) {
    dot += left[i]! * right[i]!;
  }
  return dot;
}

function isValidFiniteUnitL2Vector512(vec: Float32Array): boolean {
  if (!(vec instanceof Float32Array) || vec.length !== 512) {
    return false;
  }
  let normSq = 0;
  for (let i = 0; i < 512; i++) {
    const val = vec[i]!;
    if (!Number.isFinite(val) || val < -1 || val > 1) {
      return false;
    }
    normSq += val * val;
  }
  return (
    normSq >= FACE_ENROLLMENT_MODEL_SPEC.unitL2NormSquaredMin &&
    normSq <= FACE_ENROLLMENT_MODEL_SPEC.unitL2NormSquaredMax
  );
}

/**
 * In-memory versioned 512-D identity & preview cache with strict post-commit publication,
 * monotonic revision/revocation fencing against late jobs, immediate invalidation on
 * replacement/revocation, and fail-closed readiness enforcement.
 */
@Injectable()
export class FaceIdentityIndexService {
  private indexEpoch = 0;
  private state: 'UNLOADED' | 'READY' | 'NOT_READY' = 'UNLOADED';
  private notReadyReason: string | null = null;
  private readinessDirty = true;
  private inFlightRebuild: Promise<void> | null = null;
  private lastSyncedDbSignature: string | null = null;
  private readonly entriesByMemberId = new Map<
    string,
    VersionedMemberIdentityEntry
  >();
  /** Per-member monotonic floor revision; prevents late jobs from publishing superseded/revoked revisions. */
  private readonly minAllowedRevisionByMemberId = new Map<string, number>();
  private readonly previewUrlCache = new Map<string, CachedSignedPreviewUrl>();

  constructor(private readonly db: DatabaseService) {}

  markReadinessDirty(): void {
    this.readinessDirty = true;
    this.lastSyncedDbSignature = null;
  }

  getDiagnostics(): {
    indexEpoch: number;
    state: 'UNLOADED' | 'READY' | 'NOT_READY';
    notReadyReason: string | null;
    memberCount: number;
    previewCacheSize: number;
  } {
    return {
      indexEpoch: this.indexEpoch,
      state: this.state,
      notReadyReason: this.notReadyReason,
      memberCount: this.entriesByMemberId.size,
      previewCacheSize: this.previewUrlCache.size,
    };
  }

  /**
   * Immediately evicts any cached signed preview URL for a member without advancing the
   * monotonic revision floor.
   */
  clearCachedPreviewUrl(memberId: string): void {
    this.previewUrlCache.delete(memberId);
  }

  /**
   * Returns true if the given `(memberId, revision, enrollmentId)` has already been superseded
   * or revoked according to post-commit index publication fences.
   */
  isEnrollmentFencedOut(
    memberId: string,
    revision: number,
    enrollmentId?: string,
  ): boolean {
    const floor = this.minAllowedRevisionByMemberId.get(memberId) ?? 1;
    if (revision < floor) {
      return true;
    }
    const liveEntry = this.entriesByMemberId.get(memberId);
    if (liveEntry) {
      if (liveEntry.revision !== revision) {
        return true;
      }
      if (
        enrollmentId !== undefined &&
        liveEntry.enrollmentId !== enrollmentId
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Immediately invalidates cached preview URLs for a member (and optionally advances
   * minimum revision floor).
   */
  invalidateMemberCachesImmediately(
    memberId: string,
    minNextRevision?: number,
  ): void {
    this.previewUrlCache.delete(memberId);
    if (minNextRevision !== undefined) {
      const currentFloor = this.minAllowedRevisionByMemberId.get(memberId) ?? 1;
      if (minNextRevision > currentFloor) {
        this.minAllowedRevisionByMemberId.set(memberId, minNextRevision);
      }
    }
  }

  getCachedPreviewUrl(
    memberId: string,
    revision: number,
    nowMs = Date.now(),
    expected?: {
      enrollmentId?: string;
      storageBucket?: string;
      objectKey?: string;
    },
  ): CachedSignedPreviewUrl | null {
    const cached = this.previewUrlCache.get(memberId);
    if (!cached) return null;

    if (
      nowMs + 5_000 >= cached.expiresAtMs ||
      this.isEnrollmentFencedOut(
        memberId,
        cached.revision,
        cached.enrollmentId,
      ) ||
      cached.revision < revision
    ) {
      this.previewUrlCache.delete(memberId);
      return null;
    }

    if (cached.revision > revision) {
      return null;
    }

    if (
      (expected?.enrollmentId !== undefined &&
        cached.enrollmentId !== undefined &&
        cached.enrollmentId !== expected.enrollmentId) ||
      (expected?.storageBucket !== undefined &&
        cached.storageBucket !== undefined &&
        cached.storageBucket !== expected.storageBucket) ||
      (expected?.objectKey !== undefined &&
        cached.objectKey !== undefined &&
        cached.objectKey !== expected.objectKey)
    ) {
      this.previewUrlCache.delete(memberId);
      return null;
    }

    return cached;
  }

  setCachedPreviewUrl(
    entry: CachedSignedPreviewUrl,
    nowMs = Date.now(),
  ): boolean {
    if (
      !Number.isFinite(entry.expiresAtMs) ||
      nowMs + 5_000 >= entry.expiresAtMs ||
      this.isEnrollmentFencedOut(
        entry.memberId,
        entry.revision,
        entry.enrollmentId,
      )
    ) {
      this.previewUrlCache.delete(entry.memberId);
      return false;
    }
    if (
      this.previewUrlCache.size >= 128 &&
      !this.previewUrlCache.has(entry.memberId)
    ) {
      const oldestKey = this.previewUrlCache.keys().next().value;
      if (oldestKey) this.previewUrlCache.delete(oldestKey);
    }
    this.previewUrlCache.set(entry.memberId, entry);
    return true;
  }

  /**
   * Called strictly AFTER PostgreSQL transaction commit for an activated/replaced enrollment.
   * Fences out late arrivals if a newer revision or revocation already published.
   */
  publishActivatedEnrollmentAfterCommit(params: {
    memberId: string;
    enrollmentId: string;
    revision: number;
    modelVersion: string;
    preprocessVersion: string;
    identityEmbedding: readonly number[];
    sampleEmbeddings: readonly (readonly number[])[];
    activatedAt: string;
  }): boolean {
    if (
      params.modelVersion !== FACE_ENROLLMENT_MODEL_SPEC.modelVersion ||
      params.preprocessVersion !== FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion
    ) {
      this.state = 'NOT_READY';
      this.notReadyReason = 'MODEL_MISMATCH';
      this.entriesByMemberId.clear();
      this.invalidateMemberCachesImmediately(params.memberId);
      this.indexEpoch += 1;
      return false;
    }

    const currentFloor =
      this.minAllowedRevisionByMemberId.get(params.memberId) ?? 1;
    const existing = this.entriesByMemberId.get(params.memberId);
    if (
      params.revision < currentFloor ||
      (existing && existing.revision >= params.revision)
    ) {
      // Late job fenced out: newer revision or explicit revocation already published.
      return false;
    }

    // Immediately invalidate any older preview URL and advance floor to this committed revision.
    this.invalidateMemberCachesImmediately(params.memberId, params.revision);

    const entry: VersionedMemberIdentityEntry = {
      memberId: params.memberId,
      enrollmentId: params.enrollmentId,
      revision: params.revision,
      modelVersion: params.modelVersion,
      preprocessVersion: params.preprocessVersion,
      identityEmbedding: Float32Array.from(
        assertValidFaceEmbedding512(
          params.identityEmbedding,
          'identityEmbedding',
        ),
      ),
      sampleEmbeddings: params.sampleEmbeddings.map((vec, i) =>
        Float32Array.from(
          assertValidFaceEmbedding512(vec, `samples[${i}].embedding`),
        ),
      ),
      activatedAt: params.activatedAt,
    };

    this.entriesByMemberId.set(params.memberId, entry);
    this.lastSyncedDbSignature = null;
    this.indexEpoch += 1;
    return true;
  }

  /**
   * Called strictly AFTER PostgreSQL transaction commit when an active enrollment is revoked.
   * Immediately removes the identity, invalidates preview cache, and fences floor to revokedRevision + 1.
   */
  publishRevokedEnrollmentAfterCommit(params: {
    memberId: string;
    revokedRevision: number;
  }): void {
    this.invalidateMemberCachesImmediately(
      params.memberId,
      params.revokedRevision + 1,
    );
    const existing = this.entriesByMemberId.get(params.memberId);
    if (!existing || existing.revision <= params.revokedRevision) {
      this.entriesByMemberId.delete(params.memberId);
    }
    this.lastSyncedDbSignature = null;
    this.indexEpoch += 1;
  }

  private async coalesceRebuildFromDatabase(): Promise<void> {
    if (!this.inFlightRebuild) {
      this.inFlightRebuild = this.rebuildFromDatabase().finally(() => {
        this.inFlightRebuild = null;
      });
    }
    await this.inFlightRebuild;
  }

  /**
   * Lightweight 1-row consistency, readiness, and SHA-256 gallery digest probe.
   * Callable both outside transactions and inside `$transaction` (while holding shared L2 gallery lock)
   * so P5 scan commits verify the complete active gallery matches the exact scored snapshot.
   */
  @CameraScanStage('GALLERY_RECHECK')
  async probeDatabaseReadinessSignature(
    queryable: Pick<Prisma.TransactionClient, '$queryRaw'> = this.db.client,
  ): Promise<{
    unmigratedLegacyCount: number;
    incompatibleV2Count: number;
    activeV2Count: number;
    activeSignature: string;
    activeGalleryDigest: string;
  }> {
    const rows = await queryable.$queryRaw<
      Array<{
        unmigrated_legacy_count: bigint;
        incompatible_v2_count: bigint;
        active_v2_count: bigint;
        active_gallery_digest: string;
      }>
    >`
      SELECT
        (
          SELECT COUNT(*)
          FROM "member_profiles" m
          LEFT JOIN "member_face_descriptors" d ON d."member_id" = m."id"
          WHERE (m."id_photo_url" IS NOT NULL OR d."member_id" IS NOT NULL)
            AND NOT EXISTS (
              SELECT 1
              FROM "face_enrollments" fe
              WHERE fe."member_id" = m."id"
                AND fe."status" IN ('ACTIVE'::"FaceEnrollmentStatus", 'REVOKED'::"FaceEnrollmentStatus")
            )
        ) AS unmigrated_legacy_count,
        (
          SELECT COUNT(*)
          FROM "face_enrollments" fe
          WHERE fe."status" = 'ACTIVE'::"FaceEnrollmentStatus"
            AND (
              fe."model_version" IS DISTINCT FROM ${FACE_ENROLLMENT_MODEL_SPEC.modelVersion}
              OR fe."preprocess_version" IS DISTINCT FROM ${FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion}
            )
        ) AS incompatible_v2_count,
        (
          SELECT COUNT(*)
          FROM "face_enrollments" fe
          WHERE fe."status" = 'ACTIVE'::"FaceEnrollmentStatus"
            AND fe."model_version" = ${FACE_ENROLLMENT_MODEL_SPEC.modelVersion}
            AND fe."preprocess_version" = ${FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion}
        ) AS active_v2_count,
        encode(
          sha256(
            convert_to(
              COALESCE(
                (
                  SELECT string_agg(
                    lower(fe."id"::text) || ':' || lower(fe."member_id"::text) || ':' || fe."revision"::text || ':' || fe."model_version" || ':' || fe."preprocess_version",
                    '|'
                    ORDER BY lower(fe."id"::text) COLLATE "C" ASC
                  )
                  FROM "face_enrollments" fe
                  WHERE fe."status" = 'ACTIVE'::"FaceEnrollmentStatus"
                    AND fe."model_version" = ${FACE_ENROLLMENT_MODEL_SPEC.modelVersion}
                    AND fe."preprocess_version" = ${FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion}
                ),
                ''
              ),
              'UTF8'
            )
          ),
          'hex'
        ) AS active_gallery_digest
    `;
    const row = rows[0];
    const unmigratedLegacyCount = Number(row?.unmigrated_legacy_count ?? 0);
    const incompatibleV2Count = Number(row?.incompatible_v2_count ?? 0);
    const activeV2Count = Number(row?.active_v2_count ?? 0);
    const activeGalleryDigest = String(row?.active_gallery_digest ?? '');
    return {
      unmigratedLegacyCount,
      incompatibleV2Count,
      activeV2Count,
      activeSignature: `${activeV2Count}:${activeGalleryDigest}`,
      activeGalleryDigest,
    };
  }

  private buildCurrentReadySnapshot(): ReadyFaceIdentityIndexSnapshot {
    const entries = [...this.entriesByMemberId.values()];
    return {
      indexEpoch: this.indexEpoch,
      galleryDigest: computeCanonicalGalleryDigest(entries),
      modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
      preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
      memberCount: entries.length,
      entries,
    };
  }

  /**
   * Ensures the versioned 512-D gallery is synchronized with committed DB readiness & revisions
   * using bounded single-flight rebuilds (max 2 attempts if concurrent commits advance epoch).
   * Returns `null` when the index is blocked by unmigrated legacy photos or model mismatch so
   * P5 scan callers emit a typed `INDEX_NOT_READY` non-matched result (`checkin: null`).
   */
  @CameraScanStage('GALLERY_LOAD')
  async ensureSnapshotForScan(): Promise<ReadyFaceIdentityIndexSnapshot | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const probe = await this.probeDatabaseReadinessSignature();

      if (probe.incompatibleV2Count > 0) {
        if (
          this.state !== 'NOT_READY' ||
          this.notReadyReason !== 'MODEL_MISMATCH' ||
          this.entriesByMemberId.size > 0
        ) {
          this.entriesByMemberId.clear();
          this.state = 'NOT_READY';
          this.notReadyReason = 'MODEL_MISMATCH';
          this.lastSyncedDbSignature = null;
          this.indexEpoch += 1;
        }
        return null;
      }

      if (probe.unmigratedLegacyCount > 0) {
        if (
          this.state !== 'NOT_READY' ||
          this.notReadyReason !== 'LEGACY_UNMIGRATED_MEMBERS' ||
          this.entriesByMemberId.size > 0
        ) {
          this.entriesByMemberId.clear();
          this.state = 'NOT_READY';
          this.notReadyReason = 'LEGACY_UNMIGRATED_MEMBERS';
          this.lastSyncedDbSignature = null;
          this.indexEpoch += 1;
        }
        return null;
      }

      if (this.state === 'READY' && !this.readinessDirty) {
        const currentSnapshot = this.buildCurrentReadySnapshot();
        if (
          currentSnapshot.memberCount === probe.activeV2Count &&
          currentSnapshot.galleryDigest === probe.activeGalleryDigest
        ) {
          this.lastSyncedDbSignature = probe.activeSignature;
          return currentSnapshot;
        }
      }

      await this.coalesceRebuildFromDatabase();
      if (this.state === 'READY') {
        const rebuiltSnapshot = this.buildCurrentReadySnapshot();
        if (
          rebuiltSnapshot.memberCount === probe.activeV2Count &&
          rebuiltSnapshot.galleryDigest === probe.activeGalleryDigest
        ) {
          this.lastSyncedDbSignature = probe.activeSignature;
          return rebuiltSnapshot;
        }
      }
    }

    if (this.state !== 'READY') {
      return null;
    }
    return this.buildCurrentReadySnapshot();
  }

  /**
   * Pure deterministic 1:N 512-D unit-L2 cosine matcher for P5 server-side recognition:
   * - Validates query embedding & pinned model/preprocessor invariants.
   * - Aggregates centroid + all sample scores strictly by DISTINCT `memberId` so 3 samples of
   *   the same member never compete as top-1 vs top-2.
   * - Separates provisional scan match threshold (`0.50`), grey-zone (`[0.43, 0.50)`), and
   *   distinct-member top-2 margin (`0.08`) from P4 enrollment duplicate thresholds.
   */
  matchScanEmbedding512(
    queryEmbedding: readonly number[],
    snapshot: ReadyFaceIdentityIndexSnapshot,
  ): FaceScan1ToNMatchDecision {
    const validatedQuery = assertValidFaceEmbedding512(
      queryEmbedding,
      'scanQueryEmbedding',
    );

    if (
      snapshot.modelVersion !== FACE_ENROLLMENT_MODEL_SPEC.modelVersion ||
      snapshot.preprocessVersion !==
        FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion
    ) {
      return {
        outcome: FaceRecognitionOutcomeCode.INDEX_NOT_READY,
        reason: 'SNAPSHOT_MODEL_MISMATCH',
      };
    }

    const bestByMemberId = new Map<
      string,
      {
        memberId: string;
        enrollmentId: string;
        revision: number;
        modelVersion: string;
        preprocessVersion: string;
        bestScore: number;
      }
    >();

    for (const entry of snapshot.entries) {
      if (
        entry.modelVersion !== FACE_ENROLLMENT_MODEL_SPEC.modelVersion ||
        entry.preprocessVersion !==
          FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion ||
        !isValidFiniteUnitL2Vector512(entry.identityEmbedding) ||
        entry.sampleEmbeddings.some((vec) => !isValidFiniteUnitL2Vector512(vec))
      ) {
        return {
          outcome: FaceRecognitionOutcomeCode.INDEX_NOT_READY,
          reason: 'ENTRY_INVARIANT_INVALID',
        };
      }

      if (
        this.isEnrollmentFencedOut(
          entry.memberId,
          entry.revision,
          entry.enrollmentId,
        )
      ) {
        return {
          outcome: FaceRecognitionOutcomeCode.INDEX_NOT_READY,
          reason: 'ENROLLMENT_FENCED',
        };
      }

      let maxMemberScore = cosineSimilarity512Typed(
        validatedQuery,
        entry.identityEmbedding,
      );
      for (const sampleVec of entry.sampleEmbeddings) {
        const sampleScore = cosineSimilarity512Typed(validatedQuery, sampleVec);
        if (sampleScore > maxMemberScore) {
          maxMemberScore = sampleScore;
        }
      }

      const prev = bestByMemberId.get(entry.memberId);
      if (!prev || maxMemberScore > prev.bestScore) {
        bestByMemberId.set(entry.memberId, {
          memberId: entry.memberId,
          enrollmentId: entry.enrollmentId,
          revision: entry.revision,
          modelVersion: entry.modelVersion,
          preprocessVersion: entry.preprocessVersion,
          bestScore: maxMemberScore,
        });
      }
    }

    const rankedDistinctMembers = [...bestByMemberId.values()].sort(
      (left, right) =>
        right.bestScore - left.bestScore ||
        left.memberId.localeCompare(right.memberId),
    );

    if (rankedDistinctMembers.length === 0) {
      return {
        outcome: FaceRecognitionOutcomeCode.UNKNOWN_PERSON,
        reason: 'EMPTY_GALLERY',
      };
    }

    const top1 = rankedDistinctMembers[0]!;
    const top2 = rankedDistinctMembers[1] ?? null;

    if (
      top1.bestScore <
      FACE_SCAN_PROVISIONAL_THRESHOLDS.scanAmbiguousFloorCosineThreshold
    ) {
      return {
        outcome: FaceRecognitionOutcomeCode.UNKNOWN_PERSON,
        reason: 'BELOW_AMBIGUOUS_FLOOR',
      };
    }

    if (
      top1.bestScore < FACE_SCAN_PROVISIONAL_THRESHOLDS.scanMatchCosineThreshold
    ) {
      return {
        outcome: FaceRecognitionOutcomeCode.AMBIGUOUS_MATCH,
        reason: 'GREY_ZONE',
      };
    }

    if (
      top2 !== null &&
      top1.bestScore - top2.bestScore <
        FACE_SCAN_PROVISIONAL_THRESHOLDS.scanTop2MarginMin
    ) {
      return {
        outcome: FaceRecognitionOutcomeCode.AMBIGUOUS_MATCH,
        reason: 'INSUFFICIENT_TOP2_MARGIN',
      };
    }

    return {
      outcome: FaceRecognitionOutcomeCode.MATCHED_MEMBER,
      match: {
        memberId: top1.memberId,
        enrollmentId: top1.enrollmentId,
        revision: top1.revision,
        modelVersion: top1.modelVersion,
        preprocessVersion: top1.preprocessVersion,
        indexEpoch: snapshot.indexEpoch,
        galleryDigest:
          snapshot.galleryDigest ??
          computeCanonicalGalleryDigest(snapshot.entries),
      },
    };
  }

  /**
   * Rebuilds the in-memory index from committed PostgreSQL state while fencing against
   * concurrent post-commit updates that occurred while the DB read was in flight.
   */
  async rebuildFromDatabase(): Promise<void> {
    const startEpoch = this.indexEpoch;

    const [unmigratedLegacyRows, incompatibleRows, activeRows] =
      await Promise.all([
        this.db.client.$queryRaw<Array<{ count: bigint }>>`
          SELECT COUNT(*) AS count
          FROM "member_profiles" m
          LEFT JOIN "member_face_descriptors" d ON d."member_id" = m."id"
          WHERE (m."id_photo_url" IS NOT NULL OR d."member_id" IS NOT NULL)
            AND NOT EXISTS (
              SELECT 1
              FROM "face_enrollments" fe
              WHERE fe."member_id" = m."id"
                AND fe."status" IN ('ACTIVE'::"FaceEnrollmentStatus", 'REVOKED'::"FaceEnrollmentStatus")
            )
        `,
        this.db.client.$queryRaw<Array<{ count: bigint }>>`
          SELECT COUNT(*) AS count
          FROM "face_enrollments" fe
          WHERE fe."status" = 'ACTIVE'::"FaceEnrollmentStatus"
            AND (
              fe."model_version" IS DISTINCT FROM ${FACE_ENROLLMENT_MODEL_SPEC.modelVersion}
              OR fe."preprocess_version" IS DISTINCT FROM ${FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion}
            )
        `,
        this.db.client.faceEnrollment.findMany({
          where: {
            status: FaceEnrollmentStatus.ACTIVE,
            modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
            preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
          },
          include: {
            samples: {
              orderBy: { ordinal: 'asc' },
              select: { embedding: true },
            },
          },
          orderBy: { memberId: 'asc' },
        }),
      ]);

    // Fence stale reload if a newer post-commit mutation advanced indexEpoch while reading DB.
    if (this.indexEpoch !== startEpoch) {
      return;
    }

    if (Number(incompatibleRows[0]?.count ?? 0) > 0) {
      this.entriesByMemberId.clear();
      this.state = 'NOT_READY';
      this.notReadyReason = 'MODEL_MISMATCH';
      this.readinessDirty = false;
      this.lastSyncedDbSignature = null;
      this.indexEpoch += 1;
      return;
    }

    if (Number(unmigratedLegacyRows[0]?.count ?? 0) > 0) {
      this.entriesByMemberId.clear();
      this.state = 'NOT_READY';
      this.notReadyReason = 'LEGACY_UNMIGRATED_MEMBERS';
      this.readinessDirty = false;
      this.lastSyncedDbSignature = null;
      this.indexEpoch += 1;
      return;
    }

    const nextEntries = new Map<string, VersionedMemberIdentityEntry>();
    for (const row of activeRows) {
      const floor = this.minAllowedRevisionByMemberId.get(row.memberId) ?? 1;
      if (row.revision < floor) continue;
      this.minAllowedRevisionByMemberId.set(row.memberId, row.revision);
      nextEntries.set(row.memberId, {
        memberId: row.memberId,
        enrollmentId: row.id,
        revision: row.revision,
        modelVersion: row.modelVersion,
        preprocessVersion: row.preprocessVersion,
        identityEmbedding: Float32Array.from(row.identityEmbedding),
        sampleEmbeddings: row.samples.map((s) =>
          Float32Array.from(s.embedding),
        ),
        activatedAt: (row.activatedAt ?? row.createdAt).toISOString(),
      });
    }

    this.entriesByMemberId.clear();
    for (const [k, v] of nextEntries) {
      this.entriesByMemberId.set(k, v);
    }
    this.state = 'READY';
    this.notReadyReason = null;
    this.readinessDirty = false;
    this.lastSyncedDbSignature = null;
    this.indexEpoch += 1;
  }

  /**
   * Fails closed if the index is unloaded, stale, or blocked by unmigrated legacy identities.
   */
  getReadySnapshotOrThrow(): ReadyFaceIdentityIndexSnapshot {
    if (this.state !== 'READY') {
      throwFaceEnrollmentError(
        HttpStatus.SERVICE_UNAVAILABLE,
        FaceEnrollmentErrorCode.FACE_INDEX_NOT_READY,
        'Chỉ mục nhận diện khuôn mặt chưa sẵn sàng hoặc cần đồng bộ dữ liệu cũ trước khi đối sánh.',
      );
    }
    return this.buildCurrentReadySnapshot();
  }
}
