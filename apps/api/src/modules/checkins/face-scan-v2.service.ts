import {
  CameraScanStage,
  measureCameraScanStage,
} from '../../common/diagnostics/camera-scan-timing';
import { timingSafeEqual } from 'node:crypto';
import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import sharp from 'sharp';
import type { Prisma } from '@gym/database';
import {
  CameraStationErrorCode,
  CheckinStatus,
  CheckinVerificationSource,
  FACE_ENROLLMENT_LOCK_ORDER,
  FACE_ENROLLMENT_MODEL_SPEC,
  FACE_PHONE_SCAN_SPEC,
  FACE_SCAN_PROVISIONAL_THRESHOLDS,
  FaceEnrollmentErrorCode,
  FaceEnrollmentStatus,
  FaceRecognitionOutcomeCode,
  FaceScanErrorCode,
  type CameraPhoneScanResponse,
  type CameraScanMatchedResult,
  type CameraScanResult,
  type CameraScanUnmatchedResult,
  type NonCheckinRecognitionOutcomeCode,
  type ServerVerifiedCheckinProvenance,
} from '@gym/contracts';
import { DatabaseService } from '../database/database.module';
import { FACE_ENROLLMENT_TRANSACTION_OPTIONS } from '../face-recognition/v2/face-enrollment-transaction.options';
import {
  assertPinnedModelMetadata,
  assertValidFaceEmbedding512,
} from '../face-recognition/v2/face-v2-domain.helpers';
import {
  FACE_V2_EMBEDDING_PROVIDER,
  type FaceV2EmbeddingProviderPort,
  type FaceV2SampleAnalysisResult,
} from '../face-recognition/v2/face-v2-embedding-provider.interface';
import { FaceEnrollmentV2Service } from '../face-recognition/v2/face-enrollment-v2.service';
import {
  FaceIdentityIndexService,
  type ReadyFaceIdentityIndexSnapshot,
} from '../face-recognition/v2/face-identity-index.service';
import {
  CameraStationSecurityService,
  type StationCommitPermitHandle,
} from './camera-station-security.service';
import { CheckinsService } from './checkins.service';
import { throwFaceScanError } from './multipart-enrollment-parser';
import { createServerVerifiedFaceCheckinContext } from './verified-checkin-context';

export interface ScanStationCallbacks {
  reverifyAfterAsyncWork: () => Promise<void>;
  assertPreCommitSync: () => void;
  acquireCommitPermitSync?: () => StationCommitPermitHandle;
}

export interface FaceScanV2LifecycleHooks {
  onBeforeInference?: () => Promise<void>;
  onAfterInference?: () => Promise<void>;
  onBeforeTransactionLock?: () => Promise<void>;
  onAfterEnrollmentRevalidatedInTx?: (
    tx: Prisma.TransactionClient,
  ) => Promise<void>;
  onBeforeTransactionCommit?: (tx: Prisma.TransactionClient) => Promise<void>;
  /**
   * Test-only hook invoked AFTER the final synchronous commit-permit acquisition inside
   * `$transaction`, immediately before returning from the transaction callback to PostgreSQL `COMMIT`.
   */
  onAfterFinalGuardsBeforeTransactionReturn?: () => Promise<void>;
}

interface LockedActiveEnrollmentRow {
  id: string;
  member_id: string;
  revision: number;
  status: string;
  model_pack_name: string;
  model_version: string;
  detector_model_version: string;
  preprocess_version: string;
  embedding_dimension: number;
  consent_accepted_at: Date | null;
  consent_version: string;
  revoked_at: Date | null;
}

type DurableScanOperationRecordBody =
  | {
      kind: 'MATCHED';
      stationId: string;
      checkinId: string;
      verifiedProvenance: ServerVerifiedCheckinProvenance;
      evaluatedAt: string;
    }
  | {
      kind: 'UNMATCHED';
      stationId: string;
      outcome: NonCheckinRecognitionOutcomeCode;
      reasonCode: NonCheckinRecognitionOutcomeCode;
      message: string;
      evaluatedAt: string;
    };

function throwScanReplayConflict(
  code:
    | CameraStationErrorCode.REPLAY_GRANT_MISMATCH
    | CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
  message: string,
): never {
  throw new HttpException(
    {
      statusCode: HttpStatus.CONFLICT,
      code,
      message,
      error: 'Conflict',
    },
    HttpStatus.CONFLICT,
  );
}

function throwScanReplayConsentRevoked(message: string): never {
  throwFaceScanError(
    HttpStatus.CONFLICT,
    FaceScanErrorCode.SCAN_REPLAY_CONSENT_REVOKED,
    message,
  );
}

function digestsEqualConstantTime(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  if (leftBuf.byteLength !== rightBuf.byteLength) {
    return false;
  }
  return timingSafeEqual(leftBuf, rightBuf);
}

const MAX_GALLERY_REVALIDATION_ATTEMPTS = 2;

type ScanReplayDatabaseRow = { memberUserId: string | null } & (
  | {
      id: null;
      actorId: null;
      payloadDigest: null;
      responseBody: null;
      expiresAt: null;
    }
  | {
      id: string;
      actorId: string;
      payloadDigest: string;
      responseBody: Prisma.JsonValue;
      expiresAt: Date;
    }
);

@Injectable()
export class FaceScanV2Service {
  constructor(
    private readonly db: DatabaseService,
    @Inject(FACE_V2_EMBEDDING_PROVIDER)
    private readonly embeddingProvider: FaceV2EmbeddingProviderPort,
    private readonly identityIndex: FaceIdentityIndexService,
    private readonly faceEnrollmentV2: FaceEnrollmentV2Service,
    private readonly checkinsService: CheckinsService,
    private readonly security: CameraStationSecurityService,
  ) {}

  /**
   * Validates that a cached in-memory or in-flight-joined matched scan outcome still satisfies
   * live member biometric consent, active enrollment revision, and account status before
   * returning a positive access acknowledgement. Never mutates historical committed rows.
   */
  isComparisonEnrollmentCurrent(result: CameraScanResult): boolean {
    if (
      result.outcome !== FaceRecognitionOutcomeCode.MATCHED_MEMBER ||
      !result.verifiedProvenance
    )
      return false;
    const p = result.verifiedProvenance;
    return !this.identityIndex.isEnrollmentFencedOut(
      result.checkin.memberId,
      p.verifiedEnrollmentRevision,
      p.verifiedEnrollmentId,
    );
  }

