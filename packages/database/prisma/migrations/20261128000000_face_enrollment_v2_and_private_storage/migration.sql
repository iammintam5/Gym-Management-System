-- Batch P3: Forward additive v2 face enrollment, sample metadata, private storage staging ledger,
-- and honest historical check-in provenance.
-- SAFETY INVARIANTS:
-- 1. Does NOT modify or delete legacy member_profiles.id_photo_url, member_face_descriptors (128-D),
--    subscriptions, payment_records, subscription_quotas, or existing checkins values.
-- 2. Does NOT fabricate enrollments, consent timestamps, verified face check-ins, or portraits.
-- 3. Uses COALESCE(..., FALSE) and IS TRUE so SQL 3-valued NULL logic can never bypass CHECK constraints,
--    and explicitly blocks NaN, +Infinity, -Infinity, NULL elements, wrong dimensions, and unnormalized vectors.
-- 4. Cross-row staging-vs-activation sample count and committed-sample immutability are enforced via
--    PostgreSQL triggers (not falsely claimed via single-row CHECK constraints).

BEGIN;

CREATE TYPE "CheckinVerificationSource" AS ENUM (
  'LEGACY_UNKNOWN',
  'MANUAL',
  'FACE_SERVER_VERIFIED'
);

CREATE TYPE "FaceEnrollmentStatus" AS ENUM (
  'STAGING',
  'ACTIVE',
  'SUPERSEDED',
  'REVOKED',
  'FAILED'
);

CREATE TYPE "FaceEmbeddingMetric" AS ENUM (
  'COSINE'
);

CREATE TYPE "FaceEmbeddingNormalization" AS ENUM (
  'UNIT_L2'
);

CREATE TYPE "EnrollmentCapturePose" AS ENUM (
  'FRONT',
  'LEFT_SLIGHT',
  'RIGHT_SLIGHT'
);

CREATE TYPE "FaceStorageObjectStatus" AS ENUM (
  'PENDING_UPLOAD',
  'STAGED',
  'BOUND',
  'CLEANUP_PENDING',
  'CLEANUP_CLAIMED',
  'CLEANED_UP',
  'CLEANUP_FAILED'
);

-- Strict finite float helper: rejects SQL NULL, NaN, +Infinity, and -Infinity.
CREATE OR REPLACE FUNCTION "aura_is_finite_float"(val DOUBLE PRECISION)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT COALESCE(
    val IS NOT NULL
    AND val <> 'NaN'::DOUBLE PRECISION
    AND val <> 'Infinity'::DOUBLE PRECISION
    AND val <> '-Infinity'::DOUBLE PRECISION,
    FALSE
  );
$$;

-- Strict 512-D 1-based finite unit-L2 embedding validator:
-- Rejects SQL NULL array, empty array, multi-dimensional arrays, non-1 lower bounds,
-- wrong length (e.g. 128-D legacy descriptor), NULL elements, NaN, +/-Infinity,
-- out-of-range components, zero vectors, and non-unit-L2 normalized vectors.
CREATE OR REPLACE FUNCTION "aura_is_valid_face_embedding_512"(vec DOUBLE PRECISION[])
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT COALESCE(
    vec IS NOT NULL
    AND array_ndims(vec) = 1
    AND array_lower(vec, 1) = 1
    AND array_length(vec, 1) = 512
    AND cardinality(vec) = 512
    AND array_position(vec, NULL) IS NULL
    AND array_position(vec, 'NaN'::DOUBLE PRECISION) IS NULL
    AND array_position(vec, 'Infinity'::DOUBLE PRECISION) IS NULL
    AND array_position(vec, '-Infinity'::DOUBLE PRECISION) IS NULL
    AND (
      SELECT COALESCE(
        bool_and(elem >= -1.0::DOUBLE PRECISION AND elem <= 1.0::DOUBLE PRECISION)
        AND sum(elem * elem) >= 0.998::DOUBLE PRECISION
        AND sum(elem * elem) <= 1.002::DOUBLE PRECISION,
        FALSE
      )
      FROM unnest(vec) AS t(elem)
    ),
    FALSE
  );
$$;

-- Strict private opaque object key validator:
-- Must live under owned prefix 'enrollments/v1/', end with '.jpg', contain no URL schemes,
-- query strings, fragments, backslashes, leading/trailing/double slashes, or '..' path traversal.
CREATE OR REPLACE FUNCTION "aura_is_valid_private_face_object_key"(obj_key TEXT)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT COALESCE(
    obj_key IS NOT NULL
    AND length(obj_key) >= 24
    AND length(obj_key) <= 240
    AND obj_key ~ '^enrollments/v1/[a-zA-Z0-9._-]+(/[a-zA-Z0-9._-]+)+\.jpg$'
    AND strpos(obj_key, '..') = 0
    AND strpos(obj_key, '//') = 0,
    FALSE
  );
