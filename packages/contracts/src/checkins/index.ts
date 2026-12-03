import type { PaginationMeta } from '../users';
import type {
  CameraPhoneCaptureAssignment,
  EnrollmentCaptureSessionMetadata,
} from '../members';

export enum CheckinStatus {
  ACCEPTED = 'ACCEPTED',
  REJECTED = 'REJECTED',
}

/**
 * Honest provenance of how a Checkin identity was established.
 * - LEGACY_UNKNOWN: Default for all historical rows and pre-P5 check-in paths (never claims server-verified face).
 * - MANUAL: Explicit reception staff manual check-in (wired in P5).
 * - FACE_SERVER_VERIFIED: Server-side 512-D match bound to a verified FaceEnrollment revision (wired in P5).
 */
export enum CheckinVerificationSource {
  LEGACY_UNKNOWN = 'LEGACY_UNKNOWN',
  MANUAL = 'MANUAL',
  FACE_SERVER_VERIFIED = 'FACE_SERVER_VERIFIED',
}

export interface CheckinDetail {
  id: string;
  requestId?: string | null;
  stationId?: string | null;
  memberId: string;
  memberCode: string;
  memberFullName: string;
  memberIdPhotoUrl?: string | null;
  memberGender?: string | null;
  subscriptionId: string | null;
  planName: string | null;
  quotaId: string | null;
  status: CheckinStatus;
  rejectionReason: string | null;
  checkedInAt: string;
  recordedBy: string | null;
  recordedByName: string | null;
  /** Optional additive P3 metadata; populated in P5 without altering P3 CheckinsService behavior. */
  verificationSource?: CheckinVerificationSource;
  verifiedEnrollmentId?: string | null;
  verifiedEnrollmentRevision?: number | null;
  verifiedModelVersion?: string | null;
}

export interface PaginatedCheckinsResponse {
  data: CheckinDetail[];
  meta: PaginationMeta;
}

export interface TodayCheckinStats {
  total: number;
  accepted: number;
  rejected: number;
}

/** Manual desk check-in: each intentional action has its own key; retries reuse that key. No one-minute admission restriction. */
export interface CreateCheckinRequest {
  memberId?: string;
  memberCode?: string;
  gateIdentifier?: string;
  idempotencyKey?: string;
  photoVersion?: string;
}

/**
 * Legacy v1 camera roster/photo/checkin contracts retained during staged P2-P5 migration.
 * Legacy `/api/checkins/camera` routes are NOT protected by v2 camera grants until cutover.
 */
export interface CameraRosterMember {
  id: string;
  fullName: string;
  photoVersion: string;
}

export interface CameraMemberPhoto extends CameraRosterMember {
  idPhotoUrl: string;
}

export interface CameraCheckinRequest {
  idempotencyKey: string;
  photoVersion: string;
  memberId: string;
  stationId: string;
  capturedPhoto: string;
}

export interface CameraStationEvent {
  checkin: CheckinDetail;
  capturedPhoto: string;
  receivedAt: string;
}

export interface CameraStationState {
  latestUnchanged?: boolean;
  stationId: string;
  online: boolean;
  lastSeenAt: string | null;
  latest: CameraStationEvent | null;
}

export const CAMERA_STATION_RULES = {
  defaultStationId: 'front-desk',
  pollIntervalMs: 2000,
  heartbeatIntervalMs: 10000,
  onlineTimeoutMs: 30000,
  imageRetentionMs: 10 * 60 * 1000,
  maxImageLength: 350000,
  maxStations: 32,
} as const;

/** Bounded HTTP header carrying the opaque v2 camera station grant token. */
export const CAMERA_GRANT_HEADER = 'x-camera-grant' as const;
export const CAMERA_MEASURE_HEADER = 'x-camera-measure' as const;
export const CAMERA_SCAN_SERVER_STAGES = [
  'AUTH_READ',
  'AUTH_LOCKS',
  'JPEG',
  'GALLERY_LOAD',
  'GALLERY_RECHECK',
  'AI',
  'TRANSACTION',
] as const;
export type CameraScanServerStage = (typeof CAMERA_SCAN_SERVER_STAGES)[number];
/** Request-local, numeric-only diagnostics. Inclusive stages overlap and must not be summed. */
export interface CameraScanServerTiming {
  scope: 'CONTROLLER_BODY_EXCLUDES_AUTH_GUARDS';
  stagesInclusive: true;
  totalMs: number;
  stages: Record<CameraScanServerStage, { totalMs: number; count: number }>;
}

