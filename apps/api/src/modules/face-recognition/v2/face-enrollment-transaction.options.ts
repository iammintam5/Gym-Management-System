/**
 * Enrollment performs several serialized DB round trips while holding identity locks.
 * Allow a bounded budget for hosted PostgreSQL instead of Prisma's 5-second default.
 * Image inference, uploads and signed URLs must stay outside these transactions.
 * Keep lock wait + execution below the web proxy's 30-second request deadline.
 */
export const FACE_ENROLLMENT_TRANSACTION_OPTIONS = {
  maxWait: 5_000,
  timeout: 20_000,
} as const;
