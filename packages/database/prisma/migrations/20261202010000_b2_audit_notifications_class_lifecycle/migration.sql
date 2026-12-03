-- Additive forward migration for B2: transaction-aware audit keys, per-user notification event keys,
-- durable class schedule cancellation metadata, booking actor/source metadata, and append-only class booking events.
-- Historical records keep NULL metadata rather than fabricated reasons or actors.

CREATE TYPE "ClassBookingSource" AS ENUM ('MEMBER_SELF', 'STAFF_ON_BEHALF', 'DESK_WALK_IN');
CREATE TYPE "ClassCancellationSource" AS ENUM ('MEMBER_SELF', 'STAFF_DESK', 'GYM_SCHEDULE_CANCELLED', 'SUBSCRIPTION_CANCELLED');
CREATE TYPE "ClassBookingEventType" AS ENUM (
  'BOOKED',
  'REBOOKED',
  'WALK_IN_ATTENDED',
  'CANCELLED_BY_MEMBER',
  'CANCELLED_BY_STAFF',
  'CANCELLED_BY_GYM',
  'CANCELLED_BY_SUBSCRIPTION',
  'ATTENDED',
  'NO_SHOW'
);
CREATE TYPE "ClassQuotaEffect" AS ENUM (
  'RESERVED_ONE',
  'UNLIMITED_NO_DEDUCTION',
  'RELEASED_ONE',
  'CONSUMED_ONE',
  'FORFEITED_NO_SHOW_ONE',
  'RESERVED_AND_CONSUMED_ONE',
  'NONE'
);

ALTER TABLE "class_schedules"
  ADD COLUMN "cancelled_at" TIMESTAMPTZ(3),
  ADD COLUMN "cancelled_by_id" UUID,
  ADD COLUMN "cancel_reason" TEXT,
  ADD COLUMN "cancel_operation_key" TEXT;

CREATE UNIQUE INDEX "class_schedules_cancel_operation_key_key"
  ON "class_schedules"("cancel_operation_key");
CREATE INDEX "class_schedules_cancelled_by_id_idx"
  ON "class_schedules"("cancelled_by_id");

ALTER TABLE "class_schedules"
  ADD CONSTRAINT "class_schedules_cancelled_by_id_fkey"
  FOREIGN KEY ("cancelled_by_id") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "class_bookings"
  ADD COLUMN "booking_source" "ClassBookingSource",
  ADD COLUMN "created_by_id" UUID,
  ADD COLUMN "cancelled_by_id" UUID,
  ADD COLUMN "attended_by_id" UUID,
  ADD COLUMN "cancellation_source" "ClassCancellationSource",
  ADD COLUMN "cancel_reason" TEXT,
  ADD COLUMN "last_quota_effect" "ClassQuotaEffect";

CREATE INDEX "class_bookings_created_by_id_idx" ON "class_bookings"("created_by_id");
CREATE INDEX "class_bookings_cancelled_by_id_idx" ON "class_bookings"("cancelled_by_id");
CREATE INDEX "class_bookings_attended_by_id_idx" ON "class_bookings"("attended_by_id");

ALTER TABLE "class_bookings"
  ADD CONSTRAINT "class_bookings_created_by_id_fkey"
  FOREIGN KEY ("created_by_id") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "class_bookings"
  ADD CONSTRAINT "class_bookings_cancelled_by_id_fkey"
  FOREIGN KEY ("cancelled_by_id") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "class_bookings"
  ADD CONSTRAINT "class_bookings_attended_by_id_fkey"
  FOREIGN KEY ("attended_by_id") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "class_booking_events" (
  "id" UUID NOT NULL,
  "booking_id" UUID NOT NULL,
  "schedule_id" UUID NOT NULL,
  "member_id" UUID NOT NULL,
  "subscription_id" UUID NOT NULL,
  "quota_id" UUID NOT NULL,
  "event_type" "ClassBookingEventType" NOT NULL,
  "booking_source" "ClassBookingSource",
  "cancellation_source" "ClassCancellationSource",
  "quota_effect" "ClassQuotaEffect" NOT NULL,
  "reserved_delta" INTEGER NOT NULL DEFAULT 0,
  "used_delta" INTEGER NOT NULL DEFAULT 0,
  "unlimited_quota" BOOLEAN NOT NULL DEFAULT false,
  "reason" TEXT,
  "actor_id" UUID,
  "actor_role" "UserRole",
  "operation_key" TEXT,
  "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "class_booking_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "class_booking_events_operation_key_key"
  ON "class_booking_events"("operation_key");
CREATE INDEX "class_booking_events_member_id_occurred_at_idx"
  ON "class_booking_events"("member_id", "occurred_at");
CREATE INDEX "class_booking_events_booking_id_occurred_at_idx"
  ON "class_booking_events"("booking_id", "occurred_at");
CREATE INDEX "class_booking_events_schedule_id_occurred_at_idx"
  ON "class_booking_events"("schedule_id", "occurred_at");
CREATE INDEX "class_booking_events_actor_id_idx"
  ON "class_booking_events"("actor_id");

ALTER TABLE "class_booking_events"
  ADD CONSTRAINT "class_booking_events_booking_id_fkey"
  FOREIGN KEY ("booking_id") REFERENCES "class_bookings"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "class_booking_events"
  ADD CONSTRAINT "class_booking_events_schedule_id_fkey"
  FOREIGN KEY ("schedule_id") REFERENCES "class_schedules"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "class_booking_events"
  ADD CONSTRAINT "class_booking_events_member_id_fkey"
  FOREIGN KEY ("member_id") REFERENCES "member_profiles"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "class_booking_events"
  ADD CONSTRAINT "class_booking_events_subscription_id_fkey"
  FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "class_booking_events"
  ADD CONSTRAINT "class_booking_events_quota_id_fkey"
  FOREIGN KEY ("quota_id") REFERENCES "subscription_quotas"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "class_booking_events"
  ADD CONSTRAINT "class_booking_events_actor_id_fkey"
  FOREIGN KEY ("actor_id") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "notifications"
  ADD COLUMN "event_key" TEXT;

CREATE UNIQUE INDEX "notifications_user_id_event_key_key"
  ON "notifications"("user_id", "event_key");
CREATE INDEX "notifications_user_id_created_at_idx"
  ON "notifications"("user_id", "created_at");

ALTER TABLE "audit_logs"
  ADD COLUMN "operation_key" TEXT;

CREATE UNIQUE INDEX "audit_logs_action_entity_type_operation_key_key"
  ON "audit_logs"("action", "entity_type", "operation_key");
CREATE INDEX "audit_logs_action_created_at_idx"
  ON "audit_logs"("action", "created_at");
CREATE INDEX "audit_logs_created_at_idx"
  ON "audit_logs"("created_at");