/**
 * Single Source of Truth for P2 v2 camera station security TTLs, entropy, and hard caps.
 * Single API instance in-memory bounds; process restart fails closed and requires re-pairing.
 */
export const CAMERA_STATION_V2_RULES = {
  defaultStationId: 'front-desk',
  grantHeaderName: CAMERA_GRANT_HEADER,
  grantTokenEntropyBytes: 32,
  minGrantTokenLength: 40,
  maxGrantTokenLength: 128,
  stationIdMaxLength: 50,
  deviceIdMinLength: 8,
  deviceIdMaxLength: 64,
  pairingCodeSymbolsLength: 16,
  pairingCodeMinLength: 6,
  pairingCodeMaxLength: 64,
  pairingCodeTtlMs: 60_000,
  pairingCodeMaxAttempts: 5,
  pairingRateWindowMs: 60_000,
  maxPairingIssuePerWindow: 6,
  maxPairingRedeemPerWindow: 8,
  maxPairingAttemptBuckets: 256,
  maxStations: 32,
  maxPendingPairings: 32,
  maxActiveGrants: 32,
  grantTtlMs: 8 * 60 * 60 * 1000,
  heartbeatIntervalMs: 10_000,
  onlineTimeoutMs: 30_000,
  deskOutcomeRetentionMs: 60_000,
  idleStationTtlMs: 10 * 60 * 1000,
  captureSessionTtlMs: 5 * 60 * 1000,
  defaultEnrollmentSampleCount: 3,
  minEnrollmentSampleCount: 1,
  maxEnrollmentSampleCount: 5,
  maxCaptureSessions: 32,
  challengeTokenEntropyBytes: 32,
  challengeMinLength: 40,
  challengeMaxLength: 128,
  challengeTtlMs: 30_000,
  maxActiveChallengesPerGrant: 4,
  maxChallengesGlobal: 128,
  requestIdMinLength: 8,
  requestIdMaxLength: 100,
  replayTtlMs: 120_000,
  maxInFlightPerGrant: 1,
  maxReplayEntriesGlobal: 256,
  cleanupIntervalMs: 10_000,
} as const;

export enum CameraGrantPurpose {
  SCAN = 'SCAN',
  ENROLL_CAPTURE = 'ENROLL_CAPTURE',
  /** Desk-paired phone; each operation still requires its own purpose and challenge. */
  STATION = 'STATION',
}

export function cameraGrantAllowsOperation(
  grantPurpose: CameraGrantPurpose,
  operation: CameraGrantPurpose,
): boolean {
  return (
    (operation === CameraGrantPurpose.SCAN ||
      operation === CameraGrantPurpose.ENROLL_CAPTURE) &&
    (grantPurpose === operation || grantPurpose === CameraGrantPurpose.STATION)
  );
}

