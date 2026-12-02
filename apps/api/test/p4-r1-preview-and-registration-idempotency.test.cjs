'use strict';
require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Blob } = require('node:buffer');
const { spawn } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { AbortSignal, FormData, Headers, Response } = globalThis;
const bcrypt = require('bcryptjs');
const sharp = require('sharp');
const { NestFactory } = require('@nestjs/core');
const { ConfigService } = require('@nestjs/config');
const {
  CAMERA_GRANT_HEADER,
  CameraGrantPurpose,
  CameraStationErrorCode,
  EnrollmentCapturePose,
  EnrollmentCaptureTargetType,
  FACE_ENROLLMENT_MODEL_SPEC,
  FaceEnrollmentStatus,
  Gender,
} = require('@gym/contracts');
const { setupApp } = require('../dist/config/setup-app');
const { DatabaseService } = require('../dist/modules/database/database.module');
const {
  PRIVATE_FACE_STORAGE_PORT,
} = require('../dist/modules/face-recognition/storage/private-face-storage.interface');
const {
  FaceStorageStagingService,
} = require('../dist/modules/face-recognition/storage/face-storage-staging.service');
const {
  FaceEnrollmentV2Service,
} = require('../dist/modules/face-recognition/v2/face-enrollment-v2.service');
const {
  FaceIdentityIndexService,
} = require('../dist/modules/face-recognition/v2/face-identity-index.service');
const {
  normalizeFaceEmbedding512,
} = require('../dist/modules/face-recognition/v2/face-v2-domain.helpers');
const { localPostgres } = require('./local-postgres.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const WEB_ROOT = path.join(REPO_ROOT, 'apps/web');
const ts = require(path.join(WEB_ROOT, 'node_modules/typescript'));
const { NextRequest } = require(
  path.join(
    WEB_ROOT,
    'node_modules/next/dist/server/web/spec-extension/request',
  ),
);

function createDeferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function loadNextProxyRoute(apiBaseUrl) {
  const routePath = path.join(WEB_ROOT, 'src/app/api/gym/[...path]/route.ts');
  const transpiled = ts.transpileModule(fs.readFileSync(routePath, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  const mod = { exports: {} };
  const proxyEnv = { ...process.env, API_INTERNAL_URL: apiBaseUrl };
  vm.runInNewContext(
    transpiled,
    {
      exports: mod.exports,
      module: mod,
      require: (id) => {
        if (id === 'next/server') return { NextRequest };
        return require(id);
      },
      process: { env: proxyEnv },
      URL,
      Headers,
      Response,
      AbortSignal,
      fetch,
    },
    { filename: routePath },
  );
  return mod.exports;
}

function makeBasisVector512(
  axisIndex,
  secondaryAxis = null,
  secondaryWeight = 0,
) {
  const raw = new Array(512).fill(0);
  raw[axisIndex % 512] = 1.0;
  if (secondaryAxis !== null) {
    raw[secondaryAxis % 512] += secondaryWeight;
  }
  return normalizeFaceEmbedding512(raw);
}

function makePersonSampleTriplet(axisIndex) {
  return [
    makeBasisVector512(axisIndex, (axisIndex + 1) % 512, 0.08),
    makeBasisVector512(axisIndex, (axisIndex + 2) % 512, 0.08),
    makeBasisVector512(axisIndex, (axisIndex + 3) % 512, 0.08),
  ];
}

async function makePortraitJpeg(
  bgHex,
  width = 720,
  height = 960,
  quality = 85,
) {
  return sharp({
    create: { width, height, channels: 3, background: bgHex },
  })
    .jpeg({ quality })
    .toBuffer();
}

function runSeedOnCluster(databaseUrl) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        path.join(REPO_ROOT, 'packages/database/node_modules/tsx/dist/cli.mjs'),
        path.join(REPO_ROOT, 'packages/database/prisma/seed.ts'),
      ],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, DATABASE_URL: databaseUrl },
        windowsHide: true,
        stdio: 'pipe',
      },
    );
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`Seed exited ${code}: ${stderr}`)),
    );
  });
}

function runSubprocessNodeEval(scriptSource, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', scriptSource], {
      cwd: path.join(REPO_ROOT, 'apps/api'),
      env: { ...process.env, ...extraEnv },
      windowsHide: true,
      stdio: 'pipe',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`Subprocess exited ${code}: ${stderr}\n${stdout}`));
      } else {
        resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
      }
    });
  });
}

class ControllableEmbeddingProvider {
  constructor() {
    this.queue = [];
    this.defaultTriplet = makePersonSampleTriplet(10);
    this.callCounter = 0;
  }

  enqueueSamples(embeddingsOrOutcomes) {
    for (const item of embeddingsOrOutcomes) {
      this.queue.push(item);
    }
  }

  isConfigured() {
    return true;
  }

  async warmup() {}

  getDiagnostics() {
    return { configured: true, state: 'READY' };
  }

  async analyzeSampleJpeg(jpegBytes) {
    const meta = await sharp(jpegBytes).metadata();
    const idx = this.callCounter++;
    const nextItem =
      this.queue.length > 0
        ? this.queue.shift()
        : {
            status: 'OK',
            embedding: this.defaultTriplet[idx % 3],
          };

    const status = nextItem.status ?? 'OK';
    return {
      status,
      faceCount: 1,
      modelPackName: FACE_ENROLLMENT_MODEL_SPEC.modelPackName,
      modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
      detectorModelVersion: FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion,
      preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
      embeddingDimension: 512,
      imageMeta: {
        width: meta.width ?? 720,
        height: meta.height ?? 960,
        byteLength: jpegBytes.byteLength,
      },
      quality: {
        detScore: 0.94,
        bboxWidthPx: 240,
        bboxHeightPx: 310,
        faceAreaRatio: 0.11,
        alignedLaplacianVar: 140,
        headRollDeg: 2.5,
        yawEyeRatio: 0.48,
        estimatedPose: EnrollmentCapturePose.FRONT,
      },
      embedding: nextItem.embedding,
    };
  }
}

class CapturingNestLogger {
  constructor() {
    this.entries = [];
  }
  record(level, message, rest) {
    this.entries.push(
      `${level}: ${typeof message === 'string' ? message : JSON.stringify(message)} ${JSON.stringify(rest)}`,
    );
  }
  log(message, ...rest) {
    this.record('LOG', message, rest);
  }
  error(message, ...rest) {
    this.record('ERROR', message, rest);
  }
  warn(message, ...rest) {
    this.record('WARN', message, rest);
  }
  debug(message, ...rest) {
    this.record('DEBUG', message, rest);
  }
  verbose(message, ...rest) {
    this.record('VERBOSE', message, rest);
  }
  dumpText() {
    return this.entries.join('\n');
  }
}

