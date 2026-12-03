require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const sharp = require('sharp');
const { Logger } = require('@nestjs/common');
const { createPrismaClient } = require('@gym/database');
const {
  EnrollmentCapturePose,
  FACE_ENROLLMENT_MODEL_SPEC,
  FACE_STORAGE_RETENTION_POLICY,
  FaceEnrollmentStatus,
  FaceStorageErrorCode,
  FaceStorageObjectStatus,
} = require('@gym/contracts');
const {
  CheckinsService,
} = require('../dist/modules/checkins/checkins.service');
const {
  FaceStorageStagingService,
} = require('../dist/modules/face-recognition/storage/face-storage-staging.service');
const {
  InMemoryPrivateFaceStorageAdapter,
} = require('../dist/modules/face-recognition/storage/in-memory-private-storage.adapter');
const {
  normalizeFaceEmbedding512,
} = require('../dist/modules/face-recognition/v2/face-v2-domain.helpers');
const {
  createDisposableLocalPostgresDryRunDataSource,
  runFaceMigrationDryRunAudit,
} = require('../dist/modules/face-recognition/migration/face-migration-dry-run.service');
const { localPostgres } = require('./local-postgres.cjs');

const pgResolver = createRequire(require.resolve('embedded-postgres'));
const { Client } = pgResolver('pg');

const P3_MIGRATION_FOLDER =
  '20261128000000_face_enrollment_v2_and_private_storage';

function makeDeterministicUnitEmbedding512(seedIndex = 0) {
  const raw = Array.from({ length: 512 }, (_, idx) =>
    idx === seedIndex % 512 ? 0.9 : ((idx + seedIndex) % 7) * 0.01 - 0.03,
  );
  return normalizeFaceEmbedding512(raw);
}

async function makeTestJpeg(seedColor = '#224466') {
  return sharp({
    create: { width: 360, height: 480, channels: 3, background: seedColor },
  })
    .jpeg({ quality: 82 })
    .toBuffer();
}

/**
 * Disposable-test-only unused-additive DDL reversal script.
 * Strictly guarded by zero-row checks on all P3 additive tables and verified check-in columns.
 * NEVER shipped as a live/automated down command; production rollback is an app rollback retaining additive data.
 */
const DISPOSABLE_UNUSED_ADDITIVE_REVERSAL_SQL = `
DO $$
BEGIN
  IF (SELECT COUNT(*) FROM "face_enrollments") > 0
     OR (SELECT COUNT(*) FROM "face_enrollment_samples") > 0
     OR (SELECT COUNT(*) FROM "face_storage_staged_objects") > 0
     OR (SELECT COUNT(*) FROM "checkins"
          WHERE "verification_source" <> 'LEGACY_UNKNOWN'::"CheckinVerificationSource"
             OR "verified_enrollment_id" IS NOT NULL
             OR "verified_enrollment_revision" IS NOT NULL
             OR "verified_model_version" IS NOT NULL) > 0 THEN
    RAISE EXCEPTION 'Refusing additive reversal: P3 biometric or provenance records are non-empty';
  END IF;
END;
$$;

BEGIN;
DROP INDEX IF EXISTS "checkins_verified_enrollment_id_idx";
ALTER TABLE "checkins"
  DROP CONSTRAINT IF EXISTS "checkins_verification_provenance_check",
  DROP CONSTRAINT IF EXISTS "checkins_verified_enrollment_fkey",
  DROP COLUMN "verified_model_version",
  DROP COLUMN "verified_enrollment_revision",
  DROP COLUMN "verified_enrollment_id",
  DROP COLUMN "verification_source";

DROP TRIGGER IF EXISTS "face_storage_staged_objects_lifecycle_guard_trg" ON "face_storage_staged_objects";
DROP TABLE "face_storage_staged_objects";
DROP TRIGGER IF EXISTS "face_enrollment_samples_lifecycle_guard_trg" ON "face_enrollment_samples";
DROP TRIGGER IF EXISTS "face_enrollments_require_samples_on_activate_trg" ON "face_enrollments";
DROP TRIGGER IF EXISTS "face_enrollments_lifecycle_guard_trg" ON "face_enrollments";
DROP TABLE "face_enrollment_samples";
DROP TABLE "face_enrollments";

DROP FUNCTION IF EXISTS "aura_protect_face_storage_staged_objects_lifecycle"();
DROP FUNCTION IF EXISTS "aura_protect_face_enrollment_samples_lifecycle"();
DROP FUNCTION IF EXISTS "aura_enforce_face_enrollment_activation_samples"();
DROP FUNCTION IF EXISTS "aura_protect_face_enrollments_lifecycle"();
DROP FUNCTION IF EXISTS "aura_is_valid_private_face_object_key"(TEXT);
DROP FUNCTION IF EXISTS "aura_is_valid_face_embedding_512"(DOUBLE PRECISION[]);
DROP FUNCTION IF EXISTS "aura_is_finite_float"(DOUBLE PRECISION);

DROP TYPE "FaceStorageObjectStatus";
DROP TYPE "EnrollmentCapturePose";
DROP TYPE "FaceEmbeddingNormalization";
DROP TYPE "FaceEmbeddingMetric";
DROP TYPE "FaceEnrollmentStatus";
DROP TYPE "CheckinVerificationSource";
COMMIT;
`;

