import { createHash } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import {
  CheckinVerificationSource,
  FACE_ENROLLMENT_MODEL_SPEC,
  type ServerVerifiedCheckinProvenance,
} from '@gym/contracts';

const SERVER_VERIFIED_CHECKIN_BRAND: unique symbol = Symbol(
  'SERVER_VERIFIED_CHECKIN_BRAND',
);

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SCOPED_SCAN_CHECKIN_PREFIX_REGEX = /^fscan2:[0-9a-f]{16}:/;

export interface ServerVerifiedFaceCheckinContext {
  readonly [SERVER_VERIFIED_CHECKIN_BRAND]: true;
  readonly memberId: string;
  readonly actorId: string;
  readonly stationId: string;
  readonly scopedCheckinRequestId: string;
  readonly provenance: ServerVerifiedCheckinProvenance;
  readonly now: Date;
}

export function buildScopedScanCheckinRequestId(
  actorId: string,
  stationId: string,
  requestId: string,
): string {
  const scopeTag = createHash('sha256')
    .update(`aura-scan-v2-checkin-scope:${actorId}:${stationId}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `fscan2:${scopeTag}:${requestId}`;
}

export function unwrapScopedScanCheckinRequestId(
  storedRequestId: string | null | undefined,
): string | null {
  if (!storedRequestId) return null;
  return storedRequestId.replace(SCOPED_SCAN_CHECKIN_PREFIX_REGEX, '');
}

export function createServerVerifiedFaceCheckinContext(params: {
  memberId: string;
  actorId: string;
  stationId: string;
  requestId: string;
  verifiedEnrollmentId: string;
  verifiedEnrollmentRevision: number;
  verifiedModelVersion: string;
  verifiedPreprocessVersion: string;
  now: Date;
}): ServerVerifiedFaceCheckinContext {
  if (
    !UUID_REGEX.test(params.memberId) ||
    !UUID_REGEX.test(params.actorId) ||
    !UUID_REGEX.test(params.verifiedEnrollmentId) ||
    !Number.isInteger(params.verifiedEnrollmentRevision) ||
    params.verifiedEnrollmentRevision < 1 ||
    params.verifiedModelVersion !== FACE_ENROLLMENT_MODEL_SPEC.modelVersion ||
    params.verifiedPreprocessVersion !==
      FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion
  ) {
    throw new ForbiddenException(
      'Invalid server-verified face check-in provenance context.',
    );
  }

  const provenance: ServerVerifiedCheckinProvenance = Object.freeze({
    verificationSource: CheckinVerificationSource.FACE_SERVER_VERIFIED,
    verifiedEnrollmentId: params.verifiedEnrollmentId,
    verifiedEnrollmentRevision: params.verifiedEnrollmentRevision,
    verifiedModelVersion: params.verifiedModelVersion,
    verifiedPreprocessVersion: params.verifiedPreprocessVersion,
  });

  const ctx: ServerVerifiedFaceCheckinContext = {
    [SERVER_VERIFIED_CHECKIN_BRAND]: true,
    memberId: params.memberId,
    actorId: params.actorId,
    stationId: params.stationId,
    scopedCheckinRequestId: buildScopedScanCheckinRequestId(
      params.actorId,
      params.stationId,
      params.requestId,
    ),
    provenance,
    now: params.now,
  };

  return Object.freeze(ctx);
}

export function assertServerVerifiedFaceCheckinContext(
  candidate: unknown,
): asserts candidate is ServerVerifiedFaceCheckinContext {
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    (candidate as Record<symbol, unknown>)[SERVER_VERIFIED_CHECKIN_BRAND] !==
      true
  ) {
    throw new ForbiddenException(
      'FACE_SERVER_VERIFIED check-ins require an unforgeable server-verified context.',
    );
  }
}
