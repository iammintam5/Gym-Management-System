import { lockCameraAuthorizationRows } from '../../auth/lock-camera-authorization.query';
import { performance } from 'node:perf_hooks';
import { CameraScanStage } from '../../../common/diagnostics/camera-scan-timing';
import { readLiveCameraSessions } from '../../auth/live-camera-sessions.query';
import {
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import { Prisma } from '@gym/database';
import {
  CameraStationErrorCode,
  EnrollmentCapturePose,
  EnrollmentCaptureTargetType,
  FACE_ENROLLMENT_LOCK_ORDER,
  FACE_ENROLLMENT_MODEL_SPEC,
  FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS,
  FACE_ENROLLMENT_SAMPLE_RULES,
  FaceEnrollmentDraftStatus,
  FaceEnrollmentErrorCode,
  FaceEnrollmentStatus,
  FaceStorageObjectStatus,
  UserRole,
  normalizePersistedUserRoles,
  type AuthUser,
  type CreateFaceEnrollmentDraftRequest,
  type EnrollmentCaptureOutcomeSummary,
  type FaceDuplicateCandidateSummary,
  type FaceEnrollmentDraftSummary,
  type FaceEnrollmentSummary,
  type MemberFaceEnrollmentStatusResponse,
  type PhoneEnrollmentUploadResponse,
  type RevokeMemberFaceEnrollmentRequest,
} from '@gym/contracts';
import { DatabaseService } from '../../database/database.module';
import type { ParsedMultipartEnrollmentSample } from '../../checkins/multipart-enrollment-parser';
import {
  FaceStorageStagingService,
  type ActivateStagedSampleSpec,
} from '../storage/face-storage-staging.service';
import {
  PRIVATE_FACE_STORAGE_PORT,
  type PrivateFaceStoragePort,
} from '../storage/private-face-storage.interface';
import {
  assertPinnedModelMetadata,
  assertValidFaceEmbedding512,
  computeUnitCentroidEmbedding512,
} from './face-v2-domain.helpers';
import {
  FACE_V2_EMBEDDING_PROVIDER,
  throwFaceEnrollmentError,
  type FaceV2EmbeddingProviderPort,
} from './face-v2-embedding-provider.interface';
import { FaceIdentityIndexService } from './face-identity-index.service';
import { FACE_ENROLLMENT_TRANSACTION_OPTIONS } from './face-enrollment-transaction.options';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DRAFT_REF_REGEX = /^fdr_[0-9a-f]{32}$/;
const REQUEST_ID_REGEX = /^[a-zA-Z0-9_-]{8,100}$/;
const KEY_ID_REGEX = /^[a-zA-Z0-9_-]{1,32}$/;
export const MEMBER_REGISTRATION_FINGERPRINT_VERSION =
  'p4-r1-member-reg-hmac-v2' as const;

const FORBIDDEN_PUBLIC_IDEMPOTENCY_SECRET_ENV_NAMES = [
  'NEXT_PUBLIC_IDEMPOTENCY_HMAC_SECRET',
  'NEXT_PUBLIC_JWT_ACCESS_SECRET',
  'NEXT_PUBLIC_JWT_REFRESH_SECRET',
] as const;

/**
 * CSPRNG per-process key used ONLY when `FaceEnrollmentV2Service` is instantiated directly
 * outside NestJS DI (`configService === undefined`) in non-production isolated test scripts
 * without `IDEMPOTENCY_HMAC_SECRET` or `JWT_ACCESS_SECRET` in `process.env`.
 * Never a hardcoded constant; strictly forbidden in production or when `ConfigService` is present.
 */
const PROCESS_EPHEMERAL_DIRECT_TEST_SECRET = randomBytes(32);

function encodeLengthPrefixedParts(parts: readonly string[]): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const buf = Buffer.from(part, 'utf8');
    const len = Buffer.allocUnsafe(4);
    len.writeUInt32BE(buf.byteLength, 0);
    chunks.push(len, buf);
  }
  return Buffer.concat(chunks);
}

function isPlaceholderSecretValue(secret: string): boolean {
  const normalized = secret.trim().toLowerCase();
  return (
    normalized.startsWith('replace-with') || normalized.startsWith('change-me')
  );
}

export interface EnrollmentStationCallbacks {
  reverifyAfterAsyncWork: () => Promise<void>;
  assertPreCommitSync: () => void;
}

export interface FaceEnrollmentV2LifecycleHooks {
  onAfterInference?: () => Promise<void>;
  onAfterUpload?: () => Promise<void>;
  onBeforeTransactionCommit?: (tx: Prisma.TransactionClient) => Promise<void>;
}

interface ValidatedAnalyzedSample {
  ordinal: number;
  pose: EnrollmentCapturePose;
  jpegBytes: Buffer;
  imageWidth: number;
  imageHeight: number;
  detectionScore: number;
  blurScore: number;
  faceBoxWidth: number;
  faceBoxHeight: number;
  embedding: number[];
}

interface StoredPreparedDraftSample {
  stagedObjectId: string;
  ordinal: number;
  pose: EnrollmentCapturePose | null;
  imageWidth: number;
  imageHeight: number;
  detectionScore: number;
  blurScore: number | null;
  faceBoxWidth: number | null;
  faceBoxHeight: number | null;
  embedding: number[];
}

interface LockedDraftRow {
  id: string;
  draft_reference: string;
  actor_id: string;
  desk_session_id: string;
  station_id: string | null;
  capture_session_id: string | null;
  status: string;
  consent_confirmed: boolean;
  consent_accepted_at: Date;
  consent_version: string;
  model_version: string | null;
  preprocess_version: string | null;
  sample_count: number;
  identity_embedding: number[];
  prepared_samples: unknown;
  consumed_member_id: string | null;
  consumed_enrollment_id: string | null;
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
}

export function cosineSimilarity512(
  left: readonly number[],
  right: readonly number[],
): number {
  let dot = 0;
  for (let i = 0; i < 512; i++) {
    dot += left[i]! * right[i]!;
  }
  return dot;
}