export enum CameraStationErrorCode {
  AUTH_SESSION_REQUIRED = 'AUTH_SESSION_REQUIRED',
  AUTH_SESSION_INVALID = 'AUTH_SESSION_INVALID',
  PAIRING_CODE_INVALID_OR_EXPIRED = 'PAIRING_CODE_INVALID_OR_EXPIRED',
  PAIRING_RATE_LIMITED = 'PAIRING_RATE_LIMITED',
  STATION_ALREADY_PAIRED = 'STATION_ALREADY_PAIRED',
  STATION_CAPACITY_REACHED = 'STATION_CAPACITY_REACHED',
  STATION_NOT_OWNED_BY_SESSION = 'STATION_NOT_OWNED_BY_SESSION',
  ADMIN_OVERRIDE_FORBIDDEN = 'ADMIN_OVERRIDE_FORBIDDEN',
  CAMERA_GRANT_REQUIRED = 'CAMERA_GRANT_REQUIRED',
  CAMERA_GRANT_INVALID = 'CAMERA_GRANT_INVALID',
  CAMERA_GRANT_EXPIRED = 'CAMERA_GRANT_EXPIRED',
  CAMERA_GRANT_REVOKED = 'CAMERA_GRANT_REVOKED',
  CAMERA_GRANT_PURPOSE_MISMATCH = 'CAMERA_GRANT_PURPOSE_MISMATCH',
  CAMERA_GRANT_DEVICE_MISMATCH = 'CAMERA_GRANT_DEVICE_MISMATCH',
  CAMERA_GRANT_SESSION_MISMATCH = 'CAMERA_GRANT_SESSION_MISMATCH',
  CAMERA_GRANT_STATION_MISMATCH = 'CAMERA_GRANT_STATION_MISMATCH',
  CAPTURE_SESSION_NOT_FOUND = 'CAPTURE_SESSION_NOT_FOUND',
  CAPTURE_SESSION_INVALID_STATE = 'CAPTURE_SESSION_INVALID_STATE',
  CAPTURE_SESSION_CAPACITY_REACHED = 'CAPTURE_SESSION_CAPACITY_REACHED',
  CHALLENGE_INVALID_OR_EXPIRED = 'CHALLENGE_INVALID_OR_EXPIRED',
  CHALLENGE_ALREADY_USED = 'CHALLENGE_ALREADY_USED',
  CHALLENGE_BINDING_MISMATCH = 'CHALLENGE_BINDING_MISMATCH',
  CHALLENGE_CAPACITY_REACHED = 'CHALLENGE_CAPACITY_REACHED',
  REPLAY_PAYLOAD_MISMATCH = 'REPLAY_PAYLOAD_MISMATCH',
  REPLAY_GRANT_MISMATCH = 'REPLAY_GRANT_MISMATCH',
  REPLAY_IN_FLIGHT_CONFLICT = 'REPLAY_IN_FLIGHT_CONFLICT',
  REPLAY_CAPACITY_REACHED = 'REPLAY_CAPACITY_REACHED',
  QUERY_TOKEN_FORBIDDEN = 'QUERY_TOKEN_FORBIDDEN',
  SCAN_HANDLER_UNAVAILABLE = 'SCAN_HANDLER_UNAVAILABLE',
}

export interface CameraStationErrorBody {
  statusCode: number;
  code: CameraStationErrorCode;
  message: string;
  error?: string;
}

export interface CreateCameraPairingRequest {
  purpose: CameraGrantPurpose;
  /** Must be explicitly true to replace an existing active grant on the station. */
  replaceExisting?: boolean;
  /** Explicit ADMIN override when acting on a station owned by another desk session. */
  adminOverride?: boolean;
}

export interface CameraPairingIssuedResponse {
  stationId: string;
  pairingCode: string;
  purpose: CameraGrantPurpose;
  stationRevision: number;
  expiresAt: string;
  ttlSeconds: number;
}

export interface RedeemCameraPairingRequest {
  stationId: string;
  pairingCode: string;
  /** Opaque client-generated device correlation label (not hardware attestation). */
  deviceId: string;
}

/** Safe grant metadata without raw CSPRNG token or token hash. */
export interface CameraGrantSummary {
  grantId: string;
  stationId: string;
  revision: number;
  purpose: CameraGrantPurpose;
  deviceId: string;
  issuedAt: string;
  expiresAt: string;
  lastSeenAt: string;
}

export interface CameraGrantIssuedResponse {
  grantToken: string;
  grantHeaderName: typeof CAMERA_GRANT_HEADER;
  grant: CameraGrantSummary;
}

export interface RevokeCameraStationRequest {
  reason?: string;
  adminOverride?: boolean;
}

export interface CameraStationRevokeResponse {
  stationId: string;
  revoked: boolean;
  revision: number;
  revokedAt: string;
}

export enum CameraDeviceState {
  STARTING = 'STARTING',
  READY = 'READY',
  PAUSED = 'PAUSED',
  ERROR = 'ERROR',
}

