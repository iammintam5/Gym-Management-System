import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import sharp from 'sharp';
import {
  FACE_ENROLLMENT_MODEL_SPEC,
  FACE_ENROLLMENT_SAMPLE_RULES,
  FaceEnrollmentStatus,
  FaceMigrationConsentStatus,
  FaceMigrationDryRunDisposition,
  FaceMigrationDryRunReasonCode,
  FaceMigrationModelSuitability,
  type FaceMigrationBackfillGateSpec,
  type FaceMigrationDryRunMemberItem,
  type FaceMigrationDryRunReport,
} from '@gym/contracts';
import type { PrismaClient } from '@gym/database';

export interface DryRunMemberCandidateRecord {
  memberId: string;
  isActive: boolean;
  idPhotoUrl: string | null;
  facePhotoVersion: string | null;
  legacyDescriptor: {
    modelVersion: string;
    photoVersion: string;
    dimension: number;
  } | null;
  v2Enrollments: ReadonlyArray<{
    revision: number;
    status: FaceEnrollmentStatus;
    modelVersion: string;
    preprocessVersion: string;
    sampleCount: number;
    consentAcceptedAt: string | Date | null;
    revokedAt: string | Date | null;
  }>;
}

export interface FaceMigrationDryRunDataSource {
  readonly dataOrigin: 'LOCAL_FIXTURE' | 'DISPOSABLE_LOCAL_POSTGRES';
  loadCandidates(maxMembers: number): Promise<DryRunMemberCandidateRecord[]>;
}

export interface OfflinePortraitInspectionResult {
  sourceKind:
    'NONE' | 'INLINE_DATA_URI' | 'EXTERNAL_URL_SKIPPED' | 'INVALID_FORMAT';
  validRaster: boolean;
  width: number | null;
  height: number | null;
  computedMd5: string | null;
  reasonCode?: FaceMigrationDryRunReasonCode;
}

export type OfflinePortraitInspector = (
  idPhotoUrl: string | null,
) => Promise<OfflinePortraitInspectionResult>;

export interface OptionalModelSuitabilityAssessor {
  assessInlinePortrait(params: {
    memberId: string;
    width: number;
    height: number;
  }): Promise<'ASSESSED_PASS' | 'ASSESSED_NEEDS_RETAKE' | 'NEEDS_REVIEW'>;
}

export const FACE_MIGRATION_APPLY_GATES: readonly FaceMigrationBackfillGateSpec[] =
  [
    {
      gateId: 'GATE-01-MOBILE-HTTPS-AND-CONSENT-POLICY',
      requiredBeforePhase: 'P4',
      satisfiedInP3: false,
      description:
        'Owner-verified mobile HTTPS access and explicit volunteer/member biometric consent policy (consent is never inferred from legacy idPhotoUrl).',
    },
    {
      gateId: 'GATE-02-PRIVATE-BUCKET-AND-SERVER-CREDENTIALS',
      requiredBeforePhase: 'P4',
      satisfiedInP3: false,
      description:
        'Dedicated private Supabase Storage bucket (public=false) and server-only credential verified in target test/staging environment.',
    },
    {
      gateId: 'GATE-03-PYTHON-BUFFALO-M-WORKER-INTEGRATION',
      requiredBeforePhase: 'P4',
      satisfiedInP3: false,
      description:
        'Pinned InsightFace buffalo_m ONNX worker integrated with multi-sample quality, pose, and duplicate checks.',
    },
    {
      gateId: 'GATE-04-CALIBRATED-THRESHOLDS-AND-BACKUP-SNAPSHOT',
      requiredBeforePhase: 'P8',
      satisfiedInP3: false,
      description:
        'Database backup verified, dry-run executed on isolated clone, and cosine thresholds calibrated on volunteer dataset before any controlled cutover.',
    },
  ];

const INLINE_IMAGE_DATA_URI_REGEX =
  /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