  async assertPhoneScanReplayFreshness(params: {
    requestId: string;
    actorId: string;
    stationId: string;
    phoneResponse: CameraPhoneScanResponse;
    now?: Date;
    liveSessions?: { deskSessionId: string; phoneSessionId: string };
  }): Promise<void> {
    if (
      params.phoneResponse.outcome !== FaceRecognitionOutcomeCode.MATCHED_MEMBER
    ) {
      return;
    }

    const operationName = FACE_ENROLLMENT_LOCK_ORDER.scanOperationName;
    await measureCameraScanStage('TRANSACTION', () =>
      this.db.client.$transaction(async (tx) => {
        const existing = await tx.faceEnrollmentOperationRecord.findUnique({
          where: {
            operation_requestId: {
              operation: operationName,
              requestId: params.requestId,
            },
          },
        });
        if (!existing || existing.actorId !== params.actorId) {
          throwScanReplayConsentRevoked(
            'Không tìm thấy bản ghi xác thực gốc hợp lệ để phát lại kết quả vào cửa.',
          );
        }

        const stored =
          existing.responseBody as unknown as DurableScanOperationRecordBody | null;
        if (
          !stored ||
          typeof stored !== 'object' ||
          stored.kind !== 'MATCHED' ||
          stored.stationId !== params.stationId ||
          !existing.memberId
        ) {
          throwScanReplayConsentRevoked(
            'Bản ghi đối chiếu lượt quét không còn hợp lệ.',
          );
        }

        if (params.liveSessions) {
          const member = await tx.memberProfile.findUnique({
            where: { id: existing.memberId },
            select: { userId: true },
          });
          await this.lockScanSessionsInTx(tx, {
            actorId: params.actorId,
            ...params.liveSessions,
            now: new Date(),
            additionalSharedUserIds: member ? [member.userId] : [],
          });
        }
        await this.assertMatchedReplayConsentStillActiveInTx(tx, {
          memberId: existing.memberId,
          verifiedProvenance: stored.verifiedProvenance,
          checkinStatus: params.phoneResponse.checkinStatus,
        });
      }, FACE_ENROLLMENT_TRANSACTION_OPTIONS),
    );
  }