export interface CameraPhoneHeartbeatRequest {
  cameraState?: CameraDeviceState;
  stationId: string;
  deviceId: string;
}

export interface CameraPhoneDisconnectRequest {
  stationId: string;
  deviceId: string;
}

export interface IssueCameraChallengeRequest {
  stationId: string;
  deviceId: string;
  purpose: CameraGrantPurpose;
  captureSessionId?: string;
}

export interface CameraChallengeIssuedResponse {
  challengeId: string;
  challengeToken: string;
  stationId: string;
  grantRevision: number;
  purpose: CameraGrantPurpose;
  captureSessionId: string | null;
  expiresAt: string;
  ttlSeconds: number;
}

/**
 * Protocol, multipart transport, AI availability, and legacy-closure error codes for P5 camera scan.
 */
export enum FaceScanErrorCode {
  LEGACY_CAMERA_ENDPOINT_RETIRED = 'LEGACY_CAMERA_ENDPOINT_RETIRED',
  INVALID_MULTIPART_UPLOAD = 'INVALID_MULTIPART_UPLOAD',
  SCAN_CLIENT_IDENTITY_FORBIDDEN = 'SCAN_CLIENT_IDENTITY_FORBIDDEN',
  SCAN_FRAME_COUNT_INVALID = 'SCAN_FRAME_COUNT_INVALID',
  UPLOAD_PAYLOAD_TOO_LARGE = 'UPLOAD_PAYLOAD_TOO_LARGE',
  UPLOAD_TIMEOUT = 'UPLOAD_TIMEOUT',
  INVALID_IMAGE_FORMAT = 'INVALID_IMAGE_FORMAT',
  IMAGE_PIXEL_LIMIT_EXCEEDED = 'IMAGE_PIXEL_LIMIT_EXCEEDED',
  IMAGE_DIMENSIONS_OUT_OF_RANGE = 'IMAGE_DIMENSIONS_OUT_OF_RANGE',
  FACE_AI_UNAVAILABLE = 'FACE_AI_UNAVAILABLE',
  FACE_AI_BUSY = 'FACE_AI_BUSY',
  FACE_AI_TIMEOUT = 'FACE_AI_TIMEOUT',
  SCAN_REPLAY_CONSENT_REVOKED = 'SCAN_REPLAY_CONSENT_REVOKED',
}

export interface FaceScanErrorBody {
  statusCode: number;
  code: FaceScanErrorCode;
  message: string;
  error?: string;
}

/**
 * Server-verified biometric identity & model provenance metadata bound inside the check-in transaction.
 * Never accepted from client DTOs or multipart fields.
 */
export interface ServerVerifiedCheckinProvenance {
  verificationSource: CheckinVerificationSource.FACE_SERVER_VERIFIED;
  verifiedEnrollmentId: string;
  verifiedEnrollmentRevision: number;
  verifiedModelVersion: string;
  verifiedPreprocessVersion: string;
}

/**
 * Text metadata fields of the P5 `multipart/form-data` single-JPEG scan request (`POST /checkins/camera/v2/scan`),
 * accompanied by exactly one binary `image/jpeg` file field named `frame` (`FACE_PHONE_SCAN_SPEC.frameFieldName`).
 * Client-chosen identity fields (`memberId`, `memberCode`, `embedding`, `modelVersion`, `revision`) are strictly forbidden.
 */
export interface CameraScanV2Request {
  stationId: string;
  deviceId: string;
  requestId: string;
  challengeToken: string;
}

export type CameraScanV2MultipartTextFields = CameraScanV2Request;

/**
 * Server-side biometric recognition outcomes separated from CheckinDetail.
 * Only MATCHED_MEMBER may ever proceed to CheckinsService and create a Checkin row.
 */
export enum FaceRecognitionOutcomeCode {
  MATCHED_MEMBER = 'MATCHED_MEMBER',
  NO_FACE = 'NO_FACE',
  MULTIPLE_FACES = 'MULTIPLE_FACES',
  LOW_QUALITY = 'LOW_QUALITY',
  UNKNOWN_PERSON = 'UNKNOWN_PERSON',
  AMBIGUOUS_MATCH = 'AMBIGUOUS_MATCH',
  INDEX_NOT_READY = 'INDEX_NOT_READY',
}