function formatMemberCodeFromId(memberId: string): string {
  return `MEM-${memberId.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
}

function throwReplayError(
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

@Injectable()
export class FaceEnrollmentV2Service {
  private readonly logger = new Logger(FaceEnrollmentV2Service.name);

  constructor(
    private readonly db: DatabaseService,
    @Inject(FACE_V2_EMBEDDING_PROVIDER)
    private readonly embeddingProvider: FaceV2EmbeddingProviderPort,
    @Inject(PRIVATE_FACE_STORAGE_PORT)
    private readonly privateStorage: PrivateFaceStoragePort,
    private readonly staging: FaceStorageStagingService,
    private readonly identityIndex: FaceIdentityIndexService,
    @Optional()
    private readonly configService?: ConfigService,
  ) {}

  computeStructuredPayloadDigest(
    operation: string,
    payload: Record<string, unknown>,
  ): string {
    const entries = Object.entries(payload)
      .filter(([key, val]) => key !== 'idempotencyKey' && val !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return createHash('sha256')
      .update(`aura-face-v2-op:${operation}:${JSON.stringify(entries)}`, 'utf8')
      .digest('hex');
  }

  /**
   * Resolves a domain-separated 256-bit HMAC subkey from server-only configuration
   * (`IDEMPOTENCY_HMAC_SECRET` override or `JWT_ACCESS_SECRET` via RFC 5869 HKDF-SHA256).
   * Rejects any `NEXT_PUBLIC_*` secret exposure, weak/placeholder secrets, or missing secrets
   * in configured NestJS / production environments.
   */
  private resolveIdempotencyHmacSubkey(): {
    subkey: Buffer;
    keyId: string;
    source: 'IDEMPOTENCY_HMAC_SECRET' | 'JWT_ACCESS_SECRET' | 'EPHEMERAL_TEST';
  } {
    const readCfg = (name: string): string | undefined => {
      const fromConfig = this.configService?.get<string>(name);
      if (typeof fromConfig === 'string') return fromConfig;
      return process.env[name];
    };

    for (const forbiddenName of FORBIDDEN_PUBLIC_IDEMPOTENCY_SECRET_ENV_NAMES) {
      const leaked = readCfg(forbiddenName);
      if (typeof leaked === 'string' && leaked.trim().length > 0) {
        throw new InternalServerErrorException(
          `${forbiddenName} must never be set; idempotency secrets are strictly server-only.`,
        );
      }
    }

    const dedicatedRaw = readCfg('IDEMPOTENCY_HMAC_SECRET')?.trim() ?? '';
    if (dedicatedRaw.length > 0) {
      if (dedicatedRaw.length < 32 || isPlaceholderSecretValue(dedicatedRaw)) {
        throw new InternalServerErrorException(
          'IDEMPOTENCY_HMAC_SECRET must be at least 32 characters and must not use a placeholder value.',
        );
      }
      const subkey = Buffer.from(
        hkdfSync(
          'sha256',
          Buffer.from(dedicatedRaw, 'utf8'),
          Buffer.from('aura-gym:idempotency-hmac:salt:v2', 'utf8'),
          Buffer.from(
            'aura-gym:idempotency-hmac:purpose=sensitive-request-fingerprint:source=dedicated:v2',
            'utf8',
          ),
          32,
        ),
      );
      const configuredKeyId = readCfg('IDEMPOTENCY_HMAC_KEY_ID')?.trim() ?? '';
      if (configuredKeyId.length > 0 && !KEY_ID_REGEX.test(configuredKeyId)) {
        throw new InternalServerErrorException(
          'IDEMPOTENCY_HMAC_KEY_ID must match /^[a-zA-Z0-9_-]{1,32}$/.',
        );
      }
      const keyId =
        configuredKeyId ||
        createHash('sha256')
          .update('aura-gym:idemp-kid:v2:dedicated:', 'utf8')
          .update(subkey)
          .digest('hex')
          .slice(0, 8);
      return { subkey, keyId, source: 'IDEMPOTENCY_HMAC_SECRET' };
    }

    const jwtAccessRaw = readCfg('JWT_ACCESS_SECRET')?.trim() ?? '';
    if (jwtAccessRaw.length > 0) {
      if (jwtAccessRaw.length < 32 || isPlaceholderSecretValue(jwtAccessRaw)) {
        throw new InternalServerErrorException(
          'JWT_ACCESS_SECRET must be at least 32 non-placeholder characters to derive server idempotency subkeys.',
        );
      }
      const subkey = Buffer.from(
        hkdfSync(
          'sha256',
          Buffer.from(jwtAccessRaw, 'utf8'),
          Buffer.from('aura-gym:idempotency-hmac:salt:v2', 'utf8'),
          Buffer.from(
            'aura-gym:idempotency-hmac:purpose=sensitive-request-fingerprint:source=jwt-access:v2',
            'utf8',
          ),
          32,
        ),
      );
      const keyId = createHash('sha256')
        .update('aura-gym:idemp-kid:v2:jwt-access:', 'utf8')
        .update(subkey)
        .digest('hex')
        .slice(0, 8);
      return { subkey, keyId, source: 'JWT_ACCESS_SECRET' };
    }

    const nodeEnv = (readCfg('NODE_ENV') ?? 'development').trim().toLowerCase();
    if (nodeEnv === 'production' || this.configService !== undefined) {
      throw new InternalServerErrorException(
        'Missing server-only secret for keyed idempotency fingerprinting (configure IDEMPOTENCY_HMAC_SECRET or JWT_ACCESS_SECRET).',
      );
    }

    const subkey = Buffer.from(
      hkdfSync(
        'sha256',
        PROCESS_EPHEMERAL_DIRECT_TEST_SECRET,
        Buffer.from('aura-gym:idempotency-hmac:salt:v2', 'utf8'),
        Buffer.from(
          'aura-gym:idempotency-hmac:purpose=sensitive-request-fingerprint:source=ephemeral-test:v2',
          'utf8',
        ),
        32,
      ),
    );
    const keyId = createHash('sha256')
      .update('aura-gym:idemp-kid:v2:ephemeral-test:', 'utf8')
      .update(subkey)
      .digest('hex')
      .slice(0, 8);
    return { subkey, keyId, source: 'EPHEMERAL_TEST' };
  }

  /**
   * Computes a versioned, server-keyed 64-hex HMAC-SHA256 registration fingerprint covering
   * every result-affecting member creation field, including the effective normalized password.
   *
   * Security properties:
   * - Never logs, persists, or returns plaintext passwords, randomly salted bcrypt hashes, or
   *   unkeyed password hashes that could act as offline password verifiers.
   * - Binds `(fingerprintVersion, keyId, operation, actorId, requestId)` into length-prefixed
   *   HMAC frames so even identical default passwords across distinct `idempotencyKey`s produce
   *   completely unlinkable tags while remaining deterministic across retries and restarts.
   */
  computeMemberRegistrationDigest(params: {
    operation: string;
    actorId: string;
    requestId: string;
    email: string;
    fullName: string;
    phone: string | null;
    gender: string | null;
    dateOfBirth: string | null;
    registrationMode: 'FACE_V2_DRAFT' | 'NO_PHOTO' | 'LEGACY_ID_PHOTO';
    faceEnrollmentDraftRef: string | null;
    legacyPhotoVersion: string | null;
    effectivePassword: string;
  }): string {
    const { subkey, keyId } = this.resolveIdempotencyHmacSubkey();
    const version = MEMBER_REGISTRATION_FINGERPRINT_VERSION;

    const effectivePasswordTag = createHmac('sha256', subkey)
      .update(
        encodeLengthPrefixedParts([
          'aura-gym:sensitive-field:v2',
          version,
          keyId,
          params.operation,
          params.actorId,
          params.requestId,
          'effectivePassword',
          params.effectivePassword,
        ]),
      )
      .digest('hex');

    const publicFields: Record<string, string | null> = {
      dateOfBirth: params.dateOfBirth,
      email: params.email,
      faceEnrollmentDraftRef: params.faceEnrollmentDraftRef,
      fullName: params.fullName,
      gender: params.gender,
      legacyPhotoVersion: params.legacyPhotoVersion,
      phone: params.phone,
      registrationMode: params.registrationMode,
    };

    const envelopeParts: string[] = [
      'aura-gym:idempotency-envelope:v2',
      version,
      keyId,
      params.operation,
      params.actorId,
      params.requestId,
    ];

    for (const [key, value] of Object.entries(publicFields).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      envelopeParts.push(
        `pub:${key}`,
        value === null ? 'null' : `str:${value}`,
      );
    }
    envelopeParts.push('sec:effectivePassword', effectivePasswordTag);

    return createHmac('sha256', subkey)
      .update(encodeLengthPrefixedParts(envelopeParts))
      .digest('hex');
  }

  private digestsMatchConstantTime(left: string, right: string): boolean {
    const leftBuf = Buffer.from(left, 'utf8');
    const rightBuf = Buffer.from(right, 'utf8');
    if (leftBuf.byteLength !== rightBuf.byteLength) {
      return false;
    }
    return timingSafeEqual(leftBuf, rightBuf);
  }

  async assertActiveStaffCallerInTx(
    tx: Prisma.TransactionClient,
    user: AuthUser,
    now: Date,
  ): Promise<{ userId: string; sessionId: string }> {
    return this.verifyActiveStaffCallerSession(tx, user, now);
  }

  private async verifyActiveStaffCallerSession(
    client: Prisma.TransactionClient | DatabaseService['client'],
    user: AuthUser,
    now: Date,
  ): Promise<{ userId: string; sessionId: string }> {
    if (!user?.id || !UUID_REGEX.test(user.id)) {
      throw new HttpException(
        {
          statusCode: HttpStatus.UNAUTHORIZED,
          code: CameraStationErrorCode.AUTH_SESSION_INVALID,
          message: 'Phiên đăng nhập không hợp lệ.',
        },
        HttpStatus.UNAUTHORIZED,
      );
    }
    if (!user.sessionId || !UUID_REGEX.test(user.sessionId)) {
      throw new HttpException(
        {
          statusCode: HttpStatus.UNAUTHORIZED,
          code: CameraStationErrorCode.AUTH_SESSION_REQUIRED,
          message: 'Yêu cầu phiên đăng nhập xác thực tại quầy lễ tân.',
        },
        HttpStatus.UNAUTHORIZED,
      );
    }

    const [session] = await readLiveCameraSessions(client, [user.sessionId]);

    if (
      !session ||
      session.userId !== user.id ||
      !session.isActive ||
      session.expiresAt.getTime() <= now.getTime()
    ) {
      throw new HttpException(
        {
          statusCode: HttpStatus.UNAUTHORIZED,
          code: CameraStationErrorCode.AUTH_SESSION_INVALID,
          message: 'Phiên đăng nhập đã hết hạn hoặc bị thu hồi.',
        },
        HttpStatus.UNAUTHORIZED,
      );
    }

    const roles = normalizePersistedUserRoles(session.roleCodes);
    if (!roles.includes(UserRole.ADMIN) && !roles.includes(UserRole.STAFF)) {
      throw new HttpException(
        {
          statusCode: HttpStatus.FORBIDDEN,
          code: CameraStationErrorCode.AUTH_SESSION_INVALID,
          message:
            'Chỉ quản trị viên hoặc lễ tân mới được thực hiện thao tác này.',
        },
        HttpStatus.FORBIDDEN,
      );
    }

    return { userId: session.userId, sessionId: session.id };
  }

  notifyLegacyMemberPhotoMutated(): void {
    this.identityIndex.markReadinessDirty();
  }

  async assertDualSessionsActiveInTx(
    tx: Prisma.TransactionClient,
    actorId: string,
    deskSessionId: string,
    phoneSessionId: string,
    now: Date,
  ): Promise<void> {
    const sessions = await readLiveCameraSessions(tx, [
      deskSessionId,
      phoneSessionId,
    ]);
    if (sessions.length !== 2 || deskSessionId === phoneSessionId) {
      throw new HttpException(
        {
          statusCode: HttpStatus.UNAUTHORIZED,
          code: CameraStationErrorCode.CAMERA_GRANT_REVOKED,
          message: 'Phiên quầy hoặc điện thoại đã kết thúc trước khi lưu.',
        },
        HttpStatus.UNAUTHORIZED,
      );
    }
    for (const s of sessions) {
      if (
        s.userId !== actorId ||
        !s.isActive ||
        s.expiresAt.getTime() <= now.getTime()
      ) {
        throw new HttpException(
          {
            statusCode: HttpStatus.UNAUTHORIZED,
            code: CameraStationErrorCode.CAMERA_GRANT_REVOKED,
            message: 'Phiên đăng nhập hoặc tài khoản đã bị vô hiệu hóa.',
          },
          HttpStatus.UNAUTHORIZED,
        );
      }
      const roles = normalizePersistedUserRoles(s.roleCodes);
      if (!roles.includes(UserRole.ADMIN) && !roles.includes(UserRole.STAFF)) {
        throw new HttpException(
          {
            statusCode: HttpStatus.FORBIDDEN,
            code: CameraStationErrorCode.AUTH_SESSION_INVALID,
            message: 'Tài khoản không còn quyền lễ tân/quản trị.',
          },
          HttpStatus.FORBIDDEN,
        );
      }
    }
  }

  /**
   * Acquires deterministic `FOR SHARE` row locks on the actor's (and optional subject member's)
   * `users` rows, both bound `auth_sessions` rows, and the actor's `user_role_assignments` rows
   * inside `$transaction`, serializing P5 scan commits against concurrent staff logout, session
   * deletion, account deactivation, or STAFF/ADMIN role revocation.
   */
  @CameraScanStage('AUTH_LOCKS')
  async lockAndAssertDualSessionsActiveInTx(
    tx: Prisma.TransactionClient,
    params: {
      actorId: string;
      deskSessionId: string;
      phoneSessionId: string;
      now: Date;
      additionalSharedUserIds?: readonly string[];
      allowDesktopSession?: boolean;
    },
  ): Promise<void> {
    if (
      !UUID_REGEX.test(params.actorId) ||
      !UUID_REGEX.test(params.deskSessionId) ||
      !UUID_REGEX.test(params.phoneSessionId) ||
      (!params.allowDesktopSession &&
        params.deskSessionId === params.phoneSessionId)
    ) {
      throw new HttpException(
        {
          statusCode: HttpStatus.UNAUTHORIZED,
          code: CameraStationErrorCode.CAMERA_GRANT_REVOKED,
          message: 'Phiên quầy hoặc điện thoại không hợp lệ.',
        },
        HttpStatus.UNAUTHORIZED,
      );
    }

    const userIdsToLock = [
      ...new Set(
        [params.actorId, ...(params.additionalSharedUserIds ?? [])].filter(
          (id) => UUID_REGEX.test(id),
        ),
      ),
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const sortedSessionIds = [
      ...new Set([params.deskSessionId, params.phoneSessionId]),
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const lockStartedAt = performance.now();
    const locked = await lockCameraAuthorizationRows(
      tx,
      params.actorId,
      userIdsToLock,
      sortedSessionIds,
    );
    const lockedUsers = locked.filter((row) => row.kind === 'USER');
    const lockedSessions = locked.filter((row) => row.kind === 'SESSION');
    const lockedRoles = locked.filter((row) => row.kind === 'ROLE');
    // Advance the supplied clock by actual lock-wait time, including deterministic
    // test clocks. A session that expires while PostgreSQL is waiting is invalid.
    const checkedAtMs =
      params.now.getTime() + performance.now() - lockStartedAt;
    const actorUser = lockedUsers.find((u) => u.id === params.actorId);
    if (!actorUser || !actorUser.is_active) {
      throw new HttpException(
        {
          statusCode: HttpStatus.UNAUTHORIZED,
          code: CameraStationErrorCode.CAMERA_GRANT_REVOKED,
          message: 'Tài khoản nhân sự đã bị vô hiệu hóa.',
        },
        HttpStatus.UNAUTHORIZED,
      );
    }

    if (lockedSessions.length !== sortedSessionIds.length) {
      throw new HttpException(
        {
          statusCode: HttpStatus.UNAUTHORIZED,
          code: CameraStationErrorCode.CAMERA_GRANT_REVOKED,
          message: 'Phiên quầy hoặc điện thoại đã kết thúc trước khi lưu.',
        },
        HttpStatus.UNAUTHORIZED,
      );
    }

    for (const s of lockedSessions) {
      if (
        s.user_id !== params.actorId ||
        s.expires_at.getTime() <= checkedAtMs
      ) {
        throw new HttpException(
          {
            statusCode: HttpStatus.UNAUTHORIZED,
            code: CameraStationErrorCode.CAMERA_GRANT_REVOKED,
            message: 'Phiên đăng nhập đã hết hạn hoặc bị thu hồi.',
          },
          HttpStatus.UNAUTHORIZED,
        );
      }
    }

    const roles = normalizePersistedUserRoles(lockedRoles.map((r) => r.code));
    if (!roles.includes(UserRole.ADMIN) && !roles.includes(UserRole.STAFF)) {
      throw new HttpException(
        {
          statusCode: HttpStatus.FORBIDDEN,
          code: CameraStationErrorCode.AUTH_SESSION_INVALID,
          message: 'Tài khoản không còn quyền lễ tân/quản trị.',
        },
        HttpStatus.FORBIDDEN,
      );
    }
  }

  async checkDurableOperationInTx<TBody>(
    tx: Prisma.TransactionClient,
    params: {
      operation: string;
      requestId: string;
      actorId: string;
      payloadDigest: string;
      legacyOperations?: readonly string[];
    },
  ): Promise<TBody | null> {
    if (!REQUEST_ID_REGEX.test(params.requestId)) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.ENROLLMENT_OPERATION_CONFLICT,
        'Mã định danh yêu cầu (requestId) không đúng định dạng.',
      );
    }

    const lockKey = `${FACE_ENROLLMENT_LOCK_ORDER.idempotencyLockPrefix}${params.operation}:${params.requestId}`;
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))::text`;

    let existing = await tx.faceEnrollmentOperationRecord.findUnique({
      where: {
        operation_requestId: {
          operation: params.operation,
          requestId: params.requestId,
        },
      },
    });
    if (
      !existing &&
      params.legacyOperations &&
      params.legacyOperations.length > 0
    ) {
      existing = await tx.faceEnrollmentOperationRecord.findFirst({
        where: {
          operation: { in: [...params.legacyOperations] },
          requestId: params.requestId,
        },
      });
    }
    if (!existing) {
      return null;
    }

    if (existing.actorId !== params.actorId) {
      throwReplayError(
        CameraStationErrorCode.REPLAY_GRANT_MISMATCH,
        'Mã yêu cầu thuộc về phiên nhân viên khác.',
      );
    }
    if (
      existing.operation !== params.operation ||
      !this.digestsMatchConstantTime(
        existing.payloadDigest,
        params.payloadDigest,
      )
    ) {
      throwReplayError(
        CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
        'Dữ liệu gửi lại không khớp với yêu cầu gốc có cùng mã định danh.',
      );
    }

    return existing.responseBody as TBody;
  }

  async saveDurableOperationInTx(
    tx: Prisma.TransactionClient,
    params: {
      operation: string;
      requestId: string;
      actorId: string;
      payloadDigest: string;
      memberId?: string | null;
      enrollmentId?: string | null;
      draftId?: string | null;
      responseStatus: number;
      responseBody: unknown;
      now: Date;
      retentionMs?: number;
    },
  ): Promise<void> {
    const ttlMs =
      params.retentionMs ?? FACE_ENROLLMENT_LOCK_ORDER.idempotencyRetentionMs;
    await tx.faceEnrollmentOperationRecord.create({
      data: {
        operation: params.operation,
        requestId: params.requestId,
        actorId: params.actorId,
        payloadDigest: params.payloadDigest,
        memberId: params.memberId ?? null,
        enrollmentId: params.enrollmentId ?? null,
        draftId: params.draftId ?? null,
        responseStatus: params.responseStatus,
        responseBody: params.responseBody as Prisma.InputJsonValue,
        expiresAt: new Date(params.now.getTime() + ttlMs),
      },
    });
  }

  /**
   * Creates a server-bound onboarding face enrollment draft requiring explicit consent.
   */
  async createOnboardingDraft(
    dto: CreateFaceEnrollmentDraftRequest,
    user: AuthUser,
    now = new Date(),
  ): Promise<FaceEnrollmentDraftSummary> {
    if (dto.consentConfirmed !== true) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.CONSENT_REQUIRED,
        'Cần xác nhận đồng ý lưu dữ liệu nhận diện khuôn mặt của hội viên trước khi chụp.',
      );
    }
    const consentVersion = (
      dto.consentVersion ?? FACE_ENROLLMENT_MODEL_SPEC.defaultConsentVersion
    ).trim();
    if (!consentVersion || consentVersion.length > 64) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.CONSENT_REQUIRED,
        'Phiên bản xác nhận đồng ý không hợp lệ.',
      );
    }

    const caller = await this.verifyActiveStaffCallerSession(
      this.db.client,
      user,
      now,
    );
    const draftReference = `fdr_${randomBytes(16).toString('hex')}`;
    const expiresAt = new Date(
      now.getTime() + FACE_ENROLLMENT_LOCK_ORDER.onboardingDraftTtlMs,
    );

    const created = await this.db.client.faceEnrollmentDraft.create({
      data: {
        draftReference,
        actorId: caller.userId,
        deskSessionId: caller.sessionId,
        status: FaceEnrollmentDraftStatus.OPEN,
        consentConfirmed: true,
        consentAcceptedAt: now,
        consentVersion,
        expiresAt,
      },
    });

    return this.mapDraftSummary(created);
  }

  async getOnboardingDraft(
    draftReference: string,
    user: AuthUser,
    now = new Date(),
  ): Promise<FaceEnrollmentDraftSummary> {
    if (!DRAFT_REF_REGEX.test(draftReference)) {
      throwFaceEnrollmentError(
        HttpStatus.NOT_FOUND,
        FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_NOT_FOUND,
        'Không tìm thấy bản nháp chụp ảnh khuôn mặt.',
      );
    }
    const caller = await this.verifyActiveStaffCallerSession(
      this.db.client,
      user,
      now,
    );

    const draft = await this.db.client.faceEnrollmentDraft.findUnique({
      where: { draftReference },
    });
    if (!draft) {
      throwFaceEnrollmentError(
        HttpStatus.NOT_FOUND,
        FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_NOT_FOUND,
        'Không tìm thấy bản nháp chụp ảnh khuôn mặt.',
      );
    }
    if (
      draft.actorId !== caller.userId ||
      draft.deskSessionId !== caller.sessionId
    ) {
      throwFaceEnrollmentError(
        HttpStatus.FORBIDDEN,
        FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_SESSION_MISMATCH,
        'Bản nháp chụp ảnh thuộc về phiên làm việc khác.',
      );
    }

    if (
      (draft.status === FaceEnrollmentDraftStatus.OPEN ||
        draft.status === FaceEnrollmentDraftStatus.CAPTURED) &&
      draft.expiresAt.getTime() <= now.getTime()
    ) {
      const stagedIds = this.extractDraftStagedIds(draft.preparedSamples);
      const expired = await this.db.client.faceEnrollmentDraft.update({
        where: { id: draft.id },
        data: { status: FaceEnrollmentDraftStatus.EXPIRED },
      });
      if (stagedIds.length > 0) {
        await this.staging.compensateStagedObjectsAfterRollback(
          stagedIds,
          'DRAFT_EXPIRED',
          now,
          { ownerDraftRef: draft.draftReference },
        );
      }
      return this.mapDraftSummary(expired);
    }

    return this.mapDraftSummary(draft);
  }

  async cancelOnboardingDraft(
    draftReference: string,
    user: AuthUser,
    now = new Date(),
  ): Promise<FaceEnrollmentDraftSummary> {
    if (!DRAFT_REF_REGEX.test(draftReference)) {
      throwFaceEnrollmentError(
        HttpStatus.NOT_FOUND,
        FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_NOT_FOUND,
        'Không tìm thấy bản nháp chụp ảnh khuôn mặt.',
      );
    }
    const caller = await this.verifyActiveStaffCallerSession(
      this.db.client,
      user,
      now,
    );

    const draft = await this.db.client.faceEnrollmentDraft.findUnique({
      where: { draftReference },
    });
    if (!draft) {
      throwFaceEnrollmentError(
        HttpStatus.NOT_FOUND,
        FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_NOT_FOUND,
        'Không tìm thấy bản nháp chụp ảnh khuôn mặt.',
      );
    }
    if (
      draft.actorId !== caller.userId ||
      draft.deskSessionId !== caller.sessionId
    ) {
      throwFaceEnrollmentError(
        HttpStatus.FORBIDDEN,
        FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_SESSION_MISMATCH,
        'Bản nháp chụp ảnh thuộc về phiên làm việc khác.',
      );
    }

    if (
      draft.status !== FaceEnrollmentDraftStatus.OPEN &&
      draft.status !== FaceEnrollmentDraftStatus.CAPTURED
    ) {
      return this.mapDraftSummary(draft);
    }

    const stagedIds = this.extractDraftStagedIds(draft.preparedSamples);
    const updated = await this.db.client.faceEnrollmentDraft.update({
      where: { id: draft.id },
      data: { status: FaceEnrollmentDraftStatus.CANCELLED },
    });

    if (stagedIds.length > 0) {
      await this.staging.compensateStagedObjectsAfterRollback(
        stagedIds,
        'DRAFT_CANCELLED_BY_STAFF',
        now,
        { ownerDraftRef: draft.draftReference },
      );
    }

    return this.mapDraftSummary(updated);
  }

  /**
   * Validates JPEG magic/decode/pixel/orientation via Sharp and extracts 512-D unit-L2
   * embeddings via the persistent Python buffalo_m ONNX worker outside any DB transaction.
   */
  private async validateAndExtractEnrollmentBatch(
    samples: readonly ParsedMultipartEnrollmentSample[],
  ): Promise<{
    analyzedSamples: ValidatedAnalyzedSample[];
    identityEmbedding: number[];
  }> {
    if (
      samples.length < FACE_ENROLLMENT_SAMPLE_RULES.minActiveSampleCount ||
      samples.length > FACE_ENROLLMENT_SAMPLE_RULES.maxSampleCount
    ) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.SAMPLE_COUNT_OUT_OF_BOUNDS,
        `Số lượng ảnh mẫu phải từ ${FACE_ENROLLMENT_SAMPLE_RULES.minActiveSampleCount} đến ${FACE_ENROLLMENT_SAMPLE_RULES.maxSampleCount}.`,
      );
    }

    const normalizedBuffers: Buffer[] = [];
    for (const sample of samples) {
      let meta: sharp.Metadata;
      try {
        const img = sharp(sample.bytes, {
          limitInputPixels: FACE_ENROLLMENT_SAMPLE_RULES.maxDecodedPixels,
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
          throwFaceEnrollmentError(
            HttpStatus.BAD_REQUEST,
            FaceEnrollmentErrorCode.IMAGE_PIXEL_LIMIT_EXCEEDED,
            `Mẫu ảnh #${sample.ordinal} vượt quá giới hạn 1.000.000 điểm ảnh.`,
            { sampleOrdinal: sample.ordinal },
          );
        }
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.INVALID_IMAGE_FORMAT,
          `Mẫu ảnh #${sample.ordinal} không phải tệp JPEG hợp lệ.`,
          { sampleOrdinal: sample.ordinal },
        );
      }

      if (
        meta.width * meta.height >
        FACE_ENROLLMENT_SAMPLE_RULES.maxDecodedPixels
      ) {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.IMAGE_PIXEL_LIMIT_EXCEEDED,
          `Mẫu ảnh #${sample.ordinal} vượt quá giới hạn 1.000.000 điểm ảnh.`,
          { sampleOrdinal: sample.ordinal },
        );
      }
      if (
        meta.width < FACE_ENROLLMENT_SAMPLE_RULES.minImageDimensionPx ||
        meta.height < FACE_ENROLLMENT_SAMPLE_RULES.minImageDimensionPx ||
        meta.width > FACE_ENROLLMENT_SAMPLE_RULES.maxImageDimensionPx ||
        meta.height > FACE_ENROLLMENT_SAMPLE_RULES.maxImageDimensionPx
      ) {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.IMAGE_DIMENSIONS_OUT_OF_RANGE,
          `Kích thước mẫu ảnh #${sample.ordinal} không hợp lệ (tối thiểu 112px).`,
          { sampleOrdinal: sample.ordinal },
        );
      }

      // If EXIF orientation tag != 1 is present, normalize pixel orientation once so stored
      // private object dimensions & pixels match Python exif_transpose exactly.
      let finalJpeg = sample.bytes;
      if (meta.orientation && meta.orientation !== 1) {
        finalJpeg = await sharp(sample.bytes, {
          limitInputPixels: FACE_ENROLLMENT_SAMPLE_RULES.maxDecodedPixels,
          failOn: 'error',
        })
          .rotate()
          .jpeg({ quality: 85 })
          .toBuffer();
        if (
          finalJpeg.byteLength > FACE_ENROLLMENT_SAMPLE_RULES.maxSampleBytes
        ) {
          throwFaceEnrollmentError(
            HttpStatus.PAYLOAD_TOO_LARGE,
            FaceEnrollmentErrorCode.UPLOAD_PAYLOAD_TOO_LARGE,
            `Mẫu ảnh #${sample.ordinal} vượt quá 512 KiB sau chuẩn hóa hướng xoay.`,
            { sampleOrdinal: sample.ordinal },
          );
        }
      }
      normalizedBuffers.push(finalJpeg);
    }

    const analyzedSamples: ValidatedAnalyzedSample[] = [];
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i]!;
      const jpegBytes = normalizedBuffers[i]!;
      const analysis =
        await this.embeddingProvider.analyzeSampleJpeg(jpegBytes);

      assertPinnedModelMetadata({
        modelPackName: analysis.modelPackName,
        modelVersion: analysis.modelVersion,
        detectorModelVersion: analysis.detectorModelVersion,
        preprocessVersion: analysis.preprocessVersion,
      });

      if (analysis.status === 'NO_FACE') {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.NO_FACE_DETECTED,
          `Mẫu ảnh #${sample.ordinal} không phát hiện thấy khuôn mặt. Vui lòng giữ mặt trong khung hướng dẫn.`,
          { sampleOrdinal: sample.ordinal },
        );
      }
      if (analysis.status === 'MULTI_FACE') {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.MULTIPLE_FACES_DETECTED,
          `Mẫu ảnh #${sample.ordinal} có nhiều hơn một khuôn mặt. Vui lòng chỉ để một người trong khung chụp.`,
          { sampleOrdinal: sample.ordinal },
        );
      }
      if (analysis.status === 'FACE_TOO_SMALL') {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.FACE_TOO_SMALL,
          `Khuôn mặt ở mẫu #${sample.ordinal} quá nhỏ hoặc đứng quá xa camera. Vui lòng tiến gần hơn.`,
          { sampleOrdinal: sample.ordinal },
        );
      }
      if (analysis.status === 'FACE_TOO_BLURRY') {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.FACE_TOO_BLURRY,
          `Mẫu ảnh #${sample.ordinal} bị mờ hoặc rung tay. Vui lòng giữ yên và chụp lại đủ sáng.`,
          { sampleOrdinal: sample.ordinal },
        );
      }
      if (
        analysis.status === 'FACE_POSE_INVALID' ||
        analysis.status === 'LOW_DETECTION_SCORE' ||
        analysis.status !== 'OK' ||
        !analysis.embedding ||
        !analysis.quality ||
        analysis.quality.estimatedPose === 'EXTREME'
      ) {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.FACE_POSE_INVALID,
          `Góc mặt ở mẫu #${sample.ordinal} lệch quá nhiều hoặc bị che khuất. Vui lòng chụp rõ khuôn mặt.`,
          { sampleOrdinal: sample.ordinal },
        );
      }

      if (
        Math.min(analysis.quality.bboxWidthPx, analysis.quality.bboxHeightPx) <
        FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS.minFaceBoxShortSidePx
      ) {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.FACE_TOO_SMALL,
          `Khuôn mặt ở mẫu #${sample.ordinal} quá nhỏ để trích xuất đặc trưng ổn định.`,
          { sampleOrdinal: sample.ordinal },
        );
      }
      if (
        analysis.quality.alignedLaplacianVar <
        FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS.minAlignedLaplacianVar
      ) {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.FACE_TOO_BLURRY,
          `Mẫu ảnh #${sample.ordinal} chưa đủ độ nét. Vui lòng giữ yên khi chụp.`,
          { sampleOrdinal: sample.ordinal },
        );
      }

      const validatedVec = assertValidFaceEmbedding512(
        analysis.embedding,
        `samples[${i}].embedding`,
      );
      const effectivePose = sample.pose ?? analysis.quality.estimatedPose;

      analyzedSamples.push({
        ordinal: sample.ordinal,
        pose: effectivePose,
        jpegBytes,
        imageWidth: analysis.imageMeta.width,
        imageHeight: analysis.imageMeta.height,
        detectionScore: analysis.quality.detScore,
        blurScore: analysis.quality.alignedLaplacianVar,
        faceBoxWidth: analysis.quality.bboxWidthPx,
        faceBoxHeight: analysis.quality.bboxHeightPx,
        embedding: validatedVec,
      });
    }

    // Multi-sample same-person consistency guard
    for (let i = 0; i < analyzedSamples.length; i++) {
      for (let j = i + 1; j < analyzedSamples.length; j++) {
        const pairCos = cosineSimilarity512(
          analyzedSamples[i]!.embedding,
          analyzedSamples[j]!.embedding,
        );
        if (
          pairCos <
          FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS.minIntraBatchPairwiseCosine
        ) {
          throwFaceEnrollmentError(
            HttpStatus.BAD_REQUEST,
            FaceEnrollmentErrorCode.SAMPLE_IDENTITY_INCONSISTENT,
            'Các ảnh mẫu trong cùng lượt chụp không khớp cùng một khuôn mặt. Vui lòng chụp lại đúng một hội viên.',
          );
        }
      }
    }

    const identityEmbedding = computeUnitCentroidEmbedding512(
      analyzedSamples.map((s) => s.embedding),
    );
    for (const sample of analyzedSamples) {
      const centroidCos = cosineSimilarity512(
        sample.embedding,
        identityEmbedding,
      );
      if (
        centroidCos <
        FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS.minSampleToCentroidCosine
      ) {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.SAMPLE_IDENTITY_INCONSISTENT,
          `Mẫu ảnh #${sample.ordinal} không đồng nhất với các mẫu còn lại. Vui lòng chụp lại.`,
          { sampleOrdinal: sample.ordinal },
        );
      }
    }

    return { analyzedSamples, identityEmbedding };
  }

  /**
   * Acquires Level 2 GLOBAL enrollment advisory lock (`face-enrollment-v2:global`),
   * verifies no unmigrated legacy photos or incompatible v2 models exist on other members
   * (failing closed with `FACE_INDEX_NOT_READY`), and compares against ALL retained consented
   * compatible v2 identities across ALL members (including inactive/expired-package members),
   * excluding ONLY `excludeMemberId` when replacing. Aggregates strictly by distinct memberId.
   */
  async lockGlobalAndAssertUniqueInTx(
    tx: Prisma.TransactionClient,
    params: {
      identityEmbedding: readonly number[];
      sampleEmbeddings: readonly (readonly number[])[];
      excludeMemberId?: string | null;
    },
  ): Promise<void> {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${FACE_ENROLLMENT_LOCK_ORDER.globalEnrollmentLockKey}, 0))::text`;

    const excludedId = params.excludeMemberId ?? null;

    // 1. Fail closed if any OTHER member has an unmigrated legacy photo or 128-D descriptor
    //    without a v2 ACTIVE or REVOKED enrollment record.
    const unmigratedLegacy = await tx.$queryRaw<Array<{ count: bigint }>>`
      SELECT COUNT(*) AS count
      FROM "member_profiles" m
      LEFT JOIN "member_face_descriptors" d ON d."member_id" = m."id"
      WHERE (${excludedId}::uuid IS NULL OR m."id" <> ${excludedId}::uuid)
        AND (m."id_photo_url" IS NOT NULL OR d."member_id" IS NOT NULL)
        AND NOT EXISTS (
          SELECT 1
          FROM "face_enrollments" fe
          WHERE fe."member_id" = m."id"
            AND fe."status" IN ('ACTIVE'::"FaceEnrollmentStatus", 'REVOKED'::"FaceEnrollmentStatus")
        )
    `;
    if (Number(unmigratedLegacy[0]?.count ?? 0) > 0) {
      throwFaceEnrollmentError(
        HttpStatus.SERVICE_UNAVAILABLE,
        FaceEnrollmentErrorCode.FACE_INDEX_NOT_READY,
        'Kho ảnh nhận diện có dữ liệu thế hệ cũ chưa được chuyển đổi sang chỉ mục mới. Vui lòng liên hệ quản trị viên kiểm tra trước khi đăng ký khuôn mặt.',
      );
    }

    // 2. Fail closed if any OTHER member has a retained unrevoked v2 enrollment with incompatible model/preprocessor.
    const incompatibleV2 = await tx.$queryRaw<Array<{ count: bigint }>>`
      SELECT COUNT(*) AS count
      FROM "face_enrollments" fe
      WHERE (${excludedId}::uuid IS NULL OR fe."member_id" <> ${excludedId}::uuid)
        AND fe."status" IN ('ACTIVE'::"FaceEnrollmentStatus", 'SUPERSEDED'::"FaceEnrollmentStatus")
        AND fe."revoked_at" IS NULL
        AND EXISTS (
          SELECT 1
          FROM "face_enrollments" active_fe
          WHERE active_fe."member_id" = fe."member_id"
            AND active_fe."status" = 'ACTIVE'::"FaceEnrollmentStatus"
        )
        AND (
          fe."model_version" IS DISTINCT FROM ${FACE_ENROLLMENT_MODEL_SPEC.modelVersion}
          OR fe."preprocess_version" IS DISTINCT FROM ${FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion}
        )
    `;
    if (Number(incompatibleV2[0]?.count ?? 0) > 0) {
      throwFaceEnrollmentError(
        HttpStatus.SERVICE_UNAVAILABLE,
        FaceEnrollmentErrorCode.FACE_INDEX_NOT_READY,
        'Phát hiện phiên bản mô hình nhận diện không tương thích trong chỉ mục hiện hành. Hệ thống tạm khóa đăng ký mới để bảo vệ an toàn dữ liệu.',
      );
    }

    // 3. Compare against ALL retained consented compatible v2 identities across ALL members
    //    (including inactive accounts and expired/missing subscriptions), excluding ONLY excludeMemberId.
    //    A member has active biometric consent iff they currently hold an ACTIVE (unrevoked) v2 enrollment;
    //    both their ACTIVE and retained SUPERSEDED compatible enrollments participate, aggregated by distinct memberId.
    const bestByMemberId = new Map<
      string,
      {
        memberId: string;
        fullName: string;
        isActive: boolean;
        maxSimilarity: number;
      }
    >();

    let cursorId: string | undefined;
    do {
      const rows = await tx.faceEnrollment.findMany({
        where: {
          ...(excludedId ? { memberId: { not: excludedId } } : {}),
          status: {
            in: [FaceEnrollmentStatus.ACTIVE, FaceEnrollmentStatus.SUPERSEDED],
          },
          revokedAt: null,
          modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
          preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
          member: {
            faceEnrollments: {
              some: { status: FaceEnrollmentStatus.ACTIVE },
            },
          },
        },
        orderBy: { id: 'asc' },
        take: 200,
        ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
        include: {
          member: {
            select: {
              id: true,
              fullName: true,
              user: { select: { isActive: true } },
            },
          },
          samples: {
            select: { embedding: true },
          },
        },
      });

      for (const row of rows) {
        let bestScore = cosineSimilarity512(
          params.identityEmbedding,
          row.identityEmbedding,
        );
        for (const qSample of params.sampleEmbeddings) {
          const vsCentroid = cosineSimilarity512(
            qSample,
            row.identityEmbedding,
          );
          if (vsCentroid > bestScore) bestScore = vsCentroid;
          for (const cSample of row.samples) {
            const vsSample = cosineSimilarity512(qSample, cSample.embedding);
            if (vsSample > bestScore) bestScore = vsSample;
          }
        }

        const prev = bestByMemberId.get(row.memberId);
        if (!prev || bestScore > prev.maxSimilarity) {
          bestByMemberId.set(row.memberId, {
            memberId: row.memberId,
            fullName: row.member.fullName,
            isActive: row.member.user.isActive,
            maxSimilarity: bestScore,
          });
        }
      }

      cursorId = rows.length === 200 ? rows[rows.length - 1]!.id : undefined;
    } while (cursorId);

    const dupThreshold =
      FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS.enrollmentDuplicateCosineThreshold;
    const ambThreshold =
      FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS.enrollmentAmbiguousCosineThreshold;

    const flaggedCandidates: FaceDuplicateCandidateSummary[] = [
      ...bestByMemberId.values(),
    ]
      .filter((item) => item.maxSimilarity >= ambThreshold)
      .sort((a, b) => b.maxSimilarity - a.maxSimilarity)
      .slice(0, 5)
      .map((item) => ({
        memberId: item.memberId,
        memberCode: formatMemberCodeFromId(item.memberId),
        fullName: item.fullName,
        isActive: item.isActive,
        similarityScore: Number(item.maxSimilarity.toFixed(4)),
        band: item.maxSimilarity >= dupThreshold ? 'DUPLICATE' : 'AMBIGUOUS',
      }));

    if (flaggedCandidates.length === 0) {
      return;
    }

    const hasHardDuplicate = flaggedCandidates.some(
      (c) => c.band === 'DUPLICATE',
    );
    const conflictCodes = flaggedCandidates.map((c) => c.memberCode).join(', ');

    if (hasHardDuplicate) {
      throwFaceEnrollmentError(
        HttpStatus.CONFLICT,
        FaceEnrollmentErrorCode.DUPLICATE_MEMBER_FACE,
        `Khuôn mặt trùng với hồ sơ hội viên đã đăng ký (${conflictCodes}). Vui lòng kiểm tra lại hồ sơ hiện có.`,
        { conflicts: flaggedCandidates },
      );
    }

    throwFaceEnrollmentError(
      HttpStatus.CONFLICT,
      FaceEnrollmentErrorCode.AMBIGUOUS_DUPLICATE_FACE,
      `Khuôn mặt có độ tương đồng nghi ngờ trùng với hội viên ${conflictCodes}. Hệ thống từ chối tự động để lễ tân đối chiếu giấy tờ.`,
      { conflicts: flaggedCandidates },
    );
  }

  private async recordDuplicateRejectionAuditSafe(params: {
    actorId: string | null;
    memberId: string | null;
    error: unknown;
  }): Promise<void> {
    if (!(params.error instanceof HttpException)) return;
    const body = params.error.getResponse();
    if (
      !body ||
      typeof body !== 'object' ||
      !('code' in body) ||
      (body.code !== FaceEnrollmentErrorCode.DUPLICATE_MEMBER_FACE &&
        body.code !== FaceEnrollmentErrorCode.AMBIGUOUS_DUPLICATE_FACE)
    ) {
      return;
    }
    const conflicts =
      'conflicts' in body && Array.isArray(body.conflicts)
        ? (body.conflicts as FaceDuplicateCandidateSummary[])
        : [];

    try {
      await this.db.client.auditLog.create({
        data: {
          actorId: params.actorId,
          action: 'FACE_ENROLLMENT_V2_REJECTED',
          entityType: 'FACE_ENROLLMENT_V2',
          entityId: params.memberId,
          metadata: {
            reason: body.code,
            modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
            conflictingMemberIds: conflicts.map((c) => c.memberId),
          },
        },
      });
    } catch {
      this.logger.warn('Failed to persist duplicate face rejection audit log');
    }
  }

  /**
   * Processes a verified ENROLL_CAPTURE phone upload for either EXISTING_MEMBER replacement
   * or ONBOARDING_DRAFT staging.
   */
  async processPhoneEnrollmentUpload(params: {
    requestId: string;
    payloadDigest: string;
    grantRevision: number;
    actorId: string;
    deskSessionId: string;
    phoneSessionId: string;
    stationId: string;
    captureSessionId: string;
    targetType: EnrollmentCaptureTargetType;
    targetMemberId: string | null;
    targetDraftReference: string | null;
    targetSampleCount: number;
    captureConsentConfirmed: boolean;
    captureConsentConfirmedAtMs: number | null;
    captureConsentVersion: string;
    samples: readonly ParsedMultipartEnrollmentSample[];
    stationCallbacks: EnrollmentStationCallbacks;
    hooks?: FaceEnrollmentV2LifecycleHooks;
    now?: Date;
  }): Promise<{
    phoneResponse: PhoneEnrollmentUploadResponse;
    outcomeSummary: EnrollmentCaptureOutcomeSummary;
  }> {
    const startNow = params.now ?? new Date();
    const operationName =
      params.targetType === EnrollmentCaptureTargetType.EXISTING_MEMBER
        ? 'PHONE_ENROLL_EXISTING_MEMBER'
        : 'PHONE_STAGE_ONBOARDING_DRAFT';

    // Fast durable replay check BEFORE running expensive ONNX inference or storage uploads!
    const existingCommitted = await this.db.client.$transaction(async (tx) =>
      this.checkDurableOperationInTx<{
        phoneResponse: PhoneEnrollmentUploadResponse;
        outcomeSummary: EnrollmentCaptureOutcomeSummary;
      }>(tx, {
        operation: operationName,
        requestId: params.requestId,
        actorId: params.actorId,
        payloadDigest: params.payloadDigest,
      }),
    );
    if (existingCommitted) {
      return existingCommitted;
    }

    // Validate explicit consent & server-owned destination BEFORE running AI or staging objects!
    if (params.targetType === EnrollmentCaptureTargetType.EXISTING_MEMBER) {
      if (!params.targetMemberId || !UUID_REGEX.test(params.targetMemberId)) {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.ENROLLMENT_TARGET_TAMPERED,
          'Phiên chụp không gắn với mã hội viên hợp lệ.',
        );
      }
      if (
        !params.captureConsentConfirmed ||
        !params.captureConsentConfirmedAtMs
      ) {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.CONSENT_REQUIRED,
          'Lễ tân cần xác nhận sự đồng ý lưu dữ liệu khuôn mặt của hội viên trước khi chụp.',
        );
      }
      const existingMember = await this.db.client.memberProfile.findUnique({
        where: { id: params.targetMemberId },
        select: { id: true },
      });
      if (!existingMember) {
        throw new NotFoundException(
          'Không tìm thấy hồ sơ hội viên cần chụp ảnh.',
        );
      }
    } else {
      if (
        !params.targetDraftReference ||
        !DRAFT_REF_REGEX.test(params.targetDraftReference)
      ) {
        throwFaceEnrollmentError(
          HttpStatus.NOT_FOUND,
          FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_NOT_FOUND,
          'Phiên chụp nháp chưa được khởi tạo hợp lệ từ quầy lễ tân.',
        );
      }
      const preDraft = await this.db.client.faceEnrollmentDraft.findUnique({
        where: { draftReference: params.targetDraftReference },
      });
      if (!preDraft) {
        throwFaceEnrollmentError(
          HttpStatus.NOT_FOUND,
          FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_NOT_FOUND,
          'Không tìm thấy bản nháp đăng ký khuôn mặt trên máy chủ.',
        );
      }
      if (
        preDraft.actorId !== params.actorId ||
        preDraft.deskSessionId !== params.deskSessionId
      ) {
        throwFaceEnrollmentError(
          HttpStatus.FORBIDDEN,
          FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_SESSION_MISMATCH,
          'Bản nháp đăng ký không thuộc về phiên quầy lễ tân hiện tại.',
        );
      }
      if (!preDraft.consentConfirmed) {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.CONSENT_REQUIRED,
          'Bản nháp chưa có xác nhận đồng ý sinh trắc học của hội viên.',
        );
      }
      if (
        (preDraft.status !== FaceEnrollmentDraftStatus.OPEN &&
          preDraft.status !== FaceEnrollmentDraftStatus.CAPTURED) ||
        preDraft.expiresAt.getTime() <= startNow.getTime()
      ) {
        throwFaceEnrollmentError(
          HttpStatus.CONFLICT,
          FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_INVALID_STATE,
          'Bản nháp chụp ảnh đã hết hạn hoặc đã được sử dụng.',
        );
      }
    }

    if (
      !this.privateStorage.isAvailable() ||
      !this.privateStorage.configuredBucket
    ) {
      throwFaceEnrollmentError(
        HttpStatus.SERVICE_UNAVAILABLE,
        FaceEnrollmentErrorCode.FACE_AI_UNAVAILABLE,
        'Kho lưu trữ ảnh riêng tư chưa sẵn sàng.',
      );
    }

    // Step 1: Run Sharp + Python ONNX inference strictly OUTSIDE any DB transaction.
    const { analyzedSamples, identityEmbedding } =
      await this.validateAndExtractEnrollmentBatch(params.samples);

    if (params.hooks?.onAfterInference) {
      await params.hooks.onAfterInference();
    }

    // Reverify grant, captureSession, and both DB sessions after async AI inference!
    await params.stationCallbacks.reverifyAfterAsyncWork();

    // Step 2: Stage compressed JPEG objects in private storage OUTSIDE DB transaction.
    const attemptUuid = randomBytes(16)
      .toString('hex')
      .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-4$3-a$4-$5')
      .slice(0, 36);
    const validAttemptUuid = UUID_REGEX.test(attemptUuid)
      ? attemptUuid
      : '00000000-0000-4000-8000-' + randomBytes(6).toString('hex');

    const ownerScope =
      params.targetType === EnrollmentCaptureTargetType.EXISTING_MEMBER
        ? { memberId: params.targetMemberId, ownerDraftRef: null }
        : { memberId: null, ownerDraftRef: params.targetDraftReference };

    const stagedHandles = await this.staging.stageSampleBatch({
      memberId: ownerScope.memberId,
      ownerDraftRef: ownerScope.ownerDraftRef,
      enrollmentAttemptId: validAttemptUuid,
      actorId: params.actorId,
      now: params.now ?? new Date(),
      samples: analyzedSamples.map((s) => ({
        ordinal: s.ordinal,
        jpegBytes: s.jpegBytes,
      })),
    });

    const stagedIds = stagedHandles.map((h) => h.stagedObjectId);

    try {
      if (params.hooks?.onAfterUpload) {
        await params.hooks.onAfterUpload();
      }

      // Reverify grant, captureSession, and both DB sessions after storage upload!
      await params.stationCallbacks.reverifyAfterAsyncWork();

      if (params.targetType === EnrollmentCaptureTargetType.EXISTING_MEMBER) {
        const targetMemberId = params.targetMemberId!;
        const consentAt = new Date(params.captureConsentConfirmedAtMs!);

        const committed = await this.db.client.$transaction(async (tx) => {
          // Level 1: Durable idempotency lock
          const replayed = await this.checkDurableOperationInTx<{
            phoneResponse: PhoneEnrollmentUploadResponse;
            outcomeSummary: EnrollmentCaptureOutcomeSummary;
          }>(tx, {
            operation: operationName,
            requestId: params.requestId,
            actorId: params.actorId,
            payloadDigest: params.payloadDigest,
          });
          if (replayed) {
            return { replayed, activated: null };
          }

          const txNow = params.now ?? new Date();

          // Level 2: Global enrollment duplicate & index readiness lock
          await this.lockGlobalAndAssertUniqueInTx(tx, {
            identityEmbedding,
            sampleEmbeddings: analyzedSamples.map((s) => s.embedding),
            excludeMemberId: targetMemberId,
          });

          // Re-verify both DB auth sessions inside transaction & synchronous grant/capture state
          await this.assertDualSessionsActiveInTx(
            tx,
            params.actorId,
            params.deskSessionId,
            params.phoneSessionId,
            txNow,
          );
          params.stationCallbacks.assertPreCommitSync();

          const sampleSpecs: ActivateStagedSampleSpec[] = analyzedSamples.map(
            (s, idx) => ({
              stagedObjectId: stagedHandles[idx]!.stagedObjectId,
              ordinal: s.ordinal,
              pose: s.pose,
              imageWidth: s.imageWidth,
              imageHeight: s.imageHeight,
              detectionScore: s.detectionScore,
              blurScore: s.blurScore,
              faceBoxWidth: s.faceBoxWidth,
              faceBoxHeight: s.faceBoxHeight,
              embedding: s.embedding,
            }),
          );

          // Levels 4 & 5: Per-member lock + sorted staged-object FOR UPDATE locks + activation
          const activated =
            await this.staging.activateStagedEnrollmentInTransaction(tx, {
              memberId: targetMemberId,
              modelPackName: FACE_ENROLLMENT_MODEL_SPEC.modelPackName,
              modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
              detectorModelVersion:
                FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion,
              preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
              identityEmbedding,
              consentAcceptedAt: consentAt,
              consentVersion: params.captureConsentVersion,
              consentActorId: params.actorId,
              enrolledById: params.actorId,
              samples: sampleSpecs,
              now: txNow,
              beforeCommitHook: async (innerTx) => {
                if (params.hooks?.onBeforeTransactionCommit) {
                  await params.hooks.onBeforeTransactionCommit(innerTx);
                }
                await this.assertDualSessionsActiveInTx(
                  innerTx,
                  params.actorId,
                  params.deskSessionId,
                  params.phoneSessionId,
                  params.now ?? new Date(),
                );
                params.stationCallbacks.assertPreCommitSync();
              },
            });

          const completedAt =
            activated.enrollment.activatedAt ?? txNow.toISOString();
          const acceptedPoses = analyzedSamples.map((s) => s.pose);

          const phoneResponse: PhoneEnrollmentUploadResponse = {
            requestId: params.requestId,
            stationId: params.stationId,
            captureSessionId: params.captureSessionId,
            grantRevision: params.grantRevision,
            targetType: EnrollmentCaptureTargetType.EXISTING_MEMBER,
            outcome: 'ENROLLED_ACTIVE',
            enrollmentRevision: activated.enrollment.revision,
            acceptedSampleCount: analyzedSamples.length,
            acceptedPoses,
            modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
            completedAt,
          };

          const outcomeSummary: EnrollmentCaptureOutcomeSummary = {
            completedAt,
            requestId: params.requestId,
            targetType: EnrollmentCaptureTargetType.EXISTING_MEMBER,
            memberId: targetMemberId,
            draftReference: null,
            enrollmentId: activated.enrollment.id,
            enrollmentRevision: activated.enrollment.revision,
            sampleCount: analyzedSamples.length,
            acceptedPoses,
            modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
          };

          await this.saveDurableOperationInTx(tx, {
            operation: operationName,
            requestId: params.requestId,
            actorId: params.actorId,
            payloadDigest: params.payloadDigest,
            memberId: targetMemberId,
            enrollmentId: activated.enrollment.id,
            responseStatus: HttpStatus.OK,
            responseBody: { phoneResponse, outcomeSummary },
            now: txNow,
          });

          return { replayed: null, activated, phoneResponse, outcomeSummary };
        }, FACE_ENROLLMENT_TRANSACTION_OPTIONS);

        if (committed.replayed) {
          await this.staging.compensateStagedObjectsAfterRollback(
            stagedIds,
            'DUPLICATE_REPLAY_STAGED_UNUSED',
            params.now ?? new Date(),
            ownerScope,
          );
          return committed.replayed;
        }

        // Publish versioned index & invalidate preview cache strictly AFTER commit!
        this.identityIndex.publishActivatedEnrollmentAfterCommit({
          memberId: targetMemberId,
          enrollmentId: committed.activated.enrollment.id,
          revision: committed.activated.enrollment.revision,
          modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
          preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
          identityEmbedding,
          sampleEmbeddings: analyzedSamples.map((s) => s.embedding),
          activatedAt:
            committed.activated.enrollment.activatedAt ??
            new Date().toISOString(),
        });

        return {
          phoneResponse: committed.phoneResponse,
          outcomeSummary: committed.outcomeSummary,
        };
      }

      // ONBOARDING_DRAFT flow
      const targetDraftRef = params.targetDraftReference!;
      let supersededDraftStagedIds: string[] = [];

      const draftCommitted = await this.db.client.$transaction(async (tx) => {
        // Level 1: Durable idempotency lock
        const replayed = await this.checkDurableOperationInTx<{
          phoneResponse: PhoneEnrollmentUploadResponse;
          outcomeSummary: EnrollmentCaptureOutcomeSummary;
        }>(tx, {
          operation: operationName,
          requestId: params.requestId,
          actorId: params.actorId,
          payloadDigest: params.payloadDigest,
        });
        if (replayed) {
          return { replayed };
        }

        const txNow = params.now ?? new Date();

        // Level 2: Global duplicate & index readiness pre-check
        await this.lockGlobalAndAssertUniqueInTx(tx, {
          identityEmbedding,
          sampleEmbeddings: analyzedSamples.map((s) => s.embedding),
          excludeMemberId: null,
        });

        // Level 3: Lock server-owned onboarding draft row FOR UPDATE
        const draftRows = await tx.$queryRaw<LockedDraftRow[]>`
          SELECT *
          FROM "face_enrollment_drafts"
          WHERE "draft_reference" = ${targetDraftRef}
          FOR UPDATE
        `;
        const draft = draftRows[0];
        if (!draft) {
          throwFaceEnrollmentError(
            HttpStatus.NOT_FOUND,
            FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_NOT_FOUND,
            'Bản nháp đăng ký không tồn tại.',
          );
        }
        if (
          draft.actor_id !== params.actorId ||
          draft.desk_session_id !== params.deskSessionId
        ) {
          throwFaceEnrollmentError(
            HttpStatus.FORBIDDEN,
            FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_SESSION_MISMATCH,
            'Bản nháp đăng ký thuộc về phiên làm việc khác.',
          );
        }
        if (!draft.consent_confirmed) {
          throwFaceEnrollmentError(
            HttpStatus.BAD_REQUEST,
            FaceEnrollmentErrorCode.CONSENT_REQUIRED,
            'Thiếu xác nhận đồng ý lưu dữ liệu nhận diện khuôn mặt.',
          );
        }
        if (
          (draft.status !== FaceEnrollmentDraftStatus.OPEN &&
            draft.status !== FaceEnrollmentDraftStatus.CAPTURED) ||
          draft.expires_at.getTime() <= txNow.getTime()
        ) {
          throwFaceEnrollmentError(
            HttpStatus.CONFLICT,
            FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_INVALID_STATE,
            'Bản nháp đăng ký đã hết hạn hoặc đã đóng.',
          );
        }

        // Level 5: Verify staged objects are still STAGED and unclaimed
        const sortedStagedIds = [...stagedIds].sort();
        const uuidFrags = sortedStagedIds.map((id) => Prisma.sql`${id}::uuid`);
        const lockedStaged = await tx.$queryRaw<
          Array<{
            id: string;
            status: string;
            claim_generation: number;
            owner_draft_ref: string | null;
            grace_expires_at: Date;
          }>
        >(
          Prisma.sql`
            SELECT "id", "status", "claim_generation", "owner_draft_ref", "grace_expires_at"
            FROM "face_storage_staged_objects"
            WHERE "id" IN (${Prisma.join(uuidFrags)})
            ORDER BY "id" ASC
            FOR UPDATE
          `,
        );
        if (lockedStaged.length !== stagedIds.length) {
          throwFaceEnrollmentError(
            HttpStatus.CONFLICT,
            FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_INVALID_STATE,
            'Không tìm thấy mẫu ảnh tạm lưu của bản nháp.',
          );
        }
        for (const row of lockedStaged) {
          if (
            row.owner_draft_ref !== targetDraftRef ||
            row.status !== FaceStorageObjectStatus.STAGED ||
            row.claim_generation !== 0 ||
            row.grace_expires_at.getTime() <= txNow.getTime()
          ) {
            throwFaceEnrollmentError(
              HttpStatus.CONFLICT,
              FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_INVALID_STATE,
              'Mẫu ảnh tạm lưu đã hết hạn trước khi hoàn tất bản nháp.',
            );
          }
        }

        if (params.hooks?.onBeforeTransactionCommit) {
          await params.hooks.onBeforeTransactionCommit(tx);
        }

        await this.assertDualSessionsActiveInTx(
          tx,
          params.actorId,
          params.deskSessionId,
          params.phoneSessionId,
          params.now ?? new Date(),
        );
        params.stationCallbacks.assertPreCommitSync();

        supersededDraftStagedIds = this.extractDraftStagedIds(
          draft.prepared_samples,
        ).filter((oldId) => !stagedIds.includes(oldId));

        const preparedSamples: StoredPreparedDraftSample[] =
          analyzedSamples.map((s, idx) => ({
            stagedObjectId: stagedHandles[idx]!.stagedObjectId,
            ordinal: s.ordinal,
            pose: s.pose,
            imageWidth: s.imageWidth,
            imageHeight: s.imageHeight,
            detectionScore: s.detectionScore,
            blurScore: s.blurScore,
            faceBoxWidth: s.faceBoxWidth,
            faceBoxHeight: s.faceBoxHeight,
            embedding: s.embedding,
          }));

        await tx.faceEnrollmentDraft.update({
          where: { id: draft.id },
          data: {
            stationId: params.stationId,
            captureSessionId: params.captureSessionId,
            status: FaceEnrollmentDraftStatus.CAPTURED,
            modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
            preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
            sampleCount: analyzedSamples.length,
            identityEmbedding,
            preparedSamples:
              preparedSamples as unknown as Prisma.InputJsonValue,
          },
        });

        const completedAt = txNow.toISOString();
        const acceptedPoses = analyzedSamples.map((s) => s.pose);

        const phoneResponse: PhoneEnrollmentUploadResponse = {
          requestId: params.requestId,
          stationId: params.stationId,
          captureSessionId: params.captureSessionId,
          grantRevision: params.grantRevision,
          targetType: EnrollmentCaptureTargetType.ONBOARDING_DRAFT,
          outcome: 'STAGED_FOR_DRAFT',
          enrollmentRevision: null,
          acceptedSampleCount: analyzedSamples.length,
          acceptedPoses,
          modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
          completedAt,
        };

        const outcomeSummary: EnrollmentCaptureOutcomeSummary = {
          completedAt,
          requestId: params.requestId,
          targetType: EnrollmentCaptureTargetType.ONBOARDING_DRAFT,
          memberId: null,
          draftReference: targetDraftRef,
          enrollmentId: null,
          enrollmentRevision: null,
          sampleCount: analyzedSamples.length,
          acceptedPoses,
          modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
        };

        await this.saveDurableOperationInTx(tx, {
          operation: operationName,
          requestId: params.requestId,
          actorId: params.actorId,
          payloadDigest: params.payloadDigest,
          draftId: draft.id,
          responseStatus: HttpStatus.OK,
          responseBody: { phoneResponse, outcomeSummary },
          now: txNow,
        });

        return { replayed: null, phoneResponse, outcomeSummary };
      }, FACE_ENROLLMENT_TRANSACTION_OPTIONS);

      if (draftCommitted.replayed) {
        await this.staging.compensateStagedObjectsAfterRollback(
          stagedIds,
          'DUPLICATE_REPLAY_STAGED_UNUSED',
          params.now ?? new Date(),
          ownerScope,
        );
        return draftCommitted.replayed;
      }

      if (supersededDraftStagedIds.length > 0) {
        await this.staging.compensateStagedObjectsAfterRollback(
          supersededDraftStagedIds,
          'DRAFT_RETAKE_SUPERSEDED',
          params.now ?? new Date(),
          ownerScope,
        );
      }

      return {
        phoneResponse: draftCommitted.phoneResponse,
        outcomeSummary: draftCommitted.outcomeSummary,
      };
    } catch (error) {
      await this.staging.compensateStagedObjectsAfterRollback(
        stagedIds,
        'PHONE_ENROLL_ABORTED_OR_ROLLED_BACK',
        params.now ?? new Date(),
        ownerScope,
      );
      await this.recordDuplicateRejectionAuditSafe({
        actorId: params.actorId,
        memberId: params.targetMemberId,
        error,
      });
      throw error;
    }
  }

  /**
   * Validates, locks, and checks uniqueness of a CAPTURED server-owned onboarding draft
   * inside the caller's atomic new-member creation `$transaction` BEFORE creating `User`/`MemberProfile`,
   * then binds & activates the enrollment once the caller inserts `MemberProfile`.
   */
  async prepareOnboardingDraftActivationInTx(
    tx: Prisma.TransactionClient,
    params: {
      draftReference: string;
      callerUser: AuthUser;
      now: Date;
    },
  ): Promise<{
    draftId: string;
    draftReference: string;
    stagedIds: string[];
    activateForCreatedMember: (
      memberId: string,
      beforeCommitHook?: (innerTx: Prisma.TransactionClient) => Promise<void>,
    ) => Promise<{
      enrollment: FaceEnrollmentSummary;
      publishAfterCommit: () => void;
    }>;
  }> {
    if (!DRAFT_REF_REGEX.test(params.draftReference)) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.ENROLLMENT_TARGET_TAMPERED,
        'Mã bản nháp đăng ký khuôn mặt không hợp lệ.',
      );
    }

    const caller = await this.verifyActiveStaffCallerSession(
      tx,
      params.callerUser,
      params.now,
    );

    // Acquire Level 2 GLOBAL lock first (consistent canonical lock hierarchy!)
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${FACE_ENROLLMENT_LOCK_ORDER.globalEnrollmentLockKey}, 0))::text`;

    // Level 3: Lock draft row FOR UPDATE
    const rows = await tx.$queryRaw<LockedDraftRow[]>`
      SELECT *
      FROM "face_enrollment_drafts"
      WHERE "draft_reference" = ${params.draftReference}
      FOR UPDATE
    `;
    const draft = rows[0];
    if (!draft) {
      throwFaceEnrollmentError(
        HttpStatus.NOT_FOUND,
        FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_NOT_FOUND,
        'Không tìm thấy bản nháp chụp ảnh khuôn mặt.',
      );
    }
    if (
      draft.actor_id !== caller.userId ||
      draft.desk_session_id !== caller.sessionId
    ) {
      throwFaceEnrollmentError(
        HttpStatus.FORBIDDEN,
        FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_SESSION_MISMATCH,
        'Bản nháp chụp ảnh thuộc về phiên quầy lễ tân khác.',
      );
    }
    if (!draft.consent_confirmed) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.CONSENT_REQUIRED,
        'Bản nháp chưa có xác nhận đồng ý lưu dữ liệu khuôn mặt.',
      );
    }
    if (
      draft.status !== FaceEnrollmentDraftStatus.CAPTURED ||
      draft.expires_at.getTime() <= params.now.getTime()
    ) {
      throwFaceEnrollmentError(
        HttpStatus.CONFLICT,
        FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_INVALID_STATE,
        'Bản nháp chụp ảnh chưa hoàn tất chụp 3 mẫu hoặc đã hết hạn.',
      );
    }
    if (
      draft.model_version !== FACE_ENROLLMENT_MODEL_SPEC.modelVersion ||
      draft.preprocess_version !== FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion
    ) {
      throwFaceEnrollmentError(
        HttpStatus.SERVICE_UNAVAILABLE,
        FaceEnrollmentErrorCode.FACE_INDEX_NOT_READY,
        'Phiên bản mô hình của bản nháp không khớp cấu hình hiện hành.',
      );
    }

    const preparedSamples = this.parsePreparedDraftSamples(
      draft.prepared_samples,
    );
    const identityEmbedding = assertValidFaceEmbedding512(
      draft.identity_embedding,
      'draft.identityEmbedding',
    );
    const sampleEmbeddings = preparedSamples.map((s, idx) =>
      assertValidFaceEmbedding512(s.embedding, `draft.samples[${idx}]`),
    );

    // Re-check latest live global index & duplicate guard under global lock right before creating member!
    await this.lockGlobalAndAssertUniqueInTx(tx, {
      identityEmbedding,
      sampleEmbeddings,
      excludeMemberId: null,
    });

    const stagedIds = preparedSamples.map((s) => s.stagedObjectId);

    return {
      draftId: draft.id,
      draftReference: draft.draft_reference,
      stagedIds,
      activateForCreatedMember: async (
        memberId: string,
        beforeCommitHook?: (innerTx: Prisma.TransactionClient) => Promise<void>,
      ) => {
        const activated =
          await this.staging.activateStagedEnrollmentInTransaction(tx, {
            memberId,
            ownerDraftRef: draft.draft_reference,
            modelPackName: FACE_ENROLLMENT_MODEL_SPEC.modelPackName,
            modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
            detectorModelVersion:
              FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion,
            preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
            identityEmbedding,
            consentAcceptedAt: draft.consent_accepted_at,
            consentVersion: draft.consent_version,
            consentActorId: draft.actor_id,
            enrolledById: caller.userId,
            samples: preparedSamples,
            now: params.now,
            beforeCommitHook,
          });

        await tx.faceEnrollmentDraft.update({
          where: { id: draft.id },
          data: {
            status: FaceEnrollmentDraftStatus.CONSUMED,
            consumedMemberId: memberId,
            consumedEnrollmentId: activated.enrollment.id,
          },
        });

        return {
          enrollment: activated.enrollment,
          publishAfterCommit: () => {
            this.identityIndex.publishActivatedEnrollmentAfterCommit({
              memberId,
              enrollmentId: activated.enrollment.id,
              revision: activated.enrollment.revision,
              modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
              preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
              identityEmbedding,
              sampleEmbeddings,
              activatedAt:
                activated.enrollment.activatedAt ?? params.now.toISOString(),
            });
          },
        };
      },
    };
  }

  async markDraftFailedAndCompensateAfterRollback(params: {
    draftReference: string;
    error: unknown;
    now?: Date;
  }): Promise<void> {
    const now = params.now ?? new Date();
    const isTerminalFaceError =
      params.error instanceof HttpException &&
      typeof params.error.getResponse() === 'object' &&
      params.error.getResponse() !== null &&
      'code' in (params.error.getResponse() as Record<string, unknown>) &&
      [
        FaceEnrollmentErrorCode.DUPLICATE_MEMBER_FACE,
        FaceEnrollmentErrorCode.AMBIGUOUS_DUPLICATE_FACE,
        'FACE_STORAGE_OBJECT_CLAIMED_OR_EXPIRED',
        'FACE_STORAGE_OBJECT_CONFLICT',
        'FACE_STORAGE_OBJECT_NOT_FOUND',
      ].includes(
        String((params.error.getResponse() as { code?: unknown }).code),
      );

    await this.recordDuplicateRejectionAuditSafe({
      actorId: null,
      memberId: null,
      error: params.error,
    });

    if (!isTerminalFaceError) {
      // Recoverable form error (e.g. duplicate email typo): preserve valid CAPTURED draft so staff can fix form!
      return;
    }

    try {
      const draft = await this.db.client.faceEnrollmentDraft.findUnique({
        where: { draftReference: params.draftReference },
      });
      if (
        !draft ||
        (draft.status !== FaceEnrollmentDraftStatus.OPEN &&
          draft.status !== FaceEnrollmentDraftStatus.CAPTURED)
      ) {
        return;
      }
      const errResp =
        params.error instanceof HttpException
          ? params.error.getResponse()
          : null;
      const code = String(
        errResp && typeof errResp === 'object' && 'code' in errResp
          ? ((errResp as { code?: unknown }).code ?? 'ACTIVATION_FAILED')
          : 'ACTIVATION_FAILED',
      ).slice(0, 120);
      const stagedIds = this.extractDraftStagedIds(draft.preparedSamples);
      await this.db.client.faceEnrollmentDraft.update({
        where: { id: draft.id },
        data: {
          status: FaceEnrollmentDraftStatus.FAILED,
          failureCode: code,
        },
      });
      if (stagedIds.length > 0) {
        await this.staging.compensateStagedObjectsAfterRollback(
          stagedIds,
          code,
          now,
          { ownerDraftRef: draft.draftReference },
        );
      }
    } catch {
      // Best-effort post-rollback draft compensation
    }
  }

  private async readEnrollmentStatusSnapshot(memberId: string) {
    const [active, latestRevoked] = await Promise.all([
      this.db.client.faceEnrollment.findFirst({
        where: { memberId, status: FaceEnrollmentStatus.ACTIVE },
        include: {
          samples: {
            where: { ordinal: 1 },
            take: 1,
          },
        },
      }),
      this.db.client.faceEnrollment.findFirst({
        where: { memberId, status: FaceEnrollmentStatus.REVOKED },
        orderBy: { revokedAt: 'desc' },
        select: { revokedAt: true },
      }),
    ]);
    return { active, latestRevoked };
  }

  private isSameActiveEnrollmentIdentity(
    left: {
      id: string;
      revision: number;
      status: unknown;
      samples?: Array<{ storageBucket: string; objectKey: string }>;
    } | null,
    right: {
      id: string;
      revision: number;
      status: unknown;
      samples?: Array<{ storageBucket: string; objectKey: string }>;
    } | null,
  ): boolean {
    if (!left || !right) return false;
    if (
      left.id !== right.id ||
      left.revision !== right.revision ||
      left.status !== FaceEnrollmentStatus.ACTIVE ||
      right.status !== FaceEnrollmentStatus.ACTIVE
    ) {
      return false;
    }
    const leftSample = left.samples?.[0] ?? null;
    const rightSample = right.samples?.[0] ?? null;
    if (!leftSample && !rightSample) return true;
    if (!leftSample || !rightSample) return false;
    return (
      leftSample.storageBucket === rightSample.storageBucket &&
      leftSample.objectKey === rightSample.objectKey
    );
  }

  private isSnapshotTornOrFenced(
    memberId: string,
    snapshot: {
      active: {
        id: string;
        revision: number;
        status: unknown;
        activatedAt: Date | null;
        createdAt: Date;
      } | null;
      latestRevoked: { revokedAt: Date | null } | null;
    },
    epochBeforeRead: number,
  ): boolean {
    if (!snapshot.active) return false;
    if (
      this.identityIndex.isEnrollmentFencedOut(
        memberId,
        snapshot.active.revision,
        snapshot.active.id,
      )
    ) {
      return true;
    }
    if (this.identityIndex.getDiagnostics().indexEpoch !== epochBeforeRead) {
      return true;
    }
    const revokedAt = snapshot.latestRevoked?.revokedAt ?? null;
    const activeSince =
      snapshot.active.activatedAt ?? snapshot.active.createdAt;
    if (
      revokedAt &&
      activeSince &&
      revokedAt.getTime() > activeSince.getTime()
    ) {
      return true;
    }
    return false;
  }

  private buildEnrollmentStatusResponse(
    memberId: string,
    active:
      Parameters<FaceEnrollmentV2Service['mapEnrollmentSummaryRow']>[0] | null,
    latestRevoked: { revokedAt: Date | null } | null,
    previewSignedUrl: string | null,
    previewExpiresAt: string | null,
  ): MemberFaceEnrollmentStatusResponse {
    const diag = this.identityIndex.getDiagnostics();
    return {
      memberId,
      hasActiveV2Enrollment: active !== null,
      activeEnrollment: active ? this.mapEnrollmentSummaryRow(active) : null,
      latestRevokedAt: latestRevoked?.revokedAt
        ? latestRevoked.revokedAt.toISOString()
        : null,
      previewSignedUrl,
      previewExpiresAt,
      indexState: diag.state,
      indexEpoch: diag.indexEpoch,
    };
  }

  /**
   * Returns current v2 biometric enrollment status and an optional short-lived private
   * preview URL for authorized desk staff (`ADMIN`/`STAFF`).
   *
   * Lifecycle & TTL guarantees:
   * - Revalidates current enrollment identity (`id`, `revision`, `status === ACTIVE`, sample
   *   `storageBucket`/`objectKey`) and `FaceIdentityIndexService` revision floor/epoch after
   *   awaited DB reads, on preview cache hits, and after `createSignedReadUrl` completes,
   *   immediately before cache publication and response return (bounded to at most 2 attempts).
   * - Never relies on cache-setter return value alone as authorization to emit a preview URL;
   *   revoked or replaced enrollments never return stale `ACTIVE` metadata or newly completed
   *   preview URLs.
   * - Honest provider limit: an external signed URL that was already delivered to an authorized
   *   client prior to revocation/replacement remains subject to the storage provider's bearer
   *   signature TTL (`FACE_STORAGE_SIGNED_URL_TTL_SECONDS`) until expiry or post-grace deletion.
   */
  async getMemberFaceEnrollmentStatus(
    memberId: string,
    options?: { includePreview?: boolean },
  ): Promise<MemberFaceEnrollmentStatusResponse> {
    const member = await this.db.client.memberProfile.findUnique({
      where: { id: memberId },
      select: { id: true },
    });
    if (!member) {
      throw new NotFoundException(`Member not found with id: ${memberId}`);
    }

    const maxAttempts = 2;
    let epochBeforeRead = this.identityIndex.getDiagnostics().indexEpoch;
    let snapshot = await this.readEnrollmentStatusSnapshot(memberId);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.isSnapshotTornOrFenced(memberId, snapshot, epochBeforeRead)) {
        epochBeforeRead = this.identityIndex.getDiagnostics().indexEpoch;
        snapshot = await this.readEnrollmentStatusSnapshot(memberId);
      }

      const candidate = snapshot.active;
      if (!candidate) {
        this.identityIndex.clearCachedPreviewUrl(memberId);
        return this.buildEnrollmentStatusResponse(
          memberId,
          null,
          snapshot.latestRevoked,
          null,
          null,
        );
      }

      if (
        this.identityIndex.isEnrollmentFencedOut(
          memberId,
          candidate.revision,
          candidate.id,
        )
      ) {
        this.identityIndex.clearCachedPreviewUrl(memberId);
        if (attempt < maxAttempts) {
          epochBeforeRead = this.identityIndex.getDiagnostics().indexEpoch;
          snapshot = await this.readEnrollmentStatusSnapshot(memberId);
          continue;
        }
        return this.buildEnrollmentStatusResponse(
          memberId,
          null,
          snapshot.latestRevoked,
          null,
          null,
        );
      }

      const candidateSample = candidate.samples[0] ?? null;
      const shouldResolvePreview =
        Boolean(options?.includePreview) &&
        candidateSample !== null &&
        typeof this.privateStorage?.isAvailable === 'function' &&
        this.privateStorage.isAvailable();

      if (!shouldResolvePreview || !candidateSample) {
        return this.buildEnrollmentStatusResponse(
          memberId,
          candidate,
          snapshot.latestRevoked,
          null,
          null,
        );
      }

      const cached = this.identityIndex.getCachedPreviewUrl(
        memberId,
        candidate.revision,
        Date.now(),
        {
          enrollmentId: candidate.id,
          storageBucket: candidateSample.storageBucket,
          objectKey: candidateSample.objectKey,
        },
      );

      if (cached) {
        const revalidated = await this.readEnrollmentStatusSnapshot(memberId);
        const stillCached = this.identityIndex.getCachedPreviewUrl(
          memberId,
          candidate.revision,
          Date.now(),
          {
            enrollmentId: candidate.id,
            storageBucket: candidateSample.storageBucket,
            objectKey: candidateSample.objectKey,
          },
        );
        if (
          revalidated.active &&
          this.isSameActiveEnrollmentIdentity(candidate, revalidated.active) &&
          !this.identityIndex.isEnrollmentFencedOut(
            memberId,
            revalidated.active.revision,
            revalidated.active.id,
          ) &&
          stillCached
        ) {
          return this.buildEnrollmentStatusResponse(
            memberId,
            revalidated.active,
            revalidated.latestRevoked,
            stillCached.signedUrl,
            new Date(stillCached.expiresAtMs).toISOString(),
          );
        }

        if (
          !revalidated.active ||
          revalidated.active.revision <= candidate.revision
        ) {
          this.identityIndex.clearCachedPreviewUrl(memberId);
        }
        if (!revalidated.active) {
          return this.buildEnrollmentStatusResponse(
            memberId,
            null,
            revalidated.latestRevoked,
            null,
            null,
          );
        }
        if (attempt < maxAttempts) {
          epochBeforeRead = this.identityIndex.getDiagnostics().indexEpoch;
          snapshot = revalidated;
          continue;
        }
        const safeCurrent = this.identityIndex.isEnrollmentFencedOut(
          memberId,
          revalidated.active.revision,
          revalidated.active.id,
        )
          ? null
          : revalidated.active;
        return this.buildEnrollmentStatusResponse(
          memberId,
          safeCurrent,
          revalidated.latestRevoked,
          null,
          null,
        );
      }

      let signed: { signedUrl: string; expiresAt: string } | null = null;
      try {
        signed = await this.privateStorage.createSignedReadUrl({
          bucket: candidateSample.storageBucket,
          objectKey: candidateSample.objectKey,
        });
      } catch {
        signed = null;
      }

      const postSign = await this.readEnrollmentStatusSnapshot(memberId);
      const candidateStillCurrent =
        postSign.active !== null &&
        this.isSameActiveEnrollmentIdentity(candidate, postSign.active) &&
        !this.identityIndex.isEnrollmentFencedOut(
          memberId,
          postSign.active.revision,
          postSign.active.id,
        );

      if (!candidateStillCurrent) {
        if (
          !postSign.active ||
          postSign.active.revision <= candidate.revision
        ) {
          this.identityIndex.clearCachedPreviewUrl(memberId);
        }
        if (!postSign.active) {
          return this.buildEnrollmentStatusResponse(
            memberId,
            null,
            postSign.latestRevoked,
            null,
            null,
          );
        }
        if (attempt < maxAttempts) {
          epochBeforeRead = this.identityIndex.getDiagnostics().indexEpoch;
          snapshot = postSign;
          continue;
        }
        const safeCurrent = this.identityIndex.isEnrollmentFencedOut(
          memberId,
          postSign.active.revision,
          postSign.active.id,
        )
          ? null
          : postSign.active;
        return this.buildEnrollmentStatusResponse(
          memberId,
          safeCurrent,
          postSign.latestRevoked,
          null,
          null,
        );
      }

      if (!signed) {
        return this.buildEnrollmentStatusResponse(
          memberId,
          postSign.active,
          postSign.latestRevoked,
          null,
          null,
        );
      }

      const expiresAtMs = Date.parse(signed.expiresAt);
      this.identityIndex.setCachedPreviewUrl({
        memberId,
        enrollmentId: postSign.active!.id,
        revision: postSign.active!.revision,
        storageBucket: candidateSample.storageBucket,
        objectKey: candidateSample.objectKey,
        signedUrl: signed.signedUrl,
        expiresAtMs,
      });

      if (
        this.identityIndex.isEnrollmentFencedOut(
          memberId,
          postSign.active!.revision,
          postSign.active!.id,
        )
      ) {
        this.identityIndex.clearCachedPreviewUrl(memberId);
        return this.buildEnrollmentStatusResponse(
          memberId,
          null,
          postSign.latestRevoked,
          null,
          null,
        );
      }

      return this.buildEnrollmentStatusResponse(
        memberId,
        postSign.active,
        postSign.latestRevoked,
        signed.signedUrl,
        signed.expiresAt,
      );
    }

    return this.buildEnrollmentStatusResponse(
      memberId,
      null,
      snapshot.latestRevoked,
      null,
      null,
    );
  }

  async revokeMemberFaceEnrollment(
    memberId: string,
    dto: RevokeMemberFaceEnrollmentRequest,
    user: AuthUser,
    now = new Date(),
  ): Promise<FaceEnrollmentSummary> {
    const caller = await this.verifyActiveStaffCallerSession(
      this.db.client,
      user,
      now,
    );
    const operation = 'DESK_REVOKE_FACE_ENROLLMENT';
    const payloadDigest = this.computeStructuredPayloadDigest(operation, {
      memberId,
      reason: dto.reason?.trim() ?? null,
    });

    const result = await this.db.client.$transaction(async (tx) => {
      if (dto.idempotencyKey) {
        const replayed =
          await this.checkDurableOperationInTx<FaceEnrollmentSummary>(tx, {
            operation,
            requestId: dto.idempotencyKey,
            actorId: caller.userId,
            payloadDigest,
          });
        if (replayed) {
          return { replayed, revoked: null };
        }
      }

      const revoked = await this.staging.revokeActiveEnrollmentInTransaction(
        tx,
        {
          memberId,
          revokedById: caller.userId,
          reason: dto.reason ?? null,
          now,
        },
      );

      if (dto.idempotencyKey) {
        await this.saveDurableOperationInTx(tx, {
          operation,
          requestId: dto.idempotencyKey,
          actorId: caller.userId,
          payloadDigest,
          memberId,
          enrollmentId: revoked.id,
          responseStatus: HttpStatus.OK,
          responseBody: revoked,
          now,
        });
      }

      return { replayed: null, revoked };
    });

    if (result.replayed) {
      return result.replayed;
    }

    this.identityIndex.publishRevokedEnrollmentAfterCommit({
      memberId,
      revokedRevision: result.revoked.revision,
    });

    return result.revoked;
  }

  private extractDraftStagedIds(preparedSamples: unknown): string[] {
    if (!Array.isArray(preparedSamples)) return [];
    const ids: string[] = [];
    for (const item of preparedSamples) {
      if (
        item &&
        typeof item === 'object' &&
        'stagedObjectId' in item &&
        typeof (item as { stagedObjectId?: unknown }).stagedObjectId ===
          'string' &&
        UUID_REGEX.test((item as { stagedObjectId: string }).stagedObjectId)
      ) {
        ids.push((item as { stagedObjectId: string }).stagedObjectId);
      }
    }
    return ids;
  }

  private parsePreparedDraftSamples(raw: unknown): StoredPreparedDraftSample[] {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 5) {
      throw new ConflictException(
        'Dữ liệu mẫu của bản nháp không hợp lệ hoặc bị hỏng.',
      );
    }
    return raw.map((item, idx) => {
      if (!item || typeof item !== 'object') {
        throw new ConflictException(`Mẫu bản nháp #${idx + 1} không hợp lệ.`);
      }
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.stagedObjectId !== 'string' ||
        !UUID_REGEX.test(rec.stagedObjectId) ||
        typeof rec.ordinal !== 'number' ||
        typeof rec.imageWidth !== 'number' ||
        typeof rec.imageHeight !== 'number' ||
        typeof rec.detectionScore !== 'number' ||
        !Array.isArray(rec.embedding)
      ) {
        throw new ConflictException(
          `Mẫu bản nháp #${idx + 1} thiếu thông tin.`,
        );
      }
      return {
        stagedObjectId: rec.stagedObjectId,
        ordinal: rec.ordinal,
        pose: (rec.pose as EnrollmentCapturePose | null) ?? null,
        imageWidth: rec.imageWidth,
        imageHeight: rec.imageHeight,
        detectionScore: rec.detectionScore,
        blurScore: typeof rec.blurScore === 'number' ? rec.blurScore : null,
        faceBoxWidth:
          typeof rec.faceBoxWidth === 'number' ? rec.faceBoxWidth : null,
        faceBoxHeight:
          typeof rec.faceBoxHeight === 'number' ? rec.faceBoxHeight : null,
        embedding: assertValidFaceEmbedding512(
          rec.embedding as number[],
          `draft.samples[${idx}].embedding`,
        ),
      };
    });
  }

  private mapDraftSummary(row: {
    id: string;
    draftReference: string;
    status: string;
    consentConfirmed: boolean;
    consentAcceptedAt: Date;
    consentVersion: string;
    stationId: string | null;
    captureSessionId: string | null;
    sampleCount: number;
    modelVersion: string | null;
    consumedMemberId: string | null;
    consumedEnrollmentId: string | null;
    expiresAt: Date;
    createdAt: Date;
    updatedAt: Date;
  }): FaceEnrollmentDraftSummary {
    return {
      draftId: row.id,
      draftReference: row.draftReference,
      status: row.status as FaceEnrollmentDraftStatus,
      consentConfirmed: row.consentConfirmed,
      consentAcceptedAt: row.consentAcceptedAt.toISOString(),
      consentVersion: row.consentVersion,
      stationId: row.stationId,
      captureSessionId: row.captureSessionId,
      sampleCount: row.sampleCount,
      modelVersion: row.modelVersion,
      consumedMemberId: row.consumedMemberId,
      consumedEnrollmentId: row.consumedEnrollmentId,
      expiresAt: row.expiresAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private mapEnrollmentSummaryRow(row: {
    id: string;
    memberId: string;
    revision: number;
    status: unknown;
    modelPackName: string;
    modelVersion: string;
    detectorModelVersion: string;
    preprocessVersion: string;
    embeddingDimension: number;
    embeddingMetric: unknown;
    embeddingNormalization: unknown;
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
      embeddingMetric:
        row.embeddingMetric as FaceEnrollmentSummary['embeddingMetric'],
      embeddingNormalization:
        row.embeddingNormalization as FaceEnrollmentSummary['embeddingNormalization'],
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
}