export function formatMemberCode(memberId: string): string {
  return `MEM-${memberId.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
}

/**
 * Strictly offline raster header/decode inspector for inline `data:image/*` portraits.
 * Never performs HTTP/HTTPS/file fetches on external or arbitrary URLs.
 */
export const defaultOfflinePortraitInspector: OfflinePortraitInspector = async (
  idPhotoUrl: string | null,
): Promise<OfflinePortraitInspectionResult> => {
  if (idPhotoUrl === null || idPhotoUrl === '') {
    return {
      sourceKind: 'NONE',
      validRaster: false,
      width: null,
      height: null,
      computedMd5: null,
      reasonCode: FaceMigrationDryRunReasonCode.NO_LEGACY_ID_PHOTO,
    };
  }

  const trimmed = idPhotoUrl.trim();
  if (
    /^(?:https?|ftp|file|s3|supabase):/i.test(trimmed) ||
    trimmed.startsWith('//')
  ) {
    return {
      sourceKind: 'EXTERNAL_URL_SKIPPED',
      validRaster: false,
      width: null,
      height: null,
      computedMd5: null,
      reasonCode: FaceMigrationDryRunReasonCode.EXTERNAL_URL_NOT_FETCHED,
    };
  }

  if (!trimmed.startsWith('data:image/')) {
    return {
      sourceKind: 'INVALID_FORMAT',
      validRaster: false,
      width: null,
      height: null,
      computedMd5: null,
      reasonCode: FaceMigrationDryRunReasonCode.MALFORMED_LEGACY_DATA_URI,
    };
  }

  if (trimmed.length > 400_000) {
    return {
      sourceKind: 'INLINE_DATA_URI',
      validRaster: false,
      width: null,
      height: null,
      computedMd5: null,
      reasonCode:
        FaceMigrationDryRunReasonCode.LEGACY_IMAGE_DIMENSIONS_OUT_OF_RANGE,
    };
  }

  const match = INLINE_IMAGE_DATA_URI_REGEX.exec(trimmed);
  if (!match?.[1]) {
    return {
      sourceKind: 'INLINE_DATA_URI',
      validRaster: false,
      width: null,
      height: null,
      computedMd5: null,
      reasonCode: FaceMigrationDryRunReasonCode.MALFORMED_LEGACY_DATA_URI,
    };
  }

  const computedMd5 = createHash('md5').update(idPhotoUrl).digest('hex');

  try {
    const buffer = Buffer.from(match[1], 'base64');
    const image = sharp(buffer, {
      limitInputPixels: 4_000_000,
      failOn: 'error',
      animated: false,
    });
    const metadata = await image.metadata();
    await image.stats();

    const width = metadata.width ?? null;
    const height = metadata.height ?? null;
    if (
      !width ||
      !height ||
      (metadata.pages ?? 1) !== 1 ||
      !['jpeg', 'png', 'webp'].includes(metadata.format ?? '')
    ) {
      return {
        sourceKind: 'INLINE_DATA_URI',
        validRaster: false,
        width,
        height,
        computedMd5,
        reasonCode: FaceMigrationDryRunReasonCode.LEGACY_IMAGE_DECODE_FAILED,
      };
    }

    if (
      width < FACE_ENROLLMENT_SAMPLE_RULES.minImageDimensionPx ||
      height < FACE_ENROLLMENT_SAMPLE_RULES.minImageDimensionPx ||
      width > FACE_ENROLLMENT_SAMPLE_RULES.maxImageDimensionPx ||
      height > FACE_ENROLLMENT_SAMPLE_RULES.maxImageDimensionPx ||
      width * height > FACE_ENROLLMENT_SAMPLE_RULES.maxDecodedPixels
    ) {
      return {
        sourceKind: 'INLINE_DATA_URI',
        validRaster: false,
        width,
        height,
        computedMd5,
        reasonCode:
          FaceMigrationDryRunReasonCode.LEGACY_IMAGE_DIMENSIONS_OUT_OF_RANGE,
      };
    }

    return {
      sourceKind: 'INLINE_DATA_URI',
      validRaster: true,
      width,
      height,
      computedMd5,
    };
  } catch {
    return {
      sourceKind: 'INLINE_DATA_URI',
      validRaster: false,
      width: null,
      height: null,
      computedMd5,
      reasonCode: FaceMigrationDryRunReasonCode.LEGACY_IMAGE_DECODE_FAILED,
    };
  }
};

export function createFixtureDryRunDataSource(
  fixtures: readonly DryRunMemberCandidateRecord[],
): FaceMigrationDryRunDataSource {
  return {
    dataOrigin: 'LOCAL_FIXTURE',
    loadCandidates(maxMembers: number): Promise<DryRunMemberCandidateRecord[]> {
      if (fixtures.length > maxMembers) {
        return Promise.reject(
          new Error(
            `Fixture count (${fixtures.length}) exceeds maxMembers budget (${maxMembers}).`,
          ),
        );
      }
      return Promise.resolve(
        [...fixtures].sort((a, b) => a.memberId.localeCompare(b.memberId)),
      );
    },
  };
}

/**
 * Creates a strictly read-only data source over a disposable localhost PostgreSQL instance.
 * Enforces 127.0.0.1/localhost hostname AND PostgreSQL `SET TRANSACTION READ ONLY`.
 */
export function createDisposableLocalPostgresDryRunDataSource(
  db: PrismaClient,
  databaseUrl: string,
): FaceMigrationDryRunDataSource {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error('Invalid DATABASE_URL supplied to dry-run data source.');
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error(
      'P3 dry-run database source is restricted to disposable 127.0.0.1/localhost PostgreSQL; live Supabase access is forbidden in P3.',
    );
  }

  return {
    dataOrigin: 'DISPOSABLE_LOCAL_POSTGRES',
    async loadCandidates(
      maxMembers: number,
    ): Promise<DryRunMemberCandidateRecord[]> {
      return db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');

        const total = await tx.memberProfile.count();
        if (total > maxMembers) {
          throw new Error(
            `Member count (${total}) exceeds dry-run budget (${maxMembers}).`,
          );
        }

        const rows = await tx.memberProfile.findMany({
          orderBy: { id: 'asc' },
          take: maxMembers,
          select: {
            id: true,
            idPhotoUrl: true,
            facePhotoVersion: true,
            user: { select: { isActive: true } },
            faceDescriptor: {
              select: {
                modelVersion: true,
                photoVersion: true,
                descriptor: true,
              },
            },
            faceEnrollments: {
              orderBy: { revision: 'desc' },
              select: {
                revision: true,
                status: true,
                modelVersion: true,
                preprocessVersion: true,
                sampleCount: true,
                consentAcceptedAt: true,
                revokedAt: true,
              },
            },
          },
        });

        return rows.map((row) => ({
          memberId: row.id,
          isActive: row.user.isActive,
          idPhotoUrl: row.idPhotoUrl,
          facePhotoVersion: row.facePhotoVersion,
          legacyDescriptor: row.faceDescriptor
            ? {
                modelVersion: row.faceDescriptor.modelVersion,
                photoVersion: row.faceDescriptor.photoVersion,
                dimension: row.faceDescriptor.descriptor.length,
              }
            : null,
          v2Enrollments: row.faceEnrollments.map((enrollment) => ({
            revision: enrollment.revision,
            status: enrollment.status as FaceEnrollmentStatus,
            modelVersion: enrollment.modelVersion,
            preprocessVersion: enrollment.preprocessVersion,
            sampleCount: enrollment.sampleCount,
            consentAcceptedAt: enrollment.consentAcceptedAt,
            revokedAt: enrollment.revokedAt,
          })),
        }));
      });
    },
  };
}

