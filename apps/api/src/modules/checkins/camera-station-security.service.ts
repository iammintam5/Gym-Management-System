import { CameraScanStage } from '../../common/diagnostics/camera-scan-timing';
import { readLiveCameraSessions } from '../auth/live-camera-sessions.query';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  CAMERA_GRANT_HEADER,
  CAMERA_STATION_V2_RULES,
  CameraGrantPurpose,
  cameraGrantAllowsOperation,
  CameraDeviceState,
  CameraStationErrorCode,
  EnrollmentCaptureSessionStatus,
  EnrollmentCaptureTargetType,
  FACE_ENROLLMENT_MODEL_SPEC,
  FaceRecognitionOutcomeCode,
  UserRole,
  isMatchedCameraScanResult,
  normalizePersistedUserRoles,
  type AuthUser,
  type CameraChallengeIssuedResponse,
  type CameraGrantIssuedResponse,
  type CameraGrantSummary,
  type CameraPairingIssuedResponse,
  type CameraPhoneCaptureAssignment,
  type CameraPhoneDisconnectRequest,
  type CameraPhoneHeartbeatRequest,
  type CameraPhoneScanResponse,
  type CameraPhoneStationState,
  type CameraScanResult,
  type CameraStationErrorBody,
  type CameraStationRevokeResponse,
  type CameraStationV2DeskEvent,
  type CameraStationV2DeskState,
  type CreateCameraPairingRequest,
  type ConnectDesktopCameraRequest,
  type CreateEnrollmentCaptureSessionRequest,
  type EnrollmentCaptureOutcomeSummary,
  type EnrollmentCapturePose,
  type EnrollmentCaptureSessionMetadata,
  type IssueCameraChallengeRequest,
  type RedeemCameraPairingRequest,
  type RevokeCameraStationRequest,
} from '@gym/contracts';
import { DatabaseService } from '../database/database.module';

export const CAMERA_STATION_SECURITY_OPTIONS = Symbol(
  'CAMERA_STATION_SECURITY_OPTIONS',
);

export type CameraStationV2RulesConfig = {
  [
    K in keyof typeof CAMERA_STATION_V2_RULES
  ]: (typeof CAMERA_STATION_V2_RULES)[K] extends number
    ? number
    : (typeof CAMERA_STATION_V2_RULES)[K];
};

export interface CameraStationSecurityOptions {
  now?: () => number;
  rules?: Partial<CameraStationV2RulesConfig>;
}

export interface CanonicalCameraPayloadInput {
  purpose: CameraGrantPurpose;
  stationId: string;
  captureSessionId?: string | null;
  /** Raw binary frames received by the server. Hashed immediately and never retained. */
  frames: readonly Buffer[];
  /** Canonical server-extracted metadata (never client-supplied digests or memberIds). */
  metadata?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface ProtectedCameraExecutionInput {
  user: AuthUser;
  rawGrantToken: string | undefined;
  stationId: string;
  deviceId: string;
  purpose: CameraGrantPurpose;
  requestId: string;
  challengeToken: string;
  captureSessionId?: string | null;
  payload: CanonicalCameraPayloadInput;
}

export interface VerifiedGrantContext {
  captureGeneration: number;
  operationId: string;
  requestId: string;
  grantId: string;
  stationId: string;
  stationInstanceId: string;
  grantRevision: number;
  pairingGeneration: number;
  actorId: string;
  deskSessionId: string;
  phoneSessionId: string;
  deviceId: string;
  purpose: CameraGrantPurpose;
  captureSessionId: string | null;
  payloadDigest: string;
}

export interface AuthoritativeCaptureTarget {
  captureSessionId: string;
  stationId: string;
  grantId: string;
  grantRevision: number;
  actorId: string;
  deskSessionId: string;
  phoneSessionId: string;
  targetType: EnrollmentCaptureTargetType;
  memberId: string | null;
  draftReference: string | null;
  targetSampleCount: number;
  consentConfirmed: boolean;
  consentConfirmedAtMs: number | null;
  consentVersion: string;
  expiresAtMs: number;
}

interface VerifiedSessionInfo {
  userId: string;
  sessionId: string;
  roles: UserRole[];
  isAdmin: boolean;
  expiresAtMs: number;
}

interface InternalPendingPairing {
  pairingId: string;
  pairingGeneration: number;
  stationId: string;
  stationInstanceId: string;
  stationRevision: number;
  codeHash: Buffer;
  actorId: string;
  deskSessionId: string;
  purpose: CameraGrantPurpose;
  failedAttempts: number;
  createdAtMs: number;
  expiresAtMs: number;
}

interface InternalRedeemReservation {
  reservationId: string;
  pairingId: string;
  pairingGeneration: number;
  stationId: string;
  stationInstanceId: string;
  capturedStationRevision: number;
  actorId: string;
  deskSessionId: string;
  phoneSessionId: string;
  deviceId: string;
  purpose: CameraGrantPurpose;
  reservedAtMs: number;
  pairingExpiresAtMs: number;
}

interface InternalGrantRecord {
  grantId: string;
  tokenHash: Buffer;
  tokenHashHex: string;
  stationId: string;
  stationInstanceId: string;
  revision: number;
  pairingGeneration: number;
  actorId: string;
  deskSessionId: string;
  phoneSessionId: string;
  deviceId: string;
  purpose: CameraGrantPurpose;
  issuedAtMs: number;
  expiresAtMs: number;
  lastSeenAtMs: number;
}

interface TokenTombstone {
  reason: 'REVOKED' | 'EXPIRED';
  expiresAtMs: number;
}

interface RateWindowBucket {
  count: number;
  resetAtMs: number;
}

interface InternalCaptureSession {
  captureSessionId: string;
  stationId: string;
  stationInstanceId: string;
  grantId: string;
  grantRevision: number;
  pairingGeneration: number;
  actorId: string;
  deskSessionId: string;
  targetType: EnrollmentCaptureTargetType;
  memberId: string | null;
  draftReference: string | null;
  targetSampleCount: number;
  receivedSampleCount: number;
  acceptedPoses: EnrollmentCapturePose[];
  consentConfirmed: boolean;
  consentConfirmedAtMs: number | null;
  consentVersion: string;
  outcomeSummary: EnrollmentCaptureOutcomeSummary | null;
  status: EnrollmentCaptureSessionStatus;
  createdAtMs: number;
  expiresAtMs: number;
}

interface InternalChallengeRecord {
  captureGeneration: number;
  challengeId: string;
  tokenHash: Buffer;
  tokenHashHex: string;
  grantId: string;
  stationId: string;
  stationInstanceId: string;
  grantRevision: number;
  pairingGeneration: number;
  purpose: CameraGrantPurpose;
  captureSessionId: string | null;
  createdAtMs: number;
  expiresAtMs: number;
  consumedRequestId: string | null;
}

export interface StationCommitPermitHandle {
  readonly permitId: string;
  markCommitted(): void;
  release(): void;
}

interface InternalStationCommitPermit {
  permitId: string;
  operationId: string;
  requestId: string;
  grantId: string;
  grantRevision: number;
  pairingGeneration: number;
  startedAtMs: number;
  expiresAtMs: number;
  committed: boolean;
  released: boolean;
  waiters: Array<() => void>;
  timeoutHandle: ReturnType<typeof setTimeout>;
}

interface InternalReplayInFlight {
  captureGeneration: number;
  state: 'IN_FLIGHT';
  operationId: string;
  requestId: string;
  grantId: string;
  stationId: string;
  stationInstanceId: string;
  grantRevision: number;
  pairingGeneration: number;
  purpose: CameraGrantPurpose;
  captureSessionId: string | null;
  challengeTokenHash: Buffer;
  payloadDigest: string;
  frameCount: number;
  totalFrameBytes: number;
  startedAtMs: number;
  expiresAtMs: number;
  promise: Promise<unknown>;
  commitPermit: InternalStationCommitPermit | null;
}

interface InternalReplayCompleted {
  captureGeneration: number;
  state: 'COMPLETED';
  operationId: string;
  requestId: string;
  grantId: string;
  stationId: string;
  stationInstanceId: string;
  grantRevision: number;
  pairingGeneration: number;
  purpose: CameraGrantPurpose;
  captureSessionId: string | null;
  challengeTokenHash: Buffer;
  payloadDigest: string;
  frameCount: number;
  totalFrameBytes: number;
  completedAtMs: number;
  expiresAtMs: number;
  result: unknown;
  validateReplayFreshness:
    ((result: unknown, context: VerifiedGrantContext) => Promise<void>) | null;
}

type InternalReplayEntry = InternalReplayInFlight | InternalReplayCompleted;

interface InternalDeskEvent {
  eventId: string;
  result: CameraScanResult;
  receivedAtMs: number;
  comparisonPhotoAvailable: boolean;
}

interface InternalStationRecord {
  captureGeneration: number;
  stationId: string;
  stationInstanceId: string;
  revision: number;
  pairingGeneration: number;
  revokeSequence: number;
  ownerActorId: string | null;
  ownerDeskSessionId: string | null;
  lastSeenAtMs: number | null;
  lastActivityAtMs: number;
  activeGrantId: string | null;
  activeCaptureSessionId: string | null;
  latestOutcome: InternalDeskEvent | null;
  cameraState: CameraDeviceState;
  closingForInvalidation: boolean;
  activeCommitPermit: InternalStationCommitPermit | null;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const FORBIDDEN_QUERY_KEY_PATTERN =
  /(?:token|grant|secret|pairing|challenge|code)/i;
const MAX_TOKEN_TOMBSTONES = 128;
const MAX_SCAN_COMMIT_PERMIT_MS = 25_000;

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function normalizePairingCode(raw: string): string {
  return raw.trim().toUpperCase();
}

function generatePairingCode(symbolCount: number): string {
  const chars: string[] = [];
  for (let i = 0; i < symbolCount; i++) {
    if (i > 0 && i % 4 === 0) chars.push('-');
    chars.push(PAIRING_ALPHABET[randomInt(0, PAIRING_ALPHABET.length)]!);
  }
  return chars.join('');
}

function generateOpaqueToken(
  prefix: 'cg_' | 'cc_',
  byteLength: number,
): string {
  return `${prefix}${randomBytes(byteLength).toString('base64url')}`;
}

function throwStationError(
  status: HttpStatus,
  code: CameraStationErrorCode,
  message: string,
): never {
  const body: CameraStationErrorBody = {
    statusCode: status,
    code,
    message,
    error: HttpStatus[status] ?? 'Error',
  };
  throw new HttpException(body, status);
}

/**
 * Bounded single-instance station pairing, hashed grant validation, active dual-session
 * verification, enrollment capture-session metadata, and challenge/replay primitives (P2).
 *
 * No raw tokens, pairing codes, portraits, or biometric vectors are persisted or logged.
 * Process restart clears ephemeral state and fails closed until re-paired.
 */
@Injectable()
export class CameraStationSecurityService implements OnModuleDestroy {
  private readonly now: () => number;
  private readonly rules: CameraStationV2RulesConfig;
  private readonly cleanupTimer: ReturnType<typeof setInterval>;
  private destroyed = false;

  private readonly stations = new Map<string, InternalStationRecord>();
  private readonly pendingPairings = new Map<string, InternalPendingPairing>();
  private readonly inFlightRedeems = new Map<
    string,
    InternalRedeemReservation
  >();
  private readonly grantsByHashHex = new Map<string, InternalGrantRecord>();
  private readonly grantsById = new Map<string, InternalGrantRecord>();
  private readonly tokenTombstones = new Map<string, TokenTombstone>();
  private readonly pairingIssueRateLimits = new Map<string, RateWindowBucket>();
  private readonly pairingRedeemRateLimits = new Map<
    string,
    RateWindowBucket
  >();
  private readonly captureSessions = new Map<string, InternalCaptureSession>();
  private readonly challengesByHashHex = new Map<
    string,
    InternalChallengeRecord
  >();
  private readonly replayEntries = new Map<string, InternalReplayEntry>();

  constructor(
    private readonly db: DatabaseService,
    @Optional()
    @Inject(CAMERA_STATION_SECURITY_OPTIONS)
    options?: CameraStationSecurityOptions,
  ) {
    this.now = options?.now ?? (() => Date.now());
    this.rules = {
      ...CAMERA_STATION_V2_RULES,
      ...(options?.rules ?? {}),
    };
    this.cleanupTimer = setInterval(
      () => this.cleanup(this.now()),
      this.rules.cleanupIntervalMs,
    );
    this.cleanupTimer.unref?.();
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    clearInterval(this.cleanupTimer);
    for (const station of this.stations.values()) {
      if (station.activeCommitPermit) {
        this.releaseCommitPermitInternal(station, station.activeCommitPermit);
      }
    }
    this.stations.clear();
    this.pendingPairings.clear();
    this.inFlightRedeems.clear();
    this.grantsByHashHex.clear();
    this.grantsById.clear();
    this.tokenTombstones.clear();
    this.pairingIssueRateLimits.clear();
    this.pairingRedeemRateLimits.clear();
    this.captureSessions.clear();
    this.challengesByHashHex.clear();
    this.replayEntries.clear();
  }

  assertNoQuerySecrets(query: Record<string, unknown> | undefined): void {
    if (!query) return;
    for (const key of Object.keys(query)) {
      if (FORBIDDEN_QUERY_KEY_PATTERN.test(key)) {
        throwStationError(
          HttpStatus.BAD_REQUEST,
          CameraStationErrorCode.QUERY_TOKEN_FORBIDDEN,
          'Tokens, pairing codes, and challenges must never be sent in URL query parameters.',
        );
      }
    }
  }

  computeCanonicalPayloadDigest(input: CanonicalCameraPayloadInput): string {
    const hash = createHash('sha256');
    const writeField = (value: string) => {
      hash.update(`${Buffer.byteLength(value, 'utf8')}:${value}\0`, 'utf8');
    };
    hash.update('aura-camera-v2-payload:1\0', 'utf8');
    writeField(input.purpose);
    writeField(input.stationId);
    writeField(input.captureSessionId ?? '');
    hash.update(`frames:${input.frames.length}\0`, 'utf8');
    for (const frame of input.frames) {
      hash.update(`frame:${frame.byteLength}:`, 'utf8');
      hash.update(frame);
      hash.update('\0', 'utf8');
    }
    const metaEntries = Object.entries(input.metadata ?? {}).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    hash.update(`meta:${metaEntries.length}\0`, 'utf8');
    for (const [key, value] of metaEntries) {
      writeField(key);
      writeField(JSON.stringify(value));
    }
    return hash.digest('hex');
  }

