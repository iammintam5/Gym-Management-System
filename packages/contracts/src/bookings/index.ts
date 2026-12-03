export enum BookingStatus {
  BOOKED = 'BOOKED',
  CANCELLED = 'CANCELLED',
  COMPLETED = 'COMPLETED',
  NO_SHOW = 'NO_SHOW',
}

export enum AttendanceStatus {
  PENDING = 'PENDING',
  PRESENT = 'PRESENT',
  ABSENT = 'ABSENT',
  NO_SHOW = 'NO_SHOW',
}

export enum ClassBookingSource {
  MEMBER_SELF = 'MEMBER_SELF',
  STAFF_ON_BEHALF = 'STAFF_ON_BEHALF',
  DESK_WALK_IN = 'DESK_WALK_IN',
}

export enum ClassCancellationSource {
  MEMBER_SELF = 'MEMBER_SELF',
  STAFF_DESK = 'STAFF_DESK',
  GYM_SCHEDULE_CANCELLED = 'GYM_SCHEDULE_CANCELLED',
  SUBSCRIPTION_CANCELLED = 'SUBSCRIPTION_CANCELLED',
}

export enum ClassBookingEventType {
  BOOKED = 'BOOKED',
  REBOOKED = 'REBOOKED',
  WALK_IN_ATTENDED = 'WALK_IN_ATTENDED',
  CANCELLED_BY_MEMBER = 'CANCELLED_BY_MEMBER',
  CANCELLED_BY_STAFF = 'CANCELLED_BY_STAFF',
  CANCELLED_BY_GYM = 'CANCELLED_BY_GYM',
  CANCELLED_BY_SUBSCRIPTION = 'CANCELLED_BY_SUBSCRIPTION',
  ATTENDED = 'ATTENDED',
  NO_SHOW = 'NO_SHOW',
}

export enum ClassQuotaEffect {
  RESERVED_ONE = 'RESERVED_ONE',
  UNLIMITED_NO_DEDUCTION = 'UNLIMITED_NO_DEDUCTION',
  RELEASED_ONE = 'RELEASED_ONE',
  CONSUMED_ONE = 'CONSUMED_ONE',
  FORFEITED_NO_SHOW_ONE = 'FORFEITED_NO_SHOW_ONE',
  RESERVED_AND_CONSUMED_ONE = 'RESERVED_AND_CONSUMED_ONE',
  NONE = 'NONE',
}

export const CLASS_WALK_IN_POLICY = {
  allowedRoles: ['ADMIN', 'STAFF'] as const,
  graceMinutesAfterStart: 10,
  graceMsAfterStart: 10 * 60 * 1000,
  timeZone: 'Asia/Ho_Chi_Minh',
} as const;

export type WalkInWindowDenialReason =
  'INVALID_TIMING' | 'BEFORE_START' | 'AFTER_GRACE_WINDOW' | 'AT_OR_AFTER_END';

export type WalkInWindowEvaluation =
  { allowed: true } | { allowed: false; reason: WalkInWindowDenialReason };

export function evaluateClassWalkInWindow(
  startsAt: Date | string,
  endsAt: Date | string,
  now: Date | string,
): WalkInWindowEvaluation {
  const startMs = new Date(startsAt).getTime();
  const endMs = new Date(endsAt).getTime();
  const nowMs = new Date(now).getTime();

  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    !Number.isFinite(nowMs) ||
    startMs >= endMs
  ) {
    return { allowed: false, reason: 'INVALID_TIMING' };
  }
  if (nowMs < startMs) {
    return { allowed: false, reason: 'BEFORE_START' };
  }
  if (nowMs >= endMs) {
    return { allowed: false, reason: 'AT_OR_AFTER_END' };
  }
  if (nowMs > startMs + CLASS_WALK_IN_POLICY.graceMsAfterStart) {
    return { allowed: false, reason: 'AFTER_GRACE_WINDOW' };
  }
  return { allowed: true };
}

export function describeClassQuotaEffectVi(
  quotaEffect?: ClassQuotaEffect | string | null,
  unlimitedQuota = false,
): string | null {
  if (
    quotaEffect === ClassQuotaEffect.UNLIMITED_NO_DEDUCTION ||
    (unlimitedQuota &&
      quotaEffect !== ClassQuotaEffect.RELEASED_ONE &&
      quotaEffect !== ClassQuotaEffect.RESERVED_ONE &&
      quotaEffect !== ClassQuotaEffect.CONSUMED_ONE &&
      quotaEffect !== ClassQuotaEffect.FORFEITED_NO_SHOW_ONE &&
      quotaEffect !== ClassQuotaEffect.RESERVED_AND_CONSUMED_ONE)
  ) {
    return 'Gói không giới hạn lượt lớp (không trừ lượt)';
  }

  switch (quotaEffect) {
    case ClassQuotaEffect.RESERVED_ONE:
      return 'Đã giữ 1 lượt lớp';
    case ClassQuotaEffect.RELEASED_ONE:
      return 'Đã trả 1 lượt lớp';
    case ClassQuotaEffect.CONSUMED_ONE:
    case ClassQuotaEffect.RESERVED_AND_CONSUMED_ONE:
      return 'Đã dùng 1 lượt lớp';
    case ClassQuotaEffect.FORFEITED_NO_SHOW_ONE:
      return 'Đã trừ 1 lượt lớp (vắng mặt)';
    case ClassQuotaEffect.NONE:
      return 'Không thay đổi lượt lớp';
    default:
      return null;
  }
}

