export const SYSTEM_ACTOR_ID = '00000000-0000-0000-0000-000000000000';

export const AuditEntityType = {
  MEMBER_PROFILE: 'MemberProfile',
  EMPLOYEE_PROFILE: 'EmployeeProfile',
  GYM_CLASS: 'GymClass',
  CLASS_SCHEDULE: 'ClassSchedule',
  CLASS_BOOKING: 'ClassBooking',
  MEMBERSHIP_PLAN: 'MembershipPlan',
  SUBSCRIPTION: 'Subscription',
  SUBSCRIPTION_QUOTA: 'SubscriptionQuota',
  PAYMENT_RECORD: 'PaymentRecord',
  LEGACY_PAYMENT_RECORD: 'PAYMENT_RECORD',
  SUBSCRIPTION_FREEZE: 'SubscriptionFreeze',
  USER: 'User',
  MEMBER_PHOTO: 'MEMBER_PHOTO',
  FACE_ENROLLMENT: 'FACE_ENROLLMENT',
  FACE_STORAGE: 'FACE_STORAGE',
  PT_BOOKING: 'PtBooking',
} as const;
export type AuditEntityType =
  (typeof AuditEntityType)[keyof typeof AuditEntityType];

export const AuditAction = {
  CREATE_MEMBER: 'CREATE_MEMBER',
  UPDATE_MEMBER_PROFILE: 'UPDATE_MEMBER_PROFILE',
  UPDATE_MEMBER_SELF_PROFILE: 'UPDATE_MEMBER_SELF_PROFILE',
  MEMBER_PHOTO_ENROLLED: 'MEMBER_PHOTO_ENROLLED',
  MEMBER_PHOTO_REPLACED: 'MEMBER_PHOTO_REPLACED',
  MEMBER_PHOTO_DELETED: 'MEMBER_PHOTO_DELETED',
  MEMBER_PHOTO_REJECTED: 'MEMBER_PHOTO_REJECTED',
  CREATE_EMPLOYEE: 'CREATE_EMPLOYEE',
  UPDATE_EMPLOYEE: 'UPDATE_EMPLOYEE',
  UPDATE_EMPLOYEE_QUALIFICATIONS: 'UPDATE_EMPLOYEE_QUALIFICATIONS',
  UPDATE_EMPLOYEE_SELF_PROFILE: 'UPDATE_EMPLOYEE_SELF_PROFILE',
  UPDATE_USER_ACCOUNT: 'UPDATE_USER_ACCOUNT',
  ACTIVATE_USER_ACCOUNT: 'ACTIVATE_USER_ACCOUNT',
  DEACTIVATE_USER_ACCOUNT: 'DEACTIVATE_USER_ACCOUNT',
  UPDATE_USER_ROLES: 'UPDATE_USER_ROLES',
  CHANGE_USER_PASSWORD: 'CHANGE_USER_PASSWORD',
  CREATE_GYM_CLASS: 'CREATE_GYM_CLASS',
  DELETE_GYM_CLASS: 'DELETE_GYM_CLASS',
  UPDATE_GYM_CLASS: 'UPDATE_GYM_CLASS',
  ACTIVATE_GYM_CLASS: 'ACTIVATE_GYM_CLASS',
  DEACTIVATE_GYM_CLASS: 'DEACTIVATE_GYM_CLASS',
  CREATE_CLASS_SCHEDULE: 'CREATE_CLASS_SCHEDULE',
  UPDATE_CLASS_SCHEDULE: 'UPDATE_CLASS_SCHEDULE',
  REASSIGN_CLASS_SCHEDULE_TRAINER: 'REASSIGN_CLASS_SCHEDULE_TRAINER',
  CANCEL_CLASS_SCHEDULE: 'CANCEL_CLASS_SCHEDULE',
  CREATE_CLASS_BOOKING: 'CREATE_CLASS_BOOKING',
  DESK_WALK_IN_ATTENDANCE: 'DESK_WALK_IN_ATTENDANCE',
  CANCEL_CLASS_BOOKING: 'CANCEL_CLASS_BOOKING',
  MARK_CLASS_ATTENDANCE: 'MARK_CLASS_ATTENDANCE',
  MARK_CLASS_NO_SHOW: 'MARK_CLASS_NO_SHOW',
  CREATE_MEMBERSHIP_PLAN: 'CREATE_MEMBERSHIP_PLAN',
  UPDATE_MEMBERSHIP_PLAN: 'UPDATE_MEMBERSHIP_PLAN',
  ACTIVATE_MEMBERSHIP_PLAN: 'ACTIVATE_MEMBERSHIP_PLAN',
  DEACTIVATE_MEMBERSHIP_PLAN: 'DEACTIVATE_MEMBERSHIP_PLAN',
  UPDATE_PLAN_ENTITLEMENTS: 'UPDATE_PLAN_ENTITLEMENTS',
  CREATE_SUBSCRIPTION: 'CREATE_SUBSCRIPTION',
  RENEW_SUBSCRIPTION: 'RENEW_SUBSCRIPTION',
  ACTIVATE_SUBSCRIPTION: 'ACTIVATE_SUBSCRIPTION',
  CANCEL_SUBSCRIPTION: 'CANCEL_SUBSCRIPTION',
  ADJUST_QUOTA: 'ADJUST_QUOTA',
  CREATE_PAYMENT: 'CREATE_PAYMENT',
  CONFIRM_PAYMENT: 'CONFIRM_PAYMENT',
  REFUND_PAYMENT: 'REFUND_PAYMENT',
  REQUEST_FREEZE: 'REQUEST_FREEZE',
  CREATE_FREEZE: 'CREATE_FREEZE',
  APPROVE_FREEZE: 'APPROVE_FREEZE',
  REJECT_FREEZE: 'REJECT_FREEZE',
  START_FREEZE: 'START_FREEZE',
  RESTORE_FREEZE: 'RESTORE_FREEZE',
} as const;
export type AuditAction = (typeof AuditAction)[keyof typeof AuditAction];

