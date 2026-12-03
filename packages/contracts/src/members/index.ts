import type { UserRole } from '../auth';
import type { PaginationMeta } from '../users';

export enum Gender {
  MALE = 'MALE',
  FEMALE = 'FEMALE',
  OTHER = 'OTHER',
}

export interface MemberSummary {
  id: string;
  userId: string;
  memberCode: string;
  fullName: string;
  phone?: string | null;
  gender?: Gender | null;
  idPhotoUrl?: string | null;
  email?: string;
  isActive?: boolean;
}

export interface MemberDetail {
  id: string;
  userId: string;
  memberCode: string;
  fullName: string;
  phone?: string | null;
  gender?: Gender | null;
  dateOfBirth?: string | Date | null;
  idPhotoUrl?: string | null;
  email: string;
  isActive: boolean;
  roles: UserRole[];
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface PaginatedMembersResponse {
  data: MemberDetail[];
  meta: PaginationMeta;
}

export interface CreateMemberRequest {
  email: string;
  fullName: string;
  password?: string;
  phone?: string;
  gender?: Gender | null;
  dateOfBirth?: string | Date;
  idPhotoUrl?: string | null;
  /** Optional server-issued P4 onboarding face enrollment draft reference (never client vectors/staged IDs). */
  faceEnrollmentDraftRef?: string;
  /** Optional client-generated idempotency key for atomic member + face enrollment creation retries. */
  idempotencyKey?: string;
}

export interface UpdateMemberRequest {
  fullName?: string;
  phone?: string;
  gender?: Gender | null;
  dateOfBirth?: string | Date | null;
  email?: string;
  idPhotoUrl?: string | null;
}

export interface UpdateMemberSelfRequest {
  phone?: string;
  gender?: Gender | null;
}

export interface MemberFaceConflict {
  memberId: string;
  memberCode: string;
  fullName: string;
}

export interface FaceDescriptorSnapshot {
  descriptor: number[];
  mirroredDescriptor: number[];
  modelVersion: string;
  photoVersion: string;
}

export interface MemberFaceError {
  code:
    | 'DUPLICATE_MEMBER_FACE'
    | 'INVALID_MEMBER_FACE_PHOTO'
    | 'FACE_INDEX_NOT_READY';
  message: string;
  conflicts?: MemberFaceConflict[];
}

export enum EnrollmentCaptureTargetType {
  EXISTING_MEMBER = 'EXISTING_MEMBER',
  ONBOARDING_DRAFT = 'ONBOARDING_DRAFT',
}

export enum EnrollmentCaptureSessionStatus {
  OPEN = 'OPEN',
  CAPTURED = 'CAPTURED',
  CANCELLED = 'CANCELLED',
  EXPIRED = 'EXPIRED',
  REVOKED = 'REVOKED',
}

export enum EnrollmentCapturePose {
  FRONT = 'FRONT',
  LEFT_SLIGHT = 'LEFT_SLIGHT',
  RIGHT_SLIGHT = 'RIGHT_SLIGHT',
}

export interface CreateEnrollmentCaptureSessionRequest {
  targetType: EnrollmentCaptureTargetType;
  memberId?: string;
  draftReference?: string;
  targetSampleCount?: number;
  /** Explicit server-recorded biometric consent confirmation (never inferred/auto-checked). */
  consentConfirmed?: boolean;
  consentVersion?: string;
}

/**
 * Desk-visible capture outcome summary attached to a CAPTURED session for reception review.
 * Never exposes raw embeddings, storage credentials, or public bucket URLs.
 */
export interface EnrollmentCaptureOutcomeSummary {
  completedAt: string;
  requestId: string;
  targetType: EnrollmentCaptureTargetType;
  memberId: string | null;
  draftReference: string | null;
  enrollmentId: string | null;
  enrollmentRevision: number | null;
  sampleCount: number;
  acceptedPoses: EnrollmentCapturePose[];
  modelVersion: string;
}

/**
 * Desk-visible metadata for a bounded P2/P4 enrollment capture session.
 * Never exposed to unauthenticated or non-owning sessions.
 */
export interface EnrollmentCaptureSessionMetadata {
  captureSessionId: string;
  stationId: string;
  grantRevision: number;
  purpose: import('../checkins').CameraGrantPurpose.ENROLL_CAPTURE;
  targetType: EnrollmentCaptureTargetType;
  memberId: string | null;
  draftReference: string | null;
  targetSampleCount: number;
  receivedSampleCount: number;
  acceptedPoses: EnrollmentCapturePose[];
  consentConfirmed?: boolean;
  consentConfirmedAt?: string | null;
  consentVersion?: string | null;
  outcomeSummary?: EnrollmentCaptureOutcomeSummary | null;
  status: EnrollmentCaptureSessionStatus;
  createdAt: string;
  expiresAt: string;
}

/**
 * Phone-visible capture assignment for an ENROLL_CAPTURE grant holder.
 * Intentionally omits memberId, portraits, descriptors, and member PII.
 */
export interface CameraPhoneCaptureAssignment {
  captureSessionId: string;
  stationId: string;
  grantRevision: number;
  targetSampleCount: number;
  receivedSampleCount: number;
  acceptedPoses: EnrollmentCapturePose[];
  status: EnrollmentCaptureSessionStatus;
  expiresAt: string;
}

export interface MemberDirectoryResponse extends PaginatedMembersResponse {
  subscriptions: import('../subscriptions').SubscriptionDetail[];
}

/** List-only subscription data. Financial history is fetched from the member profile. */
export type MemberDirectorySubscriptionSummary = Pick<
  import('../subscriptions').SubscriptionDetail,
  | 'id'
  | 'memberId'
  | 'planId'
  | 'startDate'
  | 'endDate'
  | 'effectiveStatus'
  | 'plan'
  | 'quotas'
>;

export interface MemberDirectorySummaryResponse extends PaginatedMembersResponse {
  subscriptions: MemberDirectorySubscriptionSummary[];
}

/** Minimal contact-only result for counter lookups. Never includes photos or biometrics. */
export interface MemberLookupItem {
  id: string;
  fullName: string;
  phone: string | null;
}
export interface MemberLookupResponse {
  data: MemberLookupItem[];
}
export function normalizeMemberSearch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}
export function normalizeMemberPhone(value: string): string {
  const digits = value.replace(/[^0-9]/g, '');
  return digits.length > 2 && digits.startsWith('84')
    ? '0' + digits.slice(2)
    : digits;
}