  /**
   * Executes P5 server-side single-JPEG recognition, durable idempotency, canonical locking,
   * complete-gallery epoch/digest verification, linearized station commit permit fencing,
   * and `CheckinsService` access control.
   *
   * Transient scan JPEGs stay strictly in RAM for Sharp/ONNX decoding and are never persisted
   * to private storage, PostgreSQL JSONB, or logs.
   */
  async processPhoneScan(params: {
    requestId: string;
    payloadDigest: string;
    grantRevision: number;
    actorId: string;
    deskSessionId: string;
    phoneSessionId: string;
    stationId: string;
    frameBytes: Buffer;
    stationCallbacks: ScanStationCallbacks;
    hooks?: FaceScanV2LifecycleHooks;
    now?: Date;
  }): Promise<{
    phoneResponse: CameraPhoneScanResponse;
    deskScanResult: CameraScanResult;
  }> {
    const operationName = FACE_ENROLLMENT_LOCK_ORDER.scanOperationName;

    // Step 0: A read-only existence probe avoids opening a transaction for every
    // new frame. A hit still uses the full locked replay validator below. A miss
    // is never authoritative: BOTH matched and unmatched commit transactions
    // acquire the request lock and look up durable replay again before writing.
    const replayCandidate =
      await this.db.client.faceEnrollmentOperationRecord.findUnique({
        where: {
          operation_requestId: {
            operation: operationName,
            requestId: params.requestId,
          },
        },
        select: { id: true },
      });
    const fastReplay = replayCandidate
      ? await measureCameraScanStage('TRANSACTION', () =>
          this.db.client.$transaction(
            async (tx) =>
              (
                await this.lookupDurableScanReplayInTx(tx, {
                  operation: operationName,
                  requestId: params.requestId,
                  actorId: params.actorId,
                  deskSessionId: params.deskSessionId,
                  phoneSessionId: params.phoneSessionId,
                  stationId: params.stationId,
                  grantRevision: params.grantRevision,
                  payloadDigest: params.payloadDigest,
                  stationCallbacks: params.stationCallbacks,
                  now: params.now ?? new Date(),
                })
              ).replay,
            FACE_ENROLLMENT_TRANSACTION_OPTIONS,
          ),
        )
      : null;
    if (fastReplay) {
      return fastReplay;
    }

    // Step 1: Server-authoritative JPEG decode, pixel/dimension bounds (<=960px long edge,
    // <=1,000,000 decoded pixels, >=112px short edge), and EXIF orientation normalization OUTSIDE DB tx.
    const normalizedJpegBytes = await this.validateAndNormalizeScanJpeg(
      params.frameBytes,
    );

    // Step 2: Bounded versioned index readiness check OUTSIDE DB tx.
    const initialSnapshot = await this.identityIndex.ensureSnapshotForScan();
    await params.stationCallbacks.reverifyAfterAsyncWork();

    if (!initialSnapshot) {
      return this.commitUnmatchedScanOutcome({
        operation: operationName,
        requestId: params.requestId,
        payloadDigest: params.payloadDigest,
        grantRevision: params.grantRevision,
        actorId: params.actorId,
        deskSessionId: params.deskSessionId,
        phoneSessionId: params.phoneSessionId,
        stationId: params.stationId,
        outcome: FaceRecognitionOutcomeCode.INDEX_NOT_READY,
        message:
          'Chỉ mục nhận diện khuôn mặt tại quầy chưa sẵn sàng hoặc cần đồng bộ dữ liệu cũ. Mời liên hệ lễ tân.',
        stationCallbacks: params.stationCallbacks,
        hooks: params.hooks,
        now: params.now,
      });
    }

    if (params.hooks?.onBeforeInference) {
      await params.hooks.onBeforeInference();
    }

    // Step 3: Persistent Python buffalo_m ONNX inference OUTSIDE DB transaction.
    const analysisOutcome =
      await this.runScanInferenceOutsideTransaction(normalizedJpegBytes);

    if (params.hooks?.onAfterInference) {
      await params.hooks.onAfterInference();
    }

    // Revalidate live grant, station revision, and both DB sessions after awaited AI inference.
    await params.stationCallbacks.reverifyAfterAsyncWork();

    if (analysisOutcome.kind === 'UNMATCHED') {
      return this.commitUnmatchedScanOutcome({
        operation: operationName,
        requestId: params.requestId,
        payloadDigest: params.payloadDigest,
        grantRevision: params.grantRevision,
        actorId: params.actorId,
        deskSessionId: params.deskSessionId,
        phoneSessionId: params.phoneSessionId,
        stationId: params.stationId,
        outcome: analysisOutcome.outcome,
        message: analysisOutcome.message,
        stationCallbacks: params.stationCallbacks,
        hooks: params.hooks,
        now: params.now,
      });
    }

    // Steps 4 & 5: 1:N cosine matching + transactional complete-gallery verification + CheckinsService commit.
    // If a concurrent enrollment/replacement/revocation mutated the gallery between scoring and acquiring
    // the shared Level 2 gallery lock, perform at most 1 bounded gallery refresh + rematch before failing closed.
    let activeSnapshot: ReadyFaceIdentityIndexSnapshot | null = initialSnapshot;

    for (
      let galleryAttempt = 1;
      galleryAttempt <= MAX_GALLERY_REVALIDATION_ATTEMPTS;
      galleryAttempt++
    ) {
      if (galleryAttempt > 1) {
        this.identityIndex.markReadinessDirty();
        activeSnapshot = await this.identityIndex.ensureSnapshotForScan();
        await params.stationCallbacks.reverifyAfterAsyncWork();

        if (!activeSnapshot) {
          return this.commitUnmatchedScanOutcome({
            operation: operationName,
            requestId: params.requestId,
            payloadDigest: params.payloadDigest,
            grantRevision: params.grantRevision,
            actorId: params.actorId,
            deskSessionId: params.deskSessionId,
            phoneSessionId: params.phoneSessionId,
            stationId: params.stationId,
            outcome: FaceRecognitionOutcomeCode.INDEX_NOT_READY,
            message:
              'Chỉ mục nhận diện khuôn mặt tại quầy chưa sẵn sàng hoặc có dữ liệu thế hệ cũ chưa đồng bộ. Mời liên hệ lễ tân.',
            stationCallbacks: params.stationCallbacks,
            hooks: params.hooks,
            now: params.now,
          });
        }
      }

      const decision = this.identityIndex.matchScanEmbedding512(
        analysisOutcome.embedding,
        activeSnapshot!,
      );

      if (decision.outcome !== FaceRecognitionOutcomeCode.MATCHED_MEMBER) {
        const message =
          decision.outcome === FaceRecognitionOutcomeCode.UNKNOWN_PERSON
            ? 'Chưa nhận diện được hồ sơ hội viên. Mời nhìn thẳng vào camera hoặc liên hệ lễ tân.'
            : decision.outcome === FaceRecognitionOutcomeCode.AMBIGUOUS_MATCH
              ? 'Kết quả nhận diện chưa đủ rõ ràng để tự động xác nhận. Mời nhìn thẳng hoặc liên hệ lễ tân.'
              : 'Chỉ mục nhận diện khuôn mặt vừa thay đổi. Hệ thống đang đồng bộ lại.';

        return this.commitUnmatchedScanOutcome({
          operation: operationName,
          requestId: params.requestId,
          payloadDigest: params.payloadDigest,
          grantRevision: params.grantRevision,
          actorId: params.actorId,
          deskSessionId: params.deskSessionId,
          phoneSessionId: params.phoneSessionId,
          stationId: params.stationId,
          outcome: decision.outcome,
          message,
          stationCallbacks: params.stationCallbacks,
          hooks: params.hooks,
          now: params.now,
        });
      }

      if (galleryAttempt === 1 && params.hooks?.onBeforeTransactionLock) {
        await params.hooks.onBeforeTransactionLock();
      }

      // Canonical Lock Order inside P5 matched scan transaction:
      //   L1   (durable scan idempotency advisory lock) ->
      //   L1.5 (users + auth_sessions + user_role_assignments FOR SHARE sorted ASC) ->
      //   L2   (global gallery SHARED advisory lock: pg_advisory_xact_lock_shared) ->
      //   L4   (face-enrollment-v2:<memberId> + face_enrollments FOR NO KEY UPDATE) ->
      //   L6   (member_profiles FOR UPDATE) ->
      //   L7   (subscriptions FOR UPDATE) ->
      //   L8   (subscription_quotas UPDATE).
      const match = decision.match;
      const permitRef: { current: StationCommitPermitHandle | null } = {
        current: null,
      };

      type AttemptTxOutcome =
        | {
            kind: 'COMMITTED';
            phoneResponse: CameraPhoneScanResponse;
            deskScanResult: CameraScanResult;
          }
        | {
            kind: 'GALLERY_CHANGED';
          }
        | {
            kind: 'INDEX_BLOCKED';
            message: string;
          };

      let txOutcome: AttemptTxOutcome;
      try {
        txOutcome = await measureCameraScanStage('TRANSACTION', () =>
          this.db.client.$transaction(async (tx) => {
            const txNow = params.now ?? new Date();

            // Level 1: Durable idempotency check (with consent freshness validation on replay).
            const { replay: replayed, memberUserId } =
              await this.lookupDurableScanReplayInTx(tx, {
                operation: operationName,
                requestId: params.requestId,
                actorId: params.actorId,
                deskSessionId: params.deskSessionId,
                phoneSessionId: params.phoneSessionId,
                stationId: params.stationId,
                grantRevision: params.grantRevision,
                payloadDigest: params.payloadDigest,
                stationCallbacks: params.stationCallbacks,
                now: txNow,
                authorizationMemberId: match.memberId,
              });
            if (replayed) {
              permitRef.current = this.acquireScanCommitPermitInTx(params);
              if (params.hooks?.onAfterFinalGuardsBeforeTransactionReturn) {
                await params.hooks.onAfterFinalGuardsBeforeTransactionReturn();
              }
              return {
                kind: 'COMMITTED',
                phoneResponse: replayed.phoneResponse,
                deskScanResult: replayed.deskScanResult,
              };
            }

            // Level 1.5: Lock live staff actor + subject member user rows, both auth_sessions, and staff roles FOR SHARE.
            await this.lockScanSessionsInTx(tx, {
              actorId: params.actorId,
              deskSessionId: params.deskSessionId,
              phoneSessionId: params.phoneSessionId,
              now: txNow,
              additionalSharedUserIds: memberUserId ? [memberUserId] : [],
            });

            // Level 2: Acquire SHARED global gallery lock so no concurrent enrollment, replacement,
            // revocation, or legacy idPhotoUrl write can cross this scan's commit boundary.
            await tx.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${FACE_ENROLLMENT_LOCK_ORDER.globalEnrollmentLockKey}, 0))::text`;

            // Revalidate complete recognition gallery digest, readiness, and snapshot epoch under L2 shared lock.
            const txGalleryProbe =
              await this.identityIndex.probeDatabaseReadinessSignature(tx);
            if (
              txGalleryProbe.unmigratedLegacyCount > 0 ||
              txGalleryProbe.incompatibleV2Count > 0
            ) {
              params.stationCallbacks.assertPreCommitSync();
              return {
                kind: 'INDEX_BLOCKED',
                message:
                  'Chỉ mục nhận diện phát hiện dữ liệu ảnh chưa đồng bộ hoặc khác phiên bản mô hình. Đã chặn tự động ghi nhận.',
              };
            }

            const liveIndexEpoch =
              this.identityIndex.getDiagnostics().indexEpoch;
            if (
              txGalleryProbe.activeGalleryDigest !== match.galleryDigest ||
              liveIndexEpoch !== match.indexEpoch
            ) {
              params.stationCallbacks.assertPreCommitSync();
              return { kind: 'GALLERY_CHANGED' };
            }

            // Level 4: Serialize with per-member enrollment operations BEFORE locking member_profiles (L6).
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${FACE_ENROLLMENT_LOCK_ORDER.memberEnrollmentLockPrefix}${match.memberId}`}, 0))::text`;

            const enrollmentValid = await this.verifyExactActiveEnrollmentInTx(
              tx,
              match,
            );
            if (!enrollmentValid) {
              params.stationCallbacks.assertPreCommitSync();
              return {
                kind: 'INDEX_BLOCKED',
                message:
                  'Dữ liệu khuôn mặt của hồ sơ vừa được thay đổi hoặc thu hồi. Hệ thống đã chặn ghi nhận cũ.',
              };
            }

            if (params.hooks?.onAfterEnrollmentRevalidatedInTx) {
              await params.hooks.onAfterEnrollmentRevalidatedInTx(tx);
            }

            params.stationCallbacks.assertPreCommitSync();

            const verifiedContext = createServerVerifiedFaceCheckinContext({
              memberId: match.memberId,
              actorId: params.actorId,
              stationId: params.stationId,
              requestId: params.requestId,
              verifiedEnrollmentId: match.enrollmentId,
              verifiedEnrollmentRevision: match.revision,
              verifiedModelVersion: match.modelVersion,
              verifiedPreprocessVersion: match.preprocessVersion,
              now: txNow,
            });

            // Levels 6 -> 7 -> 8 inside shared CheckinsService engine.
            const checkin =
              await this.checkinsService.recordServerVerifiedFaceCheckinInTx(
                tx,
                verifiedContext,
              );

            const evaluatedAt = checkin.checkedInAt;
            const verifiedProvenance: ServerVerifiedCheckinProvenance = {
              verificationSource:
                CheckinVerificationSource.FACE_SERVER_VERIFIED,
              verifiedEnrollmentId: match.enrollmentId,
              verifiedEnrollmentRevision: match.revision,
              verifiedModelVersion: match.modelVersion,
              verifiedPreprocessVersion: match.preprocessVersion,
            };

            const deskScanResult: CameraScanMatchedResult = {
              requestId: params.requestId,
              stationId: params.stationId,
              grantRevision: params.grantRevision,
              outcome: FaceRecognitionOutcomeCode.MATCHED_MEMBER,
              checkin: { ...checkin, memberIdPhotoUrl: null },
              verifiedProvenance,
              evaluatedAt,
            };
            const phoneResponse =
              this.security.toPhoneScanResponse(deskScanResult);

            const durableBody: DurableScanOperationRecordBody = {
              kind: 'MATCHED',
              stationId: params.stationId,
              checkinId: checkin.id,
              verifiedProvenance,
              evaluatedAt,
            };

            // Persist durable idempotency record BEFORE final commit-permit acquisition so any
            // station revocation during this awaited write still rolls back the entire transaction!
            await this.faceEnrollmentV2.saveDurableOperationInTx(tx, {
              operation: operationName,
              requestId: params.requestId,
              actorId: params.actorId,
              payloadDigest: params.payloadDigest,
              memberId: match.memberId,
              enrollmentId: match.enrollmentId,
              responseStatus: HttpStatus.OK,
              responseBody: durableBody,
              now: txNow,
            });

            if (params.hooks?.onBeforeTransactionCommit) {
              await params.hooks.onBeforeTransactionCommit(tx);
            }

            // Re-verify locked DB authorization rows and enrollment fences after all awaited DB writes.
            const preCommitNow = params.now ?? new Date();
            await this.lockScanSessionsInTx(tx, {
              actorId: params.actorId,
              deskSessionId: params.deskSessionId,
              phoneSessionId: params.phoneSessionId,
              now: preCommitNow,
              additionalSharedUserIds: memberUserId ? [memberUserId] : [],
            });

            if (
              this.identityIndex.isEnrollmentFencedOut(
                match.memberId,
                match.revision,
                match.enrollmentId,
              )
            ) {
              throw new HttpException(
                {
                  statusCode: HttpStatus.CONFLICT,
                  code: FaceRecognitionOutcomeCode.INDEX_NOT_READY,
                  message:
                    'Dữ liệu khuôn mặt của hội viên đã thay đổi trước thời điểm lưu giao dịch.',
                },
                HttpStatus.CONFLICT,
              );
            }

            // Final synchronous step before PostgreSQL COMMIT: acquire linearized station commit permit.
            // Any revoke before this throws 401 and rolls back; any revoke after this waits until COMMIT settles.
            permitRef.current = this.acquireScanCommitPermitInTx(params);

            if (params.hooks?.onAfterFinalGuardsBeforeTransactionReturn) {
              await params.hooks.onAfterFinalGuardsBeforeTransactionReturn();
            }

            return {
              kind: 'COMMITTED',
              phoneResponse,
              deskScanResult,
            };
          }, FACE_ENROLLMENT_TRANSACTION_OPTIONS),
        );
      } catch (err) {
        permitRef.current?.release();
        throw err;
      }

      if (txOutcome.kind === 'COMMITTED') {
        permitRef.current?.markCommitted();
        return {
          phoneResponse: txOutcome.phoneResponse,
          deskScanResult: txOutcome.deskScanResult,
        };
      }

      permitRef.current?.release();
      this.identityIndex.markReadinessDirty();

      if (txOutcome.kind === 'INDEX_BLOCKED') {
        return this.commitUnmatchedScanOutcome({
          operation: operationName,
          requestId: params.requestId,
          payloadDigest: params.payloadDigest,
          grantRevision: params.grantRevision,
          actorId: params.actorId,
          deskSessionId: params.deskSessionId,
          phoneSessionId: params.phoneSessionId,
          stationId: params.stationId,
          outcome: FaceRecognitionOutcomeCode.INDEX_NOT_READY,
          message: txOutcome.message,
          stationCallbacks: params.stationCallbacks,
          hooks: params.hooks,
          now: params.now,
        });
      }

      // txOutcome.kind === 'GALLERY_CHANGED': loop will refresh gallery and rematch once if galleryAttempt === 1.
    }

    return this.commitUnmatchedScanOutcome({
      operation: operationName,
      requestId: params.requestId,
      payloadDigest: params.payloadDigest,
      grantRevision: params.grantRevision,
      actorId: params.actorId,
      deskSessionId: params.deskSessionId,
      phoneSessionId: params.phoneSessionId,
      stationId: params.stationId,
      outcome: FaceRecognitionOutcomeCode.INDEX_NOT_READY,
      message:
        'Chỉ mục nhận diện khuôn mặt đang cập nhật liên tục tại quầy. Hệ thống tạm hoãn lượt này để đảm bảo chính xác.',
      stationCallbacks: params.stationCallbacks,
      hooks: params.hooks,
      now: params.now,
    });
  }

  private acquireScanCommitPermitInTx(params: {
    stationId: string;
    requestId: string;
    stationCallbacks: ScanStationCallbacks;
  }): StationCommitPermitHandle {
    params.stationCallbacks.assertPreCommitSync();
    if (params.stationCallbacks.acquireCommitPermitSync) {
      return params.stationCallbacks.acquireCommitPermitSync();
    }
    return this.security.acquireScanCommitPermitByRequestSync(
      params.stationId,
      params.requestId,
    );
  }

  @CameraScanStage('JPEG')
  private async validateAndNormalizeScanJpeg(
    frameBytes: Buffer,
  ): Promise<Buffer> {
    let meta: sharp.Metadata;
    try {
      const img = sharp(frameBytes, {
        limitInputPixels: FACE_PHONE_SCAN_SPEC.hardMaxDecodedPixels,
        failOn: 'error',
        animated: false,
      });
      meta = await img.metadata();
      if (
        meta.format !== 'jpeg' ||
        (meta.pages ?? 1) !== 1 ||
        !meta.width ||
        !meta.height
      ) {
        throw new Error('Not a single-frame JPEG');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (/pixel limit/i.test(msg)) {
        throwFaceScanError(
          HttpStatus.BAD_REQUEST,
          FaceScanErrorCode.IMAGE_PIXEL_LIMIT_EXCEEDED,
          'Độ phân giải ảnh quét vượt quá giới hạn 1.000.000 điểm ảnh.',
        );
      }
      throwFaceScanError(
        HttpStatus.BAD_REQUEST,
        FaceScanErrorCode.INVALID_IMAGE_FORMAT,
        'Khung hình quét không phải tệp JPEG hợp lệ.',
      );
    }

    if (meta.width * meta.height > FACE_PHONE_SCAN_SPEC.hardMaxDecodedPixels) {
      throwFaceScanError(
        HttpStatus.BAD_REQUEST,
        FaceScanErrorCode.IMAGE_PIXEL_LIMIT_EXCEEDED,
        'Độ phân giải ảnh quét vượt quá giới hạn 1.000.000 điểm ảnh.',
      );
    }

    const orientationSwapsAxes =
      meta.orientation !== undefined &&
      meta.orientation >= 5 &&
      meta.orientation <= 8;
    const orientedWidth = orientationSwapsAxes ? meta.height : meta.width;
    const orientedHeight = orientationSwapsAxes ? meta.width : meta.height;

    if (
      Math.min(orientedWidth, orientedHeight) <
        FACE_PHONE_SCAN_SPEC.minImageDimensionPx ||
      Math.max(orientedWidth, orientedHeight) >
        FACE_PHONE_SCAN_SPEC.maxLongEdgePx
    ) {
      throwFaceScanError(
        HttpStatus.BAD_REQUEST,
        FaceScanErrorCode.IMAGE_DIMENSIONS_OUT_OF_RANGE,
        `Kích thước khung hình quét phải từ ${FACE_PHONE_SCAN_SPEC.minImageDimensionPx}px đến tối đa ${FACE_PHONE_SCAN_SPEC.maxLongEdgePx}px cạnh dài.`,
      );
    }

    if (meta.orientation && meta.orientation !== 1) {
      const rotated = await sharp(frameBytes, {
        limitInputPixels: FACE_PHONE_SCAN_SPEC.hardMaxDecodedPixels,
        failOn: 'error',
      })
        .rotate()
        .jpeg({ quality: 85 })
        .toBuffer();

      if (rotated.byteLength > FACE_PHONE_SCAN_SPEC.hardMaxFrameBytes) {
        throwFaceScanError(
          HttpStatus.PAYLOAD_TOO_LARGE,
          FaceScanErrorCode.UPLOAD_PAYLOAD_TOO_LARGE,
          'Khung hình quét vượt quá 512 KiB sau chuẩn hóa hướng xoay.',
        );
      }
      return rotated;
    }

    return frameBytes;
  }

  @CameraScanStage('AI')
  private async runScanInferenceOutsideTransaction(
    normalizedJpegBytes: Buffer,
  ): Promise<
    | { kind: 'OK'; embedding: number[] }
    | {
        kind: 'UNMATCHED';
        outcome: NonCheckinRecognitionOutcomeCode;
        message: string;
      }
  > {
    let analysis: FaceV2SampleAnalysisResult;
    try {
      analysis =
        await this.embeddingProvider.analyzeSampleJpeg(normalizedJpegBytes);
    } catch (error) {
      if (error instanceof HttpException) {
        const resp = error.getResponse();
        const code =
          resp && typeof resp === 'object' && 'code' in resp
            ? String((resp as { code?: unknown }).code)
            : '';

        if (code === FaceEnrollmentErrorCode.FACE_POSE_INVALID) {
          return {
            kind: 'UNMATCHED',
            outcome: FaceRecognitionOutcomeCode.LOW_QUALITY,
            message:
              'Không thể căn chỉnh khuôn mặt rõ ràng. Mời nhìn thẳng vào camera.',
          };
        }
        if (code === FaceEnrollmentErrorCode.FACE_AI_UNAVAILABLE) {
          throwFaceScanError(
            HttpStatus.SERVICE_UNAVAILABLE,
            FaceScanErrorCode.FACE_AI_UNAVAILABLE,
            'Dịch vụ nhận diện khuôn mặt hiện chưa sẵn sàng.',
          );
        }
        if (code === FaceEnrollmentErrorCode.FACE_AI_BUSY) {
          throwFaceScanError(
            HttpStatus.SERVICE_UNAVAILABLE,
            FaceScanErrorCode.FACE_AI_BUSY,
            'Hệ thống nhận diện đang xử lý lượt trước. Vui lòng giữ yên.',
          );
        }
        if (code === FaceEnrollmentErrorCode.FACE_AI_TIMEOUT) {
          throwFaceScanError(
            HttpStatus.SERVICE_UNAVAILABLE,
            FaceScanErrorCode.FACE_AI_TIMEOUT,
            'Quá thời gian phân tích hình ảnh. Hệ thống sẽ tự thử lại.',
          );
        }
        if (code === FaceEnrollmentErrorCode.INVALID_IMAGE_FORMAT) {
          throwFaceScanError(
            HttpStatus.BAD_REQUEST,
            FaceScanErrorCode.INVALID_IMAGE_FORMAT,
            'Khung hình quét phải là tệp JPEG tĩnh hợp lệ.',
          );
        }
        if (code === FaceEnrollmentErrorCode.IMAGE_PIXEL_LIMIT_EXCEEDED) {
          throwFaceScanError(
            HttpStatus.BAD_REQUEST,
            FaceScanErrorCode.IMAGE_PIXEL_LIMIT_EXCEEDED,
            'Độ phân giải ảnh quét vượt quá giới hạn 1.000.000 điểm ảnh.',
          );
        }
        if (code === FaceEnrollmentErrorCode.IMAGE_DIMENSIONS_OUT_OF_RANGE) {
          throwFaceScanError(
            HttpStatus.BAD_REQUEST,
            FaceScanErrorCode.IMAGE_DIMENSIONS_OUT_OF_RANGE,
            'Kích thước ảnh quét không nằm trong phạm vi cho phép.',
          );
        }
        if (code === FaceEnrollmentErrorCode.UPLOAD_PAYLOAD_TOO_LARGE) {
          throwFaceScanError(
            HttpStatus.PAYLOAD_TOO_LARGE,
            FaceScanErrorCode.UPLOAD_PAYLOAD_TOO_LARGE,
            'Dung lượng khung hình quét vượt quá 512 KiB.',
          );
        }
      }
      throw error;
    }

    try {
      assertPinnedModelMetadata({
        modelPackName: analysis.modelPackName,
        modelVersion: analysis.modelVersion,
        detectorModelVersion: analysis.detectorModelVersion,
        preprocessVersion: analysis.preprocessVersion,
      });
    } catch {
      return {
        kind: 'UNMATCHED',
        outcome: FaceRecognitionOutcomeCode.INDEX_NOT_READY,
        message:
          'Phiên bản mô hình nhận diện không khớp cấu hình hiện hành. Mời liên hệ lễ tân.',
      };
    }

    if (analysis.status === 'NO_FACE' || analysis.faceCount === 0) {
      return {
        kind: 'UNMATCHED',
        outcome: FaceRecognitionOutcomeCode.NO_FACE,
        message: 'Mời hội viên đứng vào khung hình và nhìn thẳng vào camera.',
      };
    }

    if (analysis.status === 'MULTI_FACE' || analysis.faceCount > 1) {
      return {
        kind: 'UNMATCHED',
        outcome: FaceRecognitionOutcomeCode.MULTIPLE_FACES,
        message: 'Mỗi lượt chỉ một hội viên đứng trước camera.',
      };
    }

    if (
      analysis.status !== 'OK' ||
      !analysis.quality ||
      !analysis.embedding ||
      analysis.quality.estimatedPose === 'EXTREME' ||
      analysis.quality.detScore <
        FACE_SCAN_PROVISIONAL_THRESHOLDS.minDetectionScore ||
      Math.min(analysis.quality.bboxWidthPx, analysis.quality.bboxHeightPx) <
        FACE_SCAN_PROVISIONAL_THRESHOLDS.minFaceBoxShortSidePx ||
      analysis.quality.alignedLaplacianVar <
        FACE_SCAN_PROVISIONAL_THRESHOLDS.minAlignedLaplacianVar ||
      Math.abs(analysis.quality.headRollDeg) >
        FACE_SCAN_PROVISIONAL_THRESHOLDS.maxHeadRollDegrees ||
      analysis.quality.yawEyeRatio <
        FACE_SCAN_PROVISIONAL_THRESHOLDS.minYawEyeRatio ||
      analysis.quality.yawEyeRatio >
        FACE_SCAN_PROVISIONAL_THRESHOLDS.maxYawEyeRatio
    ) {
      return {
        kind: 'UNMATCHED',
        outcome: FaceRecognitionOutcomeCode.LOW_QUALITY,
        message:
          'Hình ảnh chưa đủ rõ nét hoặc khuôn mặt ở quá xa. Mời giữ yên gần camera hơn.',
      };
    }

    let validatedEmbedding: number[];
    try {
      validatedEmbedding = assertValidFaceEmbedding512(
        analysis.embedding,
        'scanAnalysis.embedding',
      );
    } catch {
      return {
        kind: 'UNMATCHED',
        outcome: FaceRecognitionOutcomeCode.INDEX_NOT_READY,
        message: 'Dữ liệu phân tích khuôn mặt không hợp lệ. Mời thử lại.',
      };
    }

    return { kind: 'OK', embedding: validatedEmbedding };
  }

  private async verifyExactActiveEnrollmentInTx(
    tx: Prisma.TransactionClient,
    match: {
      memberId: string;
      enrollmentId: string;
      revision: number;
      modelVersion: string;
      preprocessVersion: string;
    },
  ): Promise<boolean> {
    if (
      this.identityIndex.isEnrollmentFencedOut(
        match.memberId,
        match.revision,
        match.enrollmentId,
      )
    ) {
      return false;
    }

    const rows = await tx.$queryRaw<LockedActiveEnrollmentRow[]>`
      SELECT
        "id",
        "member_id",
        "revision",
        "status"::text AS "status",
        "model_pack_name",
        "model_version",
        "detector_model_version",
        "preprocess_version",
        "embedding_dimension",
        "consent_accepted_at",
        "consent_version",
        "revoked_at"
      FROM "face_enrollments"
      WHERE "id" = ${match.enrollmentId}::uuid
      FOR NO KEY UPDATE
    `;
    const row = rows[0];
    if (!row) return false;

    if (
      row.member_id !== match.memberId ||
      row.revision !== match.revision ||
      row.status !== FaceEnrollmentStatus.ACTIVE ||
      row.revoked_at !== null ||
      row.consent_accepted_at === null ||
      !row.consent_version ||
      row.consent_version.trim().length === 0 ||
      row.model_pack_name !== FACE_ENROLLMENT_MODEL_SPEC.modelPackName ||
      row.model_version !== FACE_ENROLLMENT_MODEL_SPEC.modelVersion ||
      row.model_version !== match.modelVersion ||
      row.detector_model_version !==
        FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion ||
      row.preprocess_version !== FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion ||
      row.preprocess_version !== match.preprocessVersion ||
      row.embedding_dimension !== FACE_ENROLLMENT_MODEL_SPEC.embeddingDimension
    ) {
      return false;
    }

    return !this.identityIndex.isEnrollmentFencedOut(
      match.memberId,
      match.revision,
      match.enrollmentId,
    );
  }

  private async assertMatchedReplayConsentStillActiveInTx(
    tx: Prisma.TransactionClient,
    params: {
      memberId: string;
      verifiedProvenance: ServerVerifiedCheckinProvenance;
      checkinStatus: CheckinStatus | null;
    },
  ): Promise<void> {
    if (
      this.identityIndex.isEnrollmentFencedOut(
        params.memberId,
        params.verifiedProvenance.verifiedEnrollmentRevision,
        params.verifiedProvenance.verifiedEnrollmentId,
      )
    ) {
      throwScanReplayConsentRevoked(
        'Hồ sơ nhận diện khuôn mặt của hội viên đã được thu hồi hoặc thay thế; từ chối xác nhận lại lượt cũ.',
      );
    }

    const rows = await tx.$queryRaw<
      Array<{
        enrollment_id: string;
        member_id: string;
        revision: number;
        status: string;
        revoked_at: Date | null;
        consent_accepted_at: Date | null;
        consent_version: string;
        model_version: string;
        preprocess_version: string;
        member_user_active: boolean;
      }>
    >`
      SELECT
        fe."id" AS "enrollment_id",
        fe."member_id",
        fe."revision",
        fe."status"::text AS "status",
        fe."revoked_at",
        fe."consent_accepted_at",
        fe."consent_version",
        fe."model_version",
        fe."preprocess_version",
        u."is_active" AS "member_user_active"
      FROM "face_enrollments" fe
      JOIN "member_profiles" mp ON mp."id" = fe."member_id"
      JOIN "users" u ON u."id" = mp."user_id"
      WHERE fe."id" = ${params.verifiedProvenance.verifiedEnrollmentId}::uuid
      FOR SHARE OF fe, u
    `;

    const row = rows[0];
    if (
      !row ||
      row.member_id !== params.memberId ||
      row.revision !== params.verifiedProvenance.verifiedEnrollmentRevision ||
      row.status !== FaceEnrollmentStatus.ACTIVE ||
      row.revoked_at !== null ||
      row.consent_accepted_at === null ||
      !row.consent_version ||
      row.consent_version.trim().length === 0 ||
      row.model_version !== FACE_ENROLLMENT_MODEL_SPEC.modelVersion ||
      row.model_version !== params.verifiedProvenance.verifiedModelVersion ||
      row.preprocess_version !== FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion ||
      row.preprocess_version !==
        params.verifiedProvenance.verifiedPreprocessVersion ||
      (params.checkinStatus === CheckinStatus.ACCEPTED &&
        !row.member_user_active) ||
      this.identityIndex.isEnrollmentFencedOut(
        params.memberId,
        params.verifiedProvenance.verifiedEnrollmentRevision,
        params.verifiedProvenance.verifiedEnrollmentId,
      )
    ) {
      throwScanReplayConsentRevoked(
        'Hồ sơ nhận diện khuôn mặt hoặc tài khoản hội viên không còn hiệu lực; từ chối phát lại kết quả vào cửa.',
      );
    }
  }

  /**
   * Bounds non-matched durable scan idempotency records to a 5-minute TTL and <= 256 rows total.
   * Matched business idempotency rows (`member_id IS NOT NULL` / `enrollment_id IS NOT NULL`) are
   * strictly excluded from this predicate and never pruned here.
   */
  private async pruneBoundedUnmatchedScanRecordsInTx(
    tx: Prisma.TransactionClient,
    operation: string,
    txNow: Date,
  ): Promise<void> {
    await tx.$executeRaw`
      DELETE FROM "face_enrollment_operation_records"
      WHERE "operation" = ${operation}
        AND "member_id" IS NULL
        AND "enrollment_id" IS NULL
        AND "expires_at" <= ${txNow}
    `;

    const countRows = await tx.$queryRaw<Array<{ count: bigint }>>`
      SELECT COUNT(*) AS count
      FROM "face_enrollment_operation_records"
      WHERE "operation" = ${operation}
        AND "member_id" IS NULL
        AND "enrollment_id" IS NULL
    `;
    const activeUnmatchedCount = Number(countRows[0]?.count ?? 0);
    const maxUnmatched = FACE_PHONE_SCAN_SPEC.maxUnmatchedDurableRecords;
    if (activeUnmatchedCount >= maxUnmatched) {
      const excess = activeUnmatchedCount - maxUnmatched + 1;
      await tx.$executeRaw`
        DELETE FROM "face_enrollment_operation_records"
        WHERE "id" IN (
          SELECT "id"
          FROM "face_enrollment_operation_records"
          WHERE "operation" = ${operation}
            AND "member_id" IS NULL
            AND "enrollment_id" IS NULL
          ORDER BY "created_at" ASC
          LIMIT ${excess}
          FOR UPDATE SKIP LOCKED
        )
      `;
    }
  }

  private async commitUnmatchedScanOutcome(params: {
    operation: string;
    requestId: string;
    payloadDigest: string;
    grantRevision: number;
    actorId: string;
    deskSessionId: string;
    phoneSessionId: string;
    stationId: string;
    outcome: NonCheckinRecognitionOutcomeCode;
    message: string;
    stationCallbacks: ScanStationCallbacks;
    hooks?: FaceScanV2LifecycleHooks;
    now?: Date;
  }): Promise<{
    phoneResponse: CameraPhoneScanResponse;
    deskScanResult: CameraScanResult;
  }> {
    const permitRef: { current: StationCommitPermitHandle | null } = {
      current: null,
    };
    try {
      const result = await measureCameraScanStage('TRANSACTION', () =>
        this.db.client.$transaction(async (tx) => {
          const txNow = params.now ?? new Date();

          const { replay: replayed } = await this.lookupDurableScanReplayInTx(
            tx,
            {
              operation: params.operation,
              requestId: params.requestId,
              actorId: params.actorId,
              deskSessionId: params.deskSessionId,
              phoneSessionId: params.phoneSessionId,
              stationId: params.stationId,
              grantRevision: params.grantRevision,
              payloadDigest: params.payloadDigest,
              stationCallbacks: params.stationCallbacks,
              now: txNow,
            },
          );
          if (replayed) {
            permitRef.current = this.acquireScanCommitPermitInTx(params);
            if (params.hooks?.onAfterFinalGuardsBeforeTransactionReturn) {
              await params.hooks.onAfterFinalGuardsBeforeTransactionReturn();
            }
            return replayed;
          }

          await this.lockScanSessionsInTx(tx, {
            actorId: params.actorId,
            deskSessionId: params.deskSessionId,
            phoneSessionId: params.phoneSessionId,
            now: txNow,
          });

          await this.pruneBoundedUnmatchedScanRecordsInTx(
            tx,
            params.operation,
            txNow,
          );

          const evaluatedAt = txNow.toISOString();
          const deskScanResult: CameraScanUnmatchedResult = {
            requestId: params.requestId,
            stationId: params.stationId,
            grantRevision: params.grantRevision,
            outcome: params.outcome,
            checkin: null,
            reasonCode: params.outcome,
            message: params.message,
            evaluatedAt,
          };
          const phoneResponse =
            this.security.toPhoneScanResponse(deskScanResult);

          const durableBody: DurableScanOperationRecordBody = {
            kind: 'UNMATCHED',
            stationId: params.stationId,
            outcome: params.outcome,
            reasonCode: params.outcome,
            message: params.message,
            evaluatedAt,
          };

          await this.faceEnrollmentV2.saveDurableOperationInTx(tx, {
            operation: params.operation,
            requestId: params.requestId,
            actorId: params.actorId,
            payloadDigest: params.payloadDigest,
            responseStatus: HttpStatus.OK,
            responseBody: durableBody,
            now: txNow,
            retentionMs: FACE_PHONE_SCAN_SPEC.unmatchedDurableRetentionMs,
          });

          if (params.hooks?.onBeforeTransactionCommit) {
            await params.hooks.onBeforeTransactionCommit(tx);
          }

          await this.lockScanSessionsInTx(tx, {
            actorId: params.actorId,
            deskSessionId: params.deskSessionId,
            phoneSessionId: params.phoneSessionId,
            now: params.now ?? new Date(),
          });

          permitRef.current = this.acquireScanCommitPermitInTx(params);
          if (params.hooks?.onAfterFinalGuardsBeforeTransactionReturn) {
            await params.hooks.onAfterFinalGuardsBeforeTransactionReturn();
          }

          return { phoneResponse, deskScanResult };
        }, FACE_ENROLLMENT_TRANSACTION_OPTIONS),
      );

      permitRef.current?.markCommitted();
      return result;
    } catch (err) {
      permitRef.current?.release();
      throw err;
    }
  }

  private async lookupDurableScanReplayInTx(
    tx: Prisma.TransactionClient,
    params: {
      operation: string;
      requestId: string;
      actorId: string;
      deskSessionId: string;
      phoneSessionId: string;
      stationId: string;
      grantRevision: number;
      payloadDigest: string;
      stationCallbacks: ScanStationCallbacks;
      now: Date;
      authorizationMemberId?: string;
    },
  ): Promise<{
    replay: {
      phoneResponse: CameraPhoneScanResponse;
      deskScanResult: CameraScanResult;
    } | null;
    memberUserId: string | null;
  }> {
    const lockKey = `${FACE_ENROLLMENT_LOCK_ORDER.idempotencyLockPrefix}${params.operation}:${params.requestId}`;
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))::text`;

    // Keep L1 locking in its own completed statement: a waiter must read a fresh
    // READ COMMITTED snapshot. Only these independent reads are batched together.
    const rows = await tx.$queryRaw<
      ScanReplayDatabaseRow[]
    >`/* scan-replay-authorization-context-v1 */
      SELECT op."id", op."actor_id" AS "actorId", op."payload_digest" AS "payloadDigest",
        op."response_body" AS "responseBody", op."expires_at" AS "expiresAt",
        member."user_id" AS "memberUserId"
      FROM (SELECT 1) anchor
      LEFT JOIN "face_enrollment_operation_records" op
        ON op."operation" = ${params.operation} AND op."request_id" = ${params.requestId}
      LEFT JOIN "member_profiles" member ON member."id" = ${params.authorizationMemberId ?? null}::uuid
    `;
    const existing = rows[0];
    const memberUserId = existing?.memberUserId ?? null;
    if (!existing || existing.id === null) {
      return { replay: null, memberUserId };
    }

    // Validate live sessions (locked FOR SHARE) & grant BEFORE exposing any cached outcome or mismatch details.
    await this.lockScanSessionsInTx(tx, {
      actorId: params.actorId,
      deskSessionId: params.deskSessionId,
      phoneSessionId: params.phoneSessionId,
      now: params.now,
    });
    params.stationCallbacks.assertPreCommitSync();

    if (existing.actorId !== params.actorId) {
      throwScanReplayConflict(
        CameraStationErrorCode.REPLAY_GRANT_MISMATCH,
        'Mã yêu cầu quét thuộc về tài khoản nhân viên khác.',
      );
    }

    const stored =
      existing.responseBody as unknown as DurableScanOperationRecordBody | null;
    if (!stored || typeof stored !== 'object' || !('kind' in stored)) {
      throwScanReplayConflict(
        CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
        'Bản ghi đối chiếu yêu cầu quét không hợp lệ.',
      );
    }

    if (stored.stationId !== params.stationId) {
      throwScanReplayConflict(
        CameraStationErrorCode.REPLAY_GRANT_MISMATCH,
        'Mã yêu cầu quét đã được gắn với trạm camera khác.',
      );
    }

    if (
      !digestsEqualConstantTime(existing.payloadDigest, params.payloadDigest)
    ) {
      throwScanReplayConflict(
        CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
        'Khung hình gửi lại không khớp với dữ liệu của mã yêu cầu gốc.',
      );
    }

    if (stored.kind === 'MATCHED') {
      const checkin = await this.checkinsService.findCheckinDetailInTx(
        tx,
        stored.checkinId,
      );

      await this.assertMatchedReplayConsentStillActiveInTx(tx, {
        memberId: checkin.memberId,
        verifiedProvenance: stored.verifiedProvenance,
        checkinStatus: checkin.status,
      });

      const deskScanResult: CameraScanMatchedResult = {
        requestId: params.requestId,
        stationId: params.stationId,
        grantRevision: params.grantRevision,
        outcome: FaceRecognitionOutcomeCode.MATCHED_MEMBER,
        checkin: { ...checkin, memberIdPhotoUrl: null },
        verifiedProvenance: stored.verifiedProvenance,
        evaluatedAt: stored.evaluatedAt,
      };
      return {
        replay: {
          phoneResponse: this.security.toPhoneScanResponse(deskScanResult),
          deskScanResult,
        },
        memberUserId,
      };
    }

    if (existing.expiresAt.getTime() <= params.now.getTime()) {
      await tx.faceEnrollmentOperationRecord.delete({
        where: { id: existing.id },
      });
      return { replay: null, memberUserId };
    }

    const deskScanResult: CameraScanUnmatchedResult = {
      requestId: params.requestId,
      stationId: params.stationId,
      grantRevision: params.grantRevision,
      outcome: stored.outcome,
      checkin: null,
      reasonCode: stored.reasonCode,
      message: stored.message,
      evaluatedAt: stored.evaluatedAt,
    };
    return {
      replay: {
        phoneResponse: this.security.toPhoneScanResponse(deskScanResult),
        deskScanResult,
      },
      memberUserId,
    };
  }
  private lockScanSessionsInTx(
    tx: Prisma.TransactionClient,
    params: Parameters<
      FaceEnrollmentV2Service['lockAndAssertDualSessionsActiveInTx']
    >[1],
  ): Promise<void> {
    // Callers have already resolved a server-issued SCAN grant and its bound session(s).
    return this.faceEnrollmentV2.lockAndAssertDualSessionsActiveInTx(tx, {
      ...params,
      allowDesktopSession: true,
    });
  }
}