export async function runFaceMigrationDryRunAudit(deps: {
  dataSource: FaceMigrationDryRunDataSource;
  portraitInspector?: OfflinePortraitInspector;
  modelSuitabilityAssessor?: OptionalModelSuitabilityAssessor;
  maxMembers?: number;
  now?: Date;
}): Promise<FaceMigrationDryRunReport> {
  const maxMembers = deps.maxMembers ?? 1000;
  if (!Number.isInteger(maxMembers) || maxMembers < 1 || maxMembers > 20_000) {
    throw new Error('maxMembers must be an integer in [1, 20000].');
  }

  const inspectPortrait =
    deps.portraitInspector ?? defaultOfflinePortraitInspector;
  const now = deps.now ?? new Date();
  const candidates = await deps.dataSource.loadCandidates(maxMembers);

  const reasonCounts: Partial<Record<FaceMigrationDryRunReasonCode, number>> =
    {};
  const recordReason = (code: FaceMigrationDryRunReasonCode) => {
    reasonCounts[code] = (reasonCounts[code] ?? 0) + 1;
  };

  const members: FaceMigrationDryRunMemberItem[] = [];
  const totals = {
    totalMembersScanned: candidates.length,
    activeUsers: 0,
    inactiveUsers: 0,
    withLegacyPhoto: 0,
    withLegacy128Descriptor: 0,
    alreadyEnrolledV2: 0,
    revokedDoNotBackfill: 0,
    noLegacyPhoto: 0,
    legacyPhotoUnusableRetakeRequired: 0,
    needsConsentAndReview: 0,
    modelSuitabilityUnassessed: 0,
  };

  for (const candidate of candidates) {
    if (candidate.isActive) totals.activeUsers += 1;
    else totals.inactiveUsers += 1;

    const legacyHasPhoto = Boolean(candidate.idPhotoUrl);
    if (legacyHasPhoto) totals.withLegacyPhoto += 1;

    const legacyDescriptor128Present =
      candidate.legacyDescriptor !== null &&
      candidate.legacyDescriptor.dimension === 128;
    if (legacyDescriptor128Present) totals.withLegacy128Descriptor += 1;

    const portrait = await inspectPortrait(candidate.idPhotoUrl);
    const legacyPhotoVersionMatches =
      portrait.computedMd5 !== null && candidate.facePhotoVersion !== null
        ? portrait.computedMd5 === candidate.facePhotoVersion &&
          (!candidate.legacyDescriptor ||
            candidate.legacyDescriptor.photoVersion === portrait.computedMd5)
        : null;

    const activeV2 = candidate.v2Enrollments.find(
      (e) => e.status === FaceEnrollmentStatus.ACTIVE,
    );
    const latestRevokedV2 = candidate.v2Enrollments.find(
      (e) => e.status === FaceEnrollmentStatus.REVOKED,
    );

    const reasons: FaceMigrationDryRunReasonCode[] = [];
    let consentStatus = FaceMigrationConsentStatus.MISSING_EXPLICIT_CONSENT;
    let modelSuitability = FaceMigrationModelSuitability.UNASSESSED;
    let disposition: FaceMigrationDryRunDisposition;

    if (activeV2) {
      const pinnedMatch =
        activeV2.modelVersion === FACE_ENROLLMENT_MODEL_SPEC.modelVersion &&
        activeV2.preprocessVersion ===
          FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion;
      consentStatus = activeV2.consentAcceptedAt
        ? FaceMigrationConsentStatus.EXPLICIT_RECORDED
        : FaceMigrationConsentStatus.MISSING_EXPLICIT_CONSENT;

      if (pinnedMatch) {
        modelSuitability = FaceMigrationModelSuitability.ALREADY_VERIFIED_V2;
        disposition = FaceMigrationDryRunDisposition.ALREADY_ENROLLED_V2;
        reasons.push(
          FaceMigrationDryRunReasonCode.ACTIVE_V2_ENROLLMENT_PRESENT,
        );
        totals.alreadyEnrolledV2 += 1;
      } else {
        modelSuitability = FaceMigrationModelSuitability.NEEDS_REVIEW;
        disposition = FaceMigrationDryRunDisposition.NEEDS_CONSENT_AND_REVIEW;
        reasons.push(
          FaceMigrationDryRunReasonCode.V2_ENROLLMENT_MODEL_MISMATCH,
        );
        totals.needsConsentAndReview += 1;
      }
    } else if (latestRevokedV2) {
      consentStatus = FaceMigrationConsentStatus.REVOKED;
      modelSuitability = FaceMigrationModelSuitability.NEEDS_REVIEW;
      disposition = FaceMigrationDryRunDisposition.REVOKED_DO_NOT_BACKFILL;
      reasons.push(FaceMigrationDryRunReasonCode.V2_CONSENT_REVOKED);
      totals.revokedDoNotBackfill += 1;
    } else if (portrait.sourceKind === 'NONE') {
      modelSuitability = FaceMigrationModelSuitability.UNASSESSED;
      disposition = FaceMigrationDryRunDisposition.NO_LEGACY_PHOTO;
      reasons.push(
        portrait.reasonCode ?? FaceMigrationDryRunReasonCode.NO_LEGACY_ID_PHOTO,
      );
      reasons.push(FaceMigrationDryRunReasonCode.EXPLICIT_CONSENT_REQUIRED);
      totals.noLegacyPhoto += 1;
      totals.modelSuitabilityUnassessed += 1;
    } else if (!portrait.validRaster) {
      modelSuitability = FaceMigrationModelSuitability.NEEDS_REVIEW;
      disposition =
        FaceMigrationDryRunDisposition.LEGACY_PHOTO_UNUSABLE_RETAKE_REQUIRED;
      if (portrait.reasonCode) {
        reasons.push(portrait.reasonCode);
      }
      reasons.push(FaceMigrationDryRunReasonCode.EXPLICIT_CONSENT_REQUIRED);
      totals.legacyPhotoUnusableRetakeRequired += 1;
    } else {
      // Valid inline legacy portrait exists, but v2 consent is never inferred from legacy photos
      // and legacy 128-D descriptors are incompatible with 512-D buffalo_m embeddings.
      reasons.push(FaceMigrationDryRunReasonCode.EXPLICIT_CONSENT_REQUIRED);
      reasons.push(
        FaceMigrationDryRunReasonCode.SINGLE_PORTRAIT_INSUFFICIENT_FOR_MULTI_SAMPLE_TARGET,
      );
      if (candidate.legacyDescriptor) {
        reasons.push(
          FaceMigrationDryRunReasonCode.LEGACY_DESCRIPTOR_128_INCOMPATIBLE_WITH_512,
        );
      }
      if (legacyPhotoVersionMatches === false) {
        reasons.push(FaceMigrationDryRunReasonCode.LEGACY_PHOTO_VERSION_DRIFT);
      }

      if (
        deps.modelSuitabilityAssessor &&
        portrait.width !== null &&
        portrait.height !== null
      ) {
        const assessed =
          await deps.modelSuitabilityAssessor.assessInlinePortrait({
            memberId: candidate.memberId,
            width: portrait.width,
            height: portrait.height,
          });
        if (assessed === 'ASSESSED_PASS') {
          modelSuitability = FaceMigrationModelSuitability.ASSESSED_PASS;
          disposition = FaceMigrationDryRunDisposition.NEEDS_CONSENT_AND_REVIEW;
          totals.needsConsentAndReview += 1;
        } else if (assessed === 'ASSESSED_NEEDS_RETAKE') {
          modelSuitability =
            FaceMigrationModelSuitability.ASSESSED_NEEDS_RETAKE;
          disposition =
            FaceMigrationDryRunDisposition.LEGACY_PHOTO_UNUSABLE_RETAKE_REQUIRED;
          reasons.push(
            FaceMigrationDryRunReasonCode.MODEL_SUITABILITY_NEEDS_RETAKE,
          );
          totals.legacyPhotoUnusableRetakeRequired += 1;
        } else {
          modelSuitability = FaceMigrationModelSuitability.NEEDS_REVIEW;
          disposition = FaceMigrationDryRunDisposition.NEEDS_CONSENT_AND_REVIEW;
          totals.needsConsentAndReview += 1;
        }
      } else {
        modelSuitability = FaceMigrationModelSuitability.UNASSESSED;
        disposition = FaceMigrationDryRunDisposition.NEEDS_CONSENT_AND_REVIEW;
        reasons.push(
          FaceMigrationDryRunReasonCode.MODEL_SUITABILITY_UNASSESSED_NO_AI_RUNTIME,
        );
        totals.needsConsentAndReview += 1;
        totals.modelSuitabilityUnassessed += 1;
      }
    }

    for (const code of reasons) {
      recordReason(code);
    }

    members.push({
      memberId: candidate.memberId,
      memberCode: formatMemberCode(candidate.memberId),
      isActive: candidate.isActive,
      legacyHasPhoto,
      legacyPhotoSourceKind: portrait.sourceKind,
      legacyImageWidth: portrait.width,
      legacyImageHeight: portrait.height,
      legacyDescriptor128Present,
      legacyPhotoVersionMatches,
      v2ActiveRevision: activeV2?.revision ?? null,
      consentStatus,
      modelSuitability,
      disposition,
      backfillEligibleNow: false,
      reasonCodes: reasons,
    });
  }

  return {
    mode: 'DRY_RUN_ONLY',
    dataOrigin: deps.dataSource.dataOrigin,
    realMemberDataUsed: false,
    writesPerformed: 0,
    generatedAt: now.toISOString(),
    targetModelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
    targetPreprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
    targetEmbeddingDimension: FACE_ENROLLMENT_MODEL_SPEC.embeddingDimension,
    totals,
    reasonCounts,
    members,
    applyGates: [...FACE_MIGRATION_APPLY_GATES],
  };
}

@Injectable()
export class FaceMigrationDryRunService {
  runWithFixtures(
    fixtures: readonly DryRunMemberCandidateRecord[],
    options?: {
      portraitInspector?: OfflinePortraitInspector;
      modelSuitabilityAssessor?: OptionalModelSuitabilityAssessor;
      maxMembers?: number;
      now?: Date;
    },
  ): Promise<FaceMigrationDryRunReport> {
    return runFaceMigrationDryRunAudit({
      dataSource: createFixtureDryRunDataSource(fixtures),
      ...options,
    });
  }
}