export const AUDIT_ENTITY_LABELS: Readonly<Record<string, string>> = {
  Subscription: 'Gói tập hội viên',
  SUBSCRIPTION: 'Gói tập hội viên',
  PaymentRecord: 'Giao dịch thanh toán',
  PAYMENT_RECORD: 'Giao dịch thanh toán',
  SubscriptionQuota: 'Hạn mức buổi tập',
  SUBSCRIPTION_QUOTA: 'Hạn mức buổi tập',
  SubscriptionFreeze: 'Bảo lưu gói tập',
  SUBSCRIPTION_FREEZE: 'Bảo lưu gói tập',
  MemberProfile: 'Hồ sơ hội viên',
  MEMBER_PROFILE: 'Hồ sơ hội viên',
  MEMBER_PHOTO: 'Ảnh nhận diện hội viên',
  FACE_ENROLLMENT: 'Đăng ký khuôn mặt',
  FACE_STORAGE: 'Lưu trữ nhận diện',
  EmployeeProfile: 'Hồ sơ nhân sự',
  EMPLOYEE_PROFILE: 'Hồ sơ nhân sự',
  GymClass: 'Bộ môn lớp nhóm',
  GYM_CLASS: 'Bộ môn lớp nhóm',
  ClassSchedule: 'Lịch lớp nhóm',
  CLASS_SCHEDULE: 'Lịch lớp nhóm',
  ClassBooking: 'Đặt chỗ lớp nhóm',
  CLASS_BOOKING: 'Đặt chỗ lớp nhóm',
  PtBooking: 'Lịch tập PT 1-1',
  PT_BOOKING: 'Lịch tập PT 1-1',
  MembershipPlan: 'Gói dịch vụ',
  MEMBERSHIP_PLAN: 'Gói dịch vụ',
  User: 'Tài khoản người dùng',
  USER: 'Tài khoản người dùng',
};

export const AUDIT_ENTITY_ALIASES: Readonly<Record<string, readonly string[]>> =
  {
    MemberProfile: [
      'MemberProfile',
      'MEMBER_PROFILE',
      'MEMBER_PHOTO',
      'FACE_ENROLLMENT',
      'FACE_STORAGE',
    ],
    EmployeeProfile: ['EmployeeProfile', 'EMPLOYEE_PROFILE'],
    GymClass: ['GymClass', 'GYM_CLASS'],
    ClassSchedule: ['ClassSchedule', 'CLASS_SCHEDULE'],
    ClassBooking: ['ClassBooking', 'CLASS_BOOKING'],
    MembershipPlan: ['MembershipPlan', 'MEMBERSHIP_PLAN'],
    Subscription: ['Subscription', 'SUBSCRIPTION'],
    SubscriptionQuota: ['SubscriptionQuota', 'SUBSCRIPTION_QUOTA'],
    PaymentRecord: ['PaymentRecord', 'PAYMENT_RECORD'],
    SubscriptionFreeze: ['SubscriptionFreeze', 'SUBSCRIPTION_FREEZE'],
    PtBooking: ['PtBooking', 'PT_BOOKING'],
    User: ['User', 'USER'],
  };

