export const NotificationEventType = {
  CLASS_SCHEDULE_CREATED_ASSIGNED: 'CLASS_SCHEDULE_CREATED_ASSIGNED',
  CLASS_SCHEDULE_RESCHEDULED: 'CLASS_SCHEDULE_RESCHEDULED',
  CLASS_SCHEDULE_UPDATED: 'CLASS_SCHEDULE_UPDATED',
  CLASS_SCHEDULE_TRAINER_ASSIGNED: 'CLASS_SCHEDULE_TRAINER_ASSIGNED',
  CLASS_SCHEDULE_TRAINER_UNASSIGNED: 'CLASS_SCHEDULE_TRAINER_UNASSIGNED',
  CLASS_SCHEDULE_CANCELLED: 'CLASS_SCHEDULE_CANCELLED',
  CLASS_BOOKING_CREATED_BY_STAFF: 'CLASS_BOOKING_CREATED_BY_STAFF',
  CLASS_BOOKING_CANCELLED_BY_STAFF: 'CLASS_BOOKING_CANCELLED_BY_STAFF',
  SUBSCRIPTION_CREATED: 'SUBSCRIPTION_CREATED',
  SUBSCRIPTION_RENEWED: 'SUBSCRIPTION_RENEWED',
  SUBSCRIPTION_ACTIVATED: 'SUBSCRIPTION_ACTIVATED',
  SUBSCRIPTION_CANCELLED: 'SUBSCRIPTION_CANCELLED',
  SUBSCRIPTION_REFUNDED: 'SUBSCRIPTION_REFUNDED',
  PAYMENT_CONFIRMED: 'PAYMENT_CONFIRMED',
  FREEZE_REQUESTED: 'FREEZE_REQUESTED',
  FREEZE_APPROVED: 'FREEZE_APPROVED',
  FREEZE_REJECTED: 'FREEZE_REJECTED',
  FREEZE_STARTED: 'FREEZE_STARTED',
  FREEZE_AUTO_RESTORED: 'FREEZE_AUTO_RESTORED',
  FREEZE_RESTORED: 'FREEZE_RESTORED',
  EXPIRY_REMINDER: 'EXPIRY_REMINDER',
} as const;
export type NotificationEventType =
  (typeof NotificationEventType)[keyof typeof NotificationEventType];

export const NOTIFICATION_POLICY = {
  defaultLimit: 15,
  minLimit: 1,
  maxLimit: 20,
  foregroundPollIntervalMs: 30_000,
  expiryReminderMilestonesDays: [7, 1] as const,
} as const;

export interface NotificationDetail {
  id: string;
  userId: string;
  eventKey?: string | null;
  title: string;
  body: string;
  data?: Record<string, unknown> | null;
  readAt: string | null;
  isRead: boolean;
  createdAt: string;
}

export interface UserNotificationsPaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
}

export interface UserNotificationsResponse {
  unreadCount: number;
  totalCount: number;
  data: NotificationDetail[];
  meta?: UserNotificationsPaginationMeta;
}