  cleanup(now: number = this.now()): void {
    for (const [key, tombstone] of this.tokenTombstones) {
      if (now >= tombstone.expiresAtMs) {
        this.tokenTombstones.delete(key);
      }
    }

    for (const [key, bucket] of this.pairingIssueRateLimits) {
      if (now >= bucket.resetAtMs) {
        this.pairingIssueRateLimits.delete(key);
      }
    }

    for (const [key, bucket] of this.pairingRedeemRateLimits) {
      if (now >= bucket.resetAtMs) {
        this.pairingRedeemRateLimits.delete(key);
      }
    }

    for (const [stationId, pending] of this.pendingPairings) {
      if (now >= pending.expiresAtMs) {
        this.pendingPairings.delete(stationId);
      }
    }

    for (const [stationId, reservation] of this.inFlightRedeems) {
      if (now >= reservation.pairingExpiresAtMs) {
        this.inFlightRedeems.delete(stationId);
      }
    }

    for (const grant of [...this.grantsById.values()]) {
      if (now >= grant.expiresAtMs) {
        const station = this.stations.get(grant.stationId);
        const activePermit = station?.activeCommitPermit;
        if (
          activePermit &&
          !activePermit.released &&
          activePermit.grantId === grant.grantId &&
          now < activePermit.expiresAtMs
        ) {
          continue;
        }
        this.revokeGrantInternal(grant, station, now, 'EXPIRED');
      }
    }

    for (const [captureId, capture] of this.captureSessions) {
      if (
        (capture.status === EnrollmentCaptureSessionStatus.OPEN ||
          capture.status === EnrollmentCaptureSessionStatus.CAPTURED) &&
        now >= capture.expiresAtMs
      ) {
        capture.status = EnrollmentCaptureSessionStatus.EXPIRED;
        const station = this.stations.get(capture.stationId);
        if (station?.activeCaptureSessionId === captureId) {
          station.activeCaptureSessionId = null;
        }
        this.captureSessions.delete(captureId);
        this.purgeArtifactsForCaptureSession(capture.stationId, captureId);
      } else if (
        capture.status !== EnrollmentCaptureSessionStatus.OPEN &&
        capture.status !== EnrollmentCaptureSessionStatus.CAPTURED
      ) {
        this.captureSessions.delete(captureId);
        this.purgeArtifactsForCaptureSession(capture.stationId, captureId);
      }
    }

    for (const [hashHex, challenge] of this.challengesByHashHex) {
      if (now >= challenge.expiresAtMs) {
        this.challengesByHashHex.delete(hashHex);
      }
    }

    for (const [requestId, replay] of this.replayEntries) {
      if (replay.state === 'COMPLETED' && now >= replay.expiresAtMs) {
        this.replayEntries.delete(requestId);
      }
    }

    for (const [stationId, station] of this.stations) {
      if (
        station.latestOutcome &&
        now - station.latestOutcome.receivedAtMs >
          this.rules.deskOutcomeRetentionMs
      ) {
        this.clearDeskScanOutcome(station);
      }

      if (
        station.activeGrantId === null &&
        !this.pendingPairings.has(stationId) &&
        !this.inFlightRedeems.has(stationId) &&
        station.activeCaptureSessionId === null &&
        station.latestOutcome === null &&
        !this.hasStationSecurityArtifacts(stationId)
      ) {
        station.ownerActorId = null;
        station.ownerDeskSessionId = null;
        if (now - station.lastActivityAtMs > this.rules.idleStationTtlMs) {
          this.stations.delete(stationId);
        }
      }
    }
  }

  async createPairingCode(
    stationId: string,
    dto: CreateCameraPairingRequest,
    user: AuthUser,
  ): Promise<CameraPairingIssuedResponse> {
    const startNow = this.now();
    this.cleanup(startNow);

    const entryStation = this.stations.get(stationId) ?? null;
    const entryWasOwned =
      entryStation !== null && this.isStationOwned(entryStation);
    const entryInstanceId = entryStation?.stationInstanceId ?? null;
    const entryPairingGeneration = entryStation?.pairingGeneration ?? 0;
    const entryRevokeSequence = entryStation?.revokeSequence ?? 0;
    const entryActiveGrantId = entryStation?.activeGrantId ?? null;

    const deskSession = await this.verifyActiveStaffSession(user);
    this.assertServiceActive();
    const rateNow = this.now();
    this.cleanup(rateNow);
    this.assertCallerSessionNotExpired(deskSession, rateNow);

    this.consumeRateLimit(
      this.pairingIssueRateLimits,
      `issue:${deskSession.userId}`,
      this.rules.maxPairingIssuePerWindow,
      rateNow,
    );

    const midStation = this.stations.get(stationId);
    if (midStation) {
      await this.reconcileStationGrantSessions(midStation);
    }

    this.assertServiceActive();
    const commitNow = this.now();
    this.cleanup(commitNow);
    this.assertCallerSessionNotExpired(deskSession, commitNow);

    const existingStation = this.stations.get(stationId) ?? null;

    // Enforce ownership before any state mutation so a delayed request from another session
    // cannot overwrite a newer owner.
    if (existingStation && this.isStationOwned(existingStation)) {
      const sameOwner =
        existingStation.ownerActorId === deskSession.userId &&
        existingStation.ownerDeskSessionId === deskSession.sessionId;
      if (!sameOwner) {
        this.assertDeskOwnershipOrExplicitAdmin(
          existingStation,
          deskSession,
          dto.adminOverride === true,
        );
      }
    }

    // Reject stale in-flight pairing issuance if the station's pairing generation or explicit
    // revoke sequence moved forward while awaiting DB authorization.
    if (
      (entryWasOwned &&
        (!existingStation ||
          existingStation.stationInstanceId !== entryInstanceId)) ||
      (entryStation !== null &&
        existingStation !== null &&
        existingStation.stationInstanceId !== entryInstanceId) ||
      (entryStation === null && existingStation !== null) ||
      (existingStation !== null &&
        (existingStation.pairingGeneration !== entryPairingGeneration ||
          existingStation.revokeSequence !== entryRevokeSequence))
    ) {
      throwStationError(
        HttpStatus.CONFLICT,
        CameraStationErrorCode.STATION_ALREADY_PAIRED,
        'Station state changed concurrently while pairing request was in flight.',
      );
    }

    const activeGrant = existingStation?.activeGrantId
      ? (this.grantsById.get(existingStation.activeGrantId) ?? null)
      : null;

    if (activeGrant) {
      if (!dto.replaceExisting || activeGrant.grantId !== entryActiveGrantId) {
        throwStationError(
          HttpStatus.CONFLICT,
          CameraStationErrorCode.STATION_ALREADY_PAIRED,
          'Station already has an active camera grant. Explicit replacement is required.',
        );
      }
      this.assertDeskOwnershipOrExplicitAdmin(
        existingStation!,
        deskSession,
        dto.adminOverride === true,
      );
      await this.awaitStationCommitDrainBeforeInvalidation(existingStation!);
      this.assertServiceActive();
      const postDrainNow = this.now();
      this.assertCallerSessionNotExpired(deskSession, postDrainNow);
      const postDrainStation = this.stations.get(stationId);
      if (
        !postDrainStation ||
        postDrainStation.stationInstanceId !== entryInstanceId ||
        postDrainStation.pairingGeneration !== entryPairingGeneration ||
        postDrainStation.revokeSequence !== entryRevokeSequence
      ) {
        throwStationError(
          HttpStatus.CONFLICT,
          CameraStationErrorCode.STATION_ALREADY_PAIRED,
          'Station state changed concurrently while pairing request was in flight.',
        );
      }
      this.invalidateStationSecurityState(
        postDrainStation,
        postDrainNow,
        'REVOKED',
        true,
      );
    } else if (existingStation && this.isStationOwned(existingStation)) {
      const sameOwner =
        existingStation.ownerActorId === deskSession.userId &&
        existingStation.ownerDeskSessionId === deskSession.sessionId;
      if (!sameOwner) {
        this.assertDeskOwnershipOrExplicitAdmin(
          existingStation,
          deskSession,
          dto.adminOverride === true,
        );
        await this.awaitStationCommitDrainBeforeInvalidation(existingStation);
        this.assertServiceActive();
        const postDrainNow = this.now();
        this.assertCallerSessionNotExpired(deskSession, postDrainNow);
        const postDrainStation = this.stations.get(stationId);
        if (
          !postDrainStation ||
          postDrainStation.stationInstanceId !== entryInstanceId ||
          postDrainStation.pairingGeneration !== entryPairingGeneration ||
          postDrainStation.revokeSequence !== entryRevokeSequence
        ) {
          throwStationError(
            HttpStatus.CONFLICT,
            CameraStationErrorCode.STATION_ALREADY_PAIRED,
            'Station state changed concurrently while pairing request was in flight.',
          );
        }
        this.invalidateStationSecurityState(
          postDrainStation,
          postDrainNow,
          'REVOKED',
          true,
        );
      } else {
        this.pendingPairings.delete(stationId);
        this.inFlightRedeems.delete(stationId);
        if (dto.replaceExisting) {
          existingStation.revokeSequence += 1;
        }
      }
    }

    if (
      this.countReservedPairingSlotsExcluding(stationId) >=
      this.rules.maxPendingPairings
    ) {
      throwStationError(
        HttpStatus.SERVICE_UNAVAILABLE,
        CameraStationErrorCode.STATION_CAPACITY_REACHED,
        'Maximum pending station pairings reached.',
      );
    }

    const station = this.getOrCreateStation(stationId, commitNow);
    this.inFlightRedeems.delete(stationId);
    station.revision += 1;
    station.pairingGeneration += 1;
    station.ownerActorId = deskSession.userId;
    station.ownerDeskSessionId = deskSession.sessionId;
    station.lastActivityAtMs = commitNow;

    const rawCode = generatePairingCode(this.rules.pairingCodeSymbolsLength);
    const normalizedCode = normalizePairingCode(rawCode);
    const expiresAtMs = commitNow + this.rules.pairingCodeTtlMs;

    this.pendingPairings.set(stationId, {
      pairingId: randomUUID(),
      pairingGeneration: station.pairingGeneration,
      stationId,
      stationInstanceId: station.stationInstanceId,
      stationRevision: station.revision,
      codeHash: sha256Buffer(normalizedCode),
      actorId: deskSession.userId,
      deskSessionId: deskSession.sessionId,
      purpose: dto.purpose,
      failedAttempts: 0,
      createdAtMs: commitNow,
      expiresAtMs,
    });

    return {
      stationId,
      pairingCode: rawCode,
      purpose: dto.purpose,
      stationRevision: station.revision,
      expiresAt: new Date(expiresAtMs).toISOString(),
      ttlSeconds: Math.floor(this.rules.pairingCodeTtlMs / 1000),
    };
  }

  async connectDesktopCamera(
    stationId: string,
    dto: ConnectDesktopCameraRequest,
    user: AuthUser,
  ): Promise<CameraGrantIssuedResponse> {
    // Only this server-owned flow may bind a SCAN grant to one desk session.
    // Reuse ownership, rate/capacity limits and async revision fences; never replace a live device.
    const pairing = await this.createPairingCode(
      stationId,
      {
        purpose: CameraGrantPurpose.SCAN,
        replaceExisting: false,
      },
      user,
    );
    return this.redeemCameraPairing(
      { stationId, deviceId: dto.deviceId, pairingCode: pairing.pairingCode },
      user,
      true,
    );
  }

  async redeemPairingCode(
    dto: RedeemCameraPairingRequest,
    user: AuthUser,
  ): Promise<CameraGrantIssuedResponse> {
    return this.redeemCameraPairing(dto, user, false);
  }

  private async redeemCameraPairing(
    dto: RedeemCameraPairingRequest,
    user: AuthUser,
    desktopConnection: boolean,
  ): Promise<CameraGrantIssuedResponse> {
    const startNow = this.now();
    this.cleanup(startNow);
    const phoneSession = await this.verifyActiveStaffSession(user);

    const rateNow = this.now();
    this.cleanup(rateNow);
    this.assertCallerSessionNotExpired(phoneSession, rateNow);

    this.consumeRateLimit(
      this.pairingRedeemRateLimits,
      `redeem:user:${phoneSession.userId}`,
      this.rules.maxPairingRedeemPerWindow,
      rateNow,
    );
    this.consumeRateLimit(
      this.pairingRedeemRateLimits,
      `redeem:session:${phoneSession.sessionId}`,
      this.rules.maxPairingRedeemPerWindow,
      rateNow,
    );

    const midStation = this.stations.get(dto.stationId);
    if (midStation) {
      await this.reconcileStationGrantSessions(midStation);
    }

    const reserveNow = this.now();
    this.cleanup(reserveNow);
    this.assertCallerSessionNotExpired(phoneSession, reserveNow);

    const station = this.stations.get(dto.stationId);
    const pending = this.pendingPairings.get(dto.stationId);
    const candidateHash = sha256Buffer(normalizePairingCode(dto.pairingCode));

    if (!pending || reserveNow >= pending.expiresAtMs) {
      if (pending) this.pendingPairings.delete(dto.stationId);
      if (
        station?.activeGrantId &&
        station.ownerActorId === phoneSession.userId
      ) {
        throwStationError(
          HttpStatus.CONFLICT,
          CameraStationErrorCode.STATION_ALREADY_PAIRED,
          'Station already has an active camera grant; ordinary redeem cannot replace it.',
        );
      }
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
        'Pairing code is invalid or expired.',
      );
    }

    if (
      !station ||
      station.stationInstanceId !== pending.stationInstanceId ||
      station.revision !== pending.stationRevision ||
      station.pairingGeneration !== pending.pairingGeneration ||
      station.ownerActorId !== pending.actorId ||
      station.ownerDeskSessionId !== pending.deskSessionId
    ) {
      this.pendingPairings.delete(dto.stationId);
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
        'Pairing code is invalid or expired.',
      );
    }

    const codeMatches = timingSafeEqual(candidateHash, pending.codeHash);
    if (!codeMatches) {
      pending.failedAttempts += 1;
      if (pending.failedAttempts >= this.rules.pairingCodeMaxAttempts) {
        this.pendingPairings.delete(dto.stationId);
        this.releaseStationOwnershipIfIdle(station);
      }
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
        'Pairing code is invalid or expired.',
      );
    }