export interface ClassBookingEventDetail {
  id: string;
  bookingId: string;
  scheduleId: string;
  className: string;
  startsAt: string;
  endsAt: string;
  eventType: ClassBookingEventType;
  bookingSource: ClassBookingSource | null;
  cancellationSource: ClassCancellationSource | null;
  quotaEffect: ClassQuotaEffect;
  reservedDelta: number;
  usedDelta: number;
  unlimitedQuota: boolean;
  reason: string | null;
  actorId: string | null;
  actorRole: string | null;
  actorName: string | null;
  occurredAt: string;
}

const viDateFmt = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});
const viTimeFmt = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function formatClassBookingEventSummaryVi(
  event: Pick<
    ClassBookingEventDetail,
    | 'className'
    | 'startsAt'
    | 'eventType'
    | 'cancellationSource'
    | 'quotaEffect'
    | 'unlimitedQuota'
    | 'reason'
  >,
): string {
  const start = new Date(event.startsAt);
  const when = Number.isNaN(start.getTime())
    ? event.startsAt
    : `ngày ${viDateFmt.format(start)} lúc ${viTimeFmt.format(start)}`;

  let head: string;
  switch (event.eventType) {
    case ClassBookingEventType.CANCELLED_BY_GYM:
      head = `Phòng tập hủy lớp ${event.className} ${when}`;
      break;
    case ClassBookingEventType.CANCELLED_BY_STAFF:
      head = `Quầy lễ tân hủy chỗ lớp ${event.className} ${when}`;
      break;
    case ClassBookingEventType.CANCELLED_BY_MEMBER:
      head = `Bạn đã hủy chỗ lớp ${event.className} ${when}`;
      break;
    case ClassBookingEventType.CANCELLED_BY_SUBSCRIPTION:
      head = `Hủy chỗ do hủy gói tập — lớp ${event.className} ${when}`;
      break;
    case ClassBookingEventType.WALK_IN_ATTENDED:
      head = `Điểm danh trực tiếp tại quầy lớp ${event.className} ${when}`;
      break;
    case ClassBookingEventType.ATTENDED:
      head = `Đã tham gia lớp ${event.className} ${when}`;
      break;
    case ClassBookingEventType.NO_SHOW:
      head = `Vắng mặt lớp ${event.className} ${when}`;
      break;
    case ClassBookingEventType.REBOOKED:
      head = `Đặt lại chỗ lớp ${event.className} ${when}`;
      break;
    case ClassBookingEventType.BOOKED:
    default:
      head = `Đặt chỗ lớp ${event.className} ${when}`;
      break;
  }

  const segments = [head];
  if (event.reason && event.reason.trim()) {
    segments.push(event.reason.trim());
  }
  const quotaText = describeClassQuotaEffectVi(
    event.quotaEffect,
    event.unlimitedQuota,
  );
  if (quotaText) {
    segments.push(quotaText);
  }
  return segments.join(' — ');
}

export interface ClassBookingDetail {
  id: string;
  scheduleId: string;
  className: string;
  classDescription?: string | null;
  trainerName: string;
  trainerPhone?: string | null;
  startsAt: string;
  endsAt: string;
  memberId: string;
  memberCode: string;
  memberFullName: string;
  memberIdPhotoUrl?: string | null;
  subscriptionId: string;
  quotaId: string;
  status: BookingStatus;
  attendance: AttendanceStatus;
  bookingSource?: ClassBookingSource | null;
  cancellationSource?: ClassCancellationSource | null;
  cancelReason?: string | null;
  cancelledById?: string | null;
  cancelledByName?: string | null;
  quotaEffect?: ClassQuotaEffect | null;
  unlimitedQuota?: boolean;
  cancelledAt: string | null;
  attendedAt: string | null;
  createdAt: string;
  events?: ClassBookingEventDetail[];
}

/** Defaults to history; upcoming is filtered and ordered before pagination. */
export enum ClassBookingView {
  HISTORY = 'HISTORY',
  /** Past bookings and retained cancellations, including a rebooked future class. */
  PAST = 'PAST',
  UPCOMING = 'UPCOMING',
}

export interface ClassBookingQuery {
  scheduleId?: string;
  bookingId?: string;
  page?: number;
  limit?: number;
  status?: BookingStatus;
  attendance?: AttendanceStatus;
  view?: ClassBookingView;
}

export interface PaginatedClassBookingsResponse {
  data: ClassBookingDetail[];
  meta: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface PtBookingDetail {
  id: string;
  memberId: string;
  memberCode: string;
  memberFullName: string;
  memberPhone?: string | null;
  memberIdPhotoUrl?: string | null;
  trainerId: string;
  trainerName: string;
  trainerPhone?: string | null;
  subscriptionId: string;
  sourceSubscriptionId?: string | null;
  quotaId: string | null;
  ptPurchaseId?: string | null;
  availabilityId?: string | null;
  startsAt: string;
  endsAt: string;
  status: BookingStatus;
  attendance: AttendanceStatus;
  cancelledAt: string | null;
  attendedAt: string | null;
  createdAt: string;
}

export interface PaginatedPtBookingsResponse {
  data: PtBookingDetail[];
  meta: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}