export const AUDIT_ACTION_LABELS: Readonly<
  Record<
    string,
    { label: string; tone: 'orange' | 'emerald' | 'amber' | 'rose' | 'zinc' }
  >
> = {
  CREATE_MEMBER: { label: 'Tạo hồ sơ hội viên', tone: 'emerald' },
  UPDATE_MEMBER_PROFILE: { label: 'Cập nhật hồ sơ hội viên', tone: 'amber' },
  UPDATE_MEMBER_SELF_PROFILE: {
    label: 'Hội viên tự sửa liên hệ',
    tone: 'zinc',
  },
  MEMBER_PHOTO_ENROLLED: { label: 'Đăng ký ảnh nhận diện', tone: 'emerald' },
  MEMBER_PHOTO_REPLACED: { label: 'Cập nhật ảnh nhận diện', tone: 'amber' },
  MEMBER_PHOTO_DELETED: { label: 'Gỡ ảnh nhận diện', tone: 'rose' },
  MEMBER_PHOTO_REJECTED: { label: 'Từ chối ảnh trùng khuôn mặt', tone: 'rose' },
  FACE_ENROLLMENT_ACTIVATED: {
    label: 'Kích hoạt nhận diện khuôn mặt',
    tone: 'emerald',
  },
  FACE_ENROLLMENT_REPLACED: {
    label: 'Thay thế nhận diện khuôn mặt',
    tone: 'amber',
  },
  FACE_ENROLLMENT_REVOKED: {
    label: 'Thu hồi nhận diện khuôn mặt',
    tone: 'rose',
  },
  CREATE_EMPLOYEE: { label: 'Tạo hồ sơ nhân sự', tone: 'emerald' },
  UPDATE_EMPLOYEE: { label: 'Cập nhật hồ sơ nhân sự', tone: 'amber' },
  UPDATE_EMPLOYEE_QUALIFICATIONS: {
    label: 'Cập nhật bộ môn phụ trách',
    tone: 'amber',
  },
  UPDATE_EMPLOYEE_SELF_PROFILE: {
    label: 'Nhân sự tự sửa liên hệ',
    tone: 'zinc',
  },
  UPDATE_USER_ACCOUNT: { label: 'Cập nhật tài khoản', tone: 'amber' },
  ACTIVATE_USER_ACCOUNT: { label: 'Mở khóa tài khoản', tone: 'emerald' },
  DEACTIVATE_USER_ACCOUNT: { label: 'Khóa tài khoản', tone: 'rose' },
  UPDATE_USER_ROLES: { label: 'Cập nhật vai trò', tone: 'amber' },
  CHANGE_USER_PASSWORD: { label: 'Đổi mật khẩu', tone: 'zinc' },
  CREATE_GYM_CLASS: { label: 'Tạo bộ môn lớp nhóm', tone: 'emerald' },
  DELETE_GYM_CLASS: { label: 'Xóa bộ môn', tone: 'rose' },
  UPDATE_GYM_CLASS: { label: 'Cập nhật bộ môn', tone: 'amber' },
  ACTIVATE_GYM_CLASS: { label: 'Mở lại bộ môn', tone: 'emerald' },
  DEACTIVATE_GYM_CLASS: { label: 'Tạm ngưng bộ môn', tone: 'rose' },
  CREATE_CLASS_SCHEDULE: { label: 'Tạo ca học nhóm', tone: 'emerald' },
  UPDATE_CLASS_SCHEDULE: { label: 'Cập nhật ca học', tone: 'amber' },
  REASSIGN_CLASS_SCHEDULE_TRAINER: {
    label: 'Đổi HLV phụ trách ca',
    tone: 'amber',
  },
  CANCEL_CLASS_SCHEDULE: { label: 'Hủy ca học nhóm', tone: 'rose' },
  CREATE_CLASS_BOOKING: { label: 'Đặt chỗ lớp nhóm', tone: 'emerald' },
  DESK_WALK_IN_ATTENDANCE: {
    label: 'Điểm danh khách trực tiếp',
    tone: 'emerald',
  },
  CANCEL_CLASS_BOOKING: { label: 'Hủy đặt chỗ lớp', tone: 'rose' },
  CANCEL_BOOKING: { label: 'Hủy lịch đặt chỗ', tone: 'rose' },
  MARK_CLASS_ATTENDANCE: { label: 'Điểm danh có mặt', tone: 'emerald' },
  MARK_CLASS_NO_SHOW: { label: 'Đánh dấu vắng mặt', tone: 'rose' },
  MARK_NO_SHOW: { label: 'Đánh dấu vắng mặt', tone: 'rose' },
  CREATE_MEMBERSHIP_PLAN: { label: 'Tạo gói dịch vụ', tone: 'emerald' },
  UPDATE_MEMBERSHIP_PLAN: { label: 'Cập nhật gói dịch vụ', tone: 'amber' },
  ACTIVATE_MEMBERSHIP_PLAN: { label: 'Mở bán gói dịch vụ', tone: 'emerald' },
  DEACTIVATE_MEMBERSHIP_PLAN: { label: 'Ngừng gói dịch vụ', tone: 'rose' },
  UPDATE_PLAN_ENTITLEMENTS: { label: 'Cập nhật quyền lợi gói', tone: 'amber' },
  CREATE_SUBSCRIPTION: { label: 'Đăng ký gói tập', tone: 'emerald' },
  ACTIVATE_SUBSCRIPTION: { label: 'Kích hoạt gói tập', tone: 'emerald' },
  RENEW_SUBSCRIPTION: { label: 'Gia hạn gói tập', tone: 'emerald' },
  CANCEL_SUBSCRIPTION: { label: 'Hủy gói tập', tone: 'rose' },
  ADJUST_QUOTA: { label: 'Điều chỉnh buổi tập', tone: 'amber' },
  MANUAL_QUOTA_ADJUSTMENT: { label: 'Điều chỉnh buổi tập', tone: 'amber' },
  CREATE_PAYMENT: { label: 'Ghi nhận thanh toán', tone: 'emerald' },
  CONFIRM_PAYMENT: { label: 'Xác nhận thu tiền', tone: 'emerald' },
  REFUND_PAYMENT: { label: 'Hoàn tiền biên lai', tone: 'orange' },
  REQUEST_FREEZE: { label: 'Gửi yêu cầu bảo lưu', tone: 'amber' },
  CREATE_FREEZE: { label: 'Tạo lệnh bảo lưu', tone: 'amber' },
  APPROVE_FREEZE: { label: 'Duyệt bảo lưu', tone: 'emerald' },
  REJECT_FREEZE: { label: 'Từ chối bảo lưu', tone: 'rose' },
  START_FREEZE: { label: 'Bắt đầu bảo lưu', tone: 'amber' },
  RESTORE_FREEZE: { label: 'Mở lại gói bảo lưu', tone: 'emerald' },
};