    // Never reveal which actor owns a valid code; burn leaked cross-actor code immediately.
    if (pending.actorId !== phoneSession.userId) {
      this.pendingPairings.delete(dto.stationId);
      this.releaseStationOwnershipIfIdle(station);
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
        'Pairing code is invalid or expired.',
      );
    }

    if (
      desktopConnection
        ? phoneSession.sessionId !== pending.deskSessionId ||
          pending.purpose !== CameraGrantPurpose.SCAN
        : phoneSession.sessionId === pending.deskSessionId
    ) {
      this.pendingPairings.delete(dto.stationId);
      this.releaseStationOwnershipIfIdle(station);
      throwStationError(
        HttpStatus.CONFLICT,
        CameraStationErrorCode.CAMERA_GRANT_SESSION_MISMATCH,
        'Phone session must be a distinct authenticated session from the issuing desk session.',
      );
    }

    if (station.activeGrantId || this.inFlightRedeems.has(dto.stationId)) {
      this.pendingPairings.delete(dto.stationId);
      throwStationError(
        HttpStatus.CONFLICT,
        CameraStationErrorCode.STATION_ALREADY_PAIRED,
        'Station already has an active camera grant; ordinary redeem cannot replace it.',
      );
    }

    // Transition single-use code into an explicit bounded redeem reservation so ownership
    // and revocation remain visible across the async dual-session DB lookup.
    const reservation: InternalRedeemReservation = {
      reservationId: randomUUID(),
      pairingId: pending.pairingId,
      pairingGeneration: pending.pairingGeneration,
      stationId: dto.stationId,
      stationInstanceId: station.stationInstanceId,
      capturedStationRevision: station.revision,
      actorId: pending.actorId,
      deskSessionId: pending.deskSessionId,
      phoneSessionId: phoneSession.sessionId,
      deviceId: dto.deviceId,
      purpose: pending.purpose,
      reservedAtMs: reserveNow,
      pairingExpiresAtMs: pending.expiresAtMs,
    };
    this.pendingPairings.delete(dto.stationId);
    this.inFlightRedeems.set(dto.stationId, reservation);

    let bothSessionsValid = false;
    try {
      bothSessionsValid = await this.areBothSessionsActiveInDb(
        reservation.actorId,
        reservation.deskSessionId,
        reservation.phoneSessionId,
      );
    } catch (err) {
      if (
        this.inFlightRedeems.get(dto.stationId)?.reservationId ===
        reservation.reservationId
      ) {
        this.inFlightRedeems.delete(dto.stationId);
        const current = this.stations.get(dto.stationId);
        if (current) this.releaseStationOwnershipIfIdle(current);
      }
      throw err;
    }

    const commitNow = this.now();
    this.assertServiceActive();
    // Run cleanup while valid reservation is still registered so non-expired ownership is preserved,
    // while expired reservations/grants are pruned before final commit checks.
    this.cleanup(commitNow);

    const currentReservation = this.inFlightRedeems.get(dto.stationId);
    if (currentReservation?.reservationId === reservation.reservationId) {
      this.inFlightRedeems.delete(dto.stationId);
    }

    const currentStation = this.stations.get(dto.stationId);

    if (!bothSessionsValid || commitNow >= phoneSession.expiresAtMs) {
      if (
        currentStation &&
        currentStation === station &&
        currentStation.revision === reservation.capturedStationRevision
      ) {
        this.releaseStationOwnershipIfIdle(currentStation);
      }
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
        'Pairing code is invalid or expired.',
      );
    }

    // Never recreate a deleted station or commit if reservation, revision, generation,
    // ownership, or pairing expiry changed while awaiting DB.
    if (
      !currentReservation ||
      currentReservation.reservationId !== reservation.reservationId ||
      commitNow >= reservation.pairingExpiresAtMs ||
      !currentStation ||
      currentStation !== station ||
      currentStation.stationInstanceId !== reservation.stationInstanceId ||
      currentStation.revision !== reservation.capturedStationRevision ||
      currentStation.pairingGeneration !== reservation.pairingGeneration ||
      currentStation.ownerActorId !== reservation.actorId ||
      currentStation.ownerDeskSessionId !== reservation.deskSessionId ||
      this.pendingPairings.has(dto.stationId)
    ) {
      if (
        currentStation &&
        currentStation === station &&
        currentStation.revision === reservation.capturedStationRevision
      ) {
        this.releaseStationOwnershipIfIdle(currentStation);
      }
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
        'Pairing code is invalid or expired.',
      );
    }

    if (currentStation.activeGrantId !== null) {
      throwStationError(
        HttpStatus.CONFLICT,
        CameraStationErrorCode.STATION_ALREADY_PAIRED,
        'Station already has an active camera grant; ordinary redeem cannot replace it.',
      );
    }

    if (this.grantsById.size >= this.rules.maxActiveGrants) {
      this.releaseStationOwnershipIfIdle(currentStation);
      throwStationError(
        HttpStatus.SERVICE_UNAVAILABLE,
        CameraStationErrorCode.STATION_CAPACITY_REACHED,
        'Maximum active camera station grants reached.',
      );
    }

    currentStation.revision += 1;
    currentStation.ownerActorId = reservation.actorId;
    currentStation.ownerDeskSessionId = reservation.deskSessionId;
    currentStation.lastSeenAtMs = commitNow;
    currentStation.lastActivityAtMs = commitNow;

    const rawGrantToken = generateOpaqueToken(
      'cg_',
      this.rules.grantTokenEntropyBytes,
    );
    const tokenHash = sha256Buffer(rawGrantToken);
    const tokenHashHex = tokenHash.toString('hex');
    const expiresAtMs = commitNow + this.rules.grantTtlMs;

    const grantRecord: InternalGrantRecord = {
      grantId: randomUUID(),
      tokenHash,
      tokenHashHex,
      stationId: dto.stationId,
      stationInstanceId: currentStation.stationInstanceId,
      revision: currentStation.revision,
      pairingGeneration: reservation.pairingGeneration,
      actorId: reservation.actorId,
      deskSessionId: reservation.deskSessionId,
      phoneSessionId: reservation.phoneSessionId,
      deviceId: reservation.deviceId,
      purpose: reservation.purpose,
      issuedAtMs: commitNow,
      expiresAtMs,
      lastSeenAtMs: commitNow,
    };

    this.grantsById.set(grantRecord.grantId, grantRecord);
    this.grantsByHashHex.set(tokenHashHex, grantRecord);
    currentStation.activeGrantId = grantRecord.grantId;

    return {
      grantToken: rawGrantToken,
      grantHeaderName: CAMERA_GRANT_HEADER,
      grant: this.toGrantSummary(grantRecord),
    };
  }

  private readonly scanArtifactInvalidators = new Set<
    (stationId: string) => void
  >();

  registerScanArtifactInvalidator(
    listener: (stationId: string) => void,
  ): () => void {
    this.scanArtifactInvalidators.add(listener);
    return () => {
      this.scanArtifactInvalidators.delete(listener);
    };
  }

  private clearDeskScanOutcome(station: InternalStationRecord): void {
    for (const listener of this.scanArtifactInvalidators)
      listener(station.stationId);
    station.latestOutcome = null;
    station.cameraState = CameraDeviceState.PAUSED;
  }

  /** Server-internal synchronous publication fence; use only after an authenticated async read/write. */
  peekDeskScanEvent(
    stationId: string,
    user: AuthUser,
  ): CameraStationV2DeskEvent | null {
    const station = this.stations.get(stationId);
    const grant = station?.activeGrantId
      ? this.grantsById.get(station.activeGrantId)
      : null;
    if (
      !station ||
      !grant ||
      station.closingForInvalidation ||
      station.ownerActorId !== user.id ||
      station.ownerDeskSessionId !== user.sessionId ||
      !cameraGrantAllowsOperation(grant.purpose, CameraGrantPurpose.SCAN) ||
      grant.expiresAtMs <= this.now() ||
      !station.latestOutcome ||
      this.now() - station.latestOutcome.receivedAtMs >=
        this.rules.deskOutcomeRetentionMs ||
      station.latestOutcome.result.grantRevision !== grant.revision
    )
      return null;
    return this.toDeskEvent(station.latestOutcome);
  }

  getDeskScanSessionBinding(
    stationId: string,
    user: AuthUser,
  ): { deskSessionId: string; phoneSessionId: string } | null {
    if (!this.peekDeskScanEvent(stationId, user)) return null;
    const station = this.stations.get(stationId)!;
    const grant = this.grantsById.get(station.activeGrantId!)!;
    return {
      deskSessionId: grant.deskSessionId,
      phoneSessionId: grant.phoneSessionId,
    };
  }

  peekCommittedPhoneScan(
    stationId: string,
    requestId: string,
    user: AuthUser,
  ): CameraStationV2DeskEvent | null {
    const station = this.stations.get(stationId);
    const grant = station?.activeGrantId
      ? this.grantsById.get(station.activeGrantId)
      : null;
    if (
      !station ||
      !grant ||
      grant.actorId !== user.id ||
      grant.phoneSessionId !== user.sessionId ||
      !cameraGrantAllowsOperation(grant.purpose, CameraGrantPurpose.SCAN) ||
      grant.expiresAtMs <= this.now() ||
      station.closingForInvalidation ||
      station.latestOutcome?.result.requestId !== requestId
    )
      return null;
    return this.peekDeskScanEvent(stationId, {
      ...user,
      sessionId: station.ownerDeskSessionId ?? undefined,
    });
  }

  async readDeskStationState(
    stationId: string,
    user: AuthUser,
    options?: { afterEventId?: string; adminOverride?: boolean },
  ): Promise<CameraStationV2DeskState> {
    const startNow = this.now();
    this.cleanup(startNow);
    const deskSession = await this.verifyActiveStaffSession(user);

    const midStation = this.stations.get(stationId);
    if (midStation) {
      await this.reconcileStationGrantSessions(midStation);
    }

    const readNow = this.now();
    this.cleanup(readNow);
    this.assertCallerSessionNotExpired(deskSession, readNow);

    const station = this.stations.get(stationId);
    if (!station) {
      if (options?.adminOverride && !deskSession.isAdmin) {
        throwStationError(
          HttpStatus.FORBIDDEN,
          CameraStationErrorCode.ADMIN_OVERRIDE_FORBIDDEN,
          'Explicit adminOverride requires an active ADMIN role.',
        );
      }
      return {
        stationId,
        revision: 0,
        paired: false,
        online: false,
        lastSeenAt: null,
        hasPendingPairing: false,
        pendingPairingExpiresAt: null,
        activeGrant: null,
        activeCaptureSession: null,
        latestOutcome: null,
      };
    }

    if (this.isStationOwned(station)) {
      this.assertDeskOwnershipOrExplicitAdmin(
        station,
        deskSession,
        options?.adminOverride === true,
      );
    } else if (options?.adminOverride && !deskSession.isAdmin) {
      throwStationError(
        HttpStatus.FORBIDDEN,
        CameraStationErrorCode.ADMIN_OVERRIDE_FORBIDDEN,
        'Explicit adminOverride requires an active ADMIN role.',
      );
    }

    const activeGrant = station.activeGrantId
      ? (this.grantsById.get(station.activeGrantId) ?? null)
      : null;
    const pending = this.pendingPairings.get(stationId) ?? null;
    const inFlightRedeem = this.inFlightRedeems.get(stationId) ?? null;
    const pendingExpiresAtMs =
      pending?.expiresAtMs ?? inFlightRedeem?.pairingExpiresAtMs ?? null;

    const rawCapture = station.activeCaptureSessionId
      ? (this.captureSessions.get(station.activeCaptureSessionId) ?? null)
      : null;
    const capture =
      rawCapture &&
      activeGrant &&
      rawCapture.grantId === activeGrant.grantId &&
      rawCapture.grantRevision === activeGrant.revision &&
      (rawCapture.status === EnrollmentCaptureSessionStatus.OPEN ||
        rawCapture.status === EnrollmentCaptureSessionStatus.CAPTURED) &&
      readNow < rawCapture.expiresAtMs
        ? rawCapture
        : null;

    const latestEvent = station.latestOutcome
      ? this.toDeskEvent(station.latestOutcome)
      : null;
    const unchanged =
      latestEvent !== null &&
      options?.afterEventId !== undefined &&
      latestEvent.eventId === options.afterEventId;

    return {
      stationId,
      revision: station.revision,
      paired: activeGrant !== null,
      online:
        activeGrant !== null &&
        station.lastSeenAtMs !== null &&
        readNow - station.lastSeenAtMs <= this.rules.onlineTimeoutMs,
      lastSeenAt:
        station.lastSeenAtMs !== null
          ? new Date(station.lastSeenAtMs).toISOString()
          : null,
      hasPendingPairing: pendingExpiresAtMs !== null,
      pendingPairingExpiresAt:
        pendingExpiresAtMs !== null
          ? new Date(pendingExpiresAtMs).toISOString()
          : null,
      activeGrant: activeGrant ? this.toGrantSummary(activeGrant) : null,
      activeCaptureSession: capture ? this.toCaptureMetadata(capture) : null,
      cameraState:
        activeGrant &&
        cameraGrantAllowsOperation(activeGrant.purpose, CameraGrantPurpose.SCAN)
          ? station.cameraState
          : null,
      lastScanAt: latestEvent?.receivedAt ?? null,
      latestOutcome: unchanged ? null : latestEvent,
      ...(unchanged ? { latestOutcomeUnchanged: true } : {}),
    };
  }

  async revokeStationByDesk(
    stationId: string,
    dto: RevokeCameraStationRequest,
    user: AuthUser,
  ): Promise<CameraStationRevokeResponse> {
    const startNow = this.now();
    this.cleanup(startNow);

    const entryStation = this.stations.get(stationId) ?? null;
    const entryInstanceId = entryStation?.stationInstanceId ?? null;
    const entryPairingGeneration = entryStation?.pairingGeneration ?? 0;
    const entryRevokeSequence = entryStation?.revokeSequence ?? 0;

    const deskSession = await this.verifyActiveStaffSession(user);

    const commitNow = this.now();
    this.cleanup(commitNow);
    this.assertCallerSessionNotExpired(deskSession, commitNow);

    if (dto.adminOverride && !deskSession.isAdmin) {
      throwStationError(
        HttpStatus.FORBIDDEN,
        CameraStationErrorCode.ADMIN_OVERRIDE_FORBIDDEN,
        'Explicit adminOverride requires an active ADMIN role.',
      );
    }

    const station = this.stations.get(stationId);
    if (!station || !this.isStationOwned(station)) {
      return {
        stationId,
        revoked: false,
        revision: station?.revision ?? 0,
        revokedAt: new Date(commitNow).toISOString(),
      };
    }

    this.assertDeskOwnershipOrExplicitAdmin(
      station,
      deskSession,
      dto.adminOverride === true,
    );

    // Prevent an old in-flight revoke from revoking a newer pairing generation or grant
    // that did not exist when this revoke request was initiated.
    if (
      !entryStation ||
      station.stationInstanceId !== entryInstanceId ||
      station.pairingGeneration !== entryPairingGeneration ||
      station.revokeSequence !== entryRevokeSequence
    ) {
      return {
        stationId,
        revoked: false,
        revision: station.revision,
        revokedAt: new Date(commitNow).toISOString(),
      };
    }

    const hadActiveArtifacts =
      station.activeGrantId !== null ||
      this.pendingPairings.has(stationId) ||
      this.inFlightRedeems.has(stationId) ||
      station.activeCaptureSessionId !== null;

    await this.awaitStationCommitDrainBeforeInvalidation(station);
    this.assertServiceActive();
    const postDrainNow = this.now();
    this.assertCallerSessionNotExpired(deskSession, postDrainNow);

    const postDrainStation = this.stations.get(stationId);
    if (
      !postDrainStation ||
      !this.isStationOwned(postDrainStation) ||
      postDrainStation.stationInstanceId !== entryInstanceId ||
      postDrainStation.pairingGeneration !== entryPairingGeneration ||
      postDrainStation.revokeSequence !== entryRevokeSequence
    ) {
      return {
        stationId,
        revoked: false,
        revision: postDrainStation?.revision ?? 0,
        revokedAt: new Date(postDrainNow).toISOString(),
      };
    }

    this.invalidateStationSecurityState(
      postDrainStation,
      postDrainNow,
      'REVOKED',
      true,
    );

    return {
      stationId,
      revoked: hadActiveArtifacts,
      revision: postDrainStation.revision,
      revokedAt: new Date(postDrainNow).toISOString(),
    };
  }

  async createEnrollmentCaptureSession(
    stationId: string,
    dto: CreateEnrollmentCaptureSessionRequest,
    user: AuthUser,
  ): Promise<EnrollmentCaptureSessionMetadata> {
    const startNow = this.now();
    this.cleanup(startNow);

    const entryStation = this.stations.get(stationId) ?? null;
    const entryInstanceId = entryStation?.stationInstanceId ?? null;
    const entryGrantId = entryStation?.activeGrantId ?? null;
    const entryGrantRevision = entryStation?.revision ?? 0;

    const deskSession = await this.verifyActiveStaffSession(user);

    if (dto.targetType === EnrollmentCaptureTargetType.EXISTING_MEMBER) {
      if (!dto.memberId || dto.draftReference !== undefined) {
        throwStationError(
          HttpStatus.BAD_REQUEST,
          CameraStationErrorCode.CAPTURE_SESSION_INVALID_STATE,
          'EXISTING_MEMBER capture session requires memberId and forbids draftReference.',
        );
      }
    } else if (!dto.draftReference || dto.memberId !== undefined) {
      throwStationError(
        HttpStatus.BAD_REQUEST,
        CameraStationErrorCode.CAPTURE_SESSION_INVALID_STATE,
        'ONBOARDING_DRAFT capture session requires draftReference and forbids memberId.',
      );
    }

    const midStation = this.stations.get(stationId);
    if (!midStation) {
      throwStationError(
        HttpStatus.CONFLICT,
        CameraStationErrorCode.CAPTURE_SESSION_INVALID_STATE,
        'Station must have an active ENROLL_CAPTURE grant before creating a capture session.',
      );
    }

    await this.reconcileStationGrantSessions(midStation);

    const commitNow = this.now();
    this.cleanup(commitNow);
    this.assertCallerSessionNotExpired(deskSession, commitNow);

    const station = this.stations.get(stationId);
    if (!station || !this.isStationOwned(station)) {
      throwStationError(
        HttpStatus.CONFLICT,
        CameraStationErrorCode.CAPTURE_SESSION_INVALID_STATE,
        'Station has no active owner or grant.',
      );
    }

    this.assertDeskOwnershipOrExplicitAdmin(station, deskSession, false);

    const activeGrant = station.activeGrantId
      ? (this.grantsById.get(station.activeGrantId) ?? null)
      : null;
    if (
      !activeGrant ||
      commitNow >= activeGrant.expiresAtMs ||
      station.revision !== activeGrant.revision
    ) {
      throwStationError(
        HttpStatus.CONFLICT,
        CameraStationErrorCode.CAPTURE_SESSION_INVALID_STATE,
        'Station must have an active camera grant before opening a capture session.',
      );
    }

    if (
      !entryStation ||
      station.stationInstanceId !== entryInstanceId ||
      entryGrantId !== activeGrant.grantId ||
      entryGrantRevision !== activeGrant.revision
    ) {
      throwStationError(
        HttpStatus.CONFLICT,
        CameraStationErrorCode.CAPTURE_SESSION_INVALID_STATE,
        'Station grant changed while capture-session request was in flight.',
      );
    }

    if (
      !cameraGrantAllowsOperation(
        activeGrant.purpose,
        CameraGrantPurpose.ENROLL_CAPTURE,
      )
    ) {
      throwStationError(
        HttpStatus.FORBIDDEN,
        CameraStationErrorCode.CAMERA_GRANT_PURPOSE_MISMATCH,
        'Active station grant is not authorized for ENROLL_CAPTURE.',
      );
    }

    if (station.activeCommitPermit && !station.activeCommitPermit.released) {
      throwStationError(
        HttpStatus.CONFLICT,
        CameraStationErrorCode.CAPTURE_SESSION_INVALID_STATE,
        'Camera đang hoàn tất lượt check-in. Vui lòng thử mở phiên chụp sau giây lát.',
      );
    }
    // Fence scans/challenges started before this capture, even after capture finishes.
    station.captureGeneration += 1;
    if (station.activeCaptureSessionId) {
      const previous = this.captureSessions.get(station.activeCaptureSessionId);
      if (previous) {
        previous.status = EnrollmentCaptureSessionStatus.CANCELLED;
        this.captureSessions.delete(previous.captureSessionId);
        this.purgeArtifactsForCaptureSession(
          stationId,
          previous.captureSessionId,
        );
      } else {
        this.purgeArtifactsForCaptureSession(stationId);
      }
      station.activeCaptureSessionId = null;
    }

    if (this.captureSessions.size >= this.rules.maxCaptureSessions) {
      throwStationError(
        HttpStatus.SERVICE_UNAVAILABLE,
        CameraStationErrorCode.CAPTURE_SESSION_CAPACITY_REACHED,
        'Maximum active enrollment capture sessions reached.',
      );
    }

    const consentConfirmed = dto.consentConfirmed === true;
    const consentVersion = (
      dto.consentVersion ?? FACE_ENROLLMENT_MODEL_SPEC.defaultConsentVersion
    ).trim();

    const session: InternalCaptureSession = {
      captureSessionId: randomUUID(),
      stationId,
      stationInstanceId: station.stationInstanceId,
      grantId: activeGrant.grantId,
      grantRevision: activeGrant.revision,
      pairingGeneration: activeGrant.pairingGeneration,
      actorId: deskSession.userId,
      deskSessionId: deskSession.sessionId,
      targetType: dto.targetType,
      memberId: dto.memberId ?? null,
      draftReference: dto.draftReference ?? null,
      targetSampleCount:
        dto.targetSampleCount ?? this.rules.defaultEnrollmentSampleCount,
      receivedSampleCount: 0,
      acceptedPoses: [],
      consentConfirmed,
      consentConfirmedAtMs: consentConfirmed ? commitNow : null,
      consentVersion,
      outcomeSummary: null,
      status: EnrollmentCaptureSessionStatus.OPEN,
      createdAtMs: commitNow,
      expiresAtMs: commitNow + this.rules.captureSessionTtlMs,
    };

    this.captureSessions.set(session.captureSessionId, session);
    station.activeCaptureSessionId = session.captureSessionId;
    station.lastActivityAtMs = commitNow;

    return this.toCaptureMetadata(session);
  }

  async cancelEnrollmentCaptureSession(
    stationId: string,
    captureSessionId: string,
    user: AuthUser,
  ): Promise<EnrollmentCaptureSessionMetadata> {
    const startNow = this.now();
    this.cleanup(startNow);
    const deskSession = await this.verifyActiveStaffSession(user);

    const midStation = this.stations.get(stationId);
    if (midStation) {
      await this.reconcileStationGrantSessions(midStation);
    }

    const commitNow = this.now();
    this.cleanup(commitNow);
    this.assertCallerSessionNotExpired(deskSession, commitNow);

    const station = this.stations.get(stationId);
    if (!station || !this.isStationOwned(station)) {
      throwStationError(
        HttpStatus.NOT_FOUND,
        CameraStationErrorCode.CAPTURE_SESSION_NOT_FOUND,
        'Capture session not found.',
      );
    }

    this.assertDeskOwnershipOrExplicitAdmin(station, deskSession, false);

    const capture = this.captureSessions.get(captureSessionId);
    if (
      !capture ||
      capture.stationId !== stationId ||
      capture.stationInstanceId !== station.stationInstanceId ||
      capture.status !== EnrollmentCaptureSessionStatus.OPEN ||
      commitNow >= capture.expiresAtMs ||
      station.activeGrantId !== capture.grantId
    ) {
      throwStationError(
        HttpStatus.NOT_FOUND,
        CameraStationErrorCode.CAPTURE_SESSION_NOT_FOUND,
        'Capture session not found.',
      );
    }

    capture.status = EnrollmentCaptureSessionStatus.CANCELLED;
    if (station.activeCaptureSessionId === captureSessionId) {
      station.activeCaptureSessionId = null;
    }
    this.captureSessions.delete(captureSessionId);
    this.purgeArtifactsForCaptureSession(stationId, captureSessionId);

    return this.toCaptureMetadata(capture);
  }

  async phoneHeartbeat(
    dto: CameraPhoneHeartbeatRequest,
    rawGrantToken: string | undefined,
    user: AuthUser,
  ): Promise<CameraPhoneStationState> {
    const { grant, station, now } = await this.verifyPhoneGrant(
      user,
      rawGrantToken,
      {
        stationId: dto.stationId,
        deviceId: dto.deviceId,
      },
    );

    if (
      dto.cameraState &&
      cameraGrantAllowsOperation(grant.purpose, CameraGrantPurpose.SCAN)
    )
      station.cameraState = dto.cameraState;
    grant.lastSeenAtMs = now;
    station.lastSeenAtMs = now;
    station.lastActivityAtMs = now;

    const rawCapture =
      cameraGrantAllowsOperation(
        grant.purpose,
        CameraGrantPurpose.ENROLL_CAPTURE,
      ) && station.activeCaptureSessionId
        ? (this.captureSessions.get(station.activeCaptureSessionId) ?? null)
        : null;
    const capture =
      rawCapture &&
      rawCapture.stationId === station.stationId &&
      rawCapture.grantId === grant.grantId &&
      rawCapture.grantRevision === grant.revision &&
      rawCapture.status === EnrollmentCaptureSessionStatus.OPEN &&
      now < rawCapture.expiresAtMs
        ? rawCapture
        : null;

    return {
      stationId: station.stationId,
      online: true,
      grant: this.toGrantSummary(grant),
      activeCaptureAssignment: capture
        ? this.toPhoneCaptureAssignment(capture)
        : null,
    };
  }

  async phoneDisconnect(
    dto: CameraPhoneDisconnectRequest,
    rawGrantToken: string | undefined,
    user: AuthUser,
  ): Promise<CameraStationRevokeResponse> {
    const { grant, station } = await this.verifyPhoneGrant(
      user,
      rawGrantToken,
      {
        stationId: dto.stationId,
        deviceId: dto.deviceId,
      },
    );

    await this.awaitStationCommitDrainBeforeInvalidation(station);
    this.assertServiceActive();
    const disconnectNow = this.now();

    station.revokeSequence += 1;
    this.revokeGrantInternal(grant, station, disconnectNow, 'REVOKED');

    return {
      stationId: station.stationId,
      revoked: true,
      revision: station.revision,
      revokedAt: new Date(disconnectNow).toISOString(),
    };
  }

  async issueChallenge(
    dto: IssueCameraChallengeRequest,
    rawGrantToken: string | undefined,
    user: AuthUser,
  ): Promise<CameraChallengeIssuedResponse> {
    const { grant, station, now } = await this.verifyPhoneGrant(
      user,
      rawGrantToken,
      {
        stationId: dto.stationId,
        deviceId: dto.deviceId,
        requiredPurpose: dto.purpose,
      },
    );

    if (dto.purpose === CameraGrantPurpose.SCAN)
      this.assertStationScanningSync(station, now);
    let boundCaptureSessionId: string | null = null;
    if (dto.purpose === CameraGrantPurpose.ENROLL_CAPTURE) {
      const targetCaptureId =
        dto.captureSessionId ?? station.activeCaptureSessionId;
      if (!targetCaptureId) {
        throwStationError(
          HttpStatus.CONFLICT,
          CameraStationErrorCode.CAPTURE_SESSION_INVALID_STATE,
          'An open enrollment capture session is required before requesting an ENROLL_CAPTURE challenge.',
        );
      }
      const capture = this.captureSessions.get(targetCaptureId);
      if (
        !capture ||
        capture.stationId !== station.stationId ||
        capture.stationInstanceId !== station.stationInstanceId ||
        capture.grantId !== grant.grantId ||
        capture.grantRevision !== grant.revision ||
        capture.status !== EnrollmentCaptureSessionStatus.OPEN ||
        now >= capture.expiresAtMs
      ) {
        throwStationError(
          HttpStatus.CONFLICT,
          CameraStationErrorCode.CAPTURE_SESSION_INVALID_STATE,
          'Enrollment capture session is no longer open.',
        );
      }
      boundCaptureSessionId = capture.captureSessionId;
    } else if (dto.captureSessionId !== undefined) {
      throwStationError(
        HttpStatus.BAD_REQUEST,
        CameraStationErrorCode.CHALLENGE_BINDING_MISMATCH,
        'SCAN challenges cannot bind an enrollment captureSessionId.',
      );
    }

    let activeForGrant = 0;
    for (const [hashHex, item] of this.challengesByHashHex) {
      if (now >= item.expiresAtMs) {
        this.challengesByHashHex.delete(hashHex);
        continue;
      }
      if (item.grantId === grant.grantId && item.consumedRequestId === null) {
        activeForGrant += 1;
      }
    }
    if (activeForGrant >= this.rules.maxActiveChallengesPerGrant) {
      throwStationError(
        HttpStatus.TOO_MANY_REQUESTS,
        CameraStationErrorCode.CHALLENGE_CAPACITY_REACHED,
        'Too many active challenges for this camera grant.',
      );
    }
    if (this.challengesByHashHex.size >= this.rules.maxChallengesGlobal) {
      throwStationError(
        HttpStatus.SERVICE_UNAVAILABLE,
        CameraStationErrorCode.CHALLENGE_CAPACITY_REACHED,
        'Maximum global camera challenges reached.',
      );
    }

    grant.lastSeenAtMs = now;
    station.lastSeenAtMs = now;
    station.lastActivityAtMs = now;

    const rawChallengeToken = generateOpaqueToken(
      'cc_',
      this.rules.challengeTokenEntropyBytes,
    );
    const tokenHash = sha256Buffer(rawChallengeToken);
    const tokenHashHex = tokenHash.toString('hex');
    const expiresAtMs = now + this.rules.challengeTtlMs;

    const record: InternalChallengeRecord = {
      challengeId: randomUUID(),
      tokenHash,
      tokenHashHex,
      grantId: grant.grantId,
      stationId: grant.stationId,
      stationInstanceId: grant.stationInstanceId,
      grantRevision: grant.revision,
      pairingGeneration: grant.pairingGeneration,
      purpose: dto.purpose,
      captureGeneration: station.captureGeneration,
      captureSessionId: boundCaptureSessionId,
      createdAtMs: now,
      expiresAtMs,
      consumedRequestId: null,
    };

    this.challengesByHashHex.set(tokenHashHex, record);

    return {
      challengeId: record.challengeId,
      challengeToken: rawChallengeToken,
      stationId: record.stationId,
      grantRevision: record.grantRevision,
      purpose: record.purpose,
      captureSessionId: record.captureSessionId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      ttlSeconds: Math.floor(this.rules.challengeTtlMs / 1000),
    };
  }

  /**
   * Fast pre-stream validation of caller staff session and raw x-camera-grant header
   * before reading multipart upload bytes from the socket.
   */
  async precheckPhoneGrantHeaderOrThrow(
    rawGrantToken: string | undefined,
    user: AuthUser,
    requiredPurpose: CameraGrantPurpose,
  ): Promise<void> {
    const startNow = this.now();
    this.cleanup(startNow);
    const phoneSession = await this.verifyActiveStaffSession(user);
    const checkNow = this.now();
    this.cleanup(checkNow);
    this.assertCallerSessionNotExpired(phoneSession, checkNow);

    if (typeof rawGrantToken !== 'string' || !rawGrantToken.trim()) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REQUIRED,
        `Missing ${CAMERA_GRANT_HEADER} header.`,
      );
    }
    const token = rawGrantToken.trim();
    if (
      token.length < this.rules.minGrantTokenLength ||
      token.length > this.rules.maxGrantTokenLength ||
      !/^[A-Za-z0-9_-]+$/.test(token)
    ) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_INVALID,
        'Invalid camera grant token.',
      );
    }

    const presentedHash = sha256Buffer(token);
    const presentedHex = presentedHash.toString('hex');
    const preGrant = this.grantsByHashHex.get(presentedHex);
    if (!preGrant || !timingSafeEqual(presentedHash, preGrant.tokenHash)) {
      const tombstone = this.tokenTombstones.get(presentedHex);
      if (tombstone && checkNow < tombstone.expiresAtMs) {
        throwStationError(
          HttpStatus.UNAUTHORIZED,
          tombstone.reason === 'EXPIRED'
            ? CameraStationErrorCode.CAMERA_GRANT_EXPIRED
            : CameraStationErrorCode.CAMERA_GRANT_REVOKED,
          tombstone.reason === 'EXPIRED'
            ? 'Camera grant has expired.'
            : 'Camera grant has been revoked or superseded.',
        );
      }
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_INVALID,
        'Invalid camera grant token.',
      );
    }
    if (checkNow >= preGrant.expiresAtMs) {
      this.revokeGrantInternal(
        preGrant,
        this.stations.get(preGrant.stationId),
        checkNow,
        'EXPIRED',
      );
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_EXPIRED,
        'Camera grant has expired.',
      );
    }
    if (
      phoneSession.userId !== preGrant.actorId ||
      phoneSession.sessionId !== preGrant.phoneSessionId
    ) {
      throwStationError(
        HttpStatus.FORBIDDEN,
        CameraStationErrorCode.CAMERA_GRANT_SESSION_MISMATCH,
        'Authenticated phone session does not match camera grant binding.',
      );
    }
    if (!cameraGrantAllowsOperation(preGrant.purpose, requiredPurpose)) {
      throwStationError(
        HttpStatus.FORBIDDEN,
        CameraStationErrorCode.CAMERA_GRANT_PURPOSE_MISMATCH,
        `Camera grant purpose ${preGrant.purpose} cannot perform ${requiredPurpose}.`,
      );
    }
  }

  getAuthoritativeCaptureTarget(
    context: VerifiedGrantContext,
  ): AuthoritativeCaptureTarget {
    const now = this.now();
    this.assertServiceActive();
    const grant = this.grantsById.get(context.grantId);
    const station = this.stations.get(context.stationId);
    if (
      !grant ||
      !station ||
      station.stationInstanceId !== context.stationInstanceId ||
      station.activeGrantId !== grant.grantId ||
      station.revision !== context.grantRevision ||
      grant.pairingGeneration !== context.pairingGeneration ||
      now >= grant.expiresAtMs
    ) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Camera grant was revoked, replaced, or expired.',
      );
    }
    const capture = this.assertOpenCaptureSessionSync(
      context.captureSessionId,
      station,
      grant,
      now,
    );
    return {
      captureSessionId: capture.captureSessionId,
      stationId: capture.stationId,
      grantId: capture.grantId,
      grantRevision: capture.grantRevision,
      actorId: capture.actorId,
      deskSessionId: capture.deskSessionId,
      phoneSessionId: context.phoneSessionId,
      targetType: capture.targetType,
      memberId: capture.memberId,
      draftReference: capture.draftReference,
      targetSampleCount: capture.targetSampleCount,
      consentConfirmed: capture.consentConfirmed,
      consentConfirmedAtMs: capture.consentConfirmedAtMs,
      consentVersion: capture.consentVersion,
      expiresAtMs: capture.expiresAtMs,
    };
  }

  /**
   * Revalidates live grant, open capture session, and BOTH DB auth sessions after
   * long-running async work (Python ONNX inference or private storage uploads).
   */
  async reverifyCaptureOperationAfterAsyncWork(
    context: VerifiedGrantContext,
  ): Promise<void> {
    const grant = this.grantsById.get(context.grantId);
    if (!grant) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Camera grant was revoked while operation was in flight.',
      );
    }
    await this.assertGrantStillCurrentAfterAsync({
      grantId: context.grantId,
      tokenHashHex: grant.tokenHashHex,
      tokenHash: grant.tokenHash,
      stationId: context.stationId,
      stationInstanceId: context.stationInstanceId,
      expectedRevision: context.grantRevision,
      expectedPairingGeneration: context.pairingGeneration,
      actorId: context.actorId,
      deskSessionId: context.deskSessionId,
      phoneSessionId: context.phoneSessionId,
      purpose: context.purpose,
      captureSessionId: context.captureSessionId,
    });
    this.assertCaptureOperationStillCurrentSync(context);
  }

  /**
   * Synchronous pre-commit check invoked inside the PostgreSQL `$transaction` right
   * before committing enrollment/draft state so any concurrent desk revoke, cancel,
   * replacement, or expiry aborts the DB transaction cleanly.
   */
  assertCaptureOperationStillCurrentSync(context: VerifiedGrantContext): void {
    const now = this.now();
    this.assertServiceActive();
    const grant = this.grantsById.get(context.grantId);
    const station = this.stations.get(context.stationId);
    if (!grant || now >= grant.expiresAtMs) {
      if (grant) {
        this.revokeGrantInternal(grant, station, now, 'EXPIRED');
      }
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        grant
          ? CameraStationErrorCode.CAMERA_GRANT_EXPIRED
          : CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Camera grant was revoked or expired before commit.',
      );
    }
    if (
      !station ||
      station.stationInstanceId !== context.stationInstanceId ||
      station.activeGrantId !== grant.grantId ||
      station.revision !== context.grantRevision ||
      station.pairingGeneration !== context.pairingGeneration ||
      station.ownerActorId !== context.actorId ||
      station.ownerDeskSessionId !== context.deskSessionId
    ) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Camera grant or station ownership changed before commit.',
      );
    }
    this.assertOpenCaptureSessionSync(
      context.captureSessionId,
      station,
      grant,
      now,
    );
    const replay = this.replayEntries.get(context.requestId);
    if (
      !replay ||
      replay.operationId !== context.operationId ||
      replay.state !== 'IN_FLIGHT'
    ) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Camera operation reservation was invalidated before commit.',
      );
    }
  }

  /**
   * Revalidates live SCAN grant, station revision, and BOTH DB auth sessions after
   * async work (Sharp decode, index refresh, or Python ONNX inference).
   */
  async reverifyScanOperationAfterAsyncWork(
    context: VerifiedGrantContext,
  ): Promise<void> {
    const grant = this.grantsById.get(context.grantId);
    if (!grant) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Camera grant was revoked while scan was in flight.',
      );
    }
    await this.assertGrantStillCurrentAfterAsync({
      grantId: context.grantId,
      tokenHashHex: grant.tokenHashHex,
      tokenHash: grant.tokenHash,
      stationId: context.stationId,
      stationInstanceId: context.stationInstanceId,
      expectedRevision: context.grantRevision,
      expectedPairingGeneration: context.pairingGeneration,
      actorId: context.actorId,
      deskSessionId: context.deskSessionId,
      phoneSessionId: context.phoneSessionId,
      purpose: CameraGrantPurpose.SCAN,
      captureSessionId: null,
    });
    this.assertScanOperationStillCurrentSync(context);
  }

  /**
   * Synchronous pre-commit check invoked inside the PostgreSQL `$transaction` right
   * before committing a P5 scan check-in or durable operation record so any concurrent
   * desk revoke, pairing replacement, phone disconnect, or expiry aborts cleanly.
   */
  assertScanOperationStillCurrentSync(context: VerifiedGrantContext): void {
    const now = this.now();
    this.assertServiceActive();
    const grant = this.grantsById.get(context.grantId);
    const station = this.stations.get(context.stationId);
    if (!grant || now >= grant.expiresAtMs) {
      if (grant) {
        this.revokeGrantInternal(grant, station, now, 'EXPIRED');
      }
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        grant
          ? CameraStationErrorCode.CAMERA_GRANT_EXPIRED
          : CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Camera grant was revoked or expired before commit.',
      );
    }
    if (!cameraGrantAllowsOperation(grant.purpose, CameraGrantPurpose.SCAN)) {
      throwStationError(
        HttpStatus.FORBIDDEN,
        CameraStationErrorCode.CAMERA_GRANT_PURPOSE_MISMATCH,
        'Camera grant purpose is not SCAN.',
      );
    }
    if (
      !station ||
      station.stationInstanceId !== context.stationInstanceId ||
      station.activeGrantId !== grant.grantId ||
      station.revision !== context.grantRevision ||
      station.pairingGeneration !== context.pairingGeneration ||
      station.ownerActorId !== context.actorId ||
      station.ownerDeskSessionId !== context.deskSessionId
    ) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Camera grant or station ownership changed before commit.',
      );
    }
    this.assertStationScanningSync(station, now, context.captureGeneration);
    if (
      station.closingForInvalidation &&
      station.activeCommitPermit?.operationId !== context.operationId
    ) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Camera station is revoking or replacing its active grant.',
      );
    }
    const replay = this.replayEntries.get(context.requestId);
    if (
      !replay ||
      replay.operationId !== context.operationId ||
      replay.state !== 'IN_FLIGHT'
    ) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Camera scan operation reservation was invalidated before commit.',
      );
    }
  }

  /**
   * Acquires an explicit, bounded, released-on-all-paths station commit permit as the
   * final synchronous step inside `$transaction` immediately before PostgreSQL `COMMIT`.
   *
   * Linearization invariant:
   * - If desk revoke / pairing replacement / phone disconnect began BEFORE this call,
   *   this call throws 401 inside `$transaction`, rolling back all business & durable rows.
   * - Once this call succeeds, any concurrent revoke / replacement / disconnect waits on
   *   `awaitStationCommitDrainBeforeInvalidation` and cannot return success until PostgreSQL
   *   finishes `COMMIT` (or rolls back) and `executeProtectedOperation` releases the permit.
   */
  acquireScanCommitPermitSync(
    context: VerifiedGrantContext,
  ): StationCommitPermitHandle {
    this.assertScanOperationStillCurrentSync(context);
    const now = this.now();
    const station = this.stations.get(context.stationId)!;
    const replay = this.replayEntries.get(
      context.requestId,
    ) as InternalReplayInFlight;

    if (station.activeCommitPermit && !station.activeCommitPermit.released) {
      if (now >= station.activeCommitPermit.expiresAtMs) {
        this.releaseCommitPermitInternal(station, station.activeCommitPermit);
      } else if (
        station.activeCommitPermit.operationId === context.operationId
      ) {
        const existing = station.activeCommitPermit;
        return {
          permitId: existing.permitId,
          markCommitted: () => {
            if (!existing.released) existing.committed = true;
          },
          release: () => this.releaseCommitPermitInternal(station, existing),
        };
      } else {
        throwStationError(
          HttpStatus.UNAUTHORIZED,
          CameraStationErrorCode.CAMERA_GRANT_REVOKED,
          'Another scan commit is already finalizing on this station.',
        );
      }
    }

    if (station.closingForInvalidation) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Camera station grant is closing for revocation.',
      );
    }

    const permitId = randomUUID();
    const expiresAtMs = now + MAX_SCAN_COMMIT_PERMIT_MS;
    const permit: InternalStationCommitPermit = {
      permitId,
      operationId: context.operationId,
      requestId: context.requestId,
      grantId: context.grantId,
      grantRevision: context.grantRevision,
      pairingGeneration: context.pairingGeneration,
      startedAtMs: now,
      expiresAtMs,
      committed: false,
      released: false,
      waiters: [],
      timeoutHandle: setTimeout(() => {
        this.releaseCommitPermitInternal(station, permit);
      }, MAX_SCAN_COMMIT_PERMIT_MS),
    };
    permit.timeoutHandle.unref?.();

    station.activeCommitPermit = permit;
    replay.commitPermit = permit;

    return {
      permitId,
      markCommitted: () => {
        if (!permit.released) {
          permit.committed = true;
        }
      },
      release: () => {
        this.releaseCommitPermitInternal(station, permit);
      },
    };
  }

  /**
   * Resolves the active in-flight `VerifiedGrantContext` for `(stationId, requestId)` and
   * acquires its bounded station commit permit when `FaceScanV2Service` is invoked directly.
   */
  acquireScanCommitPermitByRequestSync(
    stationId: string,
    requestId: string,
  ): StationCommitPermitHandle {
    const replay = this.replayEntries.get(requestId);
    const grant = replay ? this.grantsById.get(replay.grantId) : undefined;
    if (
      !replay ||
      replay.state !== 'IN_FLIGHT' ||
      replay.stationId !== stationId ||
      replay.purpose !== CameraGrantPurpose.SCAN ||
      !grant
    ) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Camera scan operation reservation is no longer active.',
      );
    }

    return this.acquireScanCommitPermitSync({
      operationId: replay.operationId,
      requestId: replay.requestId,
      grantId: grant.grantId,
      stationId: grant.stationId,
      stationInstanceId: replay.stationInstanceId,
      grantRevision: replay.grantRevision,
      pairingGeneration: replay.pairingGeneration,
      captureGeneration: replay.captureGeneration,
      actorId: grant.actorId,
      deskSessionId: grant.deskSessionId,
      phoneSessionId: grant.phoneSessionId,
      deviceId: grant.deviceId,
      purpose: CameraGrantPurpose.SCAN,
      captureSessionId: null,
      payloadDigest: replay.payloadDigest,
    });
  }

  clearCapturedDraftSessionIfMatching(params: {
    draftReference: string;
    actorId: string;
    deskSessionId?: string | null;
  }): void {
    for (const [captureId, capture] of this.captureSessions) {
      if (
        capture.targetType === EnrollmentCaptureTargetType.ONBOARDING_DRAFT &&
        capture.draftReference === params.draftReference &&
        capture.actorId === params.actorId &&
        (!params.deskSessionId ||
          capture.deskSessionId === params.deskSessionId)
      ) {
        const station = this.stations.get(capture.stationId);
        if (station?.activeCaptureSessionId === captureId) {
          station.activeCaptureSessionId = null;
        }
        this.captureSessions.delete(captureId);
        this.purgeArtifactsForCaptureSession(capture.stationId, captureId);
      }
    }
  }

  async verifyScanRoutePreconditions(
    dto: { stationId: string; deviceId: string },
    rawGrantToken: string | undefined,
    user: AuthUser,
  ): Promise<void> {
    await this.verifyPhoneGrant(user, rawGrantToken, {
      stationId: dto.stationId,
      deviceId: dto.deviceId,
      requiredPurpose: CameraGrantPurpose.SCAN,
    });
  }

  /**
   * Internal challenge/replay execution primitive for future P4/P5 handlers.
   * Not exposed as a public test endpoint.
   *
   * Guarantees:
   * - Grant, device, purpose, station revision, fresh expiry, and BOTH bound DB sessions are verified
   *   AFTER every async lookup and IMMEDIATELY BEFORE returning cached replay responses or committing.
   * - Server computes canonical SHA-256 payload digest over raw frame bytes; never stores JPEG bytes.
   * - Challenge is reserved at-most-once synchronously before async execution.
   * - Identical concurrent or sequential (requestId + grant + challenge + server digest) runs callback once.
   * - Changed payload or cross-grant requestId is rejected.
   * - Post-completion guard ensures a callback or duplicate joiner whose grant was revoked, replaced,
   *   or expired while in flight cannot return, publish to desk state, cache, or delete newer entries.
   */
  async executeProtectedOperation<TResult>(
    input: ProtectedCameraExecutionInput,
    callback: (context: VerifiedGrantContext) => Promise<TResult>,
    options?: {
      onCommitPublishScanResult?: (result: TResult) => CameraScanResult | null;
      onCommitCaptureOutcome?: (result: TResult) => {
        receivedSampleCount: number;
        acceptedPoses: EnrollmentCapturePose[];
        outcomeSummary: EnrollmentCaptureOutcomeSummary;
      } | null;
      validateReplayResult?: (
        result: TResult,
        context: VerifiedGrantContext,
      ) => Promise<void>;
    },
  ): Promise<TResult> {
    const { grant, station, now } = await this.verifyPhoneGrant(
      input.user,
      input.rawGrantToken,
      {
        stationId: input.stationId,
        deviceId: input.deviceId,
        requiredPurpose: input.purpose,
      },
    );

    if (
      input.payload.purpose !== input.purpose ||
      input.payload.stationId !== input.stationId ||
      (input.payload.captureSessionId ?? null) !==
        (input.captureSessionId ?? null)
    ) {
      throwStationError(
        HttpStatus.BAD_REQUEST,
        CameraStationErrorCode.CHALLENGE_BINDING_MISMATCH,
        'Canonical payload metadata does not match operation binding.',
      );
    }

    const payloadDigest = this.computeCanonicalPayloadDigest(input.payload);
    const presentedChallengeHash = sha256Buffer(input.challengeToken);
    const presentedChallengeHex = presentedChallengeHash.toString('hex');

    let existingReplay = this.replayEntries.get(input.requestId);
    if (
      existingReplay &&
      existingReplay.state === 'COMPLETED' &&
      now >= existingReplay.expiresAtMs
    ) {
      this.replayEntries.delete(input.requestId);
      existingReplay = undefined;
    }

    if (existingReplay) {
      if (
        existingReplay.grantId !== grant.grantId ||
        existingReplay.grantRevision !== grant.revision ||
        existingReplay.pairingGeneration !== grant.pairingGeneration ||
        existingReplay.stationInstanceId !== station.stationInstanceId
      ) {
        throwStationError(
          HttpStatus.CONFLICT,
          CameraStationErrorCode.REPLAY_GRANT_MISMATCH,
          'requestId belongs to a different or superseded camera grant.',
        );
      }

      if (
        existingReplay.stationId !== input.stationId ||
        existingReplay.purpose !== input.purpose ||
        existingReplay.captureSessionId !== (input.captureSessionId ?? null)
      ) {
        throwStationError(
          HttpStatus.CONFLICT,
          CameraStationErrorCode.CHALLENGE_BINDING_MISMATCH,
          'requestId binding does not match station, purpose, or capture session.',
        );
      }

      if (
        !timingSafeEqual(
          presentedChallengeHash,
          existingReplay.challengeTokenHash,
        )
      ) {
        throwStationError(
          HttpStatus.CONFLICT,
          CameraStationErrorCode.CHALLENGE_BINDING_MISMATCH,
          'Challenge token does not match the original request reservation.',
        );
      }

      if (existingReplay.payloadDigest !== payloadDigest) {
        throwStationError(
          HttpStatus.CONFLICT,
          CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
          'Replay request payload differs from the original server-computed digest.',
        );
      }

      if (input.purpose === CameraGrantPurpose.ENROLL_CAPTURE) {
        if (existingReplay.state === 'COMPLETED') {
          this.assertReplayableCaptureSessionSync(
            input.captureSessionId ?? null,
            station,
            grant,
            now,
          );
        } else {
          this.assertOpenCaptureSessionSync(
            input.captureSessionId ?? null,
            station,
            grant,
            now,
          );
        }
      }

      const replayContext: VerifiedGrantContext = {
        operationId: existingReplay.operationId,
        requestId: existingReplay.requestId,
        grantId: grant.grantId,
        stationId: grant.stationId,
        stationInstanceId: station.stationInstanceId,
        grantRevision: grant.revision,
        pairingGeneration: grant.pairingGeneration,
        actorId: grant.actorId,
        deskSessionId: grant.deskSessionId,
        phoneSessionId: grant.phoneSessionId,
        deviceId: grant.deviceId,
        purpose: input.purpose,
        captureGeneration: existingReplay.captureGeneration,
        captureSessionId: input.captureSessionId ?? null,
        payloadDigest,
      };

      if (existingReplay.state === 'COMPLETED') {
        await this.assertGrantStillCurrentAfterAsync({
          grantId: grant.grantId,
          tokenHashHex: grant.tokenHashHex,
          tokenHash: grant.tokenHash,
          stationId: station.stationId,
          stationInstanceId: station.stationInstanceId,
          expectedRevision: grant.revision,
          expectedPairingGeneration: grant.pairingGeneration,
          actorId: grant.actorId,
          deskSessionId: grant.deskSessionId,
          phoneSessionId: grant.phoneSessionId,
          purpose: input.purpose,
          captureSessionId: input.captureSessionId ?? null,
          allowCapturedForReplay: true,
        });

        const freshnessValidator =
          options?.validateReplayResult ??
          (existingReplay.validateReplayFreshness as
            | ((res: TResult, ctx: VerifiedGrantContext) => Promise<void>)
            | null);

        if (freshnessValidator) {
          try {
            await freshnessValidator(
              existingReplay.result as TResult,
              replayContext,
            );
          } catch (freshnessErr) {
            if (
              this.replayEntries.get(input.requestId)?.operationId ===
              existingReplay.operationId
            ) {
              this.replayEntries.delete(input.requestId);
            }
            throw freshnessErr;
          }
        }

        const { now: postFreshNow } = this.assertGrantCurrentSync({
          grantId: grant.grantId,
          tokenHashHex: grant.tokenHashHex,
          presentedHash: grant.tokenHash,
          stationId: station.stationId,
          stationInstanceId: station.stationInstanceId,
          expectedRevision: grant.revision,
          expectedPairingGeneration: grant.pairingGeneration,
        });

        const liveReplay = this.replayEntries.get(input.requestId);
        if (
          !liveReplay ||
          liveReplay.operationId !== existingReplay.operationId ||
          liveReplay.state !== 'COMPLETED' ||
          postFreshNow >= liveReplay.expiresAtMs
        ) {
          throwStationError(
            HttpStatus.UNAUTHORIZED,
            CameraStationErrorCode.CAMERA_GRANT_REVOKED,
            'Camera grant or replay reservation was invalidated before replay completion.',
          );
        }

        return existingReplay.result as TResult;
      }

      const joinedOperationId = existingReplay.operationId;
      const awaited = (await existingReplay.promise) as TResult;
      await this.assertGrantStillCurrentAfterAsync({
        grantId: grant.grantId,
        tokenHashHex: grant.tokenHashHex,
        tokenHash: grant.tokenHash,
        stationId: station.stationId,
        stationInstanceId: station.stationInstanceId,
        expectedRevision: grant.revision,
        expectedPairingGeneration: grant.pairingGeneration,
        actorId: grant.actorId,
        deskSessionId: grant.deskSessionId,
        phoneSessionId: grant.phoneSessionId,
        purpose: input.purpose,
        captureSessionId: input.captureSessionId ?? null,
        allowCapturedForReplay: true,
      });

      if (options?.validateReplayResult) {
        await options.validateReplayResult(awaited, replayContext);
      }

      const { now: joinCommitNow } = this.assertGrantCurrentSync({
        grantId: grant.grantId,
        tokenHashHex: grant.tokenHashHex,
        presentedHash: grant.tokenHash,
        stationId: station.stationId,
        stationInstanceId: station.stationInstanceId,
        expectedRevision: grant.revision,
        expectedPairingGeneration: grant.pairingGeneration,
      });

      const currentReplay = this.replayEntries.get(input.requestId);
      if (
        !currentReplay ||
        currentReplay.operationId !== joinedOperationId ||
        currentReplay.state !== 'COMPLETED' ||
        joinCommitNow >= currentReplay.expiresAtMs
      ) {
        throwStationError(
          HttpStatus.UNAUTHORIZED,
          CameraStationErrorCode.CAMERA_GRANT_REVOKED,
          'Camera grant or replay reservation was invalidated before completion.',
        );
      }

      return awaited;
    }

    const challenge = this.challengesByHashHex.get(presentedChallengeHex);
    if (!challenge) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CHALLENGE_INVALID_OR_EXPIRED,
        'Camera challenge is invalid or expired.',
      );
    }

    if (challenge.consumedRequestId !== null) {
      throwStationError(
        HttpStatus.CONFLICT,
        CameraStationErrorCode.CHALLENGE_ALREADY_USED,
        'Camera challenge has already been used.',
      );
    }

    if (now >= challenge.expiresAtMs) {
      this.challengesByHashHex.delete(presentedChallengeHex);
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CHALLENGE_INVALID_OR_EXPIRED,
        'Camera challenge is invalid or expired.',
      );
    }

    if (
      challenge.grantId !== grant.grantId ||
      challenge.stationId !== grant.stationId ||
      challenge.stationInstanceId !== station.stationInstanceId ||
      challenge.grantRevision !== grant.revision ||
      challenge.pairingGeneration !== grant.pairingGeneration ||
      challenge.purpose !== input.purpose ||
      challenge.captureSessionId !== (input.captureSessionId ?? null)
    ) {
      throwStationError(
        HttpStatus.FORBIDDEN,
        CameraStationErrorCode.CHALLENGE_BINDING_MISMATCH,
        'Camera challenge binding mismatch.',
      );
    }

    if (input.purpose === CameraGrantPurpose.SCAN) {
      this.assertStationScanningSync(station, now, challenge.captureGeneration);
    }
    if (input.purpose === CameraGrantPurpose.ENROLL_CAPTURE) {
      this.assertOpenCaptureSessionSync(
        input.captureSessionId ?? null,
        station,
        grant,
        now,
      );
    }

    for (const [id, item] of this.replayEntries) {
      if (item.state === 'COMPLETED' && now >= item.expiresAtMs) {
        this.replayEntries.delete(id);
      }
    }

    let inFlightForGrant = 0;
    for (const item of this.replayEntries.values()) {
      if (item.state === 'IN_FLIGHT' && item.grantId === grant.grantId) {
        inFlightForGrant += 1;
      }
    }
    if (inFlightForGrant >= this.rules.maxInFlightPerGrant) {
      throwStationError(
        HttpStatus.TOO_MANY_REQUESTS,
        CameraStationErrorCode.REPLAY_IN_FLIGHT_CONFLICT,
        'Another camera operation is already in flight for this grant.',
      );
    }

    if (this.replayEntries.size >= this.rules.maxReplayEntriesGlobal) {
      throwStationError(
        HttpStatus.SERVICE_UNAVAILABLE,
        CameraStationErrorCode.REPLAY_CAPACITY_REACHED,
        'Maximum replay tracking capacity reached.',
      );
    }

    // Synchronous at-most-once reservation before awaiting callback.
    challenge.consumedRequestId = input.requestId;

    const operationId = randomUUID();
    const capturedGrantRevision = grant.revision;
    const capturedPairingGeneration = grant.pairingGeneration;
    const capturedStationInstanceId = station.stationInstanceId;
    const capturedTokenHash = Buffer.from(grant.tokenHash);
    const capturedTokenHashHex = grant.tokenHashHex;
    const frameCount = input.payload.frames.length;
    const totalFrameBytes = input.payload.frames.reduce(
      (sum, buf) => sum + buf.byteLength,
      0,
    );

    const requestId = input.requestId;
    const purpose = input.purpose;
    const captureSessionId = input.captureSessionId ?? null;

    const context: VerifiedGrantContext = {
      operationId,
      requestId,
      grantId: grant.grantId,
      stationId: grant.stationId,
      stationInstanceId: capturedStationInstanceId,
      grantRevision: capturedGrantRevision,
      pairingGeneration: capturedPairingGeneration,
      actorId: grant.actorId,
      deskSessionId: grant.deskSessionId,
      phoneSessionId: grant.phoneSessionId,
      deviceId: grant.deviceId,
      purpose: input.purpose,
      captureGeneration: challenge.captureGeneration,
      captureSessionId,
      payloadDigest,
    };

    const storedReplayValidator = options?.validateReplayResult
      ? (res: unknown, ctx: VerifiedGrantContext) =>
          options.validateReplayResult!(res as TResult, ctx)
      : null;

    const executionPromise = (async (): Promise<TResult> => {
      try {
        const result = await callback(context);
        if (purpose === CameraGrantPurpose.SCAN)
          this.assertStationScanningSync(
            station,
            this.now(),
            context.captureGeneration,
          );

        const inFlightAfterCallback = this.replayEntries.get(requestId);
        const heldCommitPermit =
          inFlightAfterCallback?.state === 'IN_FLIGHT'
            ? inFlightAfterCallback.commitPermit
            : null;

        let currentGrant: InternalGrantRecord;
        let currentStation: InternalStationRecord;
        let commitNow: number;

        if (
          heldCommitPermit &&
          heldCommitPermit.committed &&
          !heldCommitPermit.released
        ) {
          // PostgreSQL COMMIT succeeded while holding both DB FOR SHARE authorization locks
          // AND the station commit permit (which serializes any concurrent revoke/replace/disconnect
          // behind this finalization). Finalize synchronously before releasing the permit in `finally`.
          commitNow = this.now();
          this.assertServiceActive();
          const liveGrant = this.grantsById.get(grant.grantId);
          const liveStation = this.stations.get(station.stationId);
          if (
            !liveGrant ||
            !liveStation ||
            liveStation.stationInstanceId !== capturedStationInstanceId ||
            liveStation.activeGrantId !== liveGrant.grantId ||
            liveStation.revision !== capturedGrantRevision ||
            liveStation.pairingGeneration !== capturedPairingGeneration
          ) {
            throwStationError(
              HttpStatus.UNAUTHORIZED,
              CameraStationErrorCode.CAMERA_GRANT_REVOKED,
              'Camera grant was revoked before commit.',
            );
          }
          currentGrant = liveGrant;
          currentStation = liveStation;
        } else {
          const verifiedAfter = await this.assertGrantStillCurrentAfterAsync({
            grantId: grant.grantId,
            tokenHashHex: capturedTokenHashHex,
            tokenHash: capturedTokenHash,
            stationId: station.stationId,
            stationInstanceId: capturedStationInstanceId,
            expectedRevision: capturedGrantRevision,
            expectedPairingGeneration: capturedPairingGeneration,
            actorId: grant.actorId,
            deskSessionId: grant.deskSessionId,
            phoneSessionId: grant.phoneSessionId,
            purpose,
            captureSessionId,
          });
          currentGrant = verifiedAfter.grant;
          currentStation = verifiedAfter.station;
          commitNow = verifiedAfter.now;
        }

        const currentReplay = this.replayEntries.get(requestId);
        if (
          !currentReplay ||
          currentReplay.operationId !== operationId ||
          currentReplay.state !== 'IN_FLIGHT'
        ) {
          throwStationError(
            HttpStatus.UNAUTHORIZED,
            CameraStationErrorCode.CAMERA_GRANT_REVOKED,
            'Camera grant or replay reservation was invalidated before completion.',
          );
        }

        if (options?.onCommitPublishScanResult) {
          const scanResult = options.onCommitPublishScanResult(result);
          if (scanResult) {
            if (
              scanResult.outcome !==
                FaceRecognitionOutcomeCode.MATCHED_MEMBER &&
              scanResult.checkin !== null
            ) {
              throw new Error(
                'Invariant violation: non-matched recognition outcome must have checkin === null',
              );
            }
            if (scanResult.outcome !== FaceRecognitionOutcomeCode.NO_FACE)
              this.clearDeskScanOutcome(currentStation);
            currentStation.cameraState = CameraDeviceState.READY;
            currentStation.latestOutcome = {
              eventId: randomUUID(),
              result: scanResult,
              receivedAtMs: commitNow,
              comparisonPhotoAvailable: false,
            };
          }
        }

        if (options?.onCommitCaptureOutcome && captureSessionId) {
          const captureOutcome = options.onCommitCaptureOutcome(result);
          if (captureOutcome) {
            const liveCapture = this.captureSessions.get(captureSessionId);
            if (
              liveCapture &&
              liveCapture.stationId === currentStation.stationId &&
              liveCapture.grantId === currentGrant.grantId &&
              liveCapture.grantRevision === currentGrant.revision
            ) {
              liveCapture.status = EnrollmentCaptureSessionStatus.CAPTURED;
              liveCapture.receivedSampleCount =
                captureOutcome.receivedSampleCount;
              liveCapture.acceptedPoses = [...captureOutcome.acceptedPoses];
              liveCapture.outcomeSummary = captureOutcome.outcomeSummary;
            }
          }
        }

        currentGrant.lastSeenAtMs = commitNow;
        currentStation.lastSeenAtMs = commitNow;
        currentStation.lastActivityAtMs = commitNow;

        this.replayEntries.set(requestId, {
          state: 'COMPLETED',
          operationId,
          requestId,
          grantId: grant.grantId,
          stationId: grant.stationId,
          stationInstanceId: capturedStationInstanceId,
          grantRevision: capturedGrantRevision,
          pairingGeneration: capturedPairingGeneration,
          purpose,
          captureGeneration: context.captureGeneration,
          captureSessionId,
          challengeTokenHash: Buffer.from(presentedChallengeHash),
          payloadDigest,
          frameCount,
          totalFrameBytes,
          completedAtMs: commitNow,
          expiresAtMs: commitNow + this.rules.replayTtlMs,
          result,
          validateReplayFreshness: storedReplayValidator,
        });

        return result;
      } catch (err) {
        if (this.replayEntries.get(requestId)?.operationId === operationId) {
          this.replayEntries.delete(requestId);
        }
        throw err;
      } finally {
        const liveStation = this.stations.get(station.stationId);
        if (liveStation?.activeCommitPermit?.operationId === operationId) {
          this.releaseCommitPermitInternal(
            liveStation,
            liveStation.activeCommitPermit,
          );
        }
      }
    })();

    this.replayEntries.set(requestId, {
      state: 'IN_FLIGHT',
      operationId,
      requestId,
      grantId: grant.grantId,
      stationId: grant.stationId,
      stationInstanceId: capturedStationInstanceId,
      grantRevision: capturedGrantRevision,
      pairingGeneration: capturedPairingGeneration,
      purpose,
      captureGeneration: context.captureGeneration,
      captureSessionId,
      challengeTokenHash: Buffer.from(presentedChallengeHash),
      payloadDigest,
      frameCount,
      totalFrameBytes,
      startedAtMs: now,
      expiresAtMs: now + this.rules.replayTtlMs,
      promise: executionPromise,
      commitPermit: null,
    });

    return executionPromise;
  }

  /**
   * Maps a server CameraScanResult into the minimal phone-safe acknowledgement
   * (stripping memberIdPhotoUrl, memberId, subscriptionId, and quotaId).
   */
  toPhoneScanResponse(scan: CameraScanResult): CameraPhoneScanResponse {
    if (isMatchedCameraScanResult(scan)) {
      return {
        requestId: scan.requestId,
        stationId: scan.stationId,
        grantRevision: scan.grantRevision,
        outcome: scan.outcome,
        checkinStatus: scan.checkin.status,
        memberCode: scan.checkin.memberCode,
        memberFullName: scan.checkin.memberFullName,
        rejectionReason: scan.checkin.rejectionReason,
        message:
          scan.checkin.status === 'ACCEPTED'
            ? 'Đã ghi nhận check-in. Mời hội viên vào tập.'
            : (scan.checkin.rejectionReason ??
              'Từ chối check-in. Vui lòng liên hệ lễ tân.'),
        evaluatedAt: scan.evaluatedAt,
      };
    }

    return {
      requestId: scan.requestId,
      stationId: scan.stationId,
      grantRevision: scan.grantRevision,
      outcome: scan.outcome,
      checkinStatus: null,
      memberCode: null,
      memberFullName: null,
      rejectionReason: null,
      message: scan.message,
      evaluatedAt: scan.evaluatedAt,
    };
  }

  getDiagnosticsSnapshot(): {
    stationCount: number;
    pendingPairingCount: number;
    activeGrantCount: number;
    captureSessionCount: number;
    challengeCount: number;
    replayEntryCount: number;
    tombstoneCount: number;
  } {
    return {
      stationCount: this.stations.size,
      pendingPairingCount: this.pendingPairings.size,
      activeGrantCount: this.grantsById.size,
      captureSessionCount: this.captureSessions.size,
      challengeCount: this.challengesByHashHex.size,
      replayEntryCount: this.replayEntries.size,
      tombstoneCount: this.tokenTombstones.size,
    };
  }

  getInFlightRedeemCount(): number {
    return this.inFlightRedeems.size;
  }

  private async verifyPhoneGrant(
    user: AuthUser,
    rawGrantToken: string | undefined,
    expected: {
      stationId: string;
      deviceId: string;
      requiredPurpose?: CameraGrantPurpose;
    },
  ): Promise<{
    grant: InternalGrantRecord;
    station: InternalStationRecord;
    now: number;
  }> {
    const startNow = this.now();
    this.cleanup(startNow);
    const phoneSession = await this.verifyActiveStaffSession(user);

    const preDbNow = this.now();
    this.cleanup(preDbNow);
    this.assertCallerSessionNotExpired(phoneSession, preDbNow);

    if (typeof rawGrantToken !== 'string' || !rawGrantToken.trim()) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REQUIRED,
        `Missing ${CAMERA_GRANT_HEADER} header.`,
      );
    }

    const token = rawGrantToken.trim();
    if (
      token.length < this.rules.minGrantTokenLength ||
      token.length > this.rules.maxGrantTokenLength ||
      !/^[A-Za-z0-9_-]+$/.test(token)
    ) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_INVALID,
        'Invalid camera grant token.',
      );
    }

    const presentedHash = sha256Buffer(token);
    const presentedHex = presentedHash.toString('hex');
    const preGrant = this.grantsByHashHex.get(presentedHex);

    if (!preGrant || !timingSafeEqual(presentedHash, preGrant.tokenHash)) {
      const tombstone = this.tokenTombstones.get(presentedHex);
      if (tombstone && preDbNow < tombstone.expiresAtMs) {
        throwStationError(
          HttpStatus.UNAUTHORIZED,
          tombstone.reason === 'EXPIRED'
            ? CameraStationErrorCode.CAMERA_GRANT_EXPIRED
            : CameraStationErrorCode.CAMERA_GRANT_REVOKED,
          tombstone.reason === 'EXPIRED'
            ? 'Camera grant has expired.'
            : 'Camera grant has been revoked or superseded.',
        );
      }
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_INVALID,
        'Invalid camera grant token.',
      );
    }

    const preStation = this.stations.get(preGrant.stationId);
    if (preDbNow >= preGrant.expiresAtMs) {
      this.revokeGrantInternal(preGrant, preStation, preDbNow, 'EXPIRED');
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_EXPIRED,
        'Camera grant has expired.',
      );
    }

    if (
      !preStation ||
      preStation.stationInstanceId !== preGrant.stationInstanceId ||
      preStation.activeGrantId !== preGrant.grantId ||
      preStation.revision !== preGrant.revision ||
      preStation.pairingGeneration !== preGrant.pairingGeneration
    ) {
      this.revokeGrantInternal(preGrant, preStation, preDbNow, 'REVOKED');
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Camera grant has been superseded.',
      );
    }

    const capturedGrantId = preGrant.grantId;
    const capturedStationId = preGrant.stationId;
    const capturedStationInstanceId = preStation.stationInstanceId;
    const capturedRevision = preGrant.revision;
    const capturedPairingGeneration = preGrant.pairingGeneration;

    const bothValid = await this.areBothSessionsActiveInDb(
      preGrant.actorId,
      preGrant.deskSessionId,
      preGrant.phoneSessionId,
    );

    if (!bothValid) {
      const failNow = this.now();
      const latestGrant = this.grantsById.get(capturedGrantId);
      if (latestGrant) {
        this.revokeGrantInternal(
          latestGrant,
          this.stations.get(capturedStationId),
          failNow,
          'REVOKED',
        );
      }
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Bound authentication session or user account is no longer active.',
      );
    }

    // Revalidate current station, grant identity, revision, pairing generation, and fresh clock
    // immediately after the async two-session DB read before returning authorization.
    const verified = this.assertGrantCurrentSync({
      grantId: capturedGrantId,
      tokenHashHex: presentedHex,
      presentedHash,
      stationId: capturedStationId,
      stationInstanceId: capturedStationInstanceId,
      expectedRevision: capturedRevision,
      expectedPairingGeneration: capturedPairingGeneration,
    });

    this.assertCallerSessionNotExpired(phoneSession, verified.now);

    if (
      phoneSession.userId !== verified.grant.actorId ||
      phoneSession.sessionId !== verified.grant.phoneSessionId
    ) {
      throwStationError(
        HttpStatus.FORBIDDEN,
        CameraStationErrorCode.CAMERA_GRANT_SESSION_MISMATCH,
        'Authenticated phone session does not match camera grant binding.',
      );
    }

    if (expected.stationId !== verified.grant.stationId) {
      throwStationError(
        HttpStatus.FORBIDDEN,
        CameraStationErrorCode.CAMERA_GRANT_STATION_MISMATCH,
        'Station ID does not match camera grant binding.',
      );
    }

    if (expected.deviceId !== verified.grant.deviceId) {
      throwStationError(
        HttpStatus.FORBIDDEN,
        CameraStationErrorCode.CAMERA_GRANT_DEVICE_MISMATCH,
        'Device identifier does not match camera grant binding.',
      );
    }

    if (
      expected.requiredPurpose !== undefined &&
      !cameraGrantAllowsOperation(
        verified.grant.purpose,
        expected.requiredPurpose,
      )
    ) {
      throwStationError(
        HttpStatus.FORBIDDEN,
        CameraStationErrorCode.CAMERA_GRANT_PURPOSE_MISMATCH,
        `Camera grant purpose ${verified.grant.purpose} cannot perform ${expected.requiredPurpose}.`,
      );
    }

    return verified;
  }

  private assertGrantCurrentSync(params: {
    grantId: string;
    tokenHashHex: string;
    presentedHash: Buffer;
    stationId: string;
    stationInstanceId: string;
    expectedRevision: number;
    expectedPairingGeneration: number;
  }): {
    grant: InternalGrantRecord;
    station: InternalStationRecord;
    now: number;
  } {
    const now = this.now();
    this.assertServiceActive();
    const grantByHex = this.grantsByHashHex.get(params.tokenHashHex);
    const grantById = this.grantsById.get(params.grantId);

    if (
      !grantByHex ||
      !grantById ||
      grantByHex !== grantById ||
      grantByHex.grantId !== params.grantId ||
      !timingSafeEqual(params.presentedHash, grantByHex.tokenHash)
    ) {
      const tombstone = this.tokenTombstones.get(params.tokenHashHex);
      if (tombstone && now < tombstone.expiresAtMs) {
        throwStationError(
          HttpStatus.UNAUTHORIZED,
          tombstone.reason === 'EXPIRED'
            ? CameraStationErrorCode.CAMERA_GRANT_EXPIRED
            : CameraStationErrorCode.CAMERA_GRANT_REVOKED,
          tombstone.reason === 'EXPIRED'
            ? 'Camera grant has expired.'
            : 'Camera grant has been revoked or superseded.',
        );
      }
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Camera grant has been revoked or superseded.',
      );
    }

    const station = this.stations.get(params.stationId);
    if (now >= grantByHex.expiresAtMs) {
      this.revokeGrantInternal(grantByHex, station, now, 'EXPIRED');
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_EXPIRED,
        'Camera grant has expired.',
      );
    }

    if (
      !station ||
      station.stationInstanceId !== params.stationInstanceId ||
      station.stationInstanceId !== grantByHex.stationInstanceId ||
      station.activeGrantId !== grantByHex.grantId ||
      station.revision !== params.expectedRevision ||
      station.revision !== grantByHex.revision ||
      station.pairingGeneration !== params.expectedPairingGeneration ||
      station.pairingGeneration !== grantByHex.pairingGeneration ||
      station.ownerActorId !== grantByHex.actorId ||
      station.ownerDeskSessionId !== grantByHex.deskSessionId
    ) {
      this.revokeGrantInternal(grantByHex, station, now, 'REVOKED');
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Camera grant was revoked or superseded.',
      );
    }

    return { grant: grantByHex, station, now };
  }

  private assertStationScanningSync(
    station: InternalStationRecord,
    now: number,
    generation?: number,
  ): void {
    const capture = station.activeCaptureSessionId
      ? this.captureSessions.get(station.activeCaptureSessionId)
      : null;
    if (
      (generation !== undefined && generation !== station.captureGeneration) ||
      (capture?.status === EnrollmentCaptureSessionStatus.OPEN &&
        now < capture.expiresAtMs)
    ) {
      throwStationError(
        HttpStatus.CONFLICT,
        CameraStationErrorCode.CAPTURE_SESSION_INVALID_STATE,
        'Trạm đang chụp ảnh hồ sơ. Check-in sẽ tiếp tục khi phiên chụp kết thúc.',
      );
    }
  }

  private assertOpenCaptureSessionSync(
    captureSessionId: string | null,
    station: InternalStationRecord,
    grant: InternalGrantRecord,
    now: number,
  ): InternalCaptureSession {
    const capture = captureSessionId
      ? this.captureSessions.get(captureSessionId)
      : null;
    if (
      !capture ||
      capture.stationId !== station.stationId ||
      capture.stationInstanceId !== station.stationInstanceId ||
      capture.grantId !== grant.grantId ||
      capture.grantRevision !== grant.revision ||
      capture.status !== EnrollmentCaptureSessionStatus.OPEN ||
      now >= capture.expiresAtMs
    ) {
      throwStationError(
        HttpStatus.CONFLICT,
        CameraStationErrorCode.CAPTURE_SESSION_INVALID_STATE,
        'Enrollment capture session is not open.',
      );
    }
    return capture;
  }

  private assertReplayableCaptureSessionSync(
    captureSessionId: string | null,
    station: InternalStationRecord,
    grant: InternalGrantRecord,
    now: number,
  ): InternalCaptureSession {
    const capture = captureSessionId
      ? this.captureSessions.get(captureSessionId)
      : null;
    if (
      !capture ||
      capture.stationId !== station.stationId ||
      capture.stationInstanceId !== station.stationInstanceId ||
      capture.grantId !== grant.grantId ||
      capture.grantRevision !== grant.revision ||
      (capture.status !== EnrollmentCaptureSessionStatus.OPEN &&
        capture.status !== EnrollmentCaptureSessionStatus.CAPTURED) ||
      now >= capture.expiresAtMs
    ) {
      throwStationError(
        HttpStatus.CONFLICT,
        CameraStationErrorCode.CAPTURE_SESSION_INVALID_STATE,
        'Enrollment capture session is no longer active for replay.',
      );
    }
    return capture;
  }

  private async assertGrantStillCurrentAfterAsync(params: {
    grantId: string;
    tokenHashHex: string;
    tokenHash: Buffer;
    stationId: string;
    stationInstanceId: string;
    expectedRevision: number;
    expectedPairingGeneration: number;
    actorId: string;
    deskSessionId: string;
    phoneSessionId: string;
    purpose: CameraGrantPurpose;
    captureSessionId: string | null;
    allowCapturedForReplay?: boolean;
  }): Promise<{
    grant: InternalGrantRecord;
    station: InternalStationRecord;
    now: number;
  }> {
    const preVerified = this.assertGrantCurrentSync({
      grantId: params.grantId,
      tokenHashHex: params.tokenHashHex,
      presentedHash: params.tokenHash,
      stationId: params.stationId,
      stationInstanceId: params.stationInstanceId,
      expectedRevision: params.expectedRevision,
      expectedPairingGeneration: params.expectedPairingGeneration,
    });
    if (params.purpose === CameraGrantPurpose.ENROLL_CAPTURE) {
      if (params.allowCapturedForReplay) {
        this.assertReplayableCaptureSessionSync(
          params.captureSessionId,
          preVerified.station,
          preVerified.grant,
          preVerified.now,
        );
      } else {
        this.assertOpenCaptureSessionSync(
          params.captureSessionId,
          preVerified.station,
          preVerified.grant,
          preVerified.now,
        );
      }
    }

    const bothValid = await this.areBothSessionsActiveInDb(
      params.actorId,
      params.deskSessionId,
      params.phoneSessionId,
    );
    if (!bothValid) {
      const failNow = this.now();
      const latestGrant = this.grantsById.get(params.grantId);
      if (latestGrant) {
        this.revokeGrantInternal(
          latestGrant,
          this.stations.get(params.stationId),
          failNow,
          'REVOKED',
        );
      }
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        'Bound session or user was invalidated while operation was in flight.',
      );
    }

    const postVerified = this.assertGrantCurrentSync({
      grantId: params.grantId,
      tokenHashHex: params.tokenHashHex,
      presentedHash: params.tokenHash,
      stationId: params.stationId,
      stationInstanceId: params.stationInstanceId,
      expectedRevision: params.expectedRevision,
      expectedPairingGeneration: params.expectedPairingGeneration,
    });
    if (params.purpose === CameraGrantPurpose.ENROLL_CAPTURE) {
      if (params.allowCapturedForReplay) {
        this.assertReplayableCaptureSessionSync(
          params.captureSessionId,
          postVerified.station,
          postVerified.grant,
          postVerified.now,
        );
      } else {
        this.assertOpenCaptureSessionSync(
          params.captureSessionId,
          postVerified.station,
          postVerified.grant,
          postVerified.now,
        );
      }
    }

    return postVerified;
  }

  private assertCallerSessionNotExpired(
    caller: VerifiedSessionInfo,
    now: number,
  ): void {
    this.assertServiceActive();
    if (now >= caller.expiresAtMs) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.AUTH_SESSION_INVALID,
        'Authenticated session has expired.',
      );
    }
  }

  private assertServiceActive(): void {
    if (this.destroyed) {
      throwStationError(
        HttpStatus.SERVICE_UNAVAILABLE,
        CameraStationErrorCode.STATION_CAPACITY_REACHED,
        'Camera station security service is shutting down.',
      );
    }
  }

  @CameraScanStage('AUTH_READ')
  private async verifyActiveStaffSession(
    user: AuthUser,
  ): Promise<VerifiedSessionInfo> {
    if (!user?.id || !UUID_REGEX.test(user.id)) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.AUTH_SESSION_INVALID,
        'Authenticated user identifier is invalid.',
      );
    }
    if (!user.sessionId) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.AUTH_SESSION_REQUIRED,
        'Server-authenticated session ID (sid) is required for station security operations.',
      );
    }
    if (!UUID_REGEX.test(user.sessionId)) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.AUTH_SESSION_INVALID,
        'Authenticated session ID format is invalid.',
      );
    }

    const [session] = await readLiveCameraSessions(this.db.client, [
      user.sessionId,
    ]);

    const freshNow = this.now();
    const expiresAtMs = session?.expiresAt.getTime() ?? 0;

    if (
      !session ||
      session.userId !== user.id ||
      expiresAtMs <= freshNow ||
      !session.isActive
    ) {
      throwStationError(
        HttpStatus.UNAUTHORIZED,
        CameraStationErrorCode.AUTH_SESSION_INVALID,
        'Authenticated session has been revoked, expired, or account is disabled.',
      );
    }

    const persistedRoles = normalizePersistedUserRoles(session.roleCodes);
    const hasStaffOrAdmin = persistedRoles.some(
      (role) => role === UserRole.ADMIN || role === UserRole.STAFF,
    );
    if (!hasStaffOrAdmin) {
      throwStationError(
        HttpStatus.FORBIDDEN,
        CameraStationErrorCode.AUTH_SESSION_INVALID,
        'Active ADMIN or STAFF role is required.',
      );
    }

    return {
      userId: session.userId,
      sessionId: session.id,
      roles: persistedRoles,
      isAdmin: persistedRoles.includes(UserRole.ADMIN),
      expiresAtMs,
    };
  }

  @CameraScanStage('AUTH_READ')
  private async areBothSessionsActiveInDb(
    actorId: string,
    deskSessionId: string,
    phoneSessionId: string,
  ): Promise<boolean> {
    if (
      !UUID_REGEX.test(actorId) ||
      !UUID_REGEX.test(deskSessionId) ||
      !UUID_REGEX.test(phoneSessionId)
    ) {
      return false;
    }

    // Session distinction is enforced at issuance: phone uses two, desktop uses one.
    const sessionIds = [...new Set([deskSessionId, phoneSessionId])];
    const sessions = await readLiveCameraSessions(this.db.client, sessionIds);

    const freshNow = this.now();
    if (sessions.length !== sessionIds.length) return false;
    for (const session of sessions) {
      if (
        session.userId !== actorId ||
        session.expiresAt.getTime() <= freshNow ||
        !session.isActive
      ) {
        return false;
      }
      const roles = normalizePersistedUserRoles(session.roleCodes);
      if (!roles.includes(UserRole.ADMIN) && !roles.includes(UserRole.STAFF)) {
        return false;
      }
    }
    return true;
  }

  private async reconcileStationGrantSessions(
    initialStation: InternalStationRecord,
  ): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const checkNow = this.now();
      const currentStation = this.stations.get(initialStation.stationId);
      if (!currentStation || !currentStation.activeGrantId) return;

      const capturedInstanceId = currentStation.stationInstanceId;
      const capturedRevision = currentStation.revision;
      const capturedGrantId = currentStation.activeGrantId;
      const grant = this.grantsById.get(capturedGrantId);
      if (!grant) {
        if (
          currentStation.activeGrantId === capturedGrantId &&
          currentStation.revision === capturedRevision
        ) {
          currentStation.activeGrantId = null;
          this.releaseStationOwnershipIfIdle(currentStation);
        }
        return;
      }

      if (checkNow >= grant.expiresAtMs) {
        this.revokeGrantInternal(grant, currentStation, checkNow, 'EXPIRED');
        return;
      }

      const bothValid = await this.areBothSessionsActiveInDb(
        grant.actorId,
        grant.deskSessionId,
        grant.phoneSessionId,
      );

      const afterNow = this.now();
      const postStation = this.stations.get(initialStation.stationId);
      const postGrant = this.grantsById.get(capturedGrantId);

      // Stale reconciliation must NEVER revoke a newer healthy grant if the station
      // transitioned while this DB lookup was pending.
      if (
        !postStation ||
        postStation.stationInstanceId !== capturedInstanceId ||
        postStation.activeGrantId !== capturedGrantId ||
        postStation.revision !== capturedRevision ||
        !postGrant
      ) {
        if (postGrant && !bothValid) {
          this.revokeGrantInternal(postGrant, undefined, afterNow, 'REVOKED');
        }
        continue;
      }

      if (afterNow >= postGrant.expiresAtMs) {
        await this.awaitStationCommitDrainBeforeInvalidation(postStation);
        this.revokeGrantInternal(postGrant, postStation, this.now(), 'EXPIRED');
        return;
      }

      if (!bothValid) {
        await this.awaitStationCommitDrainBeforeInvalidation(postStation);
        this.revokeGrantInternal(postGrant, postStation, this.now(), 'REVOKED');
      }
      return;
    }
  }

  private isStationOwned(station: InternalStationRecord): boolean {
    return (
      station.ownerActorId !== null &&
      station.ownerDeskSessionId !== null &&
      (station.activeGrantId !== null ||
        this.pendingPairings.has(station.stationId) ||
        this.inFlightRedeems.has(station.stationId) ||
        station.activeCaptureSessionId !== null ||
        station.latestOutcome !== null)
    );
  }

  private releaseStationOwnershipIfIdle(station: InternalStationRecord): void {
    if (
      station.activeGrantId === null &&
      !this.pendingPairings.has(station.stationId) &&
      !this.inFlightRedeems.has(station.stationId) &&
      station.activeCaptureSessionId === null &&
      station.latestOutcome === null &&
      !this.hasStationSecurityArtifacts(station.stationId)
    ) {
      station.ownerActorId = null;
      station.ownerDeskSessionId = null;
    }
  }

  private countReservedPairingSlotsExcluding(
    excludedStationId: string,
  ): number {
    const stationIds = new Set<string>();
    for (const id of this.pendingPairings.keys()) {
      if (id !== excludedStationId) stationIds.add(id);
    }
    for (const id of this.inFlightRedeems.keys()) {
      if (id !== excludedStationId) stationIds.add(id);
    }
    return stationIds.size;
  }

  private assertDeskOwnershipOrExplicitAdmin(
    station: InternalStationRecord,
    caller: VerifiedSessionInfo,
    explicitAdminOverride: boolean,
  ): void {
    const isOwnerSession =
      station.ownerActorId === caller.userId &&
      station.ownerDeskSessionId === caller.sessionId;
    if (isOwnerSession) return;

    if (explicitAdminOverride) {
      if (!caller.isAdmin) {
        throwStationError(
          HttpStatus.FORBIDDEN,
          CameraStationErrorCode.ADMIN_OVERRIDE_FORBIDDEN,
          'Explicit adminOverride requires an active ADMIN role.',
        );
      }
      return;
    }

    throwStationError(
      HttpStatus.FORBIDDEN,
      CameraStationErrorCode.STATION_NOT_OWNED_BY_SESSION,
      'Station is owned by another desk session; explicit ADMIN override is required.',
    );
  }

  private getOrCreateStation(
    stationId: string,
    now: number,
  ): InternalStationRecord {
    const existing = this.stations.get(stationId);
    if (existing) return existing;

    if (this.stations.size >= this.rules.maxStations) {
      let evictableId: string | null = null;
      let oldestActivity = Number.POSITIVE_INFINITY;

      for (const [id, candidate] of this.stations) {
        const isIdleUnpaired =
          candidate.activeGrantId === null &&
          !this.pendingPairings.has(id) &&
          !this.inFlightRedeems.has(id) &&
          candidate.activeCaptureSessionId === null &&
          candidate.latestOutcome === null &&
          !this.hasStationSecurityArtifacts(id);
        if (isIdleUnpaired && candidate.lastActivityAtMs < oldestActivity) {
          oldestActivity = candidate.lastActivityAtMs;
          evictableId = id;
        }
      }

      if (evictableId) {
        this.stations.delete(evictableId);
      } else {
        throwStationError(
          HttpStatus.SERVICE_UNAVAILABLE,
          CameraStationErrorCode.STATION_CAPACITY_REACHED,
          'Maximum active camera stations reached; active grants are never silently evicted.',
        );
      }
    }

    const created: InternalStationRecord = {
      captureGeneration: 0,
      stationId,
      stationInstanceId: randomUUID(),
      revision: 0,
      pairingGeneration: 0,
      revokeSequence: 0,
      ownerActorId: null,
      ownerDeskSessionId: null,
      lastSeenAtMs: null,
      lastActivityAtMs: now,
      activeGrantId: null,
      activeCaptureSessionId: null,
      latestOutcome: null,
      cameraState: CameraDeviceState.PAUSED,
      closingForInvalidation: false,
      activeCommitPermit: null,
    };
    this.stations.set(stationId, created);
    return created;
  }

  private hasStationSecurityArtifacts(stationId: string): boolean {
    for (const challenge of this.challengesByHashHex.values()) {
      if (challenge.stationId === stationId) return true;
    }
    for (const replay of this.replayEntries.values()) {
      if (replay.stationId === stationId) return true;
    }
    return false;
  }

  private releaseCommitPermitInternal(
    station: InternalStationRecord | undefined,
    permit: InternalStationCommitPermit,
  ): void {
    if (permit.released) return;
    permit.released = true;
    clearTimeout(permit.timeoutHandle);
    if (station && station.activeCommitPermit === permit) {
      station.activeCommitPermit = null;
    }
    const replay = this.replayEntries.get(permit.requestId);
    if (replay?.state === 'IN_FLIGHT' && replay.commitPermit === permit) {
      replay.commitPermit = null;
    }
    const pendingWaiters = permit.waiters.splice(0);
    for (const waiter of pendingWaiters) {
      waiter();
    }
  }

  private async awaitStationCommitDrainBeforeInvalidation(
    station: InternalStationRecord,
  ): Promise<void> {
    const permit = station.activeCommitPermit;
    if (!permit || permit.released) {
      return;
    }
    const now = this.now();
    if (now >= permit.expiresAtMs) {
      this.releaseCommitPermitInternal(station, permit);
      return;
    }
    station.closingForInvalidation = true;
    const remainingMs = Math.max(1, permit.expiresAtMs - now);
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(safetyTimer);
        resolve();
      };
      const safetyTimer = setTimeout(done, remainingMs);
      safetyTimer.unref?.();
      if (permit.released) {
        done();
        return;
      }
      permit.waiters.push(done);
    });
  }

  private invalidateStationSecurityState(
    station: InternalStationRecord,
    now: number,
    reason: 'REVOKED' | 'EXPIRED',
    incrementRevokeSequence = false,
  ): void {
    if (station.activeCommitPermit) {
      this.releaseCommitPermitInternal(station, station.activeCommitPermit);
    }
    station.closingForInvalidation = false;
    station.revision += 1;
    if (incrementRevokeSequence) {
      station.revokeSequence += 1;
    }
    station.lastSeenAtMs = null;
    station.lastActivityAtMs = now;
    this.clearDeskScanOutcome(station);

    this.pendingPairings.delete(station.stationId);
    this.inFlightRedeems.delete(station.stationId);

    if (station.activeGrantId) {
      const grant = this.grantsById.get(station.activeGrantId);
      if (grant) {
        this.recordTombstone(grant.tokenHashHex, reason, now);
        this.grantsById.delete(grant.grantId);
        this.grantsByHashHex.delete(grant.tokenHashHex);
      }
      station.activeGrantId = null;
    }

    if (station.activeCaptureSessionId) {
      const capture = this.captureSessions.get(station.activeCaptureSessionId);
      if (capture) {
        capture.status = EnrollmentCaptureSessionStatus.REVOKED;
        this.captureSessions.delete(capture.captureSessionId);
      }
      station.activeCaptureSessionId = null;
    }

    for (const [id, capture] of this.captureSessions) {
      if (capture.stationId === station.stationId) {
        capture.status = EnrollmentCaptureSessionStatus.REVOKED;
        this.captureSessions.delete(id);
      }
    }

    for (const [hashHex, challenge] of this.challengesByHashHex) {
      if (challenge.stationId === station.stationId) {
        this.challengesByHashHex.delete(hashHex);
      }
    }

    for (const [requestId, replay] of this.replayEntries) {
      if (replay.stationId === station.stationId) {
        this.replayEntries.delete(requestId);
      }
    }

    station.ownerActorId = null;
    station.ownerDeskSessionId = null;
  }

  private revokeGrantInternal(
    grant: InternalGrantRecord,
    station: InternalStationRecord | undefined,
    now: number,
    reason: 'REVOKED' | 'EXPIRED',
  ): void {
    this.recordTombstone(grant.tokenHashHex, reason, now);
    this.grantsById.delete(grant.grantId);
    this.grantsByHashHex.delete(grant.tokenHashHex);

    for (const [hashHex, challenge] of this.challengesByHashHex) {
      if (challenge.grantId === grant.grantId) {
        this.challengesByHashHex.delete(hashHex);
      }
    }

    for (const [requestId, replay] of this.replayEntries) {
      if (replay.grantId === grant.grantId) {
        this.replayEntries.delete(requestId);
      }
    }

    for (const [captureId, capture] of this.captureSessions) {
      if (capture.grantId === grant.grantId) {
        capture.status =
          reason === 'EXPIRED'
            ? EnrollmentCaptureSessionStatus.EXPIRED
            : EnrollmentCaptureSessionStatus.REVOKED;
        this.captureSessions.delete(captureId);
      }
    }

    if (
      station &&
      station.stationInstanceId === grant.stationInstanceId &&
      station.activeGrantId === grant.grantId &&
      station.revision === grant.revision
    ) {
      if (station.activeCommitPermit) {
        this.releaseCommitPermitInternal(station, station.activeCommitPermit);
      }
      station.closingForInvalidation = false;
      station.revision += 1;
      station.activeGrantId = null;
      station.activeCaptureSessionId = null;
      station.lastSeenAtMs = null;
      station.lastActivityAtMs = now;
      this.clearDeskScanOutcome(station);
      if (
        !this.pendingPairings.has(station.stationId) &&
        !this.inFlightRedeems.has(station.stationId)
      ) {
        station.ownerActorId = null;
        station.ownerDeskSessionId = null;
      }
    }
  }

  private purgeArtifactsForCaptureSession(
    stationId: string,
    captureSessionId?: string,
  ): void {
    for (const [hashHex, challenge] of this.challengesByHashHex) {
      if (
        challenge.stationId === stationId &&
        (captureSessionId === undefined ||
          challenge.captureSessionId === captureSessionId)
      ) {
        this.challengesByHashHex.delete(hashHex);
      }
    }

    for (const [requestId, replay] of this.replayEntries) {
      if (
        replay.stationId === stationId &&
        replay.purpose === CameraGrantPurpose.ENROLL_CAPTURE &&
        (captureSessionId === undefined ||
          replay.captureSessionId === captureSessionId)
      ) {
        this.replayEntries.delete(requestId);
      }
    }
  }

  private recordTombstone(
    tokenHashHex: string,
    reason: 'REVOKED' | 'EXPIRED',
    now: number,
  ): void {
    if (
      !this.tokenTombstones.has(tokenHashHex) &&
      this.tokenTombstones.size >= MAX_TOKEN_TOMBSTONES
    ) {
      const oldestKey = this.tokenTombstones.keys().next().value;
      if (oldestKey) this.tokenTombstones.delete(oldestKey);
    }
    this.tokenTombstones.set(tokenHashHex, {
      reason,
      expiresAtMs: now + this.rules.idleStationTtlMs,
    });
  }

  private consumeRateLimit(
    map: Map<string, RateWindowBucket>,
    key: string,
    maxPerWindow: number,
    now: number,
  ): void {
    const existing = map.get(key);
    if (existing && now < existing.resetAtMs) {
      if (existing.count >= maxPerWindow) {
        throwStationError(
          HttpStatus.TOO_MANY_REQUESTS,
          CameraStationErrorCode.PAIRING_RATE_LIMITED,
          'Too many station pairing requests. Please wait before retrying.',
        );
      }
      existing.count += 1;
      return;
    }

    if (!existing && map.size >= this.rules.maxPairingAttemptBuckets) {
      throwStationError(
        HttpStatus.TOO_MANY_REQUESTS,
        CameraStationErrorCode.PAIRING_RATE_LIMITED,
        'Pairing rate-limit capacity reached. Please wait before retrying.',
      );
    }

    map.set(key, {
      count: 1,
      resetAtMs: now + this.rules.pairingRateWindowMs,
    });
  }

  private toGrantSummary(grant: InternalGrantRecord): CameraGrantSummary {
    return {
      grantId: grant.grantId,
      stationId: grant.stationId,
      revision: grant.revision,
      purpose: grant.purpose,
      deviceId: grant.deviceId,
      issuedAt: new Date(grant.issuedAtMs).toISOString(),
      expiresAt: new Date(grant.expiresAtMs).toISOString(),
      lastSeenAt: new Date(grant.lastSeenAtMs).toISOString(),
    };
  }

  private toCaptureMetadata(
    capture: InternalCaptureSession,
  ): EnrollmentCaptureSessionMetadata {
    return {
      captureSessionId: capture.captureSessionId,
      stationId: capture.stationId,
      grantRevision: capture.grantRevision,
      purpose: CameraGrantPurpose.ENROLL_CAPTURE,
      targetType: capture.targetType,
      memberId: capture.memberId,
      draftReference: capture.draftReference,
      targetSampleCount: capture.targetSampleCount,
      receivedSampleCount: capture.receivedSampleCount,
      acceptedPoses: [...capture.acceptedPoses],
      consentConfirmed: capture.consentConfirmed,
      consentConfirmedAt:
        capture.consentConfirmedAtMs !== null
          ? new Date(capture.consentConfirmedAtMs).toISOString()
          : null,
      consentVersion: capture.consentVersion,
      outcomeSummary: capture.outcomeSummary,
      status: capture.status,
      createdAt: new Date(capture.createdAtMs).toISOString(),
      expiresAt: new Date(capture.expiresAtMs).toISOString(),
    };
  }

  private toPhoneCaptureAssignment(
    capture: InternalCaptureSession,
  ): CameraPhoneCaptureAssignment {
    return {
      captureSessionId: capture.captureSessionId,
      stationId: capture.stationId,
      grantRevision: capture.grantRevision,
      targetSampleCount: capture.targetSampleCount,
      receivedSampleCount: capture.receivedSampleCount,
      acceptedPoses: [...capture.acceptedPoses],
      status: capture.status,
      expiresAt: new Date(capture.expiresAtMs).toISOString(),
    };
  }

  private toDeskEvent(event: InternalDeskEvent): CameraStationV2DeskEvent {
    return {
      eventId: event.eventId,
      result: event.result,
      receivedAt: new Date(event.receivedAtMs).toISOString(),
      comparisonPhotoAvailable: event.comparisonPhotoAvailable,
    };
  }
}