test(
  'P3 migration, DB constraints, concurrency, dry-run read-only, and rollback safety on disposable 127.0.0.1 PostgreSQL',
  { timeout: 180000 },
  async (t) => {
    Logger.overrideLogger(false);
    const local = await localPostgres();
    assert.equal(new URL(local.url).hostname, '127.0.0.1');

    const prisma = createPrismaClient(local.url);
    t.after(async () => {
      await prisma.$disconnect();
      await local.stop();
    });

    await t.test(
      'pre-migration fixture retains all legacy IDs/money/quotas/photos/128-D descriptors/check-ins across P3 DDL and unused reversal',
      async () => {
        const adminPg = new Client({ connectionString: local.url });
        await adminPg.connect();
        try {
          await adminPg.query('CREATE DATABASE aura_p3_premig_test');
        } finally {
          await adminPg.end();
        }

        const premigUrl = new URL(local.url);
        premigUrl.pathname = '/aura_p3_premig_test';
        assert.equal(premigUrl.hostname, '127.0.0.1');

        const migrationsDir = path.resolve(
          __dirname,
          '../../../packages/database/prisma/migrations',
        );
        const allFolders = fs
          .readdirSync(migrationsDir)
          .filter((entry) =>
            fs.existsSync(path.join(migrationsDir, entry, 'migration.sql')),
          )
          .sort();
        const preP3Folders = allFolders.filter((f) => f < P3_MIGRATION_FOLDER);
        assert.equal(preP3Folders.length, 12);

        const pg = new Client({ connectionString: premigUrl.toString() });
        await pg.connect();
        try {
          for (const folder of preP3Folders) {
            await pg.query(
              fs.readFileSync(
                path.join(migrationsDir, folder, 'migration.sql'),
                'utf8',
              ),
            );
          }

          // The current Prisma client also selects independent later read-model columns.
          // Install only those prerequisites before the snapshot; P3 itself and its
          // unused reversal are still exercised independently without any P4 DDL.
          for (const folder of [
            '20261202020000_member_lookup',
            '20261202030000_reporting_test_data_flag',
          ]) {
            await pg.query(
              fs.readFileSync(
                path.join(migrationsDir, folder, 'migration.sql'),
                'utf8',
              ),
            );
          }
          // Seed comprehensive pre-P3 legacy state
          const jpeg = await makeTestJpeg('#335577');
          const legacyPhoto = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
          const legacyPhotoVersion = createHash('md5')
            .update(legacyPhoto)
            .digest('hex');
          const legacy128 = Array.from({ length: 128 }, (_, i) => i * 0.001);
          const legacyMirrored128 = Array.from(
            { length: 128 },
            (_, i) => (127 - i) * 0.001,
          );

          const ids = {
            staffRoleId: '10000000-0000-4000-8000-000000000001',
            memberRoleId: '10000000-0000-4000-8000-000000000002',
            staffUserId: '20000000-0000-4000-8000-000000000001',
            memberUserId: '20000000-0000-4000-8000-000000000002',
            memberProfileId: '30000000-0000-4000-8000-000000000001',
            serviceTypeId: '40000000-0000-4000-8000-000000000001',
            planId: '50000000-0000-4000-8000-000000000001',
            entitlementId: '60000000-0000-4000-8000-000000000001',
            subscriptionId: '70000000-0000-4000-8000-000000000001',
            paymentId: '80000000-0000-4000-8000-000000000001',
            quotaId: '90000000-0000-4000-8000-000000000001',
            quotaTxId: 'a0000000-0000-4000-8000-000000000001',
            checkinId: 'b0000000-0000-4000-8000-000000000001',
          };

          await pg.query(
            `INSERT INTO "roles" ("id", "code", "name") VALUES ($1, 'STAFF', 'Staff'), ($2, 'MEMBER', 'Member')`,
            [ids.staffRoleId, ids.memberRoleId],
          );
          await pg.query(
            `INSERT INTO "users" ("id", "email", "password_hash", "is_active", "updated_at")
             VALUES ($1, 'staff@premig.invalid', 'hash-staff', TRUE, NOW()),
                    ($2, 'member@premig.invalid', 'hash-member', TRUE, NOW())`,
            [ids.staffUserId, ids.memberUserId],
          );
          await pg.query(
            `INSERT INTO "user_roles" ("user_id", "role_id") VALUES ($1, $2), ($3, $4)`,
            [
              ids.staffUserId,
              ids.staffRoleId,
              ids.memberUserId,
              ids.memberRoleId,
            ],
          );
          await pg.query(
            `INSERT INTO "member_profiles" ("id", "user_id", "full_name", "phone", "id_photo_url", "face_photo_version", "updated_at")
             VALUES ($1, $2, 'Nguyen Van Legacy', '0901234567', $3, $4, NOW())`,
            [
              ids.memberProfileId,
              ids.memberUserId,
              legacyPhoto,
              legacyPhotoVersion,
            ],
          );
          await pg.query(
            `INSERT INTO "member_face_descriptors" ("member_id", "model_version", "photo_version", "descriptor", "mirrored_descriptor", "updated_at")
             VALUES ($1, 'legacy-128d-v1', $2, $3, $4, NOW())`,
            [
              ids.memberProfileId,
              legacyPhotoVersion,
              legacy128,
              legacyMirrored128,
            ],
          );
          await pg.query(
            `INSERT INTO "service_types" ("id", "code", "name") VALUES ($1, 'GYM_ACCESS', 'Gym Access')`,
            [ids.serviceTypeId],
          );
          await pg.query(
            `INSERT INTO "membership_plans" ("id", "name", "duration_days", "price", "is_active", "updated_at")
             VALUES ($1, '30-Day Pass', 30, 550000.00, TRUE, NOW())`,
            [ids.planId],
          );
          await pg.query(
            `INSERT INTO "plan_entitlements" ("id", "plan_id", "service_type_id", "allocated")
             VALUES ($1, $2, $3, 10)`,
            [ids.entitlementId, ids.planId, ids.serviceTypeId],
          );
          const subStart = new Date(Date.now() - 5 * 86_400_000);
          const subEnd = new Date(Date.now() + 25 * 86_400_000);
          const historicalCheckinAt = new Date(Date.now() - 2 * 86_400_000);
          await pg.query(
            `INSERT INTO "subscriptions" ("id", "member_id", "plan_id", "start_date", "end_date", "status", "payment_status", "agreed_price", "created_by", "updated_at")
             VALUES ($1, $2, $3, $4, $5, 'ACTIVE', 'PAID', 550000.00, $6, $4)`,
            [
              ids.subscriptionId,
              ids.memberProfileId,
              ids.planId,
              subStart,
              subEnd,
              ids.staffUserId,
            ],
          );
          await pg.query(
            `INSERT INTO "payment_records" ("id", "subscription_id", "amount", "currency", "status", "method", "note", "confirmed_by", "confirmed_at")
             VALUES ($1, $2, 550000.00, 'VND', 'PAID', 'CASH', 'REC-20261128-0001', $3, $4)`,
            [ids.paymentId, ids.subscriptionId, ids.staffUserId, subStart],
          );
          await pg.query(
            `INSERT INTO "subscription_quotas" ("id", "subscription_id", "service_type_id", "allocated", "reserved", "used", "updated_at")
             VALUES ($1, $2, $3, 10, 0, 1, $4)`,
            [ids.quotaId, ids.subscriptionId, ids.serviceTypeId, subStart],
          );
          await pg.query(
            `INSERT INTO "checkins" ("id", "request_id", "gate_identifier", "member_id", "subscription_id", "quota_id", "status", "checked_in_at", "recorded_by")
             VALUES ($1, 'legacy-req-1', 'front-desk', $2, $3, $4, 'ACCEPTED', $5, $6)`,
            [
              ids.checkinId,
              ids.memberProfileId,
              ids.subscriptionId,
              ids.quotaId,
              historicalCheckinAt,
              ids.staffUserId,
            ],
          );
          await pg.query(
            `INSERT INTO "quota_transactions" ("id", "quota_id", "subscription_id", "type", "allocated_delta", "reserved_delta", "used_delta", "idempotency_key", "reference_type", "reference_id", "created_by")
             VALUES ($1, $2, $3, 'USE', 0, 0, 1, 'checkin-legacy-1', 'CHECKIN', $4, $5)`,
            [
              ids.quotaTxId,
              ids.quotaId,
              ids.subscriptionId,
              ids.checkinId,
              ids.staffUserId,
            ],
          );

          const snapshotLegacyTables = async () => {
            const [member, descriptor, sub, payment, quota, checkin] =
              await Promise.all([
                pg.query(
                  `SELECT "id", "user_id", "full_name", "phone", "id_photo_url", "face_photo_version" FROM "member_profiles" WHERE "id" = $1`,
                  [ids.memberProfileId],
                ),
                pg.query(
                  `SELECT "member_id", "model_version", "photo_version", "descriptor", "mirrored_descriptor" FROM "member_face_descriptors" WHERE "member_id" = $1`,
                  [ids.memberProfileId],
                ),
                pg.query(
                  `SELECT "id", "member_id", "plan_id", "status", "payment_status", "agreed_price"::text FROM "subscriptions" WHERE "id" = $1`,
                  [ids.subscriptionId],
                ),
                pg.query(
                  `SELECT "id", "subscription_id", "amount"::text, "currency", "status", "method", "note" FROM "payment_records" WHERE "id" = $1`,
                  [ids.paymentId],
                ),
                pg.query(
                  `SELECT "id", "subscription_id", "allocated", "reserved", "used" FROM "subscription_quotas" WHERE "id" = $1`,
                  [ids.quotaId],
                ),
                pg.query(
                  `SELECT "id", "request_id", "gate_identifier", "member_id", "subscription_id", "quota_id", "status", "recorded_by" FROM "checkins" WHERE "id" = $1`,
                  [ids.checkinId],
                ),
              ]);
            return {
              member: member.rows[0],
              descriptor: descriptor.rows[0],
              sub: sub.rows[0],
              payment: payment.rows[0],
              quota: quota.rows[0],
              checkin: checkin.rows[0],
            };
          };

          const beforeMigration = await snapshotLegacyTables();

          // Apply new P3 additive migration SQL
          const p3Sql = fs.readFileSync(
            path.join(migrationsDir, P3_MIGRATION_FOLDER, 'migration.sql'),
            'utf8',
          );
          await pg.query(p3Sql);

          const afterMigration = await snapshotLegacyTables();
          assert.deepEqual(afterMigration, beforeMigration);

          // Assert no fabricated enrollments/samples/staged objects
          for (const table of [
            'face_enrollments',
            'face_enrollment_samples',
            'face_storage_staged_objects',
          ]) {
            const countRes = await pg.query(
              `SELECT COUNT(*)::int AS count FROM "${table}"`,
            );
            assert.equal(countRes.rows[0].count, 0);
          }

          // Historical check-in must get honest LEGACY_UNKNOWN provenance and NULL enrollment/revision
          const migratedCheckin = await pg.query(
            `SELECT "verification_source", "verified_enrollment_id", "verified_enrollment_revision", "verified_model_version"
             FROM "checkins" WHERE "id" = $1`,
            [ids.checkinId],
          );
          assert.deepEqual(migratedCheckin.rows[0], {
            verification_source: 'LEGACY_UNKNOWN',
            verified_enrollment_id: null,
            verified_enrollment_revision: null,
            verified_model_version: null,
          });

          // Verify read-only dry-run audit over disposable migrated DB mutates nothing
          const premigPrisma = createPrismaClient(premigUrl.toString());
          try {
            const dryRunReport = await runFaceMigrationDryRunAudit({
              dataSource: createDisposableLocalPostgresDryRunDataSource(
                premigPrisma,
                premigUrl.toString(),
              ),
            });
            assert.equal(dryRunReport.dataOrigin, 'DISPOSABLE_LOCAL_POSTGRES');
            assert.equal(dryRunReport.totals.totalMembersScanned, 1);
            assert.equal(dryRunReport.totals.withLegacy128Descriptor, 1);
            assert.equal(dryRunReport.writesPerformed, 0);

            // Verify legacy CheckinsService accepts distinct manual requests without a time restriction
            const checkinsService = new CheckinsService({
              client: premigPrisma,
            });
            const newCheckin = await checkinsService.recordCheckin(
              {
                memberId: ids.memberProfileId,
                idempotencyKey: 'post-mig-req-1',
                gateIdentifier: 'front-desk',
                photoVersion: legacyPhotoVersion,
              },
              ids.staffUserId,
            );
            assert.equal(
              newCheckin.status,
              'ACCEPTED',
              `Unexpected checkin rejection: ${newCheckin.rejectionReason}`,
            );

            const repeatedManual = await checkinsService.recordCheckin(
              {
                memberId: ids.memberProfileId,
                idempotencyKey: 'post-mig-req-2',
                gateIdentifier: 'front-desk',
                photoVersion: legacyPhotoVersion,
              },
              ids.staffUserId,
            );
            assert.equal(repeatedManual.status, 'ACCEPTED');
            assert.notEqual(repeatedManual.id, newCheckin.id);

            // Reset the two post-migration test check-ins + quota back to exact pre-mig snapshot
            // so we can also prove unused-additive DDL reversal preserves the exact legacy state.
            await pg.query(
              `DELETE FROM "quota_transactions" WHERE "reference_id" IN ($1, $2)`,
              [newCheckin.id, repeatedManual.id],
            );
            await pg.query(`DELETE FROM "checkins" WHERE "id" IN ($1, $2)`, [
              newCheckin.id,
              repeatedManual.id,
            ]);
            await pg.query(
              `UPDATE "subscription_quotas" SET "used" = 1 WHERE "id" = $1`,
              [ids.quotaId],
            );
          } finally {
            await premigPrisma.$disconnect();
          }

          // Reverse unused additive P3 objects in disposable DB and re-verify exact legacy state
          await pg.query(DISPOSABLE_UNUSED_ADDITIVE_REVERSAL_SQL);
          const afterReversal = await snapshotLegacyTables();
          assert.deepEqual(afterReversal, beforeMigration);
          const remainingAuraFuncs = await pg.query(
            `SELECT proname FROM pg_proc WHERE proname LIKE 'aura_%'`,
          );
          assert.equal(remainingAuraFuncs.rows.length, 0);
        } finally {
          await pg.end();
        }
      },
    );

    await t.test(
      'DB constraints block NaN/Infinity/NULL/dimension/norm bypasses, cross-row sample violations, and concurrent ACTIVE races',
      async (subtest) => {
        const staff = await prisma.user.create({
          data: { email: 'p3-staff@example.test', passwordHash: 'hash' },
        });
        const memberUser = await prisma.user.create({
          data: { email: 'p3-member@example.test', passwordHash: 'hash' },
        });
        const member = await prisma.memberProfile.create({
          data: { userId: memberUser.id, fullName: 'Constraint Test Member' },
        });

        const validVec = makeDeterministicUnitEmbedding512(1);
        const pg = new Client({ connectionString: local.url });
        await pg.connect();
        subtest.after(() => pg.end());

        const insertRawStagingEnrollment = (overrides = {}) => {
          const id = overrides.id ?? randomUUID();
          const rev =
            overrides.revision ?? 100 + Math.floor(Math.random() * 9000);
          return pg.query(
            `INSERT INTO "face_enrollments" (
              "id", "member_id", "revision", "status",
              "model_pack_name", "model_version", "detector_model_version", "preprocess_version",
              "embedding_dimension", "embedding_metric", "embedding_normalization",
              "identity_embedding", "sample_count", "consent_accepted_at", "consent_version", "enrolled_by_id"
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'COSINE', 'UNIT_L2', $10, $11, NOW(), $12, $13)`,
            [
              id,
              overrides.memberId ?? member.id,
              rev,
              overrides.status ?? 'STAGING',
              overrides.modelPackName ??
                FACE_ENROLLMENT_MODEL_SPEC.modelPackName,
              overrides.modelVersion ?? FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
              overrides.detectorModelVersion ??
                FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion,
              overrides.preprocessVersion ??
                FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
              overrides.embeddingDimension ?? 512,
              overrides.identityEmbedding ?? validVec,
              overrides.sampleCount ?? 0,
              overrides.consentVersion ?? 'consent-v1',
              staff.id,
            ],
          );
        };

        // 1. NaN, +Infinity, -Infinity, NULL element, all-NULL 512 array, 128-D, 511-D, 513-D,
        //    2D [2x256] array, non-1 lower bound, zero vector, and unnormalized vector MUST ALL FAIL
        const nanVec = [...validVec];
        nanVec[0] = Number.NaN;
        const posInfVec = [...validVec];
        posInfVec[10] = Number.POSITIVE_INFINITY;
        const negInfVec = [...validVec];
        negInfVec[20] = Number.NEGATIVE_INFINITY;
        const zeroVec = Array(512).fill(0);
        const unnormalizedVec = [...validVec];
        unnormalizedVec[1] = 0.95;

        for (const badEmbedding of [
          nanVec,
          posInfVec,
          negInfVec,
          zeroVec,
          unnormalizedVec,
          Array(128).fill(0.0883883476),
          validVec.slice(0, 511),
          [...validVec, 0],
        ]) {
          await assert.rejects(
            insertRawStagingEnrollment({ identityEmbedding: badEmbedding }),
            (err) => err.code === '23514',
          );
        }

        // Explicit SQL NULL element, all-NULL 512 array (3-valued logic trap), 2D array, and [0:511] lower-bound
        for (const sqlExpr of [
          `array_fill(NULL::double precision, ARRAY[512])`,
          `ARRAY[NULL::double precision] || array_fill(0.044237::double precision, ARRAY[511])`,
          `array_fill(0.04419417382415922::double precision, ARRAY[2, 256])`,
          `('[0:511]={' || array_to_string(array_fill(0.04419417382415922::double precision, ARRAY[512]), ',') || '}')::double precision[]`,
        ]) {
          await assert.rejects(
            pg.query(
              `INSERT INTO "face_enrollments" (
                "id", "member_id", "revision", "status",
                "model_pack_name", "model_version", "detector_model_version", "preprocess_version",
                "identity_embedding", "sample_count", "consent_accepted_at", "consent_version"
              ) VALUES ($1, $2, 9991, 'STAGING', 'buffalo_m', 'v1', 'd1', 'p1', ${sqlExpr}, 0, NOW(), 'c1')`,
              [randomUUID(), member.id],
            ),
            (err) => err.code === '23514',
          );
        }

        // 2. Non-positive revision and empty metadata rejected
        await assert.rejects(
          insertRawStagingEnrollment({ revision: 0 }),
          (err) => err.code === '23514',
        );
        await assert.rejects(
          insertRawStagingEnrollment({ modelVersion: '   ' }),
          (err) => err.code === '23514',
        );

        // 3. Cross-row staging vs activation sample checks + sample quality/key checks
        const stagingId = randomUUID();
        await insertRawStagingEnrollment({
          id: stagingId,
          revision: 1,
          sampleCount: 1,
        });

        // Cannot promote to ACTIVE with 0 sample rows in face_enrollment_samples
        await assert.rejects(
          pg.query(
            `UPDATE "face_enrollments" SET "status" = 'ACTIVE', "activated_at" = NOW() WHERE "id" = $1`,
            [stagingId],
          ),
          (err) => err.code === '23514',
        );

        // Sample with NaN detection_score, mismatched modelVersion, or public URL object_key rejected
        const sampleKey = `enrollments/v1/members/${member.id}/${stagingId}/sample-1-abcdef0123456789.jpg`;
        await assert.rejects(
          pg.query(
            `INSERT INTO "face_enrollment_samples" (
              "id", "enrollment_id", "ordinal", "storage_bucket", "object_key",
              "byte_length", "sha256", "image_width", "image_height", "detection_score",
              "model_version", "preprocess_version", "embedding"
            ) VALUES ($1, $2, 1, 'face-enrollments-private', $3, 20000, $4, 360, 480, 'NaN'::float8, $5, $6, $7)`,
            [
              randomUUID(),
              stagingId,
              sampleKey,
              'a'.repeat(64),
              FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
              FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
              validVec,
            ],
          ),
          (err) => err.code === '23514',
        );

        await assert.rejects(
          pg.query(
            `INSERT INTO "face_enrollment_samples" (
              "id", "enrollment_id", "ordinal", "storage_bucket", "object_key",
              "byte_length", "sha256", "image_width", "image_height", "detection_score",
              "model_version", "preprocess_version", "embedding"
            ) VALUES ($1, $2, 1, 'face-enrollments-private', $3, 20000, $4, 360, 480, 0.92, 'wrong-model-v0', $5, $6)`,
            [
              randomUUID(),
              stagingId,
              sampleKey,
              'a'.repeat(64),
              FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
              validVec,
            ],
          ),
          (err) => err.code === '23503',
        );

        // Insert valid sample 1 and activate
        const validSampleId = randomUUID();
        await pg.query(
          `INSERT INTO "face_enrollment_samples" (
            "id", "enrollment_id", "ordinal", "storage_bucket", "object_key",
            "byte_length", "sha256", "image_width", "image_height", "detection_score",
            "model_version", "preprocess_version", "embedding"
          ) VALUES ($1, $2, 1, 'face-enrollments-private', $3, 20000, $4, 360, 480, 0.95, $5, $6, $7)`,
          [
            validSampleId,
            stagingId,
            sampleKey,
            'a'.repeat(64),
            FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
            FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
            validVec,
          ],
        );
        await pg.query(
          `UPDATE "face_enrollments" SET "status" = 'ACTIVE', "activated_at" = NOW() WHERE "id" = $1`,
          [stagingId],
        );

        // Committed sample on ACTIVE enrollment cannot be deleted or updated
        await assert.rejects(
          pg.query(`DELETE FROM "face_enrollment_samples" WHERE "id" = $1`, [
            validSampleId,
          ]),
          (err) => err.code === '23514',
        );

        // 4. Check-in provenance constraints: fake revision on LEGACY_UNKNOWN or missing revision on FACE_SERVER_VERIFIED rejected
        await assert.rejects(
          pg.query(
            `INSERT INTO "checkins" ("id", "member_id", "status", "verification_source", "verified_enrollment_revision")
             VALUES ($1, $2, 'ACCEPTED', 'LEGACY_UNKNOWN', 1)`,
            [randomUUID(), member.id],
          ),
          (err) => err.code === '23514',
        );
        await assert.rejects(
          pg.query(
            `INSERT INTO "checkins" ("id", "member_id", "status", "verification_source")
             VALUES ($1, $2, 'ACCEPTED', 'FACE_SERVER_VERIFIED')`,
            [randomUUID(), member.id],
          ),
          (err) => err.code === '23514',
        );

        // Revoke stagingId so we can test concurrent two-connection race for ACTIVE slot
        await pg.query(
          `UPDATE "face_enrollments" SET "status" = 'REVOKED', "revoked_at" = NOW() WHERE "id" = $1`,
          [stagingId],
        );

        // 5. Concurrent ACTIVE uniqueness race on two independent PostgreSQL connections
        const prepCandidate = async (revision) => {
          const eid = randomUUID();
          await insertRawStagingEnrollment({
            id: eid,
            revision,
            sampleCount: 1,
          });
          await pg.query(
            `INSERT INTO "face_enrollment_samples" (
              "id", "enrollment_id", "ordinal", "storage_bucket", "object_key",
              "byte_length", "sha256", "image_width", "image_height", "detection_score",
              "model_version", "preprocess_version", "embedding"
            ) VALUES ($1, $2, 1, 'face-enrollments-private', $3, 20000, $4, 360, 480, 0.91, $5, $6, $7)`,
            [
              randomUUID(),
              eid,
              `enrollments/v1/members/${member.id}/${eid}/sample-1-abcdef0123456789.jpg`,
              'b'.repeat(64),
              FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
              FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
              validVec,
            ],
          );
          return eid;
        };

        const [candA, candB] = await Promise.all([
          prepCandidate(2),
          prepCandidate(3),
        ]);
        const connA = new Client({ connectionString: local.url });
        const connB = new Client({ connectionString: local.url });
        await Promise.all([connA.connect(), connB.connect()]);
        try {
          const raceResults = await Promise.allSettled([
            connA.query(
              `UPDATE "face_enrollments" SET "status" = 'ACTIVE', "activated_at" = NOW() WHERE "id" = $1`,
              [candA],
            ),
            connB.query(
              `UPDATE "face_enrollments" SET "status" = 'ACTIVE', "activated_at" = NOW() WHERE "id" = $1`,
              [candB],
            ),
          ]);
          const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
          const rejected = raceResults.filter((r) => r.status === 'rejected');
          assert.equal(fulfilled.length, 1);
          assert.equal(rejected.length, 1);
          assert.equal(rejected[0].reason.code, '23505');
        } finally {
          await Promise.all([connA.end(), connB.end()]);
        }
      },
    );

    await t.test(
      'staging, replacement rollback preservation, grace-period cleanup, and reference protection with fake storage',
      async () => {
        let clockMs = Date.parse('2026-11-28T06:00:00.000Z');
        const fakeStorage = new InMemoryPrivateFaceStorageAdapter({
          nowFn: () => clockMs,
        });
        const staging = new FaceStorageStagingService(
          { client: prisma },
          fakeStorage,
        );

        const staff = await prisma.user.create({
          data: { email: 'staging-staff@example.test', passwordHash: 'hash' },
        });
        const memberUser = await prisma.user.create({
          data: { email: 'staging-member@example.test', passwordHash: 'hash' },
        });
        const legacyPhoto = 'data:image/jpeg;base64,legacyplaceholder';
        const member = await prisma.memberProfile.create({
          data: {
            userId: memberUser.id,
            fullName: 'Rollback Preservation Member',
            idPhotoUrl: legacyPhoto,
            facePhotoVersion: 'f'.repeat(32),
          },
        });
        await prisma.memberFaceDescriptor.create({
          data: {
            memberId: member.id,
            modelVersion: 'legacy-128d',
            photoVersion: 'f'.repeat(32),
            descriptor: Array(128).fill(0.01),
            mirroredDescriptor: Array(128).fill(0.01),
          },
        });

        const jpegs = await Promise.all([
          makeTestJpeg('#112233'),
          makeTestJpeg('#223344'),
          makeTestJpeg('#334455'),
        ]);

        // 1. Stage and activate initial 3-sample enrollment (revision 1)
        const attempt1 = randomUUID();
        const staged1 = await staging.stageSampleBatch({
          memberId: member.id,
          enrollmentAttemptId: attempt1,
          actorId: staff.id,
          now: new Date(clockMs),
          samples: [1, 2, 3].map((ordinal, idx) => ({
            ordinal,
            jpegBytes: jpegs[idx],
          })),
        });
        assert.equal(staged1.length, 3);

        const activated1 = await staging.activateStagedEnrollment({
          memberId: member.id,
          modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
          preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
          consentAcceptedAt: new Date(clockMs),
          consentActorId: memberUser.id,
          enrolledById: staff.id,
          now: new Date(clockMs),
          samples: staged1.map((handle, idx) => ({
            stagedObjectId: handle.stagedObjectId,
            ordinal: handle.ordinal,
            pose: [
              EnrollmentCapturePose.FRONT,
              EnrollmentCapturePose.LEFT_SLIGHT,
              EnrollmentCapturePose.RIGHT_SLIGHT,
            ][idx],
            imageWidth: 360,
            imageHeight: 480,
            detectionScore: 0.96,
            blurScore: 120.5,
            faceBoxWidth: 180,
            faceBoxHeight: 220,
            embedding: makeDeterministicUnitEmbedding512(idx + 10),
          })),
        });

        assert.equal(activated1.enrollment.revision, 1);
        assert.equal(activated1.enrollment.status, FaceEnrollmentStatus.ACTIVE);
        assert.equal(activated1.supersededEnrollmentId, null);
        const rev1Keys = staged1.map((h) => h.objectKey);
        for (const key of rev1Keys) {
          assert.equal(fakeStorage.hasObjectForTest(key), true);
        }

        // 2. Replacement upload failure mid-batch preserves revision 1 and marks partial upload CLEANUP_PENDING
        fakeStorage.injectPutFailuresForTest(0);
        const attemptFailUpload = randomUUID();
        const partialHandle = await staging.stageSampleObject({
          memberId: member.id,
          enrollmentAttemptId: attemptFailUpload,
          ordinal: 1,
          jpegBytes: jpegs[0],
          now: new Date(clockMs),
        });
        fakeStorage.injectPutFailuresForTest(1);
        await assert.rejects(() =>
          staging.stageSampleObject({
            memberId: member.id,
            enrollmentAttemptId: attemptFailUpload,
            ordinal: 2,
            jpegBytes: jpegs[1],
            now: new Date(clockMs),
          }),
        );
        await staging.markStagedObjectsForCompensation(
          [partialHandle.stagedObjectId],
          'PARTIAL_UPLOAD_ABORTED',
          new Date(clockMs),
        );

        // 3. Replacement DB transaction failure AFTER superseding rev 1 rolls back cleanly
        const attemptFailTx = randomUUID();
        const stagedFailTx = await staging.stageSampleBatch({
          memberId: member.id,
          enrollmentAttemptId: attemptFailTx,
          actorId: staff.id,
          now: new Date(clockMs),
          samples: [1, 2, 3].map((ordinal, idx) => ({
            ordinal,
            jpegBytes: jpegs[idx],
          })),
        });

        await assert.rejects(
          () =>
            staging.activateStagedEnrollment({
              memberId: member.id,
              modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
              preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
              consentAcceptedAt: new Date(clockMs),
              enrolledById: staff.id,
              now: new Date(clockMs),
              samples: stagedFailTx.map((handle, idx) => ({
                stagedObjectId: handle.stagedObjectId,
                ordinal: handle.ordinal,
                imageWidth: 360,
                imageHeight: 480,
                detectionScore: 0.94,
                embedding: makeDeterministicUnitEmbedding512(idx + 30),
              })),
              beforeCommitHook: async () => {
                throw new Error('Simulated post-write commit failure');
              },
            }),
          /Simulated post-write commit failure/,
        );

        // Verify revision 1 is STILL ACTIVE and untouched, and its storage objects still exist
        const rev1AfterRollback = await prisma.faceEnrollment.findUnique({
          where: { id: activated1.enrollment.id },
        });
        assert.equal(rev1AfterRollback.status, FaceEnrollmentStatus.ACTIVE);
        assert.equal(rev1AfterRollback.supersededAt, null);
        assert.equal(rev1AfterRollback.supersededById, null);
        for (const key of rev1Keys) {
          assert.equal(fakeStorage.hasObjectForTest(key), true);
        }

        // Verify rolled-back staged objects were durably marked CLEANUP_PENDING
        const rolledBackStaged = await prisma.faceStorageStagedObject.findMany({
          where: { id: { in: stagedFailTx.map((h) => h.stagedObjectId) } },
        });
        assert.ok(
          rolledBackStaged.every(
            (r) => r.status === FaceStorageObjectStatus.CLEANUP_PENDING,
          ),
        );

        // 4. Cleanup BEFORE grace period expires deletes nothing
        const earlyCleanup = await staging.runBoundedOrphanCleanup({
          now: new Date(clockMs + 60_000),
        });
        assert.equal(earlyCleanup.cleanedUpCount, 0);
        for (const h of stagedFailTx) {
          assert.equal(fakeStorage.hasObjectForTest(h.objectKey), true);
        }

        // Advance clock past 15-minute grace period; inject 1 transient delete failure to verify bounded retry
        clockMs += FACE_STORAGE_RETENTION_POLICY.stagingGracePeriodMs + 5_000;
        fakeStorage.injectDeleteFailuresForTest(1);

        const firstCleanup = await staging.runBoundedOrphanCleanup({
          now: new Date(clockMs),
        });
        assert.equal(firstCleanup.retryScheduledCount, 1);
        assert.equal(firstCleanup.cleanedUpCount >= 3, true);

        // Advance past retry backoff and finish cleaning remaining orphan
        clockMs +=
          FACE_STORAGE_RETENTION_POLICY.cleanupRetryBaseDelayMs + 5_000;
        const secondCleanup = await staging.runBoundedOrphanCleanup({
          now: new Date(clockMs),
        });
        assert.equal(secondCleanup.cleanedUpCount, 1);

        // Orphans removed, while ALL active rev 1 objects remain untouched!
        for (const h of stagedFailTx) {
          assert.equal(fakeStorage.hasObjectForTest(h.objectKey), false);
        }
        for (const key of rev1Keys) {
          assert.equal(fakeStorage.hasObjectForTest(key), true);
        }

        // 5. Successful replacement (revision 2) supersedes revision 1 while retaining rev 1 objects
        const attempt2 = randomUUID();
        const staged2 = await staging.stageSampleBatch({
          memberId: member.id,
          enrollmentAttemptId: attempt2,
          actorId: staff.id,
          now: new Date(clockMs),
          samples: [1, 2, 3].map((ordinal, idx) => ({
            ordinal,
            jpegBytes: jpegs[idx],
          })),
        });
        const activated2 = await staging.activateStagedEnrollment({
          memberId: member.id,
          modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
          preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
          consentAcceptedAt: new Date(clockMs),
          enrolledById: staff.id,
          now: new Date(clockMs),
          samples: staged2.map((handle, idx) => ({
            stagedObjectId: handle.stagedObjectId,
            ordinal: handle.ordinal,
            imageWidth: 360,
            imageHeight: 480,
            detectionScore: 0.97,
            embedding: makeDeterministicUnitEmbedding512(idx + 50),
          })),
        });

        assert.equal(activated2.enrollment.revision, 2);
        assert.equal(
          activated2.supersededEnrollmentId,
          activated1.enrollment.id,
        );

        const rev1Superseded = await prisma.faceEnrollment.findUnique({
          where: { id: activated1.enrollment.id },
        });
        assert.equal(rev1Superseded.status, FaceEnrollmentStatus.SUPERSEDED);
        assert.equal(rev1Superseded.supersededById, activated2.enrollment.id);

        // Running orphan cleanup well into the future must NOT delete SUPERSEDED or ACTIVE objects
        clockMs += 60 * 60 * 1000;
        await staging.runBoundedOrphanCleanup({ now: new Date(clockMs) });
        for (const key of [...rev1Keys, ...staged2.map((h) => h.objectKey)]) {
          assert.equal(fakeStorage.hasObjectForTest(key), true);
        }

        // Revocation transitions rev 2 to REVOKED while leaving legacy photo & 128-D descriptor untouched
        const revoked = await staging.revokeActiveEnrollment({
          memberId: member.id,
          revokedById: staff.id,
          reason: 'Member withdrew biometric consent',
          now: new Date(clockMs),
        });
        assert.equal(revoked.status, FaceEnrollmentStatus.REVOKED);

        const finalMember = await prisma.memberProfile.findUnique({
          where: { id: member.id },
          include: { faceDescriptor: true },
        });
        assert.equal(finalMember.idPhotoUrl, legacyPhoto);
        assert.equal(finalMember.faceDescriptor.descriptor.length, 128);
      },
    );

    await t.test(
      'P3-R1 R2 strict SQL lifecycle triggers block cross-parent sample reparenting, backward transitions, cleanup-object binding, and concurrent sample/activation races',
      async (subtest) => {
        const staff = await prisma.user.create({
          data: {
            email: `p3r1-r2-staff-${randomUUID()}@example.test`,
            passwordHash: 'hash',
          },
        });
        const memberUser = await prisma.user.create({
          data: {
            email: `p3r1-r2-member-${randomUUID()}@example.test`,
            passwordHash: 'hash',
          },
        });
        const member = await prisma.memberProfile.create({
          data: { userId: memberUser.id, fullName: 'R2 Trigger Audit Member' },
        });

        const vec = makeDeterministicUnitEmbedding512(77);
        const pg = new Client({ connectionString: local.url });
        await pg.connect();
        subtest.after(() => pg.end());

        const createStagingEnrollmentSql = async (
          revision,
          sampleCount = 1,
        ) => {
          const eid = randomUUID();
          await pg.query(
            `INSERT INTO "face_enrollments" (
              "id", "member_id", "revision", "status",
              "model_pack_name", "model_version", "detector_model_version", "preprocess_version",
              "identity_embedding", "sample_count", "consent_accepted_at", "consent_version", "enrolled_by_id"
            ) VALUES ($1, $2, $3, 'STAGING', $4, $5, $6, $7, $8, $9, NOW(), 'consent-v1', $10)`,
            [
              eid,
              member.id,
              revision,
              FACE_ENROLLMENT_MODEL_SPEC.modelPackName,
              FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
              FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion,
              FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
              vec,
              sampleCount,
              staff.id,
            ],
          );
          return eid;
        };

        const insertSampleSql = async (enrollmentId, ordinal, customKey) => {
          const sid = randomUUID();
          const key =
            customKey ??
            `enrollments/v1/members/${member.id}/${enrollmentId}/sample-${ordinal}-${randomUUID().replace(/-/g, '')}.jpg`;
          await pg.query(
            `INSERT INTO "face_enrollment_samples" (
              "id", "enrollment_id", "ordinal", "storage_bucket", "object_key",
              "byte_length", "sha256", "image_width", "image_height", "detection_score",
              "model_version", "preprocess_version", "embedding"
            ) VALUES ($1, $2, $3, 'face-enrollments-private', $4, 18000, $5, 360, 480, 0.95, $6, $7, $8)`,
            [
              sid,
              enrollmentId,
              ordinal,
              key,
              'c'.repeat(64),
              FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
              FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
              vec,
            ],
          );
          return { sid, key };
        };

        // 1. Activate rev 1 with sample_count = 1
        const activeId = await createStagingEnrollmentSql(1, 1);
        const activeSample = await insertSampleSql(activeId, 1);
        await pg.query(
          `UPDATE "face_enrollments" SET "status" = 'ACTIVE', "activated_at" = NOW() WHERE "id" = $1`,
          [activeId],
        );

        // 2. Create STAGING rev 2 and STAGING rev 3; attempt to move sample from rev 2 into ACTIVE rev 1 or STAGING rev 3
        const staging2Id = await createStagingEnrollmentSql(2, 0);
        const staging3Id = await createStagingEnrollmentSql(3, 0);
        const stagingSample = await insertSampleSql(staging2Id, 2);

        await assert.rejects(
          pg.query(
            `UPDATE "face_enrollment_samples" SET "enrollment_id" = $1 WHERE "id" = $2`,
            [activeId, stagingSample.sid],
          ),
          (err) => err.code === '23514',
        );
        await assert.rejects(
          pg.query(
            `UPDATE "face_enrollment_samples" SET "enrollment_id" = $1 WHERE "id" = $2`,
            [staging3Id, stagingSample.sid],
          ),
          (err) => err.code === '23514',
        );

        const activeSampleCountAfter = await prisma.faceEnrollmentSample.count({
          where: { enrollmentId: activeId },
        });
        assert.equal(activeSampleCountAfter, 1);

        // 3.Sample storage identity columns are immutable even in STAGING, while ordinal update in STAGING works
        await assert.rejects(
          pg.query(
            `UPDATE "face_enrollment_samples" SET "object_key" = $1 WHERE "id" = $2`,
            [
              `enrollments/v1/members/${member.id}/${staging2Id}/sample-9-abcdef0123456789.jpg`,
              stagingSample.sid,
            ],
          ),
          (err) => err.code === '23514',
        );
        await pg.query(
          `UPDATE "face_enrollment_samples" SET "ordinal" = 1 WHERE "id" = $1`,
          [stagingSample.sid],
        );

        // Transition rev 2 to FAILED: samples under FAILED enrollment cannot be inserted, updated, or deleted
        await pg.query(
          `UPDATE "face_enrollments" SET "status" = 'FAILED', "failure_reason" = 'qa' WHERE "id" = $1`,
          [staging2Id],
        );
        await assert.rejects(
          insertSampleSql(staging2Id, 2),
          (err) => err.code === '23514',
        );
        await assert.rejects(
          pg.query(
            `UPDATE "face_enrollment_samples" SET "ordinal" = 3 WHERE "id" = $1`,
            [stagingSample.sid],
          ),
          (err) => err.code === '23514',
        );
        await assert.rejects(
          pg.query(`DELETE FROM "face_enrollment_samples" WHERE "id" = $1`, [
            stagingSample.sid,
          ]),
          (err) => err.code === '23514',
        );

        // 4. Backward/illegal parent lifecycle transitions and committed attribute mutations on ACTIVE/SUPERSEDED/REVOKED/FAILED
        await assert.rejects(
          pg.query(
            `UPDATE "face_enrollments" SET "status" = 'STAGING', "activated_at" = NULL WHERE "id" = $1`,
            [activeId],
          ),
          (err) => err.code === '23514',
        );
        await assert.rejects(
          pg.query(
            `UPDATE "face_enrollments" SET "sample_count" = 2 WHERE "id" = $1`,
            [activeId],
          ),
          (err) => err.code === '23514',
        );
        await assert.rejects(
          pg.query(
            `UPDATE "face_enrollments" SET "identity_embedding" = $1 WHERE "id" = $2`,
            [makeDeterministicUnitEmbedding512(88), activeId],
          ),
          (err) => err.code === '23514',
        );
        await assert.rejects(
          pg.query(`DELETE FROM "face_enrollments" WHERE "id" = $1`, [
            activeId,
          ]),
          (err) => err.code === '23514' || err.code === '23503',
        );
        await assert.rejects(
          pg.query(
            `UPDATE "face_enrollments" SET "status" = 'ACTIVE', "activated_at" = NOW(), "sample_count" = 1 WHERE "id" = $1`,
            [staging2Id],
          ),
          (err) => err.code === '23514',
        );

        // 5. Direct SQL cannot bind a sample to an object_key already in cleanup lifecycle, nor revive cleanup staged rows
        const claimedKey = `enrollments/v1/members/${member.id}/${staging3Id}/sample-1-fedcba9876543210.jpg`;
        const stagedCleanupId = randomUUID();
        await pg.query(
          `INSERT INTO "face_storage_staged_objects" (
            "id", "member_id", "storage_bucket", "object_key", "byte_length", "sha256",
            "status", "claim_token", "claim_generation", "claimed_at", "claim_expires_at",
            "attempt_count", "grace_expires_at"
          ) VALUES ($1, $2, 'face-enrollments-private', $3, 15000, $4, 'CLEANUP_CLAIMED', $5, 1, NOW(), NOW() + INTERVAL '90 seconds', 1, NOW() - INTERVAL '1 minute')`,
          [
            stagedCleanupId,
            member.id,
            claimedKey,
            'd'.repeat(64),
            randomUUID(),
          ],
        );

        await assert.rejects(
          insertSampleSql(staging3Id, 1, claimedKey),
          (err) => err.code === '23514',
        );
        await assert.rejects(
          pg.query(
            `UPDATE "face_storage_staged_objects" SET "status" = 'STAGED', "claim_token" = NULL, "claim_expires_at" = NULL WHERE "id" = $1`,
            [stagedCleanupId],
          ),
          (err) => err.code === '23514',
        );

        // Also verify BOUND staged object cannot be unbound or deleted via direct SQL
        const boundStagedId = randomUUID();
        await pg.query(
          `INSERT INTO "face_storage_staged_objects" (
            "id", "member_id", "storage_bucket", "object_key", "byte_length", "sha256",
            "status", "bound_enrollment_id", "bound_sample_id", "grace_expires_at"
          ) VALUES ($1, $2, 'face-enrollments-private', $3, 18000, $4, 'BOUND', $5, $6, NOW() + INTERVAL '15 minutes')`,
          [
            boundStagedId,
            member.id,
            activeSample.key,
            'c'.repeat(64),
            activeId,
            activeSample.sid,
          ],
        );
        await assert.rejects(
          pg.query(
            `UPDATE "face_storage_staged_objects" SET "status" = 'CLEANUP_PENDING', "bound_enrollment_id" = NULL, "bound_sample_id" = NULL WHERE "id" = $1`,
            [boundStagedId],
          ),
          (err) => err.code === '23514',
        );
        await assert.rejects(
          pg.query(
            `DELETE FROM "face_storage_staged_objects" WHERE "id" = $1`,
            [boundStagedId],
          ),
          (err) => err.code === '23514',
        );

        // 6. Concurrent SQL race: sample INSERT (ordinal 2) vs parent UPDATE to ACTIVE (sample_count 1)
        await pg.query(
          `UPDATE "face_enrollments" SET "status" = 'REVOKED', "revoked_at" = NOW() WHERE "id" = $1`,
          [activeId],
        );
        const raceEnrollmentId = await createStagingEnrollmentSql(4, 1);
        await insertSampleSql(raceEnrollmentId, 1);

        const connInsert = new Client({ connectionString: local.url });
        const connActivate = new Client({ connectionString: local.url });
        await Promise.all([connInsert.connect(), connActivate.connect()]);
        try {
          const settled = await Promise.allSettled([
            connInsert.query(
              `INSERT INTO "face_enrollment_samples" (
                "id", "enrollment_id", "ordinal", "storage_bucket", "object_key",
                "byte_length", "sha256", "image_width", "image_height", "detection_score",
                "model_version", "preprocess_version", "embedding"
              ) VALUES ($1, $2, 2, 'face-enrollments-private', $3, 18000, $4, 360, 480, 0.94, $5, $6, $7)`,
              [
                randomUUID(),
                raceEnrollmentId,
                `enrollments/v1/members/${member.id}/${raceEnrollmentId}/sample-2-1122334455667788.jpg`,
                'e'.repeat(64),
                FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
                FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
                vec,
              ],
            ),
            connActivate.query(
              `UPDATE "face_enrollments" SET "status" = 'ACTIVE', "activated_at" = NOW() WHERE "id" = $1`,
              [raceEnrollmentId],
            ),
          ]);
          const okCount = settled.filter(
            (s) => s.status === 'fulfilled',
          ).length;
          const errCount = settled.filter(
            (s) => s.status === 'rejected',
          ).length;
          assert.equal(okCount, 1);
          assert.equal(errCount, 1);

          const postRaceParent = await prisma.faceEnrollment.findUnique({
            where: { id: raceEnrollmentId },
          });
          const postRaceSamples = await prisma.faceEnrollmentSample.count({
            where: { enrollmentId: raceEnrollmentId },
          });
          if (postRaceParent.status === FaceEnrollmentStatus.ACTIVE) {
            assert.equal(postRaceSamples, postRaceParent.sampleCount);
          }
        } finally {
          await Promise.all([connInsert.end(), connActivate.end()]);
        }
      },
    );

    await t.test(
      'P3-R1 R1 atomic claim/lease coordination prevents cleanup vs activation races in both orders, fences expired leases, handles competing cleaners, and compensates delayed uploads',
      async () => {
        const createDeferred = () => {
          let resolve;
          const promise = new Promise((r) => {
            resolve = r;
          });
          return { promise, resolve };
        };

        let clockMs = Date.parse('2026-11-28T08:00:00.000Z');
        const storage = new InMemoryPrivateFaceStorageAdapter({
          nowFn: () => clockMs,
        });
        const service = new FaceStorageStagingService(
          { client: prisma },
          storage,
        );

        const memberUserA = await prisma.user.create({
          data: {
            email: `p3r1-r1-a-${randomUUID()}@example.test`,
            passwordHash: 'hash',
          },
        });
        const memberA = await prisma.memberProfile.create({
          data: { userId: memberUserA.id, fullName: 'R1 Race Member A' },
        });
        const memberUserB = await prisma.user.create({
          data: {
            email: `p3r1-r1-b-${randomUUID()}@example.test`,
            passwordHash: 'hash',
          },
        });
        const memberB = await prisma.memberProfile.create({
          data: { userId: memberUserB.id, fullName: 'R1 Race Member B' },
        });

        const jpeg = await makeTestJpeg('#446688');
        const vec1 = makeDeterministicUnitEmbedding512(101);
        const vec2 = makeDeterministicUnitEmbedding512(102);

        // Establish initial healthy ACTIVE rev 1 for Member A so we also verify replacement failure never loses rev 1
        const rev1Staged = await service.stageSampleObject({
          memberId: memberA.id,
          enrollmentAttemptId: randomUUID(),
          ordinal: 1,
          jpegBytes: jpeg,
          now: new Date(clockMs),
        });
        const rev1Activated = await service.activateStagedEnrollment({
          memberId: memberA.id,
          modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
          preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
          consentAcceptedAt: new Date(clockMs),
          now: new Date(clockMs),
          samples: [
            {
              stagedObjectId: rev1Staged.stagedObjectId,
              ordinal: 1,
              imageWidth: 360,
              imageHeight: 480,
              detectionScore: 0.98,
              embedding: vec1,
            },
          ],
        });
        assert.equal(
          rev1Activated.enrollment.status,
          FaceEnrollmentStatus.ACTIVE,
        );

        // 1. ORDER A: Cleanup claims expired staged object FIRST, pauses inside deleteObject -> Activation runs and MUST be rejected
        const expiredHandle = await service.stageSampleObject({
          memberId: memberA.id,
          enrollmentAttemptId: randomUUID(),
          ordinal: 1,
          jpegBytes: jpeg,
          now: new Date(clockMs - 16 * 60 * 1000),
        });
        const deleteEntered = createDeferred();
        const deleteRelease = createDeferred();
        const origDelete = storage.deleteObject.bind(storage);
        storage.deleteObject = async (input) => {
          deleteEntered.resolve();
          await deleteRelease.promise;
          return origDelete(input);
        };

        const cleanupPromise = service.runBoundedOrphanCleanup({
          now: new Date(clockMs),
        });
        await deleteEntered.promise;

        // Verify row is durably CLEANUP_CLAIMED while network delete is paused outside DB tx
        const midDeleteRow = await prisma.faceStorageStagedObject.findUnique({
          where: { id: expiredHandle.stagedObjectId },
        });
        assert.equal(
          midDeleteRow.status,
          FaceStorageObjectStatus.CLEANUP_CLAIMED,
        );
        assert.equal(midDeleteRow.claimGeneration, 1);

        try {
          await assert.rejects(
            () =>
              service.activateStagedEnrollment({
                memberId: memberA.id,
                modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
                preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
                consentAcceptedAt: new Date(clockMs),
                now: new Date(clockMs),
                samples: [
                  {
                    stagedObjectId: expiredHandle.stagedObjectId,
                    ordinal: 1,
                    imageWidth: 360,
                    imageHeight: 480,
                    detectionScore: 0.98,
                    embedding: vec2,
                  },
                ],
              }),
            (err) =>
              err.code ===
              FaceStorageErrorCode.FACE_STORAGE_OBJECT_CLAIMED_OR_EXPIRED,
          );
        } finally {
          deleteRelease.resolve();
          storage.deleteObject = origDelete;
        }

        const cleanupResA = await cleanupPromise;
        assert.equal(cleanupResA.cleanedUpCount, 1);
        assert.equal(storage.hasObjectForTest(expiredHandle.objectKey), false);

        // Prior ACTIVE rev 1 and its image MUST remain 100% intact!
        const rev1StillActive = await prisma.faceEnrollment.findUnique({
          where: { id: rev1Activated.enrollment.id },
        });
        assert.equal(rev1StillActive.status, FaceEnrollmentStatus.ACTIVE);
        assert.equal(storage.hasObjectForTest(rev1Staged.objectKey), true);

        const settledExpiredRow =
          await prisma.faceStorageStagedObject.findUnique({
            where: { id: expiredHandle.stagedObjectId },
          });
        assert.equal(
          settledExpiredRow.status,
          FaceStorageObjectStatus.CLEANED_UP,
        );

        // 2. ORDER B: Activation locks STAGED object FIRST, pauses inside beforeCommitHook while clock passes grace -> Cleanup runs and MUST NOT claim/delete it
        const orderBHandle = await service.stageSampleObject({
          memberId: memberA.id,
          enrollmentAttemptId: randomUUID(),
          ordinal: 1,
          jpegBytes: jpeg,
          now: new Date(clockMs),
        });
        const hookEntered = createDeferred();
        const hookRelease = createDeferred();

        const activationPromiseB = service.activateStagedEnrollment({
          memberId: memberA.id,
          modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
          preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
          consentAcceptedAt: new Date(clockMs),
          now: new Date(clockMs),
          samples: [
            {
              stagedObjectId: orderBHandle.stagedObjectId,
              ordinal: 1,
              imageWidth: 360,
              imageHeight: 480,
              detectionScore: 0.99,
              embedding: vec2,
            },
          ],
          beforeCommitHook: async () => {
            hookEntered.resolve();
            await hookRelease.promise;
          },
        });

        await hookEntered.promise;
        clockMs += 20 * 60 * 1000;
        const concurrentCleanupDuringCommit =
          await service.runBoundedOrphanCleanup({
            now: new Date(clockMs),
          });
        assert.equal(concurrentCleanupDuringCommit.cleanedUpCount, 0);
        assert.equal(storage.hasObjectForTest(orderBHandle.objectKey), true);

        hookRelease.resolve();
        const activatedRev2 = await activationPromiseB;
        assert.equal(activatedRev2.enrollment.revision, 2);
        assert.equal(
          activatedRev2.enrollment.status,
          FaceEnrollmentStatus.ACTIVE,
        );

        const postCommitCleanup = await service.runBoundedOrphanCleanup({
          now: new Date(clockMs + 60_000),
        });
        assert.equal(postCommitCleanup.cleanedUpCount, 0);
        assert.equal(storage.hasObjectForTest(orderBHandle.objectKey), true);
        assert.equal(storage.hasObjectForTest(rev1Staged.objectKey), true);

        // 3. Cross-member ownership guard: Member B failing activation with Member A's STAGED object must NOT poison Member A's STAGED row
        const healthyMemberAHandle = await service.stageSampleObject({
          memberId: memberA.id,
          enrollmentAttemptId: randomUUID(),
          ordinal: 1,
          jpegBytes: jpeg,
          now: new Date(clockMs),
        });
        await assert.rejects(
          () =>
            service.activateStagedEnrollment({
              memberId: memberB.id,
              modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
              preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
              consentAcceptedAt: new Date(clockMs),
              now: new Date(clockMs),
              samples: [
                {
                  stagedObjectId: healthyMemberAHandle.stagedObjectId,
                  ordinal: 1,
                  imageWidth: 360,
                  imageHeight: 480,
                  detectionScore: 0.97,
                  embedding: vec1,
                },
              ],
            }),
          (err) =>
            err.code === FaceStorageErrorCode.FACE_STORAGE_OBJECT_CONFLICT,
        );
        const memberARowStillStaged =
          await prisma.faceStorageStagedObject.findUnique({
            where: { id: healthyMemberAHandle.stagedObjectId },
          });
        assert.equal(
          memberARowStillStaged.status,
          FaceStorageObjectStatus.STAGED,
        );
        assert.equal(memberARowStillStaged.cleanupEligibleAt, null);

        const activatedRev3 = await service.activateStagedEnrollment({
          memberId: memberA.id,
          modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
          preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
          consentAcceptedAt: new Date(clockMs),
          now: new Date(clockMs),
          samples: [
            {
              stagedObjectId: healthyMemberAHandle.stagedObjectId,
              ordinal: 1,
              imageWidth: 360,
              imageHeight: 480,
              detectionScore: 0.97,
              embedding: vec1,
            },
          ],
        });
        assert.equal(activatedRev3.enrollment.revision, 3);

        // 4. Competing cleanup workers never double-claim or double-delete the same orphan
        const competingOrphans = [];
        for (let i = 0; i < 4; i++) {
          competingOrphans.push(
            await service.stageSampleObject({
              memberId: memberB.id,
              enrollmentAttemptId: randomUUID(),
              ordinal: 1,
              jpegBytes: jpeg,
              now: new Date(clockMs - 20 * 60 * 1000),
            }),
          );
        }
        const deletedKeysLog = [];
        const releaseCompetingDeletes = createDeferred();
        let inFlightDeletes = 0;
        const twoWorkersEntered = createDeferred();
        storage.deleteObject = async (input) => {
          deletedKeysLog.push(input.objectKey);
          inFlightDeletes += 1;
          if (inFlightDeletes === 2) {
            twoWorkersEntered.resolve();
          }
          await releaseCompetingDeletes.promise;
          return origDelete(input);
        };
        try {
          const worker1 = service.runBoundedOrphanCleanup({
            now: new Date(clockMs),
            limit: 4,
          });
          const worker2 = service.runBoundedOrphanCleanup({
            now: new Date(clockMs),
            limit: 4,
          });
          await twoWorkersEntered.promise;
          releaseCompetingDeletes.resolve();
          const [w1Res, w2Res] = await Promise.all([worker1, worker2]);
          assert.equal(w1Res.cleanedUpCount + w2Res.cleanedUpCount, 4);
          assert.equal(deletedKeysLog.length, 4);
          assert.equal(new Set(deletedKeysLog).size, 4);
        } finally {
          storage.deleteObject = origDelete;
        }

        // 5. Lease expiry recovery + stale-worker generation fencing + lost provider response idempotency
        const leaseOrphan = await service.stageSampleObject({
          memberId: memberB.id,
          enrollmentAttemptId: randomUUID(),
          ordinal: 1,
          jpegBytes: jpeg,
          now: new Date(clockMs - 20 * 60 * 1000),
        });
        const worker1Entered = createDeferred();
        const worker1Release = createDeferred();
        let interceptWorker1 = true;
        storage.deleteObject = async (input) => {
          if (interceptWorker1 && input.objectKey === leaseOrphan.objectKey) {
            interceptWorker1 = false;
            worker1Entered.resolve();
            await worker1Release.promise;
            throw new Error('Stale worker 1 delayed network failure');
          }
          return origDelete(input);
        };

        try {
          const stalledWorker1 = service.runBoundedOrphanCleanup({
            now: new Date(clockMs),
            leaseDurationMs: 2000,
          });
          await worker1Entered.promise;

          // Advance past 2000ms lease; Worker 2 reclaims with generation 2 and finishes CLEANED_UP
          clockMs += 3000;
          const reclaimingWorker2 = await service.runBoundedOrphanCleanup({
            now: new Date(clockMs),
            leaseDurationMs: 2000,
          });
          assert.equal(reclaimingWorker2.cleanedUpCount, 1);

          // Now stale Worker 1 wakes up and throws; fenced update MUST NOT overwrite CLEANED_UP!
          worker1Release.resolve();
          const w1Summary = await stalledWorker1;
          assert.equal(w1Summary.retryScheduledCount, 0);

          const fencedRow = await prisma.faceStorageStagedObject.findUnique({
            where: { id: leaseOrphan.stagedObjectId },
          });
          assert.equal(fencedRow.status, FaceStorageObjectStatus.CLEANED_UP);
          assert.equal(fencedRow.claimGeneration, 2);
        } finally {
          storage.deleteObject = origDelete;
        }

        // Lost provider response: provider deletes object, then drops connection before 200 OK
        const lostRespOrphan = await service.stageSampleObject({
          memberId: memberB.id,
          enrollmentAttemptId: randomUUID(),
          ordinal: 1,
          jpegBytes: jpeg,
          now: new Date(clockMs - 20 * 60 * 1000),
        });
        let dropAfterActualDeleteOnce = true;
        storage.deleteObject = async (input) => {
          const res = await origDelete(input);
          if (
            dropAfterActualDeleteOnce &&
            input.objectKey === lostRespOrphan.objectKey
          ) {
            dropAfterActualDeleteOnce = false;
            throw new Error('Lost HTTP response after provider delete');
          }
          return res;
        };
        try {
          const firstLostPass = await service.runBoundedOrphanCleanup({
            now: new Date(clockMs),
          });
          assert.equal(firstLostPass.retryScheduledCount, 1);

          clockMs +=
            FACE_STORAGE_RETENTION_POLICY.cleanupRetryBaseDelayMs + 5000;
          const secondIdempotentPass = await service.runBoundedOrphanCleanup({
            now: new Date(clockMs),
          });
          assert.equal(secondIdempotentPass.alreadyAbsentCount, 1);
          const settledLostRow =
            await prisma.faceStorageStagedObject.findUnique({
              where: { id: lostRespOrphan.stagedObjectId },
            });
          assert.equal(
            settledLostRow.status,
            FaceStorageObjectStatus.CLEANED_UP,
          );
        } finally {
          storage.deleteObject = origDelete;
        }

        // 6. Delayed upload completion: putObject stalls while cleaner claims/cleans PENDING_UPLOAD -> never revives STAGED, cleans late object
        const putEntered = createDeferred();
        const putRelease = createDeferred();
        const origPut = storage.putObject.bind(storage);
        let uploadedKeyFromLatePut = null;
        storage.putObject = async (input) => {
          uploadedKeyFromLatePut = input.objectKey;
          putEntered.resolve();
          await putRelease.promise;
          return origPut(input);
        };

        try {
          const lateStagePromise = service.stageSampleObject({
            memberId: memberB.id,
            enrollmentAttemptId: randomUUID(),
            ordinal: 1,
            jpegBytes: jpeg,
            now: new Date(clockMs),
          });
          await putEntered.promise;

          // Cleaner runs after grace expires while upload is still in flight
          clockMs += FACE_STORAGE_RETENTION_POLICY.stagingGracePeriodMs + 5000;
          const prePutCleanup = await service.runBoundedOrphanCleanup({
            now: new Date(clockMs),
          });
          assert.equal(prePutCleanup.alreadyAbsentCount, 1);

          // Now delayed upload lands on storage; stageSampleObject MUST reject and re-arm cleanup
          putRelease.resolve();
          await assert.rejects(
            () => lateStagePromise,
            (err) =>
              err.code ===
              FaceStorageErrorCode.FACE_STORAGE_OBJECT_CLAIMED_OR_EXPIRED,
          );
        } finally {
          storage.putObject = origPut;
        }

        assert.equal(storage.hasObjectForTest(uploadedKeyFromLatePut), true);
        const lateRowBeforeSweep =
          await prisma.faceStorageStagedObject.findUnique({
            where: { objectKey: uploadedKeyFromLatePut },
          });
        assert.equal(
          lateRowBeforeSweep.status,
          FaceStorageObjectStatus.CLEANUP_PENDING,
        );

        clockMs += 1000;
        const postLateUploadCleanup = await service.runBoundedOrphanCleanup({
          now: new Date(clockMs),
        });
        assert.equal(postLateUploadCleanup.cleanedUpCount, 1);
        assert.equal(storage.hasObjectForTest(uploadedKeyFromLatePut), false);
      },
    );
  },
);