const FORBIDDEN_AUDIT_KEY_PATTERN =
  /password|secret|token|authorization|cookie|photo(?!(?:version|status)$)|image|datauri|signedurl|previewurl|url$|descriptor|embedding|vector|preparedsamples|objectkey|storagebucket/i;

function isForbiddenAuditStringValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^data:image\//i.test(trimmed)) return true;
  if (/^\$2[aby]\$\d{2}\$/.test(trimmed)) return true;
  if (/^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./.test(trimmed)) return true;
  if (
    /^https?:\/\//i.test(trimmed) &&
    /(token=|X-Amz-|\/object\/sign\/|signature=)/i.test(trimmed)
  ) {
    return true;
  }
  return false;
}

function sanitizeAuditValue(value: unknown, depth = 0): unknown {
  if (value === null) return null;
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    if (isForbiddenAuditStringValue(value)) return undefined;
    return value.length > 500 ? value.slice(0, 500) : value;
  }
  if (Array.isArray(value)) {
    if (value.length > 64 && value.every((item) => typeof item === 'number')) {
      // Never persist biometric float vectors in audit metadata.
      return undefined;
    }
    if (depth >= 2) return undefined;
    return value
      .slice(0, 50)
      .map((item) => sanitizeAuditValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (typeof value === 'object' && depth < 2) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_AUDIT_KEY_PATTERN.test(k)) continue;
      const cleaned = sanitizeAuditValue(v, depth + 1);
      if (cleaned !== undefined) {
        out[k] = cleaned;
      }
    }
    return out;
  }
  return undefined;
}

export function sanitizeAuditMetadata(
  metadata?: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!metadata) return null;
  const cleaned = sanitizeAuditValue(metadata, 0);
  if (
    !cleaned ||
    typeof cleaned !== 'object' ||
    Array.isArray(cleaned) ||
    Object.keys(cleaned).length === 0
  ) {
    return null;
  }
  return cleaned as Record<string, unknown>;
}

export interface AuditLogDetail {
  id: string;
  actorId: string | null;
  actorType?: 'USER' | 'SYSTEM';
  actorName?: string | null;
  actorEmail?: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  operationKey?: string | null;
  metadata?: Record<string, unknown> | null;
  createdAt: string;
}

export interface PaginatedAuditLogsResponse {
  data: AuditLogDetail[];
  meta: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}