$$;

CREATE TABLE "face_enrollments" (
  "id" UUID NOT NULL,
  "member_id" UUID NOT NULL,
  "revision" INTEGER NOT NULL,
  "status" "FaceEnrollmentStatus" NOT NULL DEFAULT 'STAGING',
  "model_pack_name" TEXT NOT NULL,
  "model_version" TEXT NOT NULL,
  "detector_model_version" TEXT NOT NULL,
  "preprocess_version" TEXT NOT NULL,
  "embedding_dimension" INTEGER NOT NULL DEFAULT 512,
  "embedding_metric" "FaceEmbeddingMetric" NOT NULL DEFAULT 'COSINE',
  "embedding_normalization" "FaceEmbeddingNormalization" NOT NULL DEFAULT 'UNIT_L2',
  "identity_embedding" DOUBLE PRECISION[] NOT NULL,
  "sample_count" INTEGER NOT NULL DEFAULT 0,
  "consent_accepted_at" TIMESTAMPTZ(3) NOT NULL,
  "consent_version" TEXT NOT NULL,
  "consent_actor_id" UUID,
  "enrolled_by_id" UUID,
  "activated_at" TIMESTAMPTZ(3),
  "superseded_at" TIMESTAMPTZ(3),
  "superseded_by_id" UUID,
  "revoked_at" TIMESTAMPTZ(3),
  "revoked_by_id" UUID,
  "revocation_reason" TEXT,
  "failure_reason" TEXT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "face_enrollments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "face_enrollments_member_id_fkey"
    FOREIGN KEY ("member_id") REFERENCES "member_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "face_enrollments_consent_actor_id_fkey"
    FOREIGN KEY ("consent_actor_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "face_enrollments_enrolled_by_id_fkey"
    FOREIGN KEY ("enrolled_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "face_enrollments_revoked_by_id_fkey"
    FOREIGN KEY ("revoked_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "face_enrollments_superseded_by_id_fkey"
    FOREIGN KEY ("superseded_by_id") REFERENCES "face_enrollments"("id") ON DELETE SET NULL ON UPDATE CASCADE,

  CONSTRAINT "face_enrollments_revision_positive_check"
    CHECK (("revision" >= 1) IS TRUE),
  CONSTRAINT "face_enrollments_metadata_binding_check"
    CHECK ((
      btrim("model_pack_name") <> '' AND length("model_pack_name") <= 64
      AND btrim("model_version") <> '' AND length("model_version") <= 128
      AND btrim("detector_model_version") <> '' AND length("detector_model_version") <= 128
      AND btrim("preprocess_version") <> '' AND length("preprocess_version") <= 128
      AND btrim("consent_version") <> '' AND length("consent_version") <= 64
      AND "embedding_dimension" = 512
      AND "embedding_metric" = 'COSINE'::"FaceEmbeddingMetric"
      AND "embedding_normalization" = 'UNIT_L2'::"FaceEmbeddingNormalization"
    ) IS TRUE),
  CONSTRAINT "face_enrollments_identity_embedding_512_check"
    CHECK ("aura_is_valid_face_embedding_512"("identity_embedding") IS TRUE),
  CONSTRAINT "face_enrollments_self_supersession_check"
    CHECK (("superseded_by_id" IS NULL OR "superseded_by_id" <> "id") IS TRUE),
  CONSTRAINT "face_enrollments_lifecycle_state_check"
    CHECK ((
      ("status" = 'STAGING'::"FaceEnrollmentStatus"
        AND "sample_count" >= 0 AND "sample_count" <= 5
        AND "activated_at" IS NULL
        AND "superseded_at" IS NULL AND "superseded_by_id" IS NULL
        AND "revoked_at" IS NULL AND "revoked_by_id" IS NULL)
      OR ("status" = 'ACTIVE'::"FaceEnrollmentStatus"
        AND "sample_count" >= 1 AND "sample_count" <= 5
        AND "activated_at" IS NOT NULL
        AND "superseded_at" IS NULL AND "superseded_by_id" IS NULL
        AND "revoked_at" IS NULL AND "revoked_by_id" IS NULL)
      OR ("status" = 'SUPERSEDED'::"FaceEnrollmentStatus"
        AND "sample_count" >= 1 AND "sample_count" <= 5
        AND "activated_at" IS NOT NULL
        AND "superseded_at" IS NOT NULL
        AND "revoked_at" IS NULL)
      OR ("status" = 'REVOKED'::"FaceEnrollmentStatus"
        AND "sample_count" >= 0 AND "sample_count" <= 5
        AND "revoked_at" IS NOT NULL)
      OR ("status" = 'FAILED'::"FaceEnrollmentStatus"
        AND "sample_count" >= 0 AND "sample_count" <= 5
        AND "activated_at" IS NULL
        AND "superseded_at" IS NULL AND "superseded_by_id" IS NULL)
    ) IS TRUE)
);

CREATE UNIQUE INDEX "face_enrollments_member_id_revision_key"
  ON "face_enrollments"("member_id", "revision");
CREATE UNIQUE INDEX "face_enrollments_id_member_id_key"
  ON "face_enrollments"("id", "member_id");
CREATE UNIQUE INDEX "face_enrollments_id_member_id_revision_key"
  ON "face_enrollments"("id", "member_id", "revision");
CREATE UNIQUE INDEX "face_enrollments_id_model_version_preprocess_version_key"
  ON "face_enrollments"("id", "model_version", "preprocess_version");

-- Partial unique index: enforces at most ONE ACTIVE enrollment per member concurrently.
CREATE UNIQUE INDEX "face_enrollments_one_active_per_member_key"
  ON "face_enrollments"("member_id")
  WHERE ("status" = 'ACTIVE'::"FaceEnrollmentStatus");

CREATE INDEX "face_enrollments_member_id_status_idx"
  ON "face_enrollments"("member_id", "status");
CREATE INDEX "face_enrollments_active_model_idx"
  ON "face_enrollments"("model_version", "preprocess_version", "revision")
  WHERE ("status" = 'ACTIVE'::"FaceEnrollmentStatus");
CREATE INDEX "face_enrollments_enrolled_by_id_idx"
  ON "face_enrollments"("enrolled_by_id");
CREATE INDEX "face_enrollments_revoked_by_id_idx"
  ON "face_enrollments"("revoked_by_id");

CREATE TABLE "face_enrollment_samples" (
  "id" UUID NOT NULL,
  "enrollment_id" UUID NOT NULL,
  "ordinal" INTEGER NOT NULL,
  "pose" "EnrollmentCapturePose",
  "storage_bucket" TEXT NOT NULL,
  "object_key" TEXT NOT NULL,
  "content_type" TEXT NOT NULL DEFAULT 'image/jpeg',
  "byte_length" INTEGER NOT NULL,
  "sha256" TEXT NOT NULL,
  "image_width" INTEGER NOT NULL,
  "image_height" INTEGER NOT NULL,
  "detection_score" DOUBLE PRECISION NOT NULL,
  "blur_score" DOUBLE PRECISION,
  "face_box_width" DOUBLE PRECISION,
  "face_box_height" DOUBLE PRECISION,
  "model_version" TEXT NOT NULL,
  "preprocess_version" TEXT NOT NULL,
  "embedding_dimension" INTEGER NOT NULL DEFAULT 512,
  "embedding" DOUBLE PRECISION[] NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "face_enrollment_samples_pkey" PRIMARY KEY ("id"),
  -- Composite FK guarantees sample model_version & preprocess_version match parent enrollment.
  CONSTRAINT "face_enrollment_samples_enrollment_model_fkey"
    FOREIGN KEY ("enrollment_id", "model_version", "preprocess_version")
    REFERENCES "face_enrollments"("id", "model_version", "preprocess_version")
    ON DELETE RESTRICT ON UPDATE RESTRICT,

  CONSTRAINT "face_enrollment_samples_ordinal_bounds_check"
    CHECK (("ordinal" >= 1 AND "ordinal" <= 5) IS TRUE),
  CONSTRAINT "face_enrollment_samples_storage_key_check"
    CHECK ((
      "storage_bucket" ~ '^[a-z0-9][a-z0-9._-]{1,62}$'
      AND "aura_is_valid_private_face_object_key"("object_key")
      AND "content_type" = 'image/jpeg'
      AND "byte_length" > 0 AND "byte_length" <= 524288
      AND "sha256" ~ '^[0-9a-f]{64}$'
    ) IS TRUE),
  CONSTRAINT "face_enrollment_samples_dimensions_quality_check"
    CHECK ((
      "image_width" >= 112 AND "image_width" <= 4096
      AND "image_height" >= 112 AND "image_height" <= 4096
      AND ("image_width" * "image_height") <= 1000000
      AND "aura_is_finite_float"("detection_score")
      AND "detection_score" > 0.0::DOUBLE PRECISION AND "detection_score" <= 1.0::DOUBLE PRECISION
      AND ("blur_score" IS NULL OR ("aura_is_finite_float"("blur_score") AND "blur_score" >= 0.0::DOUBLE PRECISION))
      AND ("face_box_width" IS NULL OR ("aura_is_finite_float"("face_box_width") AND "face_box_width" > 0.0::DOUBLE PRECISION AND "face_box_width" <= "image_width"::DOUBLE PRECISION))
      AND ("face_box_height" IS NULL OR ("aura_is_finite_float"("face_box_height") AND "face_box_height" > 0.0::DOUBLE PRECISION AND "face_box_height" <= "image_height"::DOUBLE PRECISION))
      AND "embedding_dimension" = 512
    ) IS TRUE),
  CONSTRAINT "face_enrollment_samples_embedding_512_check"
    CHECK ("aura_is_valid_face_embedding_512"("embedding") IS TRUE)
);

CREATE UNIQUE INDEX "face_enrollment_samples_object_key_key"
  ON "face_enrollment_samples"("object_key");
CREATE UNIQUE INDEX "face_enrollment_samples_enrollment_id_ordinal_key"
  ON "face_enrollment_samples"("enrollment_id", "ordinal");
CREATE UNIQUE INDEX "face_enrollment_samples_storage_bucket_object_key_key"
  ON "face_enrollment_samples"("storage_bucket", "object_key");

-- Cross-row & lifecycle trigger 1: Protects face_enrollments monotonic lifecycle transitions,
-- immutable identity/version/revision attributes, and prevents deleting committed enrollments.
CREATE OR REPLACE FUNCTION "aura_protect_face_enrollments_lifecycle"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" IN (
      'ACTIVE'::"FaceEnrollmentStatus",
      'SUPERSEDED'::"FaceEnrollmentStatus",
      'REVOKED'::"FaceEnrollmentStatus"
    ) THEN
      RAISE EXCEPTION 'Committed or revoked face enrollment % (status %) cannot be deleted',
        OLD."id", OLD."status"
        USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."member_id" IS DISTINCT FROM OLD."member_id"
     OR NEW."revision" IS DISTINCT FROM OLD."revision"
     OR NEW."model_pack_name" IS DISTINCT FROM OLD."model_pack_name"
     OR NEW."model_version" IS DISTINCT FROM OLD."model_version"
     OR NEW."detector_model_version" IS DISTINCT FROM OLD."detector_model_version"
     OR NEW."preprocess_version" IS DISTINCT FROM OLD."preprocess_version"
     OR NEW."embedding_dimension" IS DISTINCT FROM OLD."embedding_dimension"
     OR NEW."embedding_metric" IS DISTINCT FROM OLD."embedding_metric"
     OR NEW."embedding_normalization" IS DISTINCT FROM OLD."embedding_normalization" THEN
    RAISE EXCEPTION 'Face enrollment % ownership, revision, and model/preprocessor bindings are immutable',
      OLD."id"
      USING ERRCODE = '23514';
  END IF;

  IF OLD."status" = 'STAGING'::"FaceEnrollmentStatus" THEN
    IF NEW."status" NOT IN (
      'STAGING'::"FaceEnrollmentStatus",
      'ACTIVE'::"FaceEnrollmentStatus",
      'FAILED'::"FaceEnrollmentStatus",
      'REVOKED'::"FaceEnrollmentStatus"
    ) THEN
      RAISE EXCEPTION 'Invalid face enrollment lifecycle transition for %: % -> %',
        OLD."id", OLD."status", NEW."status"
        USING ERRCODE = '23514';
    END IF;
  ELSIF OLD."status" = 'ACTIVE'::"FaceEnrollmentStatus" THEN
    IF NEW."status" NOT IN (
      'ACTIVE'::"FaceEnrollmentStatus",
      'SUPERSEDED'::"FaceEnrollmentStatus",
      'REVOKED'::"FaceEnrollmentStatus"
    ) THEN
      RAISE EXCEPTION 'Invalid face enrollment lifecycle transition for %: % -> %',
        OLD."id", OLD."status", NEW."status"
        USING ERRCODE = '23514';
    END IF;
  ELSIF OLD."status" = 'SUPERSEDED'::"FaceEnrollmentStatus" THEN
    IF NEW."status" NOT IN (
      'SUPERSEDED'::"FaceEnrollmentStatus",
      'REVOKED'::"FaceEnrollmentStatus"
    ) THEN
      RAISE EXCEPTION 'Invalid face enrollment lifecycle transition for %: % -> %',
        OLD."id", OLD."status", NEW."status"
        USING ERRCODE = '23514';
    END IF;
  ELSIF OLD."status" IN ('REVOKED'::"FaceEnrollmentStatus", 'FAILED'::"FaceEnrollmentStatus") THEN
    IF NEW."status" IS DISTINCT FROM OLD."status" THEN
      RAISE EXCEPTION 'Terminal face enrollment % (status %) cannot transition to %',
        OLD."id", OLD."status", NEW."status"
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF OLD."status" IN (
    'ACTIVE'::"FaceEnrollmentStatus",
    'SUPERSEDED'::"FaceEnrollmentStatus",
    'REVOKED'::"FaceEnrollmentStatus"
  ) THEN
    IF NEW."identity_embedding" IS DISTINCT FROM OLD."identity_embedding"
       OR NEW."sample_count" IS DISTINCT FROM OLD."sample_count"
       OR NEW."consent_accepted_at" IS DISTINCT FROM OLD."consent_accepted_at"
       OR NEW."consent_version" IS DISTINCT FROM OLD."consent_version"
       OR NEW."consent_actor_id" IS DISTINCT FROM OLD."consent_actor_id"
       OR NEW."enrolled_by_id" IS DISTINCT FROM OLD."enrolled_by_id"
       OR (OLD."activated_at" IS NOT NULL AND NEW."activated_at" IS DISTINCT FROM OLD."activated_at")
       OR (OLD."superseded_by_id" IS NOT NULL AND NEW."superseded_by_id" IS DISTINCT FROM OLD."superseded_by_id") THEN
      RAISE EXCEPTION 'Committed face enrollment % attributes (identity_embedding, sample_count, consent, activation) are immutable',
        OLD."id"
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "face_enrollments_lifecycle_guard_trg"
  BEFORE UPDATE OR DELETE ON "face_enrollments"
  FOR EACH ROW
  EXECUTE FUNCTION "aura_protect_face_enrollments_lifecycle"();

-- Cross-row trigger 2: Enforces that transitioning/inserting/updating a face_enrollment in ACTIVE
-- or SUPERSEDED state actually has 1..5 contiguous sample rows matching sample_count.
CREATE OR REPLACE FUNCTION "aura_enforce_face_enrollment_activation_samples"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  actual_count INTEGER;
  distinct_ord INTEGER;
  min_ord INTEGER;
  max_ord INTEGER;
BEGIN
  IF NEW."status" IN ('ACTIVE'::"FaceEnrollmentStatus", 'SUPERSEDED'::"FaceEnrollmentStatus") THEN
    SELECT COUNT(*)::INTEGER, COUNT(DISTINCT "ordinal")::INTEGER, MIN("ordinal"), MAX("ordinal")
      INTO actual_count, distinct_ord, min_ord, max_ord
      FROM "face_enrollment_samples"
      WHERE "enrollment_id" = NEW."id";

    IF actual_count < 1
       OR actual_count > 5
       OR actual_count <> NEW."sample_count"
       OR distinct_ord <> actual_count
       OR min_ord <> 1
       OR max_ord <> actual_count THEN
      RAISE EXCEPTION 'ACTIVE/SUPERSEDED face enrollment % requires 1..5 contiguous samples matching sample_count (expected %, found %)',
        NEW."id", NEW."sample_count", actual_count
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "face_enrollments_require_samples_on_activate_trg"
  AFTER INSERT OR UPDATE ON "face_enrollments"
  FOR EACH ROW
  EXECUTE FUNCTION "aura_enforce_face_enrollment_activation_samples"();

-- Cross-row trigger 3: Samples may only be inserted, updated, or deleted while parent enrollment
-- is strictly in STAGING (serialized via FOR NO KEY UPDATE on parent row), enrollment_id and
-- object identity are permanently immutable after insertion, and samples may never bind an object
-- that has already entered the cleanup lifecycle.
CREATE OR REPLACE FUNCTION "aura_protect_face_enrollment_samples_lifecycle"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  parent_status "FaceEnrollmentStatus";
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT "status" INTO parent_status
      FROM "face_enrollments"
      WHERE "id" = NEW."enrollment_id"
      FOR NO KEY UPDATE;
    IF NOT FOUND OR parent_status IS DISTINCT FROM 'STAGING'::"FaceEnrollmentStatus" THEN
      RAISE EXCEPTION 'Samples may only be added while face enrollment % is in STAGING status (current: %)',
        NEW."enrollment_id", parent_status
        USING ERRCODE = '23514';
    END IF;

    PERFORM 1
      FROM "face_storage_staged_objects"
      WHERE "storage_bucket" = NEW."storage_bucket"
        AND "object_key" = NEW."object_key"
        AND (
          "status" IN (
            'CLEANUP_PENDING'::"FaceStorageObjectStatus",
            'CLEANUP_CLAIMED'::"FaceStorageObjectStatus",
            'CLEANED_UP'::"FaceStorageObjectStatus",
            'CLEANUP_FAILED'::"FaceStorageObjectStatus"
          )
          OR "claim_generation" > 0
        )
      FOR SHARE;
    IF FOUND THEN
      RAISE EXCEPTION 'Cannot bind face enrollment sample to object %/% that has entered cleanup lifecycle',
        NEW."storage_bucket", NEW."object_key"
        USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW."id" IS DISTINCT FROM OLD."id"
       OR NEW."enrollment_id" IS DISTINCT FROM OLD."enrollment_id"
       OR NEW."storage_bucket" IS DISTINCT FROM OLD."storage_bucket"
       OR NEW."object_key" IS DISTINCT FROM OLD."object_key"
       OR NEW."content_type" IS DISTINCT FROM OLD."content_type"
       OR NEW."byte_length" IS DISTINCT FROM OLD."byte_length"
       OR NEW."sha256" IS DISTINCT FROM OLD."sha256" THEN
      RAISE EXCEPTION 'Face enrollment sample % parent enrollment_id and storage object identity are immutable',
        OLD."id"
        USING ERRCODE = '23514';
    END IF;

    SELECT "status" INTO parent_status
      FROM "face_enrollments"
      WHERE "id" = OLD."enrollment_id"
      FOR NO KEY UPDATE;
    IF NOT FOUND OR parent_status IS DISTINCT FROM 'STAGING'::"FaceEnrollmentStatus" THEN
      RAISE EXCEPTION 'Face enrollment samples are immutable unless parent enrollment % is in STAGING status (current: %)',
        OLD."enrollment_id", parent_status
        USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
  ELSE
    SELECT "status" INTO parent_status
      FROM "face_enrollments"
      WHERE "id" = OLD."enrollment_id"
      FOR NO KEY UPDATE;
    IF NOT FOUND OR parent_status IS DISTINCT FROM 'STAGING'::"FaceEnrollmentStatus" THEN
      RAISE EXCEPTION 'Face enrollment samples cannot be deleted unless parent enrollment % is in STAGING status (current: %)',
        OLD."enrollment_id", parent_status
        USING ERRCODE = '23514';
    END IF;

    RETURN OLD;
  END IF;
END;
$$;

CREATE TRIGGER "face_enrollment_samples_lifecycle_guard_trg"
  BEFORE INSERT OR UPDATE OR DELETE ON "face_enrollment_samples"
  FOR EACH ROW
  EXECUTE FUNCTION "aura_protect_face_enrollment_samples_lifecycle"();

CREATE TABLE "face_storage_staged_objects" (
  "id" UUID NOT NULL,
  "member_id" UUID,
  "owner_draft_ref" TEXT,
  "storage_bucket" TEXT NOT NULL,
  "object_key" TEXT NOT NULL,
  "content_type" TEXT NOT NULL DEFAULT 'image/jpeg',
  "byte_length" INTEGER NOT NULL,
  "sha256" TEXT NOT NULL,
  "status" "FaceStorageObjectStatus" NOT NULL DEFAULT 'PENDING_UPLOAD',
  "bound_enrollment_id" UUID,
  "bound_sample_id" UUID,
  "actor_id" UUID,
  "grace_expires_at" TIMESTAMPTZ(3) NOT NULL,
  "cleanup_eligible_at" TIMESTAMPTZ(3),
  "claim_token" UUID,
  "claim_generation" INTEGER NOT NULL DEFAULT 0,
  "claimed_at" TIMESTAMPTZ(3),
  "claim_expires_at" TIMESTAMPTZ(3),
  "upload_completed_at" TIMESTAMPTZ(3),
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "max_attempts" INTEGER NOT NULL DEFAULT 5,
  "next_attempt_at" TIMESTAMPTZ(3),
  "last_error_code" TEXT,
  "cleaned_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "face_storage_staged_objects_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "face_storage_staged_objects_member_id_fkey"
    FOREIGN KEY ("member_id") REFERENCES "member_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "face_storage_staged_objects_bound_enrollment_id_fkey"
    FOREIGN KEY ("bound_enrollment_id") REFERENCES "face_enrollments"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "face_storage_staged_objects_bound_sample_id_fkey"
    FOREIGN KEY ("bound_sample_id") REFERENCES "face_enrollment_samples"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "face_storage_staged_objects_actor_id_fkey"
    FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,

  CONSTRAINT "face_storage_staged_objects_owner_check"
    CHECK ((
      "member_id" IS NOT NULL
      OR ("owner_draft_ref" IS NOT NULL AND btrim("owner_draft_ref") <> '' AND length("owner_draft_ref") <= 128)
    ) IS TRUE),
  CONSTRAINT "face_storage_staged_objects_payload_check"
    CHECK ((
      "storage_bucket" ~ '^[a-z0-9][a-z0-9._-]{1,62}$'
      AND "aura_is_valid_private_face_object_key"("object_key")
      AND "content_type" = 'image/jpeg'
      AND "byte_length" > 0 AND "byte_length" <= 524288
      AND "sha256" ~ '^[0-9a-f]{64}$'
      AND "claim_generation" >= 0
      AND "attempt_count" >= 0 AND "attempt_count" <= 100
      AND "max_attempts" >= 1 AND "max_attempts" <= 20
      AND ("last_error_code" IS NULL OR length("last_error_code") <= 128)
    ) IS TRUE),
  CONSTRAINT "face_storage_staged_objects_lifecycle_check"
    CHECK ((
      ("status" = 'PENDING_UPLOAD'::"FaceStorageObjectStatus"
        AND "bound_enrollment_id" IS NULL
        AND "bound_sample_id" IS NULL
        AND "claim_token" IS NULL
        AND "claim_expires_at" IS NULL
        AND "cleaned_at" IS NULL
        AND "claim_generation" = 0)
      OR ("status" = 'STAGED'::"FaceStorageObjectStatus"
        AND "bound_enrollment_id" IS NULL
        AND "bound_sample_id" IS NULL
        AND "claim_token" IS NULL
        AND "claim_expires_at" IS NULL
        AND "cleaned_at" IS NULL
        AND "claim_generation" = 0)
      OR ("status" = 'BOUND'::"FaceStorageObjectStatus"
        AND "bound_enrollment_id" IS NOT NULL
        AND "bound_sample_id" IS NOT NULL
        AND "claim_token" IS NULL
        AND "claim_expires_at" IS NULL
        AND "cleaned_at" IS NULL
        AND "claim_generation" = 0)
      OR ("status" = 'CLEANUP_PENDING'::"FaceStorageObjectStatus"
        AND "bound_enrollment_id" IS NULL
        AND "bound_sample_id" IS NULL
        AND "claim_token" IS NULL
        AND "claim_expires_at" IS NULL
        AND "cleaned_at" IS NULL)
      OR ("status" = 'CLEANUP_CLAIMED'::"FaceStorageObjectStatus"
        AND "bound_enrollment_id" IS NULL
        AND "bound_sample_id" IS NULL
        AND "claim_token" IS NOT NULL
        AND "claimed_at" IS NOT NULL
        AND "claim_expires_at" IS NOT NULL
        AND "claim_expires_at" > "claimed_at"
        AND "cleaned_at" IS NULL
        AND "claim_generation" >= 1
        AND "attempt_count" >= 1)
      OR ("status" = 'CLEANED_UP'::"FaceStorageObjectStatus"
        AND "bound_enrollment_id" IS NULL
        AND "bound_sample_id" IS NULL
        AND "claim_token" IS NULL
        AND "claim_expires_at" IS NULL
        AND "cleaned_at" IS NOT NULL
        AND "claim_generation" >= 1)
      OR ("status" = 'CLEANUP_FAILED'::"FaceStorageObjectStatus"
        AND "bound_enrollment_id" IS NULL
        AND "bound_sample_id" IS NULL
        AND "claim_token" IS NULL
        AND "claim_expires_at" IS NULL
        AND "cleaned_at" IS NULL)
    ) IS TRUE)
);

-- Cross-row & state-machine trigger 4: Protects face_storage_staged_objects against BOUND unbinding
-- and strictly forbids reviving any CLEANUP_PENDING/CLEANUP_CLAIMED/CLEANED_UP/CLEANUP_FAILED row
-- back into PENDING_UPLOAD, STAGED, or BOUND.
CREATE OR REPLACE FUNCTION "aura_protect_face_storage_staged_objects_lifecycle"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" = 'BOUND'::"FaceStorageObjectStatus" OR OLD."bound_sample_id" IS NOT NULL THEN
      RAISE EXCEPTION 'BOUND staged storage object % cannot be deleted',
        OLD."id"
        USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."storage_bucket" IS DISTINCT FROM OLD."storage_bucket"
     OR NEW."object_key" IS DISTINCT FROM OLD."object_key"
     OR NEW."content_type" IS DISTINCT FROM OLD."content_type"
     OR NEW."byte_length" IS DISTINCT FROM OLD."byte_length"
     OR NEW."sha256" IS DISTINCT FROM OLD."sha256"
     OR NEW."claim_generation" < OLD."claim_generation" THEN
    RAISE EXCEPTION 'Staged storage object % identity is immutable and claim_generation must be monotonic',
      OLD."id"
      USING ERRCODE = '23514';
  END IF;

  IF OLD."status" = 'BOUND'::"FaceStorageObjectStatus" THEN
    IF NEW."status" IS DISTINCT FROM 'BOUND'::"FaceStorageObjectStatus"
       OR NEW."bound_enrollment_id" IS DISTINCT FROM OLD."bound_enrollment_id"
       OR NEW."bound_sample_id" IS DISTINCT FROM OLD."bound_sample_id"
       OR NEW."member_id" IS DISTINCT FROM OLD."member_id" THEN
      RAISE EXCEPTION 'BOUND staged storage object % cannot be unbound or reassigned',
        OLD."id"
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD."status" IN (
    'CLEANUP_PENDING'::"FaceStorageObjectStatus",
    'CLEANUP_CLAIMED'::"FaceStorageObjectStatus",
    'CLEANED_UP'::"FaceStorageObjectStatus",
    'CLEANUP_FAILED'::"FaceStorageObjectStatus"
  ) OR OLD."claim_generation" > 0 THEN
    IF NEW."status" IN (
      'PENDING_UPLOAD'::"FaceStorageObjectStatus",
      'STAGED'::"FaceStorageObjectStatus",
      'BOUND'::"FaceStorageObjectStatus"
    ) THEN
      RAISE EXCEPTION 'Staged storage object % in cleanup lifecycle (status %, generation %) can never be revived into %',
        OLD."id", OLD."status", OLD."claim_generation", NEW."status"
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "face_storage_staged_objects_lifecycle_guard_trg"
  BEFORE UPDATE OR DELETE ON "face_storage_staged_objects"
  FOR EACH ROW
  EXECUTE FUNCTION "aura_protect_face_storage_staged_objects_lifecycle"();

CREATE UNIQUE INDEX "face_storage_staged_objects_object_key_key"
  ON "face_storage_staged_objects"("object_key");
CREATE UNIQUE INDEX "face_storage_staged_objects_bound_sample_id_key"
  ON "face_storage_staged_objects"("bound_sample_id");
CREATE UNIQUE INDEX "face_storage_staged_objects_storage_bucket_object_key_key"
  ON "face_storage_staged_objects"("storage_bucket", "object_key");
CREATE INDEX "face_storage_staged_objects_status_grace_expires_at_idx"
  ON "face_storage_staged_objects"("status", "grace_expires_at");
CREATE INDEX "face_storage_staged_objects_status_cleanup_eligible_at_next_idx"
  ON "face_storage_staged_objects"("status", "cleanup_eligible_at", "next_attempt_at");
CREATE INDEX "face_storage_staged_objects_status_claim_expires_at_idx"
  ON "face_storage_staged_objects"("status", "claim_expires_at");
CREATE INDEX "face_storage_staged_objects_member_id_idx"
  ON "face_storage_staged_objects"("member_id");
CREATE INDEX "face_storage_staged_objects_bound_enrollment_id_idx"
  ON "face_storage_staged_objects"("bound_enrollment_id");

-- Additive check-in provenance columns:
-- Existing/historical rows receive 'LEGACY_UNKNOWN' with NULL verified enrollment/revision.
ALTER TABLE "checkins"
  ADD COLUMN "verification_source" "CheckinVerificationSource" NOT NULL DEFAULT 'LEGACY_UNKNOWN',
  ADD COLUMN "verified_enrollment_id" UUID,
  ADD COLUMN "verified_enrollment_revision" INTEGER,
  ADD COLUMN "verified_model_version" TEXT;

ALTER TABLE "checkins"
  ADD CONSTRAINT "checkins_verified_enrollment_fkey"
  FOREIGN KEY ("verified_enrollment_id", "member_id", "verified_enrollment_revision")
  REFERENCES "face_enrollments"("id", "member_id", "revision")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "checkins"
  ADD CONSTRAINT "checkins_verification_provenance_check"
  CHECK ((
    ("verification_source" IN ('LEGACY_UNKNOWN'::"CheckinVerificationSource", 'MANUAL'::"CheckinVerificationSource")
      AND "verified_enrollment_id" IS NULL
      AND "verified_enrollment_revision" IS NULL
      AND "verified_model_version" IS NULL)
    OR ("verification_source" = 'FACE_SERVER_VERIFIED'::"CheckinVerificationSource"
      AND "verified_enrollment_id" IS NOT NULL
      AND "verified_enrollment_revision" IS NOT NULL
      AND "verified_enrollment_revision" >= 1
      AND "verified_model_version" IS NOT NULL
      AND btrim("verified_model_version") <> ''
      AND length("verified_model_version") <= 128)
  ) IS TRUE);

CREATE INDEX "checkins_verified_enrollment_id_idx"
  ON "checkins"("verified_enrollment_id");

COMMIT;
