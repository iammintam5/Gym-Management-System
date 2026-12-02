-- Batch P4: Forward additive server-bound onboarding face enrollment drafts and durable
-- idempotency records cooperating with P2 ephemeral station replay state.
-- SAFETY INVARIANTS:
-- 1. Preserves all pre-P3 and P3 tables, triggers, constraints, and legacy 128-D descriptors untouched.
-- 2. Enforces explicit consent, immutable ownership/session bindings, 512-D unit-L2 embeddings on
--    CAPTURED/CONSUMED drafts, and terminal-state protection via PostgreSQL CHECKs and triggers.
-- 3. Applied ONLY on disposable 127.0.0.1 PostgreSQL test clusters in P4; never applied to live Supabase.

BEGIN;

CREATE TYPE "FaceEnrollmentDraftStatus" AS ENUM (
  'OPEN',
  'CAPTURED',
  'CONSUMED',
  'CANCELLED',
  'EXPIRED',
  'FAILED'
);

CREATE TABLE "face_enrollment_drafts" (
  "id" UUID NOT NULL,
  "draft_reference" TEXT NOT NULL,
  "actor_id" UUID NOT NULL,
  "desk_session_id" UUID NOT NULL,
  "station_id" TEXT,
  "capture_session_id" UUID,
  "status" "FaceEnrollmentDraftStatus" NOT NULL DEFAULT 'OPEN',
  "consent_confirmed" BOOLEAN NOT NULL DEFAULT TRUE,
  "consent_accepted_at" TIMESTAMPTZ(3) NOT NULL,
  "consent_version" TEXT NOT NULL,
  "model_version" TEXT,
  "preprocess_version" TEXT,
  "sample_count" INTEGER NOT NULL DEFAULT 0,
  "identity_embedding" DOUBLE PRECISION[] NOT NULL DEFAULT ARRAY[]::DOUBLE PRECISION[],
  "prepared_samples" JSONB,
  "consumed_member_id" UUID,
  "consumed_enrollment_id" UUID,
  "failure_code" TEXT,
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "face_enrollment_drafts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "face_enrollment_drafts_actor_id_fkey"
    FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "face_enrollment_drafts_consumed_member_id_fkey"
    FOREIGN KEY ("consumed_member_id") REFERENCES "member_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE,

  CONSTRAINT "face_enrollment_drafts_reference_consent_check"
    CHECK ((
      "draft_reference" ~ '^fdr_[0-9a-f]{32}$'
      AND "consent_confirmed" IS TRUE
      AND btrim("consent_version") <> '' AND length("consent_version") <= 64
      AND ("station_id" IS NULL OR "station_id" ~ '^[a-zA-Z0-9_-]{1,50}$')
      AND ("failure_code" IS NULL OR length("failure_code") <= 128)
    ) IS TRUE),

  CONSTRAINT "face_enrollment_drafts_lifecycle_check"
    CHECK ((
      ("status" = 'OPEN'::"FaceEnrollmentDraftStatus"
        AND "sample_count" = 0
        AND cardinality("identity_embedding") = 0
        AND "prepared_samples" IS NULL
        AND "consumed_member_id" IS NULL
        AND "consumed_enrollment_id" IS NULL)
      OR ("status" = 'CAPTURED'::"FaceEnrollmentDraftStatus"
        AND "sample_count" >= 1 AND "sample_count" <= 5
        AND "model_version" IS NOT NULL AND btrim("model_version") <> ''
        AND "preprocess_version" IS NOT NULL AND btrim("preprocess_version") <> ''
        AND "aura_is_valid_face_embedding_512"("identity_embedding") IS TRUE
        AND "prepared_samples" IS NOT NULL
        AND jsonb_typeof("prepared_samples") = 'array'
        AND jsonb_array_length("prepared_samples") = "sample_count"
        AND "consumed_member_id" IS NULL
        AND "consumed_enrollment_id" IS NULL)
      OR ("status" = 'CONSUMED'::"FaceEnrollmentDraftStatus"
        AND "sample_count" >= 1 AND "sample_count" <= 5
        AND "model_version" IS NOT NULL AND btrim("model_version") <> ''
        AND "preprocess_version" IS NOT NULL AND btrim("preprocess_version") <> ''
        AND "aura_is_valid_face_embedding_512"("identity_embedding") IS TRUE
        AND "consumed_member_id" IS NOT NULL
        AND "consumed_enrollment_id" IS NOT NULL)
      OR ("status" IN (
        'CANCELLED'::"FaceEnrollmentDraftStatus",
        'EXPIRED'::"FaceEnrollmentDraftStatus",
        'FAILED'::"FaceEnrollmentDraftStatus"
      )
        AND "consumed_member_id" IS NULL
        AND "consumed_enrollment_id" IS NULL)
    ) IS TRUE)
);