test('P4-R1 Regressions: Preview lifecycle revalidation (R1) and server-keyed password registration idempotency (R2)', async (t) => {
  const cluster = await localPostgres();
  t.after(async () => {
    await cluster.stop();
  });

  assert.equal(new URL(cluster.url).hostname, '127.0.0.1');
  await runSeedOnCluster(cluster.url);

  const prevEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
    JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET,
    FACE_STORAGE_PROVIDER: process.env.FACE_STORAGE_PROVIDER,
    FACE_STORAGE_BUCKET: process.env.FACE_STORAGE_BUCKET,
    IDEMPOTENCY_HMAC_SECRET: process.env.IDEMPOTENCY_HMAC_SECRET,
    IDEMPOTENCY_HMAC_KEY_ID: process.env.IDEMPOTENCY_HMAC_KEY_ID,
  };

  const sharedAccessSecret = randomBytes(48).toString('hex');
  const sharedRefreshSecret = randomBytes(48).toString('hex');
  process.env.DATABASE_URL = cluster.url;
  process.env.JWT_ACCESS_SECRET = sharedAccessSecret;
  process.env.JWT_REFRESH_SECRET = sharedRefreshSecret;
  process.env.FACE_STORAGE_PROVIDER = 'local-fake';
  process.env.FACE_STORAGE_BUCKET = 'face-enrollments-private';
  delete process.env.IDEMPOTENCY_HMAC_SECRET;
  delete process.env.IDEMPOTENCY_HMAC_KEY_ID;

  delete require.cache[require.resolve('../dist/app.module')];
  const { AppModule } = require('../dist/app.module');

  const capturedLogger = new CapturingNestLogger();
  const fakeAi = new ControllableEmbeddingProvider();

  const app = await NestFactory.create(AppModule, {
    logger: capturedLogger,
  });
  setupApp(app);
  await app.listen(0, '127.0.0.1');

  t.after(async () => {
    await app.close();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const base = await app.getUrl();
  const proxyRoute = loadNextProxyRoute(`${base}/api`);
  const db = app.get(DatabaseService);
  const config = app.get(ConfigService);
  assert.equal(
    new URL(config.getOrThrow('DATABASE_URL')).hostname,
    '127.0.0.1',
  );

  const fakeStorage = app.get(PRIVATE_FACE_STORAGE_PORT);
  const stagingService = app.get(FaceStorageStagingService);
  const faceEnrollmentV2 = app.get(FaceEnrollmentV2Service);
  faceEnrollmentV2.embeddingProvider = fakeAi;
  const identityIndex = app.get(FaceIdentityIndexService);

  // Clear seeded external legacy photos on disposable DB so v2 index is READY
  await db.client.memberFaceDescriptor.deleteMany({});
  await db.client.memberProfile.updateMany({
    data: { idPhotoUrl: null, facePhotoVersion: null },
  });
  await identityIndex.rebuildFromDatabase();

  const apiJson = (
    routePath,
    { method = 'GET', token, cameraGrant, body, headers } = {},
  ) =>
    fetch(`${base}/api/${routePath.replace(/^\//, '')}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(cameraGrant ? { [CAMERA_GRANT_HEADER]: cameraGrant } : {}),
        ...(headers ?? {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  async function postMultipartViaNextProxy(
    subPathSegments,
    formData,
    { token, cameraGrant } = {},
  ) {
    const serialized = new Response(formData);
    const contentType = serialized.headers.get('content-type');
    const rawBuffer = Buffer.from(await serialized.arrayBuffer());

    const req = new NextRequest(
      `http://localhost:3000/api/gym/${subPathSegments.join('/')}`,
      {
        method: 'POST',
        headers: {
          'content-type': contentType,
          'content-length': String(rawBuffer.byteLength),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(cameraGrant ? { [CAMERA_GRANT_HEADER]: cameraGrant } : {}),
        },
        body: rawBuffer,
      },
    );

    const res = await proxyRoute.POST(req, {
      params: Promise.resolve({ path: subPathSegments }),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json };
  }

  const login = async (email, password) => {
    const res = await apiJson('auth/login', {
      method: 'POST',
      body: { email, password },
    });
    assert.equal(res.status, 200);
    return res.json();
  };

  const staffDesk = await login('staff@gym.com', 'Staff@123456');
  const staffPhone = await login('staff@gym.com', 'Staff@123456');
  const adminDesk = await login('admin@gym.com', 'Admin@123456');
  const memberLogin = await login('member@gym.com', 'Member@123456');
  const trainerLogin = await login('pt@gym.com', 'Pt@123456');

  async function pairEnrollStation(stationId, deskLogin, phoneLogin, deviceId) {
    const issueRes = await apiJson(
      `checkins/camera/v2/stations/${stationId}/pairings`,
      {
        method: 'POST',
        token: deskLogin.tokens.accessToken,
        body: {
          purpose: CameraGrantPurpose.ENROLL_CAPTURE,
          replaceExisting: true,
        },
      },
    );
    assert.equal(issueRes.status, 201);
    const issued = await issueRes.json();

    const redeemRes = await apiJson('checkins/camera/v2/pairings/redeem', {
      method: 'POST',
      token: phoneLogin.tokens.accessToken,
      body: {
        stationId,
        pairingCode: issued.pairingCode,
        deviceId,
      },
    });
    assert.equal(redeemRes.status, 200);
    return redeemRes.json();
  }

  async function createCapturedOnboardingDraft(
    stationName,
    deskLogin,
    phoneLogin,
    axisIndex,
  ) {
    const draftCreateRes = await apiJson('members/face-enrollment-drafts', {
      method: 'POST',
      token: deskLogin.tokens.accessToken,
      body: { consentConfirmed: true },
    });
    assert.equal(draftCreateRes.status, 201);
    const draft = await draftCreateRes.json();

    const devId = `dev_${stationName}`;
    const grant = await pairEnrollStation(
      stationName,
      deskLogin,
      phoneLogin,
      devId,
    );
    const capRes = await apiJson(
      `checkins/camera/v2/stations/${stationName}/capture-sessions`,
      {
        method: 'POST',
        token: deskLogin.tokens.accessToken,
        body: {
          targetType: EnrollmentCaptureTargetType.ONBOARDING_DRAFT,
          draftReference: draft.draftReference,
          targetSampleCount: 3,
          consentConfirmed: true,
        },
      },
    );
    assert.equal(capRes.status, 201);
    const cap = await capRes.json();

    const chRes = await apiJson('checkins/camera/v2/phone/challenges', {
      method: 'POST',
      token: phoneLogin.tokens.accessToken,
      cameraGrant: grant.grantToken,
      body: {
        stationId: stationName,
        deviceId: devId,
        purpose: CameraGrantPurpose.ENROLL_CAPTURE,
        captureSessionId: cap.captureSessionId,
      },
    });
    assert.equal(chRes.status, 200);
    const ch = await chRes.json();

    fakeAi.enqueueSamples(
      makePersonSampleTriplet(axisIndex).map((embedding) => ({
        status: 'OK',
        embedding,
      })),
    );

    const fd = new FormData();
    fd.append('stationId', stationName);
    fd.append('deviceId', devId);
    fd.append('captureSessionId', cap.captureSessionId);
    fd.append('requestId', `penr_${stationName}_${randomUUID().slice(0, 8)}`);
    fd.append('challengeToken', ch.challengeToken);
    fd.append(
      'poses',
      JSON.stringify(['FRONT', 'LEFT_SLIGHT', 'RIGHT_SLIGHT']),
    );
    const bufs = await Promise.all([
      makePortraitJpeg('#2b3c4d'),
      makePortraitJpeg('#2c3d4e'),
      makePortraitJpeg('#2d3e4f'),
    ]);
    bufs.forEach((buf, idx) => {
      fd.append(
        'samples',
        new Blob([buf], { type: 'image/jpeg' }),
        `s${idx}.jpg`,
      );
    });

    const up = await postMultipartViaNextProxy(
      ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
      fd,
      {
        token: phoneLogin.tokens.accessToken,
        cameraGrant: grant.grantToken,
      },
    );
    assert.equal(up.status, 200);
    assert.equal(up.body.outcome, 'STAGED_FOR_DRAFT');
    return draft;
  }

  async function activateMemberEnrollmentDirect(memberId, axisIndex) {
    const staged = await stagingService.stageSampleObject({
      memberId,
      enrollmentAttemptId: randomUUID(),
      ordinal: 1,
      jpegBytes: await makePortraitJpeg('#445566'),
    });
    const vec = makeBasisVector512(axisIndex);
    const now = new Date();
    const committed = await db.client.$transaction((tx) =>
      stagingService.activateStagedEnrollmentInTransaction(tx, {
        memberId,
        modelPackName: FACE_ENROLLMENT_MODEL_SPEC.modelPackName,
        modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
        detectorModelVersion: FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion,
        preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
        identityEmbedding: vec,
        consentAcceptedAt: now,
        consentVersion: 'biometric-face-checkin-v1',
        consentActorId: staffDesk.user.id,
        enrolledById: staffDesk.user.id,
        samples: [
          {
            stagedObjectId: staged.stagedObjectId,
            ordinal: 1,
            pose: EnrollmentCapturePose.FRONT,
            imageWidth: 720,
            imageHeight: 960,
            detectionScore: 0.95,
            embedding: vec,
          },
        ],
        now,
      }),
    );
    identityIndex.publishActivatedEnrollmentAfterCommit({
      memberId,
      enrollmentId: committed.enrollment.id,
      revision: committed.enrollment.revision,
      modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
      preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
      identityEmbedding: vec,
      sampleEmbeddings: [vec],
      activatedAt: now.toISOString(),
    });
    return { enrollment: committed.enrollment, objectKey: staged.objectKey };
  }

  const seededMember = await db.client.memberProfile.findFirstOrThrow({
    orderBy: { createdAt: 'asc' },
  });

  await t.test(
    'R1-1: Healthy preview, RBAC/Cache-Control protections, cache-hit revalidation on pre-flush DB revoke, and non-reliance on cache-setter return',
    async () => {
      const rev1 = await activateMemberEnrollmentDirect(seededMember.id, 11);
      assert.equal(rev1.enrollment.revision, 1);

      // Unauthenticated and non-staff roles remain strictly blocked
      assert.equal(
        (
          await apiJson(
            `members/${seededMember.id}/face-enrollment?includePreview=true`,
          )
        ).status,
        401,
      );
      for (const tok of [
        memberLogin.tokens.accessToken,
        trainerLogin.tokens.accessToken,
      ]) {
        assert.equal(
          (
            await apiJson(
              `members/${seededMember.id}/face-enrollment?includePreview=true`,
              { token: tok },
            )
          ).status,
          403,
        );
      }

      const originalSign = fakeStorage.createSignedReadUrl.bind(fakeStorage);
      let signCalls = 0;
      fakeStorage.createSignedReadUrl = async (args) => {
        signCalls += 1;
        return originalSign(args);
      };

      try {
        // Without includePreview -> 0 sign calls, null preview URL
        const noPreviewRes = await apiJson(
          `members/${seededMember.id}/face-enrollment`,
          { token: staffDesk.tokens.accessToken },
        );
        assert.equal(noPreviewRes.status, 200);
        assert.equal(noPreviewRes.headers.get('cache-control'), 'no-store');
        const noPreviewBody = await noPreviewRes.json();
        assert.equal(noPreviewBody.hasActiveV2Enrollment, true);
        assert.equal(noPreviewBody.activeEnrollment.revision, 1);
        assert.equal(noPreviewBody.previewSignedUrl, null);
        assert.equal(signCalls, 0);

        // Healthy preview call #1 -> signs once & populates cache
        const previewRes1 = await apiJson(
          `members/${seededMember.id}/face-enrollment?includePreview=true`,
          { token: staffDesk.tokens.accessToken },
        );
        assert.equal(previewRes1.status, 200);
        const previewBody1 = await previewRes1.json();
        assert.equal(previewBody1.hasActiveV2Enrollment, true);
        assert.equal(previewBody1.activeEnrollment.revision, 1);
        assert.ok(previewBody1.previewSignedUrl);
        assert.equal(signCalls, 1);

        // Healthy preview call #2 within TTL -> hits cache (0 new sign calls) AND revalidates DB
        const previewRes2 = await apiJson(
          `members/${seededMember.id}/face-enrollment?includePreview=true`,
          { token: staffDesk.tokens.accessToken },
        );
        const previewBody2 = await previewRes2.json();
        assert.equal(
          previewBody2.previewSignedUrl,
          previewBody1.previewSignedUrl,
        );
        assert.equal(signCalls, 1);

        // Simulate a DB-committed revocation whose in-memory post-commit cache invalidation
        // has NOT flushed yet (previewUrlCache still contains rev 1)!
        const revokeNow = new Date();
        await db.client.$transaction((tx) =>
          stagingService.revokeActiveEnrollmentInTransaction(tx, {
            memberId: seededMember.id,
            revokedById: adminDesk.user.id,
            reason: 'Simulated pre-flush DB commit',
            now: revokeNow,
          }),
        );
        assert.notEqual(
          identityIndex.getCachedPreviewUrl(seededMember.id, 1),
          null,
          'Precondition: cache still holds rev 1 URL prior to post-commit flush',
        );

        const afterDbRevokeRes = await apiJson(
          `members/${seededMember.id}/face-enrollment?includePreview=true`,
          { token: staffDesk.tokens.accessToken },
        );
        assert.equal(afterDbRevokeRes.status, 200);
        const afterDbRevokeBody = await afterDbRevokeRes.json();
        assert.equal(afterDbRevokeBody.hasActiveV2Enrollment, false);
        assert.equal(afterDbRevokeBody.activeEnrollment, null);
        assert.equal(afterDbRevokeBody.previewSignedUrl, null);
        assert.equal(afterDbRevokeBody.previewExpiresAt, null);
        assert.ok(afterDbRevokeBody.latestRevokedAt);
        assert.equal(
          identityIndex.getCachedPreviewUrl(seededMember.id, 1),
          null,
          'Cache-hit DB revalidation must evict stale cached preview URL',
        );

        // Synchronize index floor after simulated pre-flush test
        identityIndex.publishRevokedEnrollmentAfterCommit({
          memberId: seededMember.id,
          revokedRevision: 1,
        });
        assert.equal(
          identityIndex.setCachedPreviewUrl({
            memberId: seededMember.id,
            enrollmentId: rev1.enrollment.id,
            revision: 1,
            signedUrl: 'https://example.invalid/stale',
            expiresAtMs: Date.now() + 60_000,
          }),
          false,
        );
      } finally {
        fakeStorage.createSignedReadUrl = originalSign;
      }
    },
  );

  await t.test(
    'Hosted DB latency: staging and atomic member activation survive more than five seconds and replay creates no duplicates',
    async () => {
      const originalUnique = faceEnrollmentV2.lockGlobalAndAssertUniqueInTx;
      let delayedUpload = false;
      faceEnrollmentV2.lockGlobalAndAssertUniqueInTx = async function (
        ...args
      ) {
        if (!delayedUpload) {
          delayedUpload = true;
          await args[0].$queryRaw`SELECT pg_sleep(5.2)::text`;
        }
        return originalUnique.apply(this, args);
      };
      let draft;
      try {
        draft = await createCapturedOnboardingDraft(
          'qa_cloud_latency',
          staffDesk,
          staffPhone,
          400,
        );
      } finally {
        faceEnrollmentV2.lockGlobalAndAssertUniqueInTx = originalUnique;
      }
      assert.equal(delayedUpload, true);
      const {
        MembersService,
      } = require('../dist/modules/members/members.service');
      const members = app.get(MembersService);
      const claims = JSON.parse(
        Buffer.from(staffDesk.tokens.accessToken.split('.')[1], 'base64url'),
      );
      const caller = {
        id: staffDesk.user.id,
        roles: staffDesk.user.roles,
        sessionId: claims.sid,
      };
      const dto = {
        fullName: 'QA Hosted DB Latency',
        email: 'qa.cloud.latency@example.invalid',
        faceEnrollmentDraftRef: draft.draftReference,
        idempotencyKey: 'qa_cloud_latency_registration_01',
      };
      const created = await members.create(dto, caller.id, caller, {
        beforeCommitHook: async (tx) => {
          await tx.$queryRaw`SELECT pg_sleep(5.2)::text`;
        },
      });
      assert.equal(created.email, dto.email);
      const replay = await members.create(dto, caller.id, caller);
      assert.equal(replay.id, created.id);
      assert.equal(
        await db.client.user.count({ where: { email: dto.email } }),
        1,
      );
      assert.equal(
        await db.client.faceEnrollment.count({
          where: { memberId: created.id, status: 'ACTIVE' },
        }),
        1,
      );
      assert.equal(
        await db.client.faceEnrollmentSample.count({
          where: { enrollment: { memberId: created.id } },
        }),
        3,
      );
    },
  );

  await t.test(
    'R1-2: HTTP boundary deferred-I/O — concurrent revocation during createSignedReadUrl never returns stale ACTIVE metadata or signed preview URL',
    async () => {
      const rev2 = await activateMemberEnrollmentDirect(seededMember.id, 12);
      assert.equal(rev2.enrollment.revision, 2);

      const originalSign = fakeStorage.createSignedReadUrl.bind(fakeStorage);
      const enteredSign = createDeferred();
      const releaseSign = createDeferred();

      fakeStorage.createSignedReadUrl = async (args) => {
        const signed = await originalSign(args);
        enteredSign.resolve();
        await releaseSign.promise;
        return signed;
      };

      try {
        const pendingPreviewHttp = apiJson(
          `members/${seededMember.id}/face-enrollment?includePreview=true`,
          { token: staffDesk.tokens.accessToken },
        );

        await enteredSign.promise;

        // Commit real HTTP revocation while signing is suspended mid-flight!
        const revokeHttp = await apiJson(
          `members/${seededMember.id}/face-enrollment/revoke`,
          {
            method: 'POST',
            token: adminDesk.tokens.accessToken,
            body: {
              reason: 'Revoked while preview URL signing was in flight',
              idempotencyKey: 'rev_r1_signing_race_002',
            },
          },
        );
        assert.equal(revokeHttp.status, 200);

        releaseSign.resolve();

        const previewHttp = await pendingPreviewHttp;
        assert.equal(previewHttp.status, 200);
        const body = await previewHttp.json();
        assert.equal(body.hasActiveV2Enrollment, false);
        assert.equal(body.activeEnrollment, null);
        assert.equal(body.previewSignedUrl, null);
        assert.equal(body.previewExpiresAt, null);
        assert.ok(body.latestRevokedAt);
        assert.equal(
          identityIndex.getCachedPreviewUrl(seededMember.id, 2),
          null,
        );
      } finally {
        fakeStorage.createSignedReadUrl = originalSign;
      }
    },
  );

  await t.test(
    'R1-3: HTTP boundary deferred-I/O — concurrent replacement during signing discards old URL, serves current revision, and enforces bounded retries',
    async () => {
      const rev3 = await activateMemberEnrollmentDirect(seededMember.id, 13);
      assert.equal(rev3.enrollment.revision, 3);

      const originalSign = fakeStorage.createSignedReadUrl.bind(fakeStorage);
      const firstSignEntered = createDeferred();
      const firstSignRelease = createDeferred();
      const signedKeys = [];

      fakeStorage.createSignedReadUrl = async (args) => {
        signedKeys.push(args.objectKey);
        const signed = await originalSign(args);
        if (signedKeys.length === 1) {
          firstSignEntered.resolve();
          await firstSignRelease.promise;
        }
        return signed;
      };

      let rev4;
      try {
        const pendingPreviewHttp = apiJson(
          `members/${seededMember.id}/face-enrollment?includePreview=true`,
          { token: staffDesk.tokens.accessToken },
        );

        await firstSignEntered.promise;
        assert.equal(signedKeys[0], rev3.objectKey);

        // Replace rev 3 -> rev 4 while rev 3's signed URL is in flight!
        rev4 = await activateMemberEnrollmentDirect(seededMember.id, 14);
        assert.equal(rev4.enrollment.revision, 4);

        firstSignRelease.resolve();

        const previewHttp = await pendingPreviewHttp;
        assert.equal(previewHttp.status, 200);
        const body = await previewHttp.json();
        assert.equal(body.hasActiveV2Enrollment, true);
        assert.equal(body.activeEnrollment.id, rev4.enrollment.id);
        assert.equal(body.activeEnrollment.revision, 4);
        assert.ok(body.previewSignedUrl);
        assert.ok(
          body.previewSignedUrl.includes(encodeURIComponent(rev4.objectKey)) ||
            body.previewSignedUrl.includes(rev4.objectKey),
          'Returned preview URL must belong to replacement rev 4, never superseded rev 3',
        );
        assert.equal(
          body.previewSignedUrl.includes(rev3.objectKey),
          false,
          'Superseded rev 3 objectKey must never leak in response',
        );
        assert.equal(signedKeys.length, 2);
        assert.equal(
          identityIndex.getCachedPreviewUrl(seededMember.id, 3),
          null,
        );
        assert.notEqual(
          identityIndex.getCachedPreviewUrl(seededMember.id, 4),
          null,
        );
      } finally {
        fakeStorage.createSignedReadUrl = originalSign;
      }

      // Bounded retry cap check: if replacement happens TWICE across both signing attempts (rev 4 -> rev 5 -> rev 6),
      // signing stops at maxAttempts = 2 and returns current rev 6 metadata with previewSignedUrl = null!
      identityIndex.clearCachedPreviewUrl(seededMember.id);
      let signAttempt = 0;
      fakeStorage.createSignedReadUrl = async (args) => {
        signAttempt += 1;
        const signed = await originalSign(args);
        if (signAttempt === 1) {
          await activateMemberEnrollmentDirect(seededMember.id, 15); // rev 5
        } else if (signAttempt === 2) {
          await activateMemberEnrollmentDirect(seededMember.id, 16); // rev 6
        }
        return signed;
      };

      try {
        const churnRes = await apiJson(
          `members/${seededMember.id}/face-enrollment?includePreview=true`,
          { token: staffDesk.tokens.accessToken },
        );
        assert.equal(churnRes.status, 200);
        const churnBody = await churnRes.json();
        assert.equal(
          signAttempt,
          2,
          'Preview revalidation must remain strictly bounded to at most 2 signing attempts',
        );
        assert.equal(churnBody.hasActiveV2Enrollment, true);
        assert.equal(churnBody.activeEnrollment.revision, 6);
        assert.equal(churnBody.previewSignedUrl, null);
        assert.equal(churnBody.previewExpiresAt, null);
      } finally {
        fakeStorage.createSignedReadUrl = originalSign;
      }
    },
  );

  await t.test(
    'R1-4: Deterministic deferred-I/O — revocation and replacement during initial DB snapshot reads never emit stale ACTIVE state',
    async () => {
      // Deterministic delayed DB-read harness with real FaceEnrollmentV2Service + FaceIdentityIndexService
      const memberId = randomUUID();
      const t0 = new Date('2026-11-28T10:00:00.000Z');
      const tRevoke = new Date('2026-11-28T10:01:00.000Z');
      const tReplace = new Date('2026-11-28T10:02:00.000Z');

      const makeRow = (id, revision, keySuffix, activatedAt) => ({
        id,
        memberId,
        revision,
        status: FaceEnrollmentStatus.ACTIVE,
        modelPackName: FACE_ENROLLMENT_MODEL_SPEC.modelPackName,
        modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
        detectorModelVersion: FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion,
        preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
        embeddingDimension: 512,
        embeddingMetric: 'COSINE',
        embeddingNormalization: 'UNIT_L2',
        sampleCount: 1,
        consentAcceptedAt: activatedAt,
        consentVersion: 'v1',
        consentActorId: null,
        enrolledById: null,
        activatedAt,
        supersededAt: null,
        supersededById: null,
        revokedAt: null,
        revokedById: null,
        revocationReason: null,
        failureReason: null,
        createdAt: activatedAt,
        updatedAt: activatedAt,
        samples: [
          {
            storageBucket: 'qa-private',
            objectKey: `enrollments/v1/${memberId}/${keySuffix}.jpg`,
          },
        ],
      });

      const rev1Row = makeRow(randomUUID(), 1, 'rev1', t0);
      const rev2Row = makeRow(randomUUID(), 2, 'rev2', tReplace);

      // Case A: Revocation commits while initial DB snapshot read (REVOKED query) is delayed
      {
        let currentActive = rev1Row;
        let currentRevoked = null;
        let delayFirstRevokedRead = true;
        const enteredDbRead = createDeferred();
        const releaseDbRead = createDeferred();

        const delayedDb = {
          client: {
            memberProfile: { findUnique: async () => ({ id: memberId }) },
            faceEnrollment: {
              findFirst: async ({ where }) => {
                if (where.status === FaceEnrollmentStatus.ACTIVE) {
                  return currentActive ? { ...currentActive } : null;
                }
                if (delayFirstRevokedRead) {
                  delayFirstRevokedRead = false;
                  enteredDbRead.resolve();
                  await releaseDbRead.promise;
                }
                return currentRevoked ? { ...currentRevoked } : null;
              },
            },
          },
        };

        const localIndex = new FaceIdentityIndexService(delayedDb);
        const localStorage = {
          isAvailable: () => true,
          createSignedReadUrl: async ({ objectKey }) => ({
            signedUrl: `http://127.0.0.1/fake-signed/${objectKey}`,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
        };
        const localSvc = new FaceEnrollmentV2Service(
          delayedDb,
          {},
          localStorage,
          {},
          localIndex,
        );

        const pendingStatus = localSvc.getMemberFaceEnrollmentStatus(memberId, {
          includePreview: true,
        });
        await enteredDbRead.promise;

        // Revoke rev 1 while the initial snapshot's second query is still paused!
        currentActive = null;
        currentRevoked = { revokedAt: tRevoke };
        localIndex.publishRevokedEnrollmentAfterCommit({
          memberId,
          revokedRevision: 1,
        });
        releaseDbRead.resolve();

        const resolvedStatus = await pendingStatus;
        assert.equal(resolvedStatus.hasActiveV2Enrollment, false);
        assert.equal(resolvedStatus.activeEnrollment, null);
        assert.equal(resolvedStatus.previewSignedUrl, null);
        assert.equal(resolvedStatus.latestRevokedAt, tRevoke.toISOString());
      }

      // Case B: Replacement commits while initial DB snapshot read is delayed
      {
        let currentActive = rev1Row;
        let delayFirstActiveReturn = true;
        const enteredActiveRead = createDeferred();
        const releaseActiveRead = createDeferred();

        const delayedDb = {
          client: {
            memberProfile: { findUnique: async () => ({ id: memberId }) },
            faceEnrollment: {
              findFirst: async ({ where }) => {
                if (where.status === FaceEnrollmentStatus.ACTIVE) {
                  const snap = currentActive ? { ...currentActive } : null;
                  if (delayFirstActiveReturn) {
                    delayFirstActiveReturn = false;
                    enteredActiveRead.resolve();
                    await releaseActiveRead.promise;
                  }
                  return snap;
                }
                return null;
              },
            },
          },
        };

        const localIndex = new FaceIdentityIndexService(delayedDb);
        const localStorage = {
          isAvailable: () => true,
          createSignedReadUrl: async ({ objectKey }) => ({
            signedUrl: `http://127.0.0.1/fake-signed/${objectKey}`,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
        };
        const localSvc = new FaceEnrollmentV2Service(
          delayedDb,
          {},
          localStorage,
          {},
          localIndex,
        );

        const pendingStatus = localSvc.getMemberFaceEnrollmentStatus(memberId, {
          includePreview: true,
        });
        await enteredActiveRead.promise;

        // Replace rev 1 -> rev 2 while initial ACTIVE read already snapshotted rev 1!
        currentActive = rev2Row;
        localIndex.publishActivatedEnrollmentAfterCommit({
          memberId,
          enrollmentId: rev2Row.id,
          revision: 2,
          modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
          preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
          identityEmbedding: makeBasisVector512(30),
          sampleEmbeddings: [makeBasisVector512(30)],
          activatedAt: tReplace.toISOString(),
        });
        releaseActiveRead.resolve();

        const resolvedStatus = await pendingStatus;
        assert.equal(resolvedStatus.hasActiveV2Enrollment, true);
        assert.equal(resolvedStatus.activeEnrollment.id, rev2Row.id);
        assert.equal(resolvedStatus.activeEnrollment.revision, 2);
        assert.ok(resolvedStatus.previewSignedUrl.includes('rev2.jpg'));
        assert.equal(
          resolvedStatus.previewSignedUrl.includes('rev1.jpg'),
          false,
        );
      }
    },
  );

  await t.test(
    'R2-1: HTTP NO_PHOTO registration idempotency — identical retry, changed password rejection, changed fields/mode rejection, actor isolation, and zero plaintext leak',
    async () => {
      const idempotencyKey = 'mbr_r2_nophoto_0001';
      const passA = 'NoPhotoAlphaSecret#2026';
      const passB = 'NoPhotoBetaSecret#2026';
      const baseBody = {
        fullName: 'Nguyễn Văn Không Ảnh',
        email: 'r2.nophoto.one@auragym.vn',
        phone: '0911222333',
        gender: Gender.MALE,
        dateOfBirth: '1996-04-15',
        password: passA,
        idempotencyKey,
      };

      const createRes = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: baseBody,
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.email, 'r2.nophoto.one@auragym.vn');
      assert.equal('password' in created, false);
      assert.equal('passwordHash' in created, false);

      // Identical retry succeeds with same account
      const exactRetryRes = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: baseBody,
      });
      assert.ok(exactRetryRes.status === 201 || exactRetryRes.status === 200);
      const replayed = await exactRetryRes.json();
      assert.deepEqual(replayed, created);

      // Changed password with SAME idempotencyKey -> rejected 409 REPLAY_PAYLOAD_MISMATCH
      const changedPassRes = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: { ...baseBody, password: passB },
      });
      assert.equal(changedPassRes.status, 409);
      const changedPassErr = await changedPassRes.json();
      assert.equal(
        changedPassErr.code,
        CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
      );
      assert.equal(JSON.stringify(changedPassErr).includes(passA), false);
      assert.equal(JSON.stringify(changedPassErr).includes(passB), false);

      // Verify single account & original credential still valid
      assert.equal(
        await db.client.user.count({
          where: { email: 'r2.nophoto.one@auragym.vn' },
        }),
        1,
      );
      const storedUser = await db.client.user.findUniqueOrThrow({
        where: { id: created.userId },
      });
      assert.equal(await bcrypt.compare(passA, storedUser.passwordHash), true);
      assert.equal(await bcrypt.compare(passB, storedUser.passwordHash), false);

      // Changed other meaningful fields (and mode switch to WITH_FACE draft) with same key -> all 409 REPLAY_PAYLOAD_MISMATCH
      const extraDraft = await createCapturedOnboardingDraft(
        'r2-mode-switch-st1',
        staffDesk,
        staffPhone,
        61,
      );
      for (const mutated of [
        { ...baseBody, email: 'mutated.email@auragym.vn' },
        { ...baseBody, fullName: 'Tên Đã Bị Sửa' },
        { ...baseBody, phone: '0988777666' },
        { ...baseBody, gender: Gender.FEMALE },
        { ...baseBody, dateOfBirth: '1996-04-16' },
        { ...baseBody, faceEnrollmentDraftRef: extraDraft.draftReference },
      ]) {
        const mutRes = await apiJson('members', {
          method: 'POST',
          token: staffDesk.tokens.accessToken,
          body: mutated,
        });
        assert.equal(mutRes.status, 409);
        assert.equal(
          (await mutRes.json()).code,
          CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
        );
      }

      // Unused CAPTURED draft from rejected mode-switch conflict must remain intact (CAPTURED)!
      const untouchedDraft =
        await db.client.faceEnrollmentDraft.findUniqueOrThrow({
          where: { draftReference: extraDraft.draftReference },
        });
      assert.equal(untouchedDraft.status, 'CAPTURED');

      // Actor isolation: ADMIN reusing STAFF's idempotencyKey -> 409 REPLAY_GRANT_MISMATCH
      const otherActorRes = await apiJson('members', {
        method: 'POST',
        token: adminDesk.tokens.accessToken,
        body: baseBody,
      });
      assert.equal(otherActorRes.status, 409);
      assert.equal(
        (await otherActorRes.json()).code,
        CameraStationErrorCode.REPLAY_GRANT_MISMATCH,
      );
    },
  );

  await t.test(
    'R2-2: HTTP FACE_V2_DRAFT registration idempotency — atomic commit, identical retry, changed password rejection, changed fields/mode rejection, and preserved second draft',
    async () => {
      const draftMain = await createCapturedOnboardingDraft(
        'r2-face-reg-st1',
        staffDesk,
        staffPhone,
        62,
      );
      const draftOther = await createCapturedOnboardingDraft(
        'r2-face-reg-st2',
        staffDesk,
        staffPhone,
        63,
      );

      const idempotencyKey = 'mbr_r2_withface_0002';
      const facePassA = 'WithFaceAlphaSecret#2026';
      const facePassB = 'WithFaceBetaSecret#2026';
      const baseBody = {
        fullName: 'Trần Thị Có Khuôn Mặt',
        email: 'r2.withface.two@auragym.vn',
        phone: '0933444555',
        gender: Gender.FEMALE,
        dateOfBirth: '1998-09-21',
        password: facePassA,
        faceEnrollmentDraftRef: draftMain.draftReference,
        idempotencyKey,
      };

      const createRes = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: baseBody,
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      // Atomic verification: User + MemberProfile + ACTIVE FaceEnrollment rev 1 + CONSUMED draft
      const activeEnrollment = await db.client.faceEnrollment.findFirstOrThrow({
        where: { memberId: created.id, status: FaceEnrollmentStatus.ACTIVE },
      });
      assert.equal(activeEnrollment.revision, 1);

      // Identical retry succeeds with same account & does not fail on already-CONSUMED draft
      const retryRes = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: baseBody,
      });
      assert.ok(retryRes.status === 201 || retryRes.status === 200);
      assert.deepEqual(await retryRes.json(), created);

      // Changed password with same key -> rejected 409 REPLAY_PAYLOAD_MISMATCH
      const changedPassRes = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: { ...baseBody, password: facePassB },
      });
      assert.equal(changedPassRes.status, 409);
      assert.equal(
        (await changedPassRes.json()).code,
        CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
      );

      const storedUser = await db.client.user.findUniqueOrThrow({
        where: { id: created.userId },
      });
      assert.equal(
        await bcrypt.compare(facePassA, storedUser.passwordHash),
        true,
      );
      assert.equal(
        await bcrypt.compare(facePassB, storedUser.passwordHash),
        false,
      );

      // Changed other meaningful fields (including swapping to draftOther OR dropping faceEnrollmentDraftRef) -> 409 REPLAY_PAYLOAD_MISMATCH
      const withoutDraftBody = { ...baseBody };
      delete withoutDraftBody.faceEnrollmentDraftRef;

      for (const mutated of [
        { ...baseBody, email: 'other.face@auragym.vn' },
        { ...baseBody, fullName: 'Tên Khác Với Khuôn Mặt' },
        { ...baseBody, phone: '0977888999' },
        { ...baseBody, gender: Gender.OTHER },
        { ...baseBody, dateOfBirth: '1998-09-22' },
        { ...baseBody, faceEnrollmentDraftRef: draftOther.draftReference },
        withoutDraftBody,
      ]) {
        const mutRes = await apiJson('members', {
          method: 'POST',
          token: staffDesk.tokens.accessToken,
          body: mutated,
        });
        assert.equal(mutRes.status, 409);
        assert.equal(
          (await mutRes.json()).code,
          CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
        );
      }

      // draftOther must remain CAPTURED (not marked FAILED when another request's idempotencyKey mismatched!)
      const otherDraftRow =
        await db.client.faceEnrollmentDraft.findUniqueOrThrow({
          where: { draftReference: draftOther.draftReference },
        });
      assert.equal(otherDraftRow.status, 'CAPTURED');

      // Actor isolation on WITH_FACE
      const wrongActorRes = await apiJson('members', {
        method: 'POST',
        token: adminDesk.tokens.accessToken,
        body: baseBody,
      });
      assert.equal(wrongActorRes.status, 409);
      assert.equal(
        (await wrongActorRes.json()).code,
        CameraStationErrorCode.REPLAY_GRANT_MISMATCH,
      );
    },
  );

  await t.test(
    'R2-3: Omitted vs explicit default password, whitespace/case/date normalization, unlinkable per-key digests, and zero plaintext in DB/logs',
    async () => {
      // 1. Omitted password defaults to 'Member@123456' -> retrying with explicit 'Member@123456' matches,
      //    while retrying with a non-default password fails 409 REPLAY_PAYLOAD_MISMATCH!
      const keyDefault1 = 'mbr_r2_default_omitted_01';
      const omittedCreate = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: {
          fullName: '  Lê Văn Mặc Định  ',
          email: 'DEFAULT.OMITTED@AuraGym.VN',
          phone: '  0905111222  ',
          dateOfBirth: '1995-05-20',
          idempotencyKey: keyDefault1,
        },
      });
      assert.equal(omittedCreate.status, 201);
      const omittedMember = await omittedCreate.json();
      const omittedUser = await db.client.user.findUniqueOrThrow({
        where: { id: omittedMember.userId },
      });
      assert.equal(
        await bcrypt.compare('Member@123456', omittedUser.passwordHash),
        true,
      );

      // Explicit default + normalized equivalents succeed as exact effective-input retry
      const explicitDefaultRetry = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: {
          fullName: 'Lê Văn Mặc Định',
          email: 'default.omitted@auragym.vn',
          phone: '0905111222',
          dateOfBirth: '1995-05-20T00:00:00.000Z',
          password: '  Member@123456  ',
          idempotencyKey: keyDefault1,
        },
      });
      assert.ok(
        explicitDefaultRetry.status === 201 ||
          explicitDefaultRetry.status === 200,
      );
      assert.equal((await explicitDefaultRetry.json()).id, omittedMember.id);

      // Non-default password on same key rejected
      const nonDefaultRetry = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: {
          fullName: 'Lê Văn Mặc Định',
          email: 'default.omitted@auragym.vn',
          phone: '0905111222',
          dateOfBirth: '1995-05-20',
          password: 'OverrideAttemptPassword#1',
          idempotencyKey: keyDefault1,
        },
      });
      assert.equal(nonDefaultRetry.status, 409);
      assert.equal(
        (await nonDefaultRetry.json()).code,
        CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
      );

      // 2. Second member ALSO using default password under a different idempotencyKey:
      //    verify trimmed custom password normalization AND unlinkable payload_digest values
      const keyDefault2 = 'mbr_r2_default_omitted_02';
      const secondDefaultRes = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: {
          fullName: 'Lê Văn Mặc Định',
          email: 'default.second@auragym.vn',
          idempotencyKey: keyDefault2,
        },
      });
      assert.equal(secondDefaultRes.status, 201);

      const keyCustomTrim = 'mbr_r2_custom_trim_03';
      const customSecret = 'CustomTrimmedSecret!987';
      const customRes = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: {
          fullName: 'Phạm Thị Tùy Chỉnh',
          email: 'custom.trim@auragym.vn',
          password: customSecret,
          idempotencyKey: keyCustomTrim,
        },
      });
      assert.equal(customRes.status, 201);
      const customMember = await customRes.json();

      // Trimmed identical custom password succeeds; omitted password (default != custom) fails 409!
      const customTrimRetry = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: {
          fullName: 'Phạm Thị Tùy Chỉnh',
          email: 'custom.trim@auragym.vn',
          password: `  ${customSecret}  `,
          idempotencyKey: keyCustomTrim,
        },
      });
      assert.equal((await customTrimRetry.json()).id, customMember.id);

      const omitAgainstCustom = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: {
          fullName: 'Phạm Thị Tùy Chỉnh',
          email: 'custom.trim@auragym.vn',
          idempotencyKey: keyCustomTrim,
        },
      });
      assert.equal(omitAgainstCustom.status, 409);
      assert.equal(
        (await omitAgainstCustom.json()).code,
        CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
      );

      // Inspect durable DB records & logs to prove zero plaintext / zero unkeyed hash leaks!
      const opRecords =
        await db.client.faceEnrollmentOperationRecord.findMany();
      assert.ok(opRecords.length >= 4);

      const sensitiveCanaries = [
        'NoPhotoAlphaSecret#2026',
        'NoPhotoBetaSecret#2026',
        'WithFaceAlphaSecret#2026',
        'WithFaceBetaSecret#2026',
        'OverrideAttemptPassword#1',
        customSecret,
        'Member@123456',
      ];
      const unkeyedSha256Canaries = sensitiveCanaries.map((pw) =>
        createHash('sha256').update(pw, 'utf8').digest('hex'),
      );

      const serializedRecords = JSON.stringify(opRecords);
      const logDump = capturedLogger.dumpText();
      const auditRows = JSON.stringify(await db.client.auditLog.findMany());

      for (const canary of [...sensitiveCanaries, ...unkeyedSha256Canaries]) {
        assert.equal(
          serializedRecords.includes(canary),
          false,
          'Durable operation records must never contain plaintext passwords or unkeyed SHA-256 verifiers',
        );
        assert.equal(
          logDump.includes(canary),
          false,
          'Application logs must never contain plaintext passwords',
        );
        assert.equal(
          auditRows.includes(canary),
          false,
          'Audit logs must never contain plaintext passwords',
        );
      }

      for (const rec of opRecords) {
        assert.match(rec.payloadDigest, /^[0-9a-f]{64}$/);
        assert.equal('password' in (rec.responseBody ?? {}), false);
        assert.equal('passwordHash' in (rec.responseBody ?? {}), false);
      }
    },
  );

  await t.test(
    'R2-4: Durable retries across real child-process restart, key-rotation/legacy-digest fail-closed safety, and NEXT_PUBLIC/weak secret rejection',
    async () => {
      // Replay BOTH the NO_PHOTO ('mbr_r2_nophoto_0001') and WITH_FACE ('mbr_r2_withface_0002')
      // registrations from a brand-new OS child process connected to the same 127.0.0.1 PostgreSQL!
      const staffSession = await db.client.authSession.findFirstOrThrow({
        where: { userId: staffDesk.user.id, expiresAt: { gt: new Date() } },
      });

      const childScript = `
        'use strict';
        require('reflect-metadata');
        const assert = require('node:assert/strict');
        const { ConfigService } = require('@nestjs/config');
        const { createPrismaClient } = require('@gym/database');
        const { CameraStationErrorCode, Gender } = require('@gym/contracts');
        const { FaceIdentityIndexService } = require('./dist/modules/face-recognition/v2/face-identity-index.service');
        const { FaceEnrollmentV2Service } = require('./dist/modules/face-recognition/v2/face-enrollment-v2.service');
        const { MembersService } = require('./dist/modules/members/members.service');

        (async () => {
          const prisma = createPrismaClient(process.env.DATABASE_URL);
          try {
            const appDb = { client: prisma };
            const config = new ConfigService({
              NODE_ENV: 'test',
              JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
            });
            const faceV2 = new FaceEnrollmentV2Service(
              appDb,
              {},
              {},
              {},
              new FaceIdentityIndexService(appDb),
              config,
            );
            const members = new MembersService(appDb, {}, {}, faceV2);
            const caller = {
              id: process.env.TEST_STAFF_ID,
              sessionId: process.env.TEST_STAFF_SID,
              roles: ['STAFF'],
            };

            // 1. Exact NO_PHOTO retry in restarted process -> returns committed member!
            const replayedNoPhoto = await members.create(
              {
                fullName: 'Nguyễn Văn Không Ảnh',
                email: 'r2.nophoto.one@auragym.vn',
                phone: '0911222333',
                gender: Gender.MALE,
                dateOfBirth: '1996-04-15',
                password: 'NoPhotoAlphaSecret#2026',
                idempotencyKey: 'mbr_r2_nophoto_0001',
              },
              caller.id,
              caller,
            );
            assert.equal(replayedNoPhoto.email, 'r2.nophoto.one@auragym.vn');

            // 2. Changed-password NO_PHOTO retry in restarted process -> 409 REPLAY_PAYLOAD_MISMATCH!
            await assert.rejects(
              () =>
                members.create(
                  {
                    fullName: 'Nguyễn Văn Không Ảnh',
                    email: 'r2.nophoto.one@auragym.vn',
                    phone: '0911222333',
                    gender: Gender.MALE,
                    dateOfBirth: '1996-04-15',
                    password: 'RestartWrongPassword#2026',
                    idempotencyKey: 'mbr_r2_nophoto_0001',
                  },
                  caller.id,
                  caller,
                ),
              (err) => err.getResponse?.().code === CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
            );

            // 3. Exact WITH_FACE retry in restarted process -> returns committed member!
            const replayedWithFace = await members.create(
              {
                fullName: 'Trần Thị Có Khuôn Mặt',
                email: 'r2.withface.two@auragym.vn',
                phone: '0933444555',
                gender: Gender.FEMALE,
                dateOfBirth: '1998-09-21',
                password: 'WithFaceAlphaSecret#2026',
                faceEnrollmentDraftRef: process.env.TEST_WITH_FACE_DRAFT_REF,
                idempotencyKey: 'mbr_r2_withface_0002',
              },
              caller.id,
              caller,
            );
            assert.equal(replayedWithFace.email, 'r2.withface.two@auragym.vn');

            // 4. Key rotation behavior: a new service instance with rotated IDEMPOTENCY_HMAC_SECRET
            //    fails closed with REPLAY_PAYLOAD_MISMATCH and NEVER creates a second member!
            const rotatedConfig = new ConfigService({
              NODE_ENV: 'test',
              IDEMPOTENCY_HMAC_SECRET: 'rotated-server-only-hmac-secret-at-least-32-bytes-long-999',
              IDEMPOTENCY_HMAC_KEY_ID: 'idemp-rot-20261128',
            });
            const rotatedFaceV2 = new FaceEnrollmentV2Service(
              appDb,
              {},
              {},
              {},
              new FaceIdentityIndexService(appDb),
              rotatedConfig,
            );
            const rotatedMembers = new MembersService(appDb, {}, {}, rotatedFaceV2);
            const userCountBeforeRot = await prisma.user.count();
            await assert.rejects(
              () =>
                rotatedMembers.create(
                  {
                    fullName: 'Nguyễn Văn Không Ảnh',
                    email: 'new.email.after.rotation@auragym.vn',
                    phone: '0911222333',
                    gender: Gender.MALE,
                    dateOfBirth: '1996-04-15',
                    password: 'NoPhotoAlphaSecret#2026',
                    idempotencyKey: 'mbr_r2_nophoto_0001',
                  },
                  caller.id,
                  caller,
                ),
              (err) => err.getResponse?.().code === CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
            );
            assert.equal(await prisma.user.count(), userCountBeforeRot);

            console.log(JSON.stringify({ ok: true }));
          } finally {
            await prisma.$disconnect();
          }
        })().catch((e) => {
          console.error(e);
          process.exit(1);
        });
      `;

      const withFaceConsumedDraft =
        await db.client.faceEnrollmentDraft.findFirstOrThrow({
          where: { status: 'CONSUMED' },
          orderBy: { createdAt: 'desc' },
        });

      const subRes = await runSubprocessNodeEval(childScript, {
        DATABASE_URL: cluster.url,
        JWT_ACCESS_SECRET: sharedAccessSecret,
        TEST_STAFF_ID: staffDesk.user.id,
        TEST_STAFF_SID: staffSession.id,
        TEST_WITH_FACE_DRAFT_REF: withFaceConsumedDraft.draftReference,
      });
      assert.deepEqual(JSON.parse(subRes.stdout), { ok: true });

      // Legacy pre-R1 operation row ('DESK_CREATE_MEMBER_NO_FACE' with unkeyed 64-hex digest)
      // must also fail closed with 409 REPLAY_PAYLOAD_MISMATCH and never create a second member!
      const legacyKey = 'mbr_pre_r1_legacy_fmt_01';
      await db.client.faceEnrollmentOperationRecord.create({
        data: {
          operation: 'DESK_CREATE_MEMBER_NO_FACE',
          requestId: legacyKey,
          actorId: staffDesk.user.id,
          payloadDigest: 'a'.repeat(64),
          responseStatus: 201,
          responseBody: { id: randomUUID(), legacy: true },
          expiresAt: new Date(Date.now() + 3600_000),
        },
      });

      const usersBeforeLegacyRetry = await db.client.user.count();
      const legacyRetryHttp = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: {
          fullName: 'Thử Khóa Cũ Trước R1',
          email: 'legacy.digest.collision@auragym.vn',
          idempotencyKey: legacyKey,
        },
      });
      assert.equal(legacyRetryHttp.status, 409);
      assert.equal(
        (await legacyRetryHttp.json()).code,
        CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
      );
      assert.equal(await db.client.user.count(), usersBeforeLegacyRetry);

      // Secret guardrail checks: NEXT_PUBLIC exposure, placeholder/short secret, and missing secret with ConfigService fail closed!
      for (const badCfg of [
        {
          NEXT_PUBLIC_IDEMPOTENCY_HMAC_SECRET:
            'leaked-public-secret-at-least-32-characters-long',
          JWT_ACCESS_SECRET: sharedAccessSecret,
        },
        {
          IDEMPOTENCY_HMAC_SECRET: 'short-secret',
        },
        {
          IDEMPOTENCY_HMAC_SECRET:
            'replace-with-at-least-32-random-characters-placeholder',
        },
        {
          NODE_ENV: 'production',
          JWT_ACCESS_SECRET: '',
        },
      ]) {
        const svcWithBadCfg = new FaceEnrollmentV2Service(
          db,
          {},
          {},
          {},
          identityIndex,
          new ConfigService(badCfg),
        );
        assert.throws(() =>
          svcWithBadCfg.computeMemberRegistrationDigest({
            operation: 'DESK_CREATE_MEMBER',
            actorId: staffDesk.user.id,
            requestId: 'mbr_bad_cfg_check_01',
            email: 'check@auragym.vn',
            fullName: 'Check',
            phone: null,
            gender: null,
            dateOfBirth: null,
            registrationMode: 'NO_PHOTO',
            faceEnrollmentDraftRef: null,
            legacyPhotoVersion: null,
            effectivePassword: 'ValidPassword@123',
          }),
        );
      }
    },
  );
});