export type NonCheckinRecognitionOutcomeCode = Exclude<
  FaceRecognitionOutcomeCode,
  FaceRecognitionOutcomeCode.MATCHED_MEMBER
>;

export interface CameraScanMatchedResult {
  requestId: string;
  stationId: string;
  grantRevision: number;
  outcome: FaceRecognitionOutcomeCode.MATCHED_MEMBER;
  checkin: CheckinDetail;
  verifiedProvenance?: ServerVerifiedCheckinProvenance;
  evaluatedAt: string;
}

export interface CameraScanUnmatchedResult {
  requestId: string;
  stationId: string;
  grantRevision: number;
  outcome: NonCheckinRecognitionOutcomeCode;
  /** Strictly null: non-matched frames never create a fictitious Checkin row. */
  checkin: null;
  reasonCode: NonCheckinRecognitionOutcomeCode;
  message: string;
  evaluatedAt: string;
}

export type CameraScanResult =
  CameraScanMatchedResult | CameraScanUnmatchedResult;

export function isMatchedCameraScanResult(
  result: CameraScanResult,
): result is CameraScanMatchedResult {
  return (
    result.outcome === FaceRecognitionOutcomeCode.MATCHED_MEMBER &&
    result.checkin !== null
  );
}

/**
 * Minimal scan acknowledgement safe for a paired phone display.
 * Never exposes memberIdPhotoUrl, memberId, gallery, descriptors, or financial details.
 */
export interface CameraPhoneScanResponse {
  /** Opt-in diagnostic projection added after protected execution; never persisted/replayed as cached timing. */
  serverTiming?: CameraScanServerTiming;
  requestId: string;
  stationId: string;
  grantRevision: number;
  outcome: FaceRecognitionOutcomeCode;
  checkinStatus: CheckinStatus | null;
  memberCode: string | null;
  memberFullName: string | null;
  rejectionReason: string | null;
  message: string;
  evaluatedAt: string;
}

export interface CameraStationV2DeskEvent {
  eventId: string;
  result: CameraScanResult;
  receivedAt: string;
  comparisonPhotoAvailable: boolean;
}

export interface CameraStationV2DeskState {
  stationId: string;
  revision: number;
  paired: boolean;
  online: boolean;
  lastSeenAt: string | null;
  hasPendingPairing: boolean;
  pendingPairingExpiresAt: string | null;
  activeGrant: CameraGrantSummary | null;
  activeCaptureSession: EnrollmentCaptureSessionMetadata | null;
  latestOutcome: CameraStationV2DeskEvent | null;
  latestOutcomeUnchanged?: boolean;
  comparisonPhotoAvailable?: boolean;
  comparisonPhotoExpiresAt?: string | null;
  comparisonEvent?: CameraStationV2DeskEvent | null;
  cameraState?: CameraDeviceState | null;
  lastScanAt?: string | null;
}

export interface CameraPhoneStationState {
  stationId: string;
  online: boolean;
  grant: CameraGrantSummary;
  activeCaptureAssignment: CameraPhoneCaptureAssignment | null;
}

/** Temporary desk-only comparison; never included in polling or phone acknowledgements. */
export interface CameraDeskComparisonPhotos {
  eventId: string;
  expiresAt: string;
  capturedPhotoDataUrl: string;
  referencePhotoUrl: string | null;
}

export const CAMERA_STATION_VIEW_RULES = {
  comparisonPhotoTtlMs: 60_000,
  maxComparisonPhotoBytes: 512 * 1024,
  maxComparisonCacheBytes: 4 * 1024 * 1024,
  requestTimeoutMs: 10_000,
  maxPollingBackoffMs: 30_000,
} as const;

/** Connect a webcam in the authenticated desk browser; no phone pairing code is accepted. */
export interface ConnectDesktopCameraRequest {
  deviceId: string;
}