CREATE UNIQUE INDEX "face_enrollment_drafts_draft_reference_key"
  ON "face_enrollment_drafts"("draft_reference");
CREATE INDEX "face_enrollment_drafts_actor_session_status_idx"
  ON "face_enrollment_drafts"("actor_id", "desk_session_id", "status");
CREATE INDEX "face_enrollment_drafts_status_expires_at_idx"
  ON "face_enrollment_drafts"("status", "expires_at");

CREATE OR REPLACE FUNCTION "aura_protect_face_enrollment_drafts_lifecycle"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" = 'CONSUMED'::"FaceEnrollmentDraftStatus" THEN
      RAISE EXCEPTION 'CONSUMED face enrollment draft % cannot be deleted',
        OLD."id"
        USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."draft_reference" IS DISTINCT FROM OLD."draft_reference"
     OR NEW."actor_id" IS DISTINCT FROM OLD."actor_id"
     OR NEW."desk_session_id" IS DISTINCT FROM OLD."desk_session_id"
     OR NEW."consent_confirmed" IS DISTINCT FROM OLD."consent_confirmed"
     OR NEW."consent_accepted_at" IS DISTINCT FROM OLD."consent_accepted_at"
     OR NEW."consent_version" IS DISTINCT FROM OLD."consent_version" THEN
    RAISE EXCEPTION 'Face enrollment draft % ownership, session binding, and consent record are immutable',
      OLD."id"
      USING ERRCODE = '23514';
  END IF;

  IF OLD."status" IN (
    'CONSUMED'::"FaceEnrollmentDraftStatus",
    'CANCELLED'::"FaceEnrollmentDraftStatus",
    'EXPIRED'::"FaceEnrollmentDraftStatus",
    'FAILED'::"FaceEnrollmentDraftStatus"
  ) THEN
    IF NEW."status" IS DISTINCT FROM OLD."status"
       OR NEW."consumed_member_id" IS DISTINCT FROM OLD."consumed_member_id"
       OR NEW."consumed_enrollment_id" IS DISTINCT FROM OLD."consumed_enrollment_id" THEN
      RAISE EXCEPTION 'Terminal face enrollment draft % (status %) cannot transition to %',
        OLD."id", OLD."status", NEW."status"
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "face_enrollment_drafts_lifecycle_guard_trg"
  BEFORE UPDATE OR DELETE ON "face_enrollment_drafts"
  FOR EACH ROW
  EXECUTE FUNCTION "aura_protect_face_enrollment_drafts_lifecycle"();

CREATE TABLE "face_enrollment_operation_records" (
  "id" UUID NOT NULL,
  "operation" TEXT NOT NULL,
  "request_id" TEXT NOT NULL,
  "actor_id" UUID NOT NULL,
  "payload_digest" TEXT NOT NULL,
  "member_id" UUID,
  "enrollment_id" UUID,
  "draft_id" UUID,
  "response_status" INTEGER NOT NULL,
  "response_body" JSONB NOT NULL,
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "face_enrollment_operation_records_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "face_enrollment_operation_records_actor_id_fkey"
    FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,

  CONSTRAINT "face_enrollment_operation_records_fields_check"
    CHECK ((
      btrim("operation") <> '' AND length("operation") <= 64
      AND "request_id" ~ '^[a-zA-Z0-9_-]{8,100}$'
      AND "payload_digest" ~ '^[0-9a-f]{64}$'
      AND "response_status" >= 200 AND "response_status" <= 299
      AND jsonb_typeof("response_body") = 'object'
    ) IS TRUE)
);

CREATE UNIQUE INDEX "face_enrollment_operation_records_operation_request_id_key"
  ON "face_enrollment_operation_records"("operation", "request_id");
CREATE INDEX "face_enrollment_operation_records_actor_created_at_idx"
  ON "face_enrollment_operation_records"("actor_id", "created_at");
CREATE INDEX "face_enrollment_operation_records_expires_at_idx"
  ON "face_enrollment_operation_records"("expires_at");

CREATE OR REPLACE FUNCTION "aura_protect_face_enrollment_operation_records"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Committed face enrollment operation idempotency record % is immutable',
    OLD."id"
    USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER "face_enrollment_operation_records_immutable_trg"
  BEFORE UPDATE ON "face_enrollment_operation_records"
  FOR EACH ROW
  EXECUTE FUNCTION "aura_protect_face_enrollment_operation_records"();

COMMIT;
