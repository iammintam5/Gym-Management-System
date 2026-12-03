'use strict';
require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const vm = require('node:vm');
const { Blob } = require('node:buffer');
const { Readable } = require('node:stream');
const { spawn } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const {
  AbortController,
  AbortSignal,
  FormData,
  Headers,
  Response,
  clearTimeout,
  setTimeout,
} = globalThis;
const sharp = require('sharp');
const { NestFactory } = require('@nestjs/core');
const { ConfigService } = require('@nestjs/config');
const {
  CAMERA_GRANT_HEADER,
  CAMERA_MEASURE_HEADER,
  CameraGrantPurpose,
  CameraStationErrorCode,
  CheckinStatus,
  CheckinVerificationSource,
  EnrollmentCapturePose,
  FACE_ENROLLMENT_MODEL_SPEC,
  FACE_PHONE_SCAN_SPEC,
  FACE_SCAN_PROVISIONAL_THRESHOLDS,
  FaceEnrollmentErrorCode,
  FaceRecognitionOutcomeCode,
  FaceScanErrorCode,
} = require('@gym/contracts');
const { setupApp } = require('../dist/config/setup-app');
const { DatabaseService } = require('../dist/modules/database/database.module');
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
  PythonBuffaloMEmbeddingProvider,
} = require('../dist/modules/face-recognition/v2/python-buffalo-m-embedding.provider');
const {
  throwFaceEnrollmentError,
} = require('../dist/modules/face-recognition/v2/face-v2-embedding-provider.interface');
const {
  CameraStationSecurityService,
} = require('../dist/modules/checkins/camera-station-security.service');
const {
  CheckinsService,
} = require('../dist/modules/checkins/checkins.service');
const {
  FaceScanV2Service,
} = require('../dist/modules/checkins/face-scan-v2.service');
const {
  readBoundedMultipartScanRequest,
} = require('../dist/modules/checkins/multipart-enrollment-parser');
const {
  computeUnitCentroidEmbedding512,
  normalizeFaceEmbedding512,
} = require('../dist/modules/face-recognition/v2/face-v2-domain.helpers');
const { localPostgres } = require('./local-postgres.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const WEB_ROOT = path.join(REPO_ROOT, 'apps/web');
const LOCAL_POC_PYTHON = path.join(
  REPO_ROOT,
  'docs/face-mobile-implementation-2026-11-27/poc/.venv/Scripts/python.exe',
);
const LOCAL_POC_MODEL_DIR = path.join(
  REPO_ROOT,
  'docs/face-mobile-implementation-2026-11-27/poc/.models/buffalo_m_minimal',
);
const DEMO_SAMPLE_IMAGE = path.join(
  WEB_ROOT,
  'node_modules/@vladmandic/face-api/demo/sample1.jpg',
);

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
    makeBasisVector512(axisIndex, (axisIndex + 1) % 512, 0.06),
    makeBasisVector512(axisIndex, (axisIndex + 2) % 512, 0.06),
    makeBasisVector512(axisIndex, (axisIndex + 3) % 512, 0.06),
  ];
}

function makeTwoAxisCorrelatedVector(axisA, weightA, axisB, weightB, orthAxis) {
  const remSq = Math.max(0, 1 - weightA * weightA - weightB * weightB);
  const raw = new Array(512).fill(0);
  raw[axisA % 512] = weightA;
  raw[axisB % 512] = weightB;
  raw[orthAxis % 512] = Math.sqrt(remSq);
  return normalizeFaceEmbedding512(raw);
}

async function makeScanJpeg(bgHex, width = 720, height = 960, quality = 85) {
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

class ControllableScanEmbeddingProvider {
  constructor() {
    this.queue = [];
    this.defaultEmbedding = makeBasisVector512(10);
    this.callCounter = 0;
  }

  enqueue(items) {
    for (const item of items) {
      this.queue.push(item);
    }
  }

  isAvailable() {
    return true;
  }

  async warmup() {}

  async analyzeSampleJpeg(jpegBytes) {
    const meta = await sharp(jpegBytes).metadata();
    const idx = this.callCounter++;
    const nextItem =
      this.queue.length > 0
        ? this.queue.shift()
        : { status: 'OK', embedding: this.defaultEmbedding };

    if (typeof nextItem === 'function') {
      return nextItem(meta, idx, jpegBytes);
    }
    if (nextItem.throwError) {
      throw nextItem.throwError;
    }

    const status = nextItem.status ?? 'OK';
    const faceCount =
      nextItem.faceCount ??
      (status === 'NO_FACE' ? 0 : status === 'MULTI_FACE' ? 2 : 1);

    return {
      status,
      faceCount,
      modelPackName:
        nextItem.modelPackName ?? FACE_ENROLLMENT_MODEL_SPEC.modelPackName,
      modelVersion:
        nextItem.modelVersion ?? FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
      detectorModelVersion:
        nextItem.detectorModelVersion ??
        FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion,
      preprocessVersion:
        nextItem.preprocessVersion ??
        FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
      imageMeta: {
        format: 'jpeg',
        byteLength: jpegBytes.byteLength,
        width: meta.width ?? 720,
        height: meta.height ?? 960,
        decodedPixels: (meta.width ?? 720) * (meta.height ?? 960),
      },
      quality:
        nextItem.quality !== undefined
          ? nextItem.quality
          : status === 'OK'
            ? {
                detScore: nextItem.detScore ?? 0.94,
                bboxWidthPx: nextItem.bboxWidthPx ?? 240,
                bboxHeightPx: nextItem.bboxHeightPx ?? 310,
                faceAreaRatio: 0.11,
                alignedLaplacianVar: nextItem.alignedLaplacianVar ?? 140,
                headRollDeg: nextItem.headRollDeg ?? 2.5,
                yawEyeRatio: nextItem.yawEyeRatio ?? 0.48,
                estimatedPose:
                  nextItem.estimatedPose ?? EnrollmentCapturePose.FRONT,
              }
            : null,
      embedding: status === 'OK' ? nextItem.embedding : null,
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

test(
  'P5 Server Recognition & Transactional Check-in Suite: 1:N distinct-member matching, Next proxy multipart, async interleavings, quotas/refunds, durable TCP-loss/restart replay, and provenance',
  { timeout: 240000 },
  async (t) => {
    const cluster = await localPostgres();
    t.after(async () => {
      await cluster.stop();
    });

    assert.equal(new URL(cluster.url).hostname, '127.0.0.1');
    await runSeedOnCluster(cluster.url);

    // Override env BEFORE requiring AppModule / initializing Prisma
    const prevEnv = {
      DATABASE_URL: process.env.DATABASE_URL,
      JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
      JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET,
      FACE_STORAGE_PROVIDER: process.env.FACE_STORAGE_PROVIDER,
      FACE_STORAGE_BUCKET: process.env.FACE_STORAGE_BUCKET,
      FACE_V2_WARMUP_ON_BOOT: process.env.FACE_V2_WARMUP_ON_BOOT,
    };

    process.env.DATABASE_URL = cluster.url;
    process.env.JWT_ACCESS_SECRET = randomBytes(48).toString('hex');
    process.env.JWT_REFRESH_SECRET = randomBytes(48).toString('hex');
    process.env.FACE_STORAGE_PROVIDER = 'local-fake';
    process.env.FACE_STORAGE_BUCKET = 'face-enrollments-private';
    process.env.FACE_V2_WARMUP_ON_BOOT = 'false';

    delete require.cache[require.resolve('../dist/app.module')];
    const { AppModule } = require('../dist/app.module');

    const capturedLogger = new CapturingNestLogger();
    const fakeAi = new ControllableScanEmbeddingProvider();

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

    const stagingService = app.get(FaceStorageStagingService);
    const faceEnrollmentV2 = app.get(FaceEnrollmentV2Service);
    const faceScanV2 = app.get(FaceScanV2Service);
    const identityIndex = app.get(FaceIdentityIndexService);
    const securityService = app.get(CameraStationSecurityService);
    const checkinsService = app.get(CheckinsService);

    // Wire controllable AI provider on both enrollment & scan services
    faceEnrollmentV2.embeddingProvider = fakeAi;
    faceScanV2.embeddingProvider = fakeAi;

    // Clear seeded external legacy photos on disposable DB so v2 index starts clean
    await db.client.memberFaceDescriptor.deleteMany({});
    await db.client.memberProfile.updateMany({
      data: { idPhotoUrl: null, facePhotoVersion: null },
    });
    await identityIndex.rebuildFromDatabase();
    assert.equal(identityIndex.getDiagnostics().state, 'READY');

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
      { token, cameraGrant, measure = false } = {},
    ) {
      const serialized = new Response(formData);
      const contentType = serialized.headers.get('content-type');
      const rawBuffer = Buffer.from(await serialized.arrayBuffer());

      const req = new NextRequest(
        `https://192.168.1.11:3443/api/gym/${subPathSegments.join('/')}`,
        {
          method: 'POST',
          headers: {
            'content-type': contentType,
            'content-length': String(rawBuffer.byteLength),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(cameraGrant ? { [CAMERA_GRANT_HEADER]: cameraGrant } : {}),
            ...(measure ? { [CAMERA_MEASURE_HEADER]: '1' } : {}),
          },
          body: rawBuffer,
        },
      );

      const res = await proxyRoute.POST(req, {
        params: Promise.resolve({ path: subPathSegments }),
      });
      const json = await res.json().catch(() => null);
      return { status: res.status, body: json, headers: res.headers };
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
    const staffDesk2 = await login('staff@gym.com', 'Staff@123456');
    const staffPhone2 = await login('staff@gym.com', 'Staff@123456');
    const adminDesk = await login('admin@gym.com', 'Admin@123456');
    const adminPhone = await login('admin@gym.com', 'Admin@123456');
    const memberAuth = await login('member@gym.com', 'Member@123456');
    const trainerAuth = await login('pt@gym.com', 'Pt@123456');

    const bcrypt = require('bcryptjs');
    const staffRoleRow = await db.client.role.findUniqueOrThrow({
      where: { code: 'STAFF' },
    });
    const staffPasswordHash = await bcrypt.hash('Staff@123456', 4);
    let dedicatedStaffSeq = 0;

    async function createDedicatedStaffPair(tag) {
      dedicatedStaffSeq += 1;
      const email = `p5.staff.${tag}.${dedicatedStaffSeq}.${randomUUID().slice(0, 6)}@auragym.test`;
      const createdUser = await db.client.user.create({
        data: {
          email,
          passwordHash: staffPasswordHash,
          isActive: true,
          roles: {
            create: { roleId: staffRoleRow.id },
          },
        },
      });
      assert.ok(createdUser.id);
      const desk = await login(email, 'Staff@123456');
      const phone = await login(email, 'Staff@123456');
      return { desk, phone };
    }

    async function pairStation(
      stationId,
      purpose,
      deskLogin,
      phoneLogin,
      deviceId,
    ) {
      const issueRes = await apiJson(
        `checkins/camera/v2/stations/${stationId}/pairings`,
        {
          method: 'POST',
          token: deskLogin.tokens.accessToken,
          body: { purpose, replaceExisting: true },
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

    async function issueScanChallenge(
      stationId,
      deviceId,
      phoneToken,
      grantToken,
    ) {
      const res = await apiJson('checkins/camera/v2/phone/challenges', {
        method: 'POST',
        token: phoneToken,
        cameraGrant: grantToken,
        body: {
          stationId,
          deviceId,
          purpose: CameraGrantPurpose.SCAN,
        },
      });
      assert.equal(res.status, 200);
      return res.json();
    }

    function buildScanFormData({
      stationId,
      deviceId,
      requestId,
      challengeToken,
      jpegBuffer,
      mimeType = 'image/jpeg',
      extraFields = {},
      frameFieldName = 'frame',
      extraFiles = [],
    }) {
      const fd = new FormData();
      if (stationId !== null) fd.append('stationId', stationId);
      if (deviceId !== null) fd.append('deviceId', deviceId);
      if (requestId !== null) fd.append('requestId', requestId);
      if (challengeToken !== null) fd.append('challengeToken', challengeToken);
      for (const [k, v] of Object.entries(extraFields)) {
        fd.append(k, String(v));
      }
      if (jpegBuffer !== null) {
        fd.append(
          frameFieldName,
          new Blob([jpegBuffer], { type: mimeType }),
          'scan.jpg',
        );
      }
      for (const ef of extraFiles) {
        fd.append(
          ef.fieldName,
          new Blob([ef.bytes], { type: ef.mimeType ?? 'image/jpeg' }),
          ef.filename ?? 'extra.jpg',
        );
      }
      return fd;
    }

    let phoneSeq = 1000;
    async function createTestMember(fullName) {
      phoneSeq += 1;
      const res = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: {
          email: `p5.member.${phoneSeq}.${randomUUID().slice(0, 6)}@auragym.test`,
          fullName,
          phone: `098765${String(phoneSeq).slice(-4)}`,
        },
      });
      assert.equal(res.status, 201);
      return res.json();
    }

    async function enrollMemberThreeSamples(memberId, sampleVectors) {
      const now = new Date();
      const attemptId = randomUUID();
      const jpegBytes = await makeScanJpeg('#334455');
      const handles = await stagingService.stageSampleBatch({
        memberId,
        enrollmentAttemptId: attemptId,
        actorId: staffDesk.user.id,
        now,
        samples: sampleVectors.map((_, idx) => ({
          ordinal: idx + 1,
          jpegBytes,
        })),
      });
      const centroid = computeUnitCentroidEmbedding512(sampleVectors);
      const poses = [
        EnrollmentCapturePose.FRONT,
        EnrollmentCapturePose.LEFT_SLIGHT,
        EnrollmentCapturePose.RIGHT_SLIGHT,
      ];
      const committed = await db.client.$transaction((tx) =>
        stagingService.activateStagedEnrollmentInTransaction(tx, {
          memberId,
          modelPackName: FACE_ENROLLMENT_MODEL_SPEC.modelPackName,
          modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
          detectorModelVersion: FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion,
          preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
          identityEmbedding: centroid,
          consentAcceptedAt: now,
          consentVersion: 'biometric-face-checkin-v1',
          consentActorId: staffDesk.user.id,
          enrolledById: staffDesk.user.id,
          samples: sampleVectors.map((vec, idx) => ({
            stagedObjectId: handles[idx].stagedObjectId,
            ordinal: idx + 1,
            pose: poses[idx] ?? EnrollmentCapturePose.FRONT,
            imageWidth: 720,
            imageHeight: 960,
            detectionScore: 0.95,
            embedding: vec,
          })),
          now,
        }),
      );
      identityIndex.publishActivatedEnrollmentAfterCommit({
        memberId,
        enrollmentId: committed.enrollment.id,
        revision: committed.enrollment.revision,
        modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
        preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
        identityEmbedding: centroid,
        sampleEmbeddings: sampleVectors,
        activatedAt: now.toISOString(),
      });
      return committed.enrollment;
    }

    // Create shared membership plans (Unlimited, Finite 2-count, Class-only)
    const unlimitedPlan = await (
      await apiJson('membership-plans', {
        method: 'POST',
        token: adminDesk.tokens.accessToken,
        body: {
          name: `P5 Unlimited Plan ${Date.now()}`,
          durationDays: 30,
          price: 600000,
          isActive: true,
          entitlements: [{ service: 'GYM_ACCESS', limitType: 'UNLIMITED' }],
        },
      })
    ).json();

    const finitePlan = await (
      await apiJson('membership-plans', {
        method: 'POST',
        token: adminDesk.tokens.accessToken,
        body: {
          name: `P5 Two-Session Plan ${Date.now()}`,
          durationDays: 30,
          price: 250000,
          isActive: true,
          entitlements: [
            { service: 'GYM_ACCESS', limitType: 'COUNT', limitValue: 2 },
          ],
        },
      })
    ).json();

    const classOnlyPlan = await (
      await apiJson('membership-plans', {
        method: 'POST',
        token: adminDesk.tokens.accessToken,
        body: {
          name: `P5 Class-Only Plan ${Date.now()}`,
          durationDays: 30,
          price: 300000,
          isActive: true,
          entitlements: [
            { service: 'CLASS', limitType: 'COUNT', limitValue: 8 },
          ],
        },
      })
    ).json();

    await t.test(
      'Desktop webcam: same desk session connects, scans through Next proxy, commits/replays, and invalidates on logout while phone pairing stays distinct',
      async () => {
        const { desk, phone } = await createDedicatedStaffPair('desktop');
        const stationId = 'desktop-webcam',
          deviceId = 'desktop-webcam-001';
        const route = 'checkins/camera/v2/stations/' + stationId + '/desktop';
        for (const token of [
          undefined,
          memberAuth.tokens.accessToken,
          trainerAuth.tokens.accessToken,
        ]) {
          const res = await apiJson(route, {
            method: 'POST',
            token,
            body: { deviceId },
          });
          assert.equal(res.status, token ? 403 : 401);
        }
        const spoof = await apiJson(route, {
          method: 'POST',
          token: desk.tokens.accessToken,
          body: { deviceId, replaceExisting: true, purpose: 'STATION' },
        });
        assert.equal(spoof.status, 400);
        const connect = await apiJson(route, {
          method: 'POST',
          token: desk.tokens.accessToken,
          body: { deviceId },
        });
        assert.equal(connect.status, 200, await connect.clone().text());
        assert.equal(connect.headers.get('cache-control'), 'no-store');
        const granted = await connect.json();
        assert.equal(granted.grant.purpose, CameraGrantPurpose.SCAN);
        assert.equal(
          (
            await apiJson(route, {
              method: 'POST',
              token: desk.tokens.accessToken,
              body: { deviceId: 'other-webcam-001' },
            })
          ).status,
          409,
        );
        assert.equal(
          (
            await apiJson('checkins/camera/v2/phone/challenges', {
              method: 'POST',
              token: phone.tokens.accessToken,
              cameraGrant: granted.grantToken,
              body: { stationId, deviceId, purpose: CameraGrantPurpose.SCAN },
            })
          ).status,
          403,
        );

        const member = await createTestMember('Desktop Webcam QA');
        await enrollMemberThreeSamples(member.id, makePersonSampleTriplet(450));
        const sale = await apiJson('subscriptions', {
          method: 'POST',
          token: desk.tokens.accessToken,
          body: {
            memberId: member.id,
            planId: unlimitedPlan.id,
            paymentMethod: 'CASH',
            paymentStatus: 'PAID',
          },
        });
        assert.equal(sale.status, 201);
        const jpeg = await makeScanJpeg('#879abc');
        const challenge = await issueScanChallenge(
          stationId,
          deviceId,
          desk.tokens.accessToken,
          granted.grantToken,
        );
        const requestId = randomUUID();
        const form = () =>
          buildScanFormData({
            stationId,
            deviceId,
            requestId,
            challengeToken: challenge.challengeToken,
            jpegBuffer: jpeg,
          });
        fakeAi.enqueue([{ status: 'OK', embedding: makeBasisVector512(450) }]);
        const response = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          form(),
          { token: desk.tokens.accessToken, cameraGrant: granted.grantToken },
        );
        assert.equal(response.status, 200, JSON.stringify(response.body));
        assert.equal(response.body.memberCode, member.memberCode);
        assert.equal(response.body.checkinStatus, CheckinStatus.ACCEPTED);
        const replay = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          form(),
          { token: desk.tokens.accessToken, cameraGrant: granted.grantToken },
        );
        assert.equal(replay.status, 200, JSON.stringify(replay.body));
        assert.equal(
          await db.client.checkin.count({ where: { memberId: member.id } }),
          1,
        );

        const phoneStation = 'desktop-phone-isolation';
        const issue = await apiJson(
          'checkins/camera/v2/stations/' + phoneStation + '/pairings',
          {
            method: 'POST',
            token: desk.tokens.accessToken,
            body: { purpose: CameraGrantPurpose.SCAN },
          },
        );
        assert.equal(issue.status, 201);
        const pairing = await issue.json();
        const ordinary = await apiJson('checkins/camera/v2/pairings/redeem', {
          method: 'POST',
          token: desk.tokens.accessToken,
          body: {
            stationId: phoneStation,
            deviceId,
            pairingCode: pairing.pairingCode,
            desktopConnection: true,
          },
        });
        assert.equal(ordinary.status, 400);
        const same = await apiJson('checkins/camera/v2/pairings/redeem', {
          method: 'POST',
          token: desk.tokens.accessToken,
          body: {
            stationId: phoneStation,
            deviceId,
            pairingCode: pairing.pairingCode,
          },
        });
        assert.equal(same.status, 409);
        const logout = await apiJson('auth/logout', {
          method: 'POST',
          token: desk.tokens.accessToken,
          body: { refreshToken: desk.tokens.refreshToken },
        });
        assert.equal(logout.status, 200);
        const expired = await apiJson('checkins/camera/v2/phone/heartbeat', {
          method: 'POST',
          token: desk.tokens.accessToken,
          cameraGrant: granted.grantToken,
          body: { stationId, deviceId },
        });
        assert.equal(expired.status, 401);
      },
    );

    await t.test(
      '1. Deterministic 1:N recognition: A vs B separation, 3-sample distinct-member top-2 grouping, grey zone, unknown, quality rejections, and legacy/model index readiness',
      async () => {
        // Verify provisional scan thresholds are separated from enrollment duplicate thresholds
        assert.equal(
          FACE_SCAN_PROVISIONAL_THRESHOLDS.calibrationStatus,
          'PROVISIONAL_PRE_P7_CALIBRATION',
        );
        assert.equal(
          FACE_SCAN_PROVISIONAL_THRESHOLDS.scanMatchCosineThreshold,
          0.5,
        );
        assert.equal(FACE_SCAN_PROVISIONAL_THRESHOLDS.scanTop2MarginMin, 0.08);

        const memberA = await createTestMember('Nguyễn Văn A');
        const memberB = await createTestMember('Trần Thị B');

        // Purchase active paid unlimited subscriptions for both A and B
        for (const m of [memberA, memberB]) {
          const subRes = await apiJson('subscriptions', {
            method: 'POST',
            token: staffDesk.tokens.accessToken,
            body: {
              memberId: m.id,
              planId: unlimitedPlan.id,
              paymentStatus: 'PAID',
            },
          });
          assert.equal(subRes.status, 201);
        }

        // Enroll both Member A (axis 20, 3 samples) and Member B (axis 30, 3 samples)
        const tripletA = makePersonSampleTriplet(20);
        const tripletB = makePersonSampleTriplet(30);
        const enrollA = await enrollMemberThreeSamples(memberA.id, tripletA);
        const enrollB = await enrollMemberThreeSamples(memberB.id, tripletB);

        const stationId = 'p5-recog-desk';
        const deviceId = 'dev_scan_recog_01';
        const grant = await pairStation(
          stationId,
          CameraGrantPurpose.SCAN,
          staffDesk,
          staffPhone,
          deviceId,
        );
        const validJpeg = await makeScanJpeg('#2a3b4c');

        const runScan = async (embeddingItem, reqSuffix, measure = false) => {
          fakeAi.enqueue([embeddingItem]);
          const ch = await issueScanChallenge(
            stationId,
            deviceId,
            staffPhone.tokens.accessToken,
            grant.grantToken,
          );
          const fd = buildScanFormData({
            stationId,
            deviceId,
            requestId: `pscn_g1_${reqSuffix}_${randomUUID().slice(0, 6)}`,
            challengeToken: ch.challengeToken,
            jpegBuffer: validJpeg,
          });
          return postMultipartViaNextProxy(
            ['checkins', 'camera', 'v2', 'scan'],
            fd,
            {
              token: staffPhone.tokens.accessToken,
              cameraGrant: grant.grantToken,
              measure,
            },
          );
        };

        // 1a. Query matching A (even though A has 3 nearly-identical samples!) matches A, never B
        const scanA = await runScan(
          {
            status: 'OK',
            embedding: makeBasisVector512(20, 21, 0.05),
          },
          'match_a',
          true,
        );
        assert.equal(scanA.status, 200);
        assert.equal(
          scanA.body.outcome,
          FaceRecognitionOutcomeCode.MATCHED_MEMBER,
        );
        assert.equal(scanA.body.checkinStatus, CheckinStatus.ACCEPTED);
        assert.equal(scanA.body.memberCode, memberA.memberCode);
        assert.equal(scanA.body.memberFullName, memberA.fullName);
        assert.equal(
          scanA.body.serverTiming.scope,
          'CONTROLLER_BODY_EXCLUDES_AUTH_GUARDS',
        );
        assert.equal(scanA.body.serverTiming.stagesInclusive, true);
        assert.ok(scanA.body.serverTiming.totalMs >= 0);
        assert.ok(scanA.body.serverTiming.stages.AUTH_READ.count >= 1);
        assert.ok(scanA.body.serverTiming.stages.AUTH_LOCKS.count >= 2);
        assert.equal(scanA.body.serverTiming.stages.AI.count, 1);
        assert.ok(scanA.body.serverTiming.stages.TRANSACTION.count >= 1);
        assert.equal(
          JSON.stringify(
            securityService.replayEntries.get(scanA.body.requestId),
          ).includes('serverTiming'),
          false,
        );
        const diagnosticDurable =
          await db.client.faceEnrollmentOperationRecord.findFirstOrThrow({
            where: { requestId: scanA.body.requestId },
          });
        assert.equal(
          JSON.stringify(diagnosticDurable.responseBody).includes(
            'serverTiming',
          ),
          false,
        );

        assert.equal('memberId' in scanA.body, false);
        assert.equal('memberIdPhotoUrl' in scanA.body, false);

        // P7-R1: Simulate an optimistic miss while a durable result already exists.
        // The commit-side locked replay must still win, preserving the original visit.
        const originalClient = db.client;
        let forcedMisses = 0;
        db.client = new Proxy(originalClient, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            if (prop !== 'faceEnrollmentOperationRecord')
              return typeof value === 'function' ? value.bind(target) : value;
            return new Proxy(value, {
              get(delegate, key) {
                const fn = delegate[key];
                if (key !== 'findUnique')
                  return typeof fn === 'function' ? fn.bind(delegate) : fn;
                return async (args) => {
                  if (
                    args.select?.id &&
                    args.where.operation_requestId.requestId ===
                      scanA.body.requestId
                  ) {
                    forcedMisses++;
                    return null;
                  }
                  return fn.call(delegate, args);
                };
              },
            });
          },
        });
        const originalVisit = await originalClient.checkin.findFirstOrThrow({
          where: { memberId: memberA.id },
        });
        try {
          securityService.replayEntries.delete(scanA.body.requestId);
          fakeAi.enqueue([
            { status: 'OK', embedding: makeBasisVector512(20, 21, 0.05) },
          ]);
          const retryChallenge = await issueScanChallenge(
            stationId,
            deviceId,
            staffPhone.tokens.accessToken,
            grant.grantToken,
          );
          const retried = await postMultipartViaNextProxy(
            ['checkins', 'camera', 'v2', 'scan'],
            buildScanFormData({
              stationId,
              deviceId,
              requestId: scanA.body.requestId,
              challengeToken: retryChallenge.challengeToken,
              jpegBuffer: validJpeg,
            }),
            {
              token: staffPhone.tokens.accessToken,
              cameraGrant: grant.grantToken,
            },
          );
          assert.equal(retried.status, 200);
          assert.equal('serverTiming' in retried.body, false);
          assert.equal(retried.body.checkinStatus, CheckinStatus.ACCEPTED);
          assert.equal(forcedMisses, 1);
          assert.equal(
            await originalClient.checkin.count({
              where: { memberId: memberA.id },
            }),
            1,
          );
          assert.equal(
            (
              await originalClient.checkin.findFirstOrThrow({
                where: { memberId: memberA.id },
              })
            ).id,
            originalVisit.id,
          );
        } finally {
          db.client = originalClient;
        }

        // Verify desk outcome event + DB provenance for A
        const deskReadA = await (
          await apiJson(`checkins/camera/v2/stations/${stationId}`, {
            token: staffDesk.tokens.accessToken,
          })
        ).json();
        assert.equal(
          deskReadA.latestOutcome.result.outcome,
          FaceRecognitionOutcomeCode.MATCHED_MEMBER,
        );
        assert.equal(
          deskReadA.latestOutcome.result.checkin.memberId,
          memberA.id,
        );
        assert.equal(
          deskReadA.latestOutcome.result.checkin.verificationSource,
          CheckinVerificationSource.FACE_SERVER_VERIFIED,
        );
        assert.equal(
          deskReadA.latestOutcome.result.checkin.verifiedEnrollmentId,
          enrollA.id,
        );
        assert.equal(
          deskReadA.latestOutcome.result.checkin.verifiedEnrollmentRevision,
          1,
        );
        assert.equal(
          deskReadA.latestOutcome.result.checkin.verifiedModelVersion,
          FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
        );

        // P6: metadata polling never carries pixels; comparison is exact-owner-session only.
        assert.equal(deskReadA.comparisonPhotoAvailable, true);
        assert.equal(
          deskReadA.latestOutcome.result.checkin.memberIdPhotoUrl,
          null,
        );
        assert.equal(JSON.stringify(deskReadA).includes('data:image'), false);
        const comparisonPath =
          'checkins/camera/v2/stations/' +
          stationId +
          '/events/' +
          deskReadA.latestOutcome.eventId +
          '/comparison';
        for (const forbiddenToken of [
          staffPhone.tokens.accessToken,
          memberAuth.tokens.accessToken,
          trainerAuth.tokens.accessToken,
        ]) {
          const deniedPhoto = await apiJson(comparisonPath, {
            token: forbiddenToken,
          });
          assert.equal(deniedPhoto.status, 403);
        }
        const imageRes = await apiJson(comparisonPath, {
          token: staffDesk.tokens.accessToken,
        });
        assert.equal(imageRes.status, 200);
        assert.ok(imageRes.headers.get('cache-control').includes('no-store'));
        assert.equal(imageRes.headers.get('referrer-policy'), 'no-referrer');
        const imageBody = await imageRes.json();
        assert.equal(
          imageBody.capturedPhotoDataUrl,
          'data:image/jpeg;base64,' + validJpeg.toString('base64'),
        );
        assert.equal(typeof imageBody.referencePhotoUrl, 'string');
        assert.ok(
          Date.parse(imageBody.expiresAt) <=
            Date.parse(deskReadA.latestOutcome.receivedAt) + 60000,
        );
        const checkinsBeforeRead = await db.client.checkin.count({
          where: { memberId: memberA.id },
        });
        assert.equal(
          (
            await apiJson(comparisonPath, {
              token: staffDesk.tokens.accessToken,
            })
          ).status,
          200,
        );
        assert.equal(
          await db.client.checkin.count({ where: { memberId: memberA.id } }),
          checkinsBeforeRead,
        );

        // Polling with afterEventId returns latestOutcomeUnchanged: true
        const unchangedRead = await (
          await apiJson(
            `checkins/camera/v2/stations/${stationId}?afterEventId=${encodeURIComponent(deskReadA.latestOutcome.eventId)}`,
            { token: staffDesk.tokens.accessToken },
          )
        ).json();
        assert.equal(unchangedRead.latestOutcomeUnchanged, true);
        assert.equal(unchangedRead.latestOutcome, null);

        // 1b. Query matching B matches B, never A
        const scanB = await runScan(
          {
            status: 'OK',
            embedding: makeBasisVector512(30, 31, 0.05),
          },
          'match_b',
        );
        assert.equal(scanB.status, 200);
        assert.equal(
          scanB.body.outcome,
          FaceRecognitionOutcomeCode.MATCHED_MEMBER,
        );
        assert.equal(scanB.body.checkinStatus, CheckinStatus.ACCEPTED);
        assert.equal(scanB.body.memberCode, memberB.memberCode);

        const checkinRowsBeforeNonMatched = await db.client.checkin.count();
        const quotaTxBeforeNonMatched =
          await db.client.quotaTransaction.count();

        // 1c. Unknown person (< 0.43 cosine against all enrolled members) -> UNKNOWN_PERSON, 0 checkins
        const scanUnknown = await runScan(
          { status: 'OK', embedding: makeBasisVector512(150) },
          'unknown',
        );
        assert.equal(scanUnknown.status, 200);
        assert.equal(
          scanUnknown.body.outcome,
          FaceRecognitionOutcomeCode.UNKNOWN_PERSON,
        );
        assert.equal(scanUnknown.body.checkinStatus, null);
        assert.equal(scanUnknown.body.memberCode, null);

        // 1d. Grey-zone score ([0.43, 0.50), e.g. ~0.465 against A, ~0 against B) -> AMBIGUOUS_MATCH
        const greyZoneVec = makeTwoAxisCorrelatedVector(
          20,
          0.465,
          30,
          0.0,
          200,
        );
        const scanGrey = await runScan(
          { status: 'OK', embedding: greyZoneVec },
          'grey_zone',
        );
        assert.equal(scanGrey.status, 200);
        assert.equal(
          scanGrey.body.outcome,
          FaceRecognitionOutcomeCode.AMBIGUOUS_MATCH,
        );
        assert.equal(scanGrey.body.checkinStatus, null);

        // 1e. Insufficient top-2 margin between DISTINCT members A (~0.62) and B (~0.58 -> margin 0.04 < 0.08) -> AMBIGUOUS_MATCH
        const closeMarginVec = makeTwoAxisCorrelatedVector(
          20,
          0.62,
          30,
          0.58,
          210,
        );
        const scanCloseMargin = await runScan(
          { status: 'OK', embedding: closeMarginVec },
          'close_margin',
        );
        assert.equal(scanCloseMargin.status, 200);
        assert.equal(
          scanCloseMargin.body.outcome,
          FaceRecognitionOutcomeCode.AMBIGUOUS_MATCH,
        );
        assert.equal(scanCloseMargin.body.checkinStatus, null);

        // 1f. Quality & multi/no-face outcomes -> typed non-matched, ZERO checkin rows
        const nonMatchedCases = [
          [
            { status: 'NO_FACE' },
            FaceRecognitionOutcomeCode.NO_FACE,
            'no_face',
          ],
          [
            { status: 'MULTI_FACE', faceCount: 3 },
            FaceRecognitionOutcomeCode.MULTIPLE_FACES,
            'multi_face',
          ],
          [
            { status: 'FACE_TOO_SMALL' },
            FaceRecognitionOutcomeCode.LOW_QUALITY,
            'too_small',
          ],
          [
            { status: 'FACE_TOO_BLURRY' },
            FaceRecognitionOutcomeCode.LOW_QUALITY,
            'too_blurry',
          ],
          [
            {
              throwError: (() => {
                try {
                  throwFaceEnrollmentError(
                    400,
                    FaceEnrollmentErrorCode.FACE_POSE_INVALID,
                    'Alignment failed',
                  );
                } catch (e) {
                  return e;
                }
              })(),
            },
            FaceRecognitionOutcomeCode.LOW_QUALITY,
            'alignment_failed',
          ],
          [
            {
              status: 'OK',
              embedding: makeBasisVector512(20),
              alignedLaplacianVar: 5.0,
            },
            FaceRecognitionOutcomeCode.LOW_QUALITY,
            'low_laplacian',
          ],
          [
            {
              status: 'OK',
              embedding: makeBasisVector512(20),
              modelVersion: 'wrong-legacy-128d-model',
            },
            FaceRecognitionOutcomeCode.INDEX_NOT_READY,
            'wrong_worker_model',
          ],
        ];

        for (const [item, expectedOutcome, tag] of nonMatchedCases) {
          const res = await runScan(item, tag);
          assert.equal(res.status, 200);
          assert.equal(res.body.outcome, expectedOutcome);
          assert.equal(res.body.checkinStatus, null);
        }

        // Desk state for non-matched has checkin === null
        const deskAfterNonMatched = await (
          await apiJson(`checkins/camera/v2/stations/${stationId}`, {
            token: staffDesk.tokens.accessToken,
          })
        ).json();
        assert.equal(deskAfterNonMatched.latestOutcome.result.checkin, null);

        // 1g. Unindexed legacy member photo causes bounded readiness flip -> INDEX_NOT_READY, then auto-recovers once cleared
        const legacyMember = await createTestMember('Hội Viên Ảnh Cũ 128D');
        await db.client.memberProfile.update({
          where: { id: legacyMember.id },
          data: {
            idPhotoUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
            facePhotoVersion: 'f'.repeat(32),
          },
        });
        await db.client.memberFaceDescriptor.create({
          data: {
            memberId: legacyMember.id,
            modelVersion: 'face-api-128d',
            photoVersion: 'f'.repeat(32),
            descriptor: new Array(128).fill(0.1),
            mirroredDescriptor: new Array(128).fill(0.1),
          },
        });

        // Scan does not even invoke AI when index detects unmigrated legacy 128D member!
        const aiCallsBeforeUnready = fakeAi.callCounter;
        const chUnready = await issueScanChallenge(
          stationId,
          deviceId,
          staffPhone.tokens.accessToken,
          grant.grantToken,
        );
        const unreadyRes = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          buildScanFormData({
            stationId,
            deviceId,
            requestId: `pscn_g1_legacy_unready_${randomUUID().slice(0, 6)}`,
            challengeToken: chUnready.challengeToken,
            jpegBuffer: validJpeg,
          }),
          {
            token: staffPhone.tokens.accessToken,
            cameraGrant: grant.grantToken,
          },
        );
        assert.equal(unreadyRes.status, 200);
        assert.equal(
          unreadyRes.body.outcome,
          FaceRecognitionOutcomeCode.INDEX_NOT_READY,
        );
        assert.equal(unreadyRes.body.checkinStatus, null);
        assert.equal(fakeAi.callCounter, aiCallsBeforeUnready);

        // Clean up temporary legacy row -> index automatically recovers on next scan!
        await db.client.memberFaceDescriptor.delete({
          where: { memberId: legacyMember.id },
        });
        await db.client.memberProfile.update({
          where: { id: legacyMember.id },
          data: { idPhotoUrl: null, facePhotoVersion: null },
        });

        assert.equal(
          await db.client.checkin.count(),
          checkinRowsBeforeNonMatched,
          'Zero checkin rows may be created for unknown/ambiguous/low-quality/no-face/multi-face/unready frames',
        );
        assert.equal(
          await db.client.quotaTransaction.count(),
          quotaTxBeforeNonMatched,
        );
        assert.ok(enrollB.id);
      },
    );

    await t.test(
      '2. Real multipart Next proxy -> Nest validation: early grant precheck before stream read, bounds, magic bytes, pixel/dimension limits, and zero client-controlled identity',
      async () => {
        const stationId = 'p5-proxy-bounds';
        const deviceId = 'dev_scan_bounds_01';
        const scanGrant = await pairStation(
          stationId,
          CameraGrantPurpose.SCAN,
          staffDesk,
          staffPhone,
          deviceId,
        );
        const enrollGrant = await pairStation(
          'p5-enroll-only-st',
          CameraGrantPurpose.ENROLL_CAPTURE,
          staffDesk2,
          staffPhone2,
          'dev_enroll_only_01',
        );

        const validJpeg = await makeScanJpeg('#334455', 720, 960, 85);

        // 2a. Unauthenticated, MEMBER, TRAINER, missing grant, and ENROLL_CAPTURE grant rejected BEFORE reading body!
        for (const [tok, grantHdr, expectedStatus] of [
          [null, null, 401],
          [memberAuth.tokens.accessToken, scanGrant.grantToken, 403],
          [trainerAuth.tokens.accessToken, scanGrant.grantToken, 403],
          [staffPhone.tokens.accessToken, null, 401],
          [staffPhone2.tokens.accessToken, enrollGrant.grantToken, 403],
        ]) {
          const res = await postMultipartViaNextProxy(
            ['checkins', 'camera', 'v2', 'scan'],
            buildScanFormData({
              stationId,
              deviceId,
              requestId: `pscn_pre_${randomUUID().slice(0, 8)}`,
              challengeToken: 'c'.repeat(48),
              jpegBuffer: validJpeg,
            }),
            { token: tok, cameraGrant: grantHdr },
          );
          assert.equal(res.status, expectedStatus);
        }

        // Direct stream-level proof that precheckPhoneGrantHeaderOrThrow runs BEFORE readBoundedMultipartScanRequest consumes body bytes
        let streamReadAttempted = false;
        const poisonStream = new Readable({
          read() {
            streamReadAttempted = true;
            this.destroy(
              new Error('Body stream should NOT be read before grant precheck'),
            );
          },
        });
        poisonStream.headers = {
          'content-type': 'multipart/form-data; boundary=---poison',
        };
        await assert.rejects(() =>
          app
            .get(
              require('../dist/modules/checkins/camera-stations-v2.controller')
                .CameraStationsV2Controller,
            )
            .scan(poisonStream, enrollGrant.grantToken, {
              id: staffPhone2.user.id,
              roles: staffPhone2.user.roles,
              sessionId: JSON.parse(
                Buffer.from(
                  staffPhone2.tokens.accessToken.split('.')[1],
                  'base64url',
                ).toString('utf8'),
              ).sid,
            }),
        );
        assert.equal(
          streamReadAttempted,
          false,
          'Controller must reject wrong-purpose/invalid grant before consuming multipart stream bytes',
        );

        // 2b. Client-supplied identity/model/revision/unexpected fields strictly rejected with 400 SCAN_CLIENT_IDENTITY_FORBIDDEN
        //     (Rejected in multipart parser before executeProtectedOperation consumes the challenge)
        const chPreParse = await issueScanChallenge(
          stationId,
          deviceId,
          staffPhone.tokens.accessToken,
          scanGrant.grantToken,
        );
        for (const forbiddenField of [
          'memberId',
          'memberCode',
          'embedding',
          'modelVersion',
          'revision',
          'verificationSource',
          'unexpectedClientField',
        ]) {
          const res = await postMultipartViaNextProxy(
            ['checkins', 'camera', 'v2', 'scan'],
            buildScanFormData({
              stationId,
              deviceId,
              requestId: `pscn_tamper_${randomUUID().slice(0, 8)}`,
              challengeToken: chPreParse.challengeToken,
              jpegBuffer: validJpeg,
              extraFields: { [forbiddenField]: 'tampered-value' },
            }),
            {
              token: staffPhone.tokens.accessToken,
              cameraGrant: scanGrant.grantToken,
            },
          );
          assert.equal(res.status, 400);
          assert.equal(
            res.body.code,
            FaceScanErrorCode.SCAN_CLIENT_IDENTITY_FORBIDDEN,
          );
        }

        // 2c. 0 frames or 2 frames rejected with 400 SCAN_FRAME_COUNT_INVALID
        const noFrameRes = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          buildScanFormData({
            stationId,
            deviceId,
            requestId: `pscn_0frame_${randomUUID().slice(0, 8)}`,
            challengeToken: chPreParse.challengeToken,
            jpegBuffer: null,
          }),
          {
            token: staffPhone.tokens.accessToken,
            cameraGrant: scanGrant.grantToken,
          },
        );
        assert.equal(noFrameRes.status, 400);
        assert.equal(
          noFrameRes.body.code,
          FaceScanErrorCode.SCAN_FRAME_COUNT_INVALID,
        );

        const twoFrameRes = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          buildScanFormData({
            stationId,
            deviceId,
            requestId: `pscn_2frame_${randomUUID().slice(0, 8)}`,
            challengeToken: chPreParse.challengeToken,
            jpegBuffer: validJpeg,
            extraFiles: [{ fieldName: 'frame', bytes: validJpeg }],
          }),
          {
            token: staffPhone.tokens.accessToken,
            cameraGrant: scanGrant.grantToken,
          },
        );
        assert.equal(twoFrameRes.status, 400);
        assert.equal(
          twoFrameRes.body.code,
          FaceScanErrorCode.SCAN_FRAME_COUNT_INVALID,
        );

        // 2d. Fake MIME, non-JPEG magic bytes, >512 KiB frame, >2 MiB proxy cap, >960px long edge, and >1M decoded pixels
        const pngDisguised = await sharp({
          create: {
            width: 320,
            height: 320,
            channels: 3,
            background: '#112233',
          },
        })
          .png()
          .toBuffer();
        const fakeMagicRes = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          buildScanFormData({
            stationId,
            deviceId,
            requestId: `pscn_magic_${randomUUID().slice(0, 8)}`,
            challengeToken: chPreParse.challengeToken,
            jpegBuffer: pngDisguised,
            mimeType: 'image/jpeg',
          }),
          {
            token: staffPhone.tokens.accessToken,
            cameraGrant: scanGrant.grantToken,
          },
        );
        assert.equal(fakeMagicRes.status, 400);
        assert.equal(
          fakeMagicRes.body.code,
          FaceScanErrorCode.INVALID_IMAGE_FORMAT,
        );

        // > 512 KiB single frame -> 413
        const over512KiB = Buffer.concat([
          Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
          Buffer.alloc(FACE_PHONE_SCAN_SPEC.hardMaxFrameBytes + 2048, 0x41),
        ]);
        const over512Res = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          buildScanFormData({
            stationId,
            deviceId,
            requestId: `pscn_512k_${randomUUID().slice(0, 8)}`,
            challengeToken: chPreParse.challengeToken,
            jpegBuffer: over512KiB,
          }),
          {
            token: staffPhone.tokens.accessToken,
            cameraGrant: scanGrant.grantToken,
          },
        );
        assert.equal(over512Res.status, 413);

        // > 2 MiB at Next proxy -> 413 before hitting Nest
        const over2MiBReq = new NextRequest(
          'https://192.168.1.11:3443/api/gym/checkins/camera/v2/scan',
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${staffPhone.tokens.accessToken}`,
              [CAMERA_GRANT_HEADER]: scanGrant.grantToken,
              'content-type': 'multipart/form-data; boundary=---huge',
            },
            body: Buffer.alloc(2 * 1024 * 1024 + 64, 0x42),
          },
        );
        const over2MiBRes = await proxyRoute.POST(over2MiBReq, {
          params: Promise.resolve({
            path: ['checkins', 'camera', 'v2', 'scan'],
          }),
        });
        assert.equal(over2MiBRes.status, 413);

        // > 960 long edge (e.g. 980x720 = 705,600 <= 1M pixels, but long edge 980 > 960!) -> 400 IMAGE_DIMENSIONS_OUT_OF_RANGE
        const over960EdgeJpeg = await makeScanJpeg('#445566', 980, 720, 80);
        const chOver960 = await issueScanChallenge(
          stationId,
          deviceId,
          staffPhone.tokens.accessToken,
          scanGrant.grantToken,
        );
        const over960Res = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          buildScanFormData({
            stationId,
            deviceId,
            requestId: `pscn_960px_${randomUUID().slice(0, 8)}`,
            challengeToken: chOver960.challengeToken,
            jpegBuffer: over960EdgeJpeg,
          }),
          {
            token: staffPhone.tokens.accessToken,
            cameraGrant: scanGrant.grantToken,
          },
        );
        assert.equal(over960Res.status, 400);
        assert.equal(
          over960Res.body.code,
          FaceScanErrorCode.IMAGE_DIMENSIONS_OUT_OF_RANGE,
        );

        // > 1,000,000 decoded pixels (1024x1024 = 1,048,576) -> 400 IMAGE_PIXEL_LIMIT_EXCEEDED
        const over1MPixelJpeg = await makeScanJpeg('#223344', 1024, 1024, 60);
        const chPixelBomb = await issueScanChallenge(
          stationId,
          deviceId,
          staffPhone.tokens.accessToken,
          scanGrant.grantToken,
        );
        const pixelBombRes = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          buildScanFormData({
            stationId,
            deviceId,
            requestId: `pscn_1mpix_${randomUUID().slice(0, 8)}`,
            challengeToken: chPixelBomb.challengeToken,
            jpegBuffer: over1MPixelJpeg,
          }),
          {
            token: staffPhone.tokens.accessToken,
            cameraGrant: scanGrant.grantToken,
          },
        );
        assert.equal(pixelBombRes.status, 400);
        assert.equal(
          pixelBombRes.body.code,
          FaceScanErrorCode.IMAGE_PIXEL_LIMIT_EXCEEDED,
        );

        void readBoundedMultipartScanRequest;
      },
    );

    await t.test(
      '3. Deterministic BEFORE & AFTER AI/DB await interleavings: grant revoke/replace, session logout, disabled actor/member, consent revoke, and enrollment replacement without deadlock or stale write',
      async () => {
        const memberRace = await createTestMember('Lê Hoàng Cạnh Tranh');
        await apiJson('subscriptions', {
          method: 'POST',
          token: staffDesk.tokens.accessToken,
          body: {
            memberId: memberRace.id,
            planId: finitePlan.id,
            paymentStatus: 'PAID',
          },
        });
        const axisRev1 = 60;
        const axisRev2 = 70;
        await enrollMemberThreeSamples(
          memberRace.id,
          makePersonSampleTriplet(axisRev1),
        );

        const jpeg = await makeScanJpeg('#556677');

        // Helper to invoke controller-equivalent protected scan with deterministic hooks
        const executeHookedScan = async ({
          deskAuth: _deskAuth,
          phoneAuth,
          grantToken,
          stationId,
          deviceId,
          requestId,
          challengeToken,
          hooks,
        }) => {
          const phoneClaims = JSON.parse(
            Buffer.from(
              phoneAuth.tokens.accessToken.split('.')[1],
              'base64url',
            ).toString('utf8'),
          );
          const phoneUser = {
            id: phoneAuth.user.id,
            roles: phoneAuth.user.roles,
            sessionId: phoneClaims.sid,
          };
          let latestDesk = null;
          return securityService.executeProtectedOperation(
            {
              user: phoneUser,
              rawGrantToken: grantToken,
              stationId,
              deviceId,
              purpose: CameraGrantPurpose.SCAN,
              requestId,
              challengeToken,
              captureSessionId: null,
              payload: {
                purpose: CameraGrantPurpose.SCAN,
                stationId,
                captureSessionId: null,
                frames: [jpeg],
              },
            },
            async (ctx) => {
              const out = await faceScanV2.processPhoneScan({
                requestId: ctx.requestId,
                payloadDigest: ctx.payloadDigest,
                grantRevision: ctx.grantRevision,
                actorId: ctx.actorId,
                deskSessionId: ctx.deskSessionId,
                phoneSessionId: ctx.phoneSessionId,
                stationId: ctx.stationId,
                frameBytes: jpeg,
                stationCallbacks: {
                  reverifyAfterAsyncWork: () =>
                    securityService.reverifyScanOperationAfterAsyncWork(ctx),
                  assertPreCommitSync: () =>
                    securityService.assertScanOperationStillCurrentSync(ctx),
                },
                hooks,
              });
              latestDesk = out.deskScanResult;
              return out.phoneResponse;
            },
            {
              onCommitPublishScanResult: () => latestDesk,
            },
          );
        };

        // 3a. Desk revokes grant AFTER AI inference completes, BEFORE DB transaction
        {
          const st = 'p5-race-revoke-ai';
          const dev = 'dev_race_rev_ai';
          const g = await pairStation(
            st,
            CameraGrantPurpose.SCAN,
            staffDesk,
            staffPhone,
            dev,
          );
          const ch = await issueScanChallenge(
            st,
            dev,
            staffPhone.tokens.accessToken,
            g.grantToken,
          );
          fakeAi.enqueue([
            { status: 'OK', embedding: makeBasisVector512(axisRev1) },
          ]);

          await assert.rejects(
            () =>
              executeHookedScan({
                deskAuth: staffDesk,
                phoneAuth: staffPhone,
                grantToken: g.grantToken,
                stationId: st,
                deviceId: dev,
                requestId: 'pscn_race_revoke_after_ai_01',
                challengeToken: ch.challengeToken,
                hooks: {
                  onAfterInference: async () => {
                    const revRes = await apiJson(
                      `checkins/camera/v2/stations/${st}/revoke`,
                      {
                        method: 'POST',
                        token: staffDesk.tokens.accessToken,
                        body: {},
                      },
                    );
                    assert.equal(revRes.status, 200);
                  },
                },
              }),
            (err) => err.getStatus() === 401,
          );
          assert.equal(
            await db.client.checkin.count({
              where: { memberId: memberRace.id },
            }),
            0,
          );
        }

        // 3b. Desk replaces pairing IMMEDIATELY BEFORE DB commit (after CheckinsService wrote uncommitted row inside tx!) -> full rollback!
        {
          const st = 'p5-race-replace-precommit';
          const dev = 'dev_race_rep_tx';
          const g = await pairStation(
            st,
            CameraGrantPurpose.SCAN,
            staffDesk,
            staffPhone,
            dev,
          );
          const ch = await issueScanChallenge(
            st,
            dev,
            staffPhone.tokens.accessToken,
            g.grantToken,
          );
          fakeAi.enqueue([
            { status: 'OK', embedding: makeBasisVector512(axisRev1) },
          ]);

          await assert.rejects(
            () =>
              executeHookedScan({
                deskAuth: staffDesk,
                phoneAuth: staffPhone,
                grantToken: g.grantToken,
                stationId: st,
                deviceId: dev,
                requestId: 'pscn_race_replace_precommit_01',
                challengeToken: ch.challengeToken,
                hooks: {
                  onBeforeTransactionCommit: async () => {
                    const repRes = await apiJson(
                      `checkins/camera/v2/stations/${st}/pairings`,
                      {
                        method: 'POST',
                        token: staffDesk.tokens.accessToken,
                        body: {
                          purpose: CameraGrantPurpose.SCAN,
                          replaceExisting: true,
                        },
                      },
                    );
                    assert.equal(repRes.status, 201);
                  },
                },
              }),
            (err) => err.getStatus() === 401,
          );
          assert.equal(
            await db.client.checkin.count({
              where: { memberId: memberRace.id },
            }),
            0,
            'Pre-commit grant replacement must roll back Checkin and quota atomically',
          );
          const sub = await db.client.subscription.findFirstOrThrow({
            where: { memberId: memberRace.id },
            include: { quotas: true },
          });
          assert.equal(sub.quotas[0].used, 0);
        }

        // 3c. Desk session logout AND Phone session logout during AI await -> 401, 0 checkins
        for (const whichLogout of ['DESK', 'PHONE']) {
          const tempDesk = await login('admin@gym.com', 'Admin@123456');
          const tempPhone = await login('admin@gym.com', 'Admin@123456');
          const st = `p5-race-logout-${whichLogout.toLowerCase()}`;
          const dev = `dev_logout_${whichLogout.toLowerCase()}`;
          const g = await pairStation(
            st,
            CameraGrantPurpose.SCAN,
            tempDesk,
            tempPhone,
            dev,
          );
          const ch = await issueScanChallenge(
            st,
            dev,
            tempPhone.tokens.accessToken,
            g.grantToken,
          );
          fakeAi.enqueue([
            { status: 'OK', embedding: makeBasisVector512(axisRev1) },
          ]);

          await assert.rejects(
            () =>
              executeHookedScan({
                deskAuth: tempDesk,
                phoneAuth: tempPhone,
                grantToken: g.grantToken,
                stationId: st,
                deviceId: dev,
                requestId: `pscn_race_logout_${whichLogout}_01`,
                challengeToken: ch.challengeToken,
                hooks: {
                  onAfterInference: async () => {
                    const tokToLogout =
                      whichLogout === 'DESK'
                        ? tempDesk.tokens.accessToken
                        : tempPhone.tokens.accessToken;
                    assert.equal(
                      (
                        await apiJson('auth/logout', {
                          method: 'POST',
                          token: tokToLogout,
                        })
                      ).status,
                      200,
                    );
                  },
                },
              }),
            (err) => err.getStatus() === 401,
          );
          assert.equal(
            await db.client.checkin.count({
              where: { memberId: memberRace.id },
            }),
            0,
          );
        }

        // 3d. Disabled staff actor during AI await -> 401, 0 checkins
        {
          const { desk: disDesk, phone: disPhone } =
            await createDedicatedStaffPair('disactor');
          const st = 'p5-race-disable-staff';
          const dev = 'dev_race_dis_staff';
          const g = await pairStation(
            st,
            CameraGrantPurpose.SCAN,
            disDesk,
            disPhone,
            dev,
          );
          const ch = await issueScanChallenge(
            st,
            dev,
            disPhone.tokens.accessToken,
            g.grantToken,
          );
          fakeAi.enqueue([
            { status: 'OK', embedding: makeBasisVector512(axisRev1) },
          ]);

          try {
            await assert.rejects(
              () =>
                executeHookedScan({
                  deskAuth: disDesk,
                  phoneAuth: disPhone,
                  grantToken: g.grantToken,
                  stationId: st,
                  deviceId: dev,
                  requestId: 'pscn_race_disable_actor_01',
                  challengeToken: ch.challengeToken,
                  hooks: {
                    onAfterInference: async () => {
                      const disRes = await apiJson(
                        `users/${disDesk.user.id}/status`,
                        {
                          method: 'PATCH',
                          token: adminDesk.tokens.accessToken,
                          body: { isActive: false },
                        },
                      );
                      assert.equal(disRes.status, 200);
                    },
                  },
                }),
              (err) => err.getStatus() === 401,
            );
            assert.equal(
              await db.client.checkin.count({
                where: { memberId: memberRace.id },
              }),
              0,
            );
          } finally {
            await apiJson(`users/${disDesk.user.id}/status`, {
              method: 'PATCH',
              token: adminDesk.tokens.accessToken,
              body: { isActive: true },
            });
          }
        }

        // 3e. Enrollment REPLACED (rev 1 -> rev 2 with new face) while scan of rev 1 is paused after AI ->
        //     stale rev 1 scan blocked safely (0 checkins, rev 2 preserved in index!), then rev 2 scan succeeds!
        {
          const st = 'p5-race-enroll-replace';
          const dev = 'dev_race_enr_rep';
          const g = await pairStation(
            st,
            CameraGrantPurpose.SCAN,
            adminDesk,
            adminPhone,
            dev,
          );
          const ch = await issueScanChallenge(
            st,
            dev,
            adminPhone.tokens.accessToken,
            g.grantToken,
          );
          fakeAi.enqueue([
            { status: 'OK', embedding: makeBasisVector512(axisRev1) },
          ]);

          let rev2Enrollment;
          const staleReplaceRes = await executeHookedScan({
            deskAuth: adminDesk,
            phoneAuth: adminPhone,
            grantToken: g.grantToken,
            stationId: st,
            deviceId: dev,
            requestId: 'pscn_race_stale_rev1_01',
            challengeToken: ch.challengeToken,
            hooks: {
              onBeforeTransactionLock: async () => {
                rev2Enrollment = await enrollMemberThreeSamples(
                  memberRace.id,
                  makePersonSampleTriplet(axisRev2),
                );
                assert.equal(rev2Enrollment.revision, 2);
              },
            },
          });

          assert.equal(
            staleReplaceRes.outcome,
            FaceRecognitionOutcomeCode.UNKNOWN_PERSON,
          );
          assert.equal(staleReplaceRes.checkinStatus, null);
          assert.equal(
            await db.client.checkin.count({
              where: { memberId: memberRace.id },
            }),
            0,
            'Stale rev 1 scan must never write a Checkin after rev 2 replacement',
          );

          // Verify index still holds rev 2 (never overwritten by stale rev 1 job!)
          const snapAfter = await identityIndex.ensureSnapshotForScan();
          const liveEntry = snapAfter.entries.find(
            (e) => e.memberId === memberRace.id,
          );
          assert.equal(liveEntry.revision, 2);

          // Disabled member check during AI await -> REJECTED Checkin (0 quota consumed), then re-enable
          await db.client.user.update({
            where: { id: memberRace.userId },
            data: { isActive: false },
          });
          const chDisMember = await issueScanChallenge(
            st,
            dev,
            adminPhone.tokens.accessToken,
            g.grantToken,
          );
          fakeAi.enqueue([
            { status: 'OK', embedding: makeBasisVector512(axisRev2) },
          ]);
          const disabledMemberScan = await executeHookedScan({
            deskAuth: adminDesk,
            phoneAuth: adminPhone,
            grantToken: g.grantToken,
            stationId: st,
            deviceId: dev,
            requestId: 'pscn_race_disabled_member_01',
            challengeToken: chDisMember.challengeToken,
          });
          assert.equal(
            disabledMemberScan.outcome,
            FaceRecognitionOutcomeCode.MATCHED_MEMBER,
          );
          assert.equal(
            disabledMemberScan.checkinStatus,
            CheckinStatus.REJECTED,
          );
          await db.client.user.update({
            where: { id: memberRace.userId },
            data: { isActive: true },
          });

          // Consent REVOKED while scan of rev 2 is paused after AI -> 0 new checkins, 0 quota consumed
          const checkinsBeforeRevoke = await db.client.checkin.count({
            where: { memberId: memberRace.id },
          });
          const chRevokeConsent = await issueScanChallenge(
            st,
            dev,
            adminPhone.tokens.accessToken,
            g.grantToken,
          );
          fakeAi.enqueue([
            { status: 'OK', embedding: makeBasisVector512(axisRev2) },
          ]);
          const revokedConsentScan = await executeHookedScan({
            deskAuth: adminDesk,
            phoneAuth: adminPhone,
            grantToken: g.grantToken,
            stationId: st,
            deviceId: dev,
            requestId: 'pscn_race_revoke_consent_01',
            challengeToken: chRevokeConsent.challengeToken,
            hooks: {
              onBeforeTransactionLock: async () => {
                const revConsentRes = await apiJson(
                  `members/${memberRace.id}/face-enrollment/revoke`,
                  {
                    method: 'POST',
                    token: adminDesk.tokens.accessToken,
                    body: {
                      reason: 'Member withdrew biometric consent mid-scan',
                      idempotencyKey: 'rev_p5_midscan_01',
                    },
                  },
                );
                assert.equal(revConsentRes.status, 200);
              },
            },
          });
          assert.equal(
            revokedConsentScan.outcome,
            FaceRecognitionOutcomeCode.UNKNOWN_PERSON,
          );
          assert.equal(revokedConsentScan.checkinStatus, null);
          assert.equal(
            await db.client.checkin.count({
              where: { memberId: memberRace.id },
            }),
            checkinsBeforeRevoke,
          );
        }
      },
    );

    await t.test(
      '4. Subscriptions/quotas/freezes, provenance (LEGACY_UNKNOWN / MANUAL / FACE_SERVER_VERIFIED), key isolation, real TCP response-loss retry, restart replay, and refund vs check-in serialization',
      async () => {
        const st = 'p5-biz-desk';
        const dev = 'dev_biz_scan_01';
        const st2 = 'p5-biz-desk-2';
        const dev2 = 'dev_biz_scan_02';
        const { desk: freshStaffDesk, phone: freshStaffPhone } =
          await createDedicatedStaffPair('biz1');
        const { desk: freshStaffDesk2, phone: freshStaffPhone2 } =
          await createDedicatedStaffPair('biz2');

        const grant1 = await pairStation(
          st,
          CameraGrantPurpose.SCAN,
          freshStaffDesk,
          freshStaffPhone,
          dev,
        );
        const grant2 = await pairStation(
          st2,
          CameraGrantPurpose.SCAN,
          freshStaffDesk2,
          freshStaffPhone2,
          dev2,
        );

        const jpegA = await makeScanJpeg('#1f2e3d');
        const jpegB = await makeScanJpeg('#6e5d4c');

        const scanMemberViaHttp = async ({
          axis,
          station = st,
          device = dev,
          phoneTok = freshStaffPhone.tokens.accessToken,
          grantTok = grant1.grantToken,
          requestId = `pscn_biz_${randomUUID().slice(0, 10)}`,
          jpegBuffer = jpegA,
          challengeTokenOverride = null,
        }) => {
          if (axis !== null) {
            fakeAi.enqueue([
              { status: 'OK', embedding: makeBasisVector512(axis) },
            ]);
          }
          const chTok =
            challengeTokenOverride ??
            (await issueScanChallenge(station, device, phoneTok, grantTok))
              .challengeToken;
          return postMultipartViaNextProxy(
            ['checkins', 'camera', 'v2', 'scan'],
            buildScanFormData({
              stationId: station,
              deviceId: device,
              requestId,
              challengeToken: chTok,
              jpegBuffer,
            }),
            { token: phoneTok, cameraGrant: grantTok },
          );
        };

        // 4a. Provenance: Historical pre-P5 row stays LEGACY_UNKNOWN; Manual POST /checkins records MANUAL;
        //     public DTO rejects spoofed verificationSource/verifiedEnrollmentId; Face scan records FACE_SERVER_VERIFIED
        const provMember = await createTestMember('Phạm Minh Nguồn Gốc');
        const provSubRes = await apiJson('subscriptions', {
          method: 'POST',
          token: freshStaffDesk.tokens.accessToken,
          body: {
            memberId: provMember.id,
            planId: unlimitedPlan.id,
            paymentStatus: 'PAID',
          },
        });
        assert.equal(provSubRes.status, 201);
        const provSub = await provSubRes.json();
        const provEnroll = await enrollMemberThreeSamples(
          provMember.id,
          makePersonSampleTriplet(80),
        );

        // Insert a historical pre-P5 row with default LEGACY_UNKNOWN
        const historicRow = await db.client.checkin.create({
          data: {
            memberId: provMember.id,
            subscriptionId: provSub.id,
            quotaId: provSub.quotas[0].id,
            recordedBy: freshStaffDesk.user.id,
            status: 'ACCEPTED',
            checkedInAt: new Date(Date.now() - 3600_000),
          },
        });
        assert.equal(
          historicRow.verificationSource,
          CheckinVerificationSource.LEGACY_UNKNOWN,
        );

        // Attempt to spoof verificationSource on public POST /checkins -> 400 Bad Request
        const spoofManualRes = await apiJson('checkins', {
          method: 'POST',
          token: freshStaffDesk.tokens.accessToken,
          body: {
            memberId: provMember.id,
            verificationSource: 'FACE_SERVER_VERIFIED',
            verifiedEnrollmentId: provEnroll.id,
          },
        });
        assert.equal(spoofManualRes.status, 400);

        // Manual check-in with SAME key string that we will also use for phone scan -> key isolation!
        const sharedKey = 'shared_manual_vs_scan_key_0001';
        const manualRes = await apiJson('checkins', {
          method: 'POST',
          token: freshStaffDesk.tokens.accessToken,
          body: {
            memberId: provMember.id,
            idempotencyKey: sharedKey,
            gateIdentifier: st,
          },
        });
        assert.equal(manualRes.status, 200);
        const manualDetail = await manualRes.json();
        assert.equal(manualDetail.status, CheckinStatus.ACCEPTED);
        assert.equal(
          manualDetail.verificationSource,
          CheckinVerificationSource.MANUAL,
        );
        assert.equal(manualDetail.verifiedEnrollmentId, null);
        assert.equal(manualDetail.verifiedEnrollmentRevision, null);
        assert.equal(manualDetail.verifiedModelVersion, null);

        // Age manual check-in beyond 60s anti-passback so phone scan with exact same sharedKey can succeed!
        await db.client.checkin.update({
          where: { id: manualDetail.id },
          data: { checkedInAt: new Date(Date.now() - 65_000) },
        });

        const scanSameKey = await scanMemberViaHttp({
          axis: 80,
          requestId: sharedKey,
        });
        assert.equal(scanSameKey.status, 200);
        assert.equal(scanSameKey.body.checkinStatus, CheckinStatus.ACCEPTED);

        // A fresh recognized repeat acknowledges success without another check-in or quota debit.
        const antiPassbackScan = await scanMemberViaHttp({ axis: 80 });
        assert.equal(antiPassbackScan.status, 200);
        assert.equal(
          antiPassbackScan.body.checkinStatus,
          CheckinStatus.ACCEPTED,
        );
        assert.equal(antiPassbackScan.body.rejectionReason, null);
        assert.equal(
          await db.client.checkin.count({ where: { memberId: provMember.id } }),
          3,
        );
        // A recent accepted result must not bypass changed payment eligibility.
        await db.client.subscription.update({
          where: { id: provSub.id },
          data: { paymentStatus: 'PENDING' },
        });
        const unpaidRepeat = await scanMemberViaHttp({ axis: 80 });
        assert.equal(unpaidRepeat.body.checkinStatus, CheckinStatus.REJECTED);
        await db.client.subscription.update({
          where: { id: provSub.id },
          data: { paymentStatus: 'PAID' },
        });

        // Verify all 3 provenance types coexist truthfully in GET /checkins
        const listCheckins = await (
          await apiJson(`checkins?memberId=${provMember.id}&limit=10`, {
            token: freshStaffDesk.tokens.accessToken,
          })
        ).json();
        const byId = new Map(listCheckins.data.map((r) => [r.id, r]));
        assert.equal(
          byId.get(historicRow.id).verificationSource,
          CheckinVerificationSource.LEGACY_UNKNOWN,
        );
        assert.equal(
          byId.get(manualDetail.id).verificationSource,
          CheckinVerificationSource.MANUAL,
        );
        const faceAcceptedRow = listCheckins.data.find(
          (r) =>
            r.verificationSource ===
              CheckinVerificationSource.FACE_SERVER_VERIFIED &&
            r.status === CheckinStatus.ACCEPTED,
        );
        assert.ok(faceAcceptedRow);
        assert.equal(faceAcceptedRow.verifiedEnrollmentId, provEnroll.id);
        assert.equal(faceAcceptedRow.verifiedEnrollmentRevision, 1);
        assert.equal(
          faceAcceptedRow.verifiedModelVersion,
          FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
        );
        assert.equal(faceAcceptedRow.requestId, sharedKey);

        // 4b. Unpaid, expired, frozen, class-only (no GYM_ACCESS), and parallel final-quota race
        const matrixCases = [
          ['UNPAID', { planId: unlimitedPlan.id, paymentStatus: 'PENDING' }],
          ['EXPIRED', { planId: unlimitedPlan.id, expired: true }],
          ['FROZEN', { planId: unlimitedPlan.id, frozen: true }],
          [
            'NO_GYM_ACCESS',
            { planId: classOnlyPlan.id, paymentStatus: 'PAID' },
          ],
        ];
        let nextAxis = 90;
        for (const [label, spec] of matrixCases) {
          const m = await createTestMember(`Matrix ${label}`);
          const axis = nextAxis;
          nextAxis += 5;
          await enrollMemberThreeSamples(m.id, makePersonSampleTriplet(axis));

          if (spec.expired) {
            await db.client.subscription.create({
              data: {
                memberId: m.id,
                planId: spec.planId,
                startDate: new Date(Date.now() - 40 * 86400_000),
                endDate: new Date(Date.now() - 86400_000),
                status: 'ACTIVE',
                paymentStatus: 'PAID',
                agreedPrice: 600000,
              },
            });
          } else {
            const sRes = await apiJson('subscriptions', {
              method: 'POST',
              token: freshStaffDesk.tokens.accessToken,
              body: {
                memberId: m.id,
                planId: spec.planId,
                paymentStatus: spec.paymentStatus ?? 'PAID',
              },
            });
            assert.equal(sRes.status, 201);
            const createdSub = await sRes.json();
            if (spec.frozen) {
              await db.client.subscription.update({
                where: { id: createdSub.id },
                data: { status: 'SUSPENDED' },
              });
              await db.client.subscriptionFreeze.create({
                data: {
                  subscriptionId: createdSub.id,
                  startsAt: new Date(Date.now() - 3600_000),
                  endsAt: new Date(Date.now() + 7 * 86400_000),
                  freezeDays: 7,
                  status: 'APPROVED',
                },
              });
            }
          }

          const res = await scanMemberViaHttp({ axis });
          assert.equal(res.status, 200);
          assert.equal(
            res.body.checkinStatus,
            CheckinStatus.REJECTED,
            `Expected ${label} to be REJECTED`,
          );
        }

        // Parallel scans on the final session: two successful acknowledgements, one recorded visit.
        const finiteMember = await createTestMember('Vũ Hữu Hạn Lượt');
        const finiteAxis = 120;
        await enrollMemberThreeSamples(
          finiteMember.id,
          makePersonSampleTriplet(finiteAxis),
        );
        const finiteSubRes = await apiJson('subscriptions', {
          method: 'POST',
          token: freshStaffDesk.tokens.accessToken,
          body: {
            memberId: finiteMember.id,
            planId: finitePlan.id,
            paymentStatus: 'PAID',
          },
        });
        assert.equal(finiteSubRes.status, 201);
        const finiteSub = await finiteSubRes.json();
        // Preserve a historical usage counter; unlimited Gym entry must not increase it.
        await db.client.subscriptionQuota.updateMany({
          where: { subscriptionId: finiteSub.id },
          data: { used: 1 },
        });

        const chRace1 = await issueScanChallenge(
          st,
          dev,
          freshStaffPhone.tokens.accessToken,
          grant1.grantToken,
        );
        const chRace2 = await issueScanChallenge(
          st2,
          dev2,
          freshStaffPhone2.tokens.accessToken,
          grant2.grantToken,
        );
        fakeAi.enqueue([
          { status: 'OK', embedding: makeBasisVector512(finiteAxis) },
          { status: 'OK', embedding: makeBasisVector512(finiteAxis) },
        ]);

        const [raceScan1, raceScan2] = await Promise.all([
          postMultipartViaNextProxy(
            ['checkins', 'camera', 'v2', 'scan'],
            buildScanFormData({
              stationId: st,
              deviceId: dev,
              requestId: 'pscn_quota_race_station_1',
              challengeToken: chRace1.challengeToken,
              jpegBuffer: jpegA,
            }),
            {
              token: freshStaffPhone.tokens.accessToken,
              cameraGrant: grant1.grantToken,
            },
          ),
          postMultipartViaNextProxy(
            ['checkins', 'camera', 'v2', 'scan'],
            buildScanFormData({
              stationId: st2,
              deviceId: dev2,
              requestId: 'pscn_quota_race_station_2',
              challengeToken: chRace2.challengeToken,
              jpegBuffer: jpegA,
            }),
            {
              token: freshStaffPhone2.tokens.accessToken,
              cameraGrant: grant2.grantToken,
            },
          ),
        ]);

        const acceptedCount = [raceScan1, raceScan2].filter(
          (r) => r.body.checkinStatus === CheckinStatus.ACCEPTED,
        ).length;
        const rejectedCount = [raceScan1, raceScan2].filter(
          (r) => r.body.checkinStatus === CheckinStatus.REJECTED,
        ).length;
        assert.equal(acceptedCount, 2);
        assert.equal(rejectedCount, 0);
        assert.equal(
          await db.client.checkin.count({
            where: { memberId: finiteMember.id, status: 'ACCEPTED' },
          }),
          1,
        );

        const finalQuota = await db.client.subscriptionQuota.findFirstOrThrow({
          where: { subscriptionId: finiteSub.id },
        });
        assert.equal(finalQuota.used, 1);
        assert.equal(finalQuota.allocated, null);
        assert.equal(
          await db.client.quotaTransaction.count({
            where: { quotaId: finalQuota.id, type: 'USE' },
          }),
          0,
        );
        const finalSessionRepeat = await scanMemberViaHttp({
          axis: finiteAxis,
        });
        assert.equal(
          finalSessionRepeat.body.checkinStatus,
          CheckinStatus.ACCEPTED,
        );
        assert.equal(finalSessionRepeat.body.rejectionReason, null);
        assert.equal(
          (
            await db.client.subscriptionQuota.findUniqueOrThrow({
              where: { id: finalQuota.id },
            })
          ).used,
          1,
        );
        // Freezing a package after acceptance must still block a fresh recognition.
        await db.client.subscription.update({
          where: { id: finiteSub.id },
          data: { status: 'SUSPENDED' },
        });
        const frozenRepeat = await scanMemberViaHttp({ axis: finiteAxis });
        assert.equal(frozenRepeat.body.checkinStatus, CheckinStatus.REJECTED);
        assert.match(frozenRepeat.body.rejectionReason, /bảo lưu/);
        assert.equal(
          (
            await db.client.subscriptionQuota.findUniqueOrThrow({
              where: { id: finalQuota.id },
            })
          ).used,
          1,
        );

        // 4c. Real TCP response-loss retry + Supported process restart/re-pair replay + Changed frame/context conflict + Revoked replay denial
        const replayMember = await createTestMember('Đặng Bền Vững Replay');
        const replayAxis = 135;
        await enrollMemberThreeSamples(
          replayMember.id,
          makePersonSampleTriplet(replayAxis),
        );
        const replaySub = await (
          await apiJson('subscriptions', {
            method: 'POST',
            token: freshStaffDesk.tokens.accessToken,
            body: {
              memberId: replayMember.id,
              planId: finitePlan.id,
              paymentStatus: 'PAID',
            },
          })
        ).json();

        // Real TCP fault proxy that forwards request to Nest, waits for Nest to commit & respond,
        // and then destroys client socket BEFORE writing HTTP response bytes!
        const upstreamUrl = new URL(base);
        let dropNextResponse = true;
        const tcpFaultServer = net.createServer((clientSocket) => {
          const upstreamSocket = net.connect(
            Number(upstreamUrl.port),
            upstreamUrl.hostname,
          );
          clientSocket.pipe(upstreamSocket);
          let responseBuf = Buffer.alloc(0);
          upstreamSocket.on('data', (chunk) => {
            if (!dropNextResponse) {
              clientSocket.write(chunk);
              return;
            }
            responseBuf = Buffer.concat([responseBuf, chunk]);
            if (responseBuf.includes(Buffer.from('\r\n\r\n'))) {
              dropNextResponse = false;
              clientSocket.destroy();
              upstreamSocket.destroy();
            }
          });
          clientSocket.on('error', () => upstreamSocket.destroy());
          upstreamSocket.on('error', () => clientSocket.destroy());
        });
        await new Promise((res) => tcpFaultServer.listen(0, '127.0.0.1', res));
        t.after(() => new Promise((res) => tcpFaultServer.close(() => res())));
        const faultPort = tcpFaultServer.address().port;

        const tcpLossReqId = 'pscn_tcp_loss_durable_001';
        const chTcpLoss = await issueScanChallenge(
          st,
          dev,
          freshStaffPhone.tokens.accessToken,
          grant1.grantToken,
        );
        fakeAi.enqueue([
          { status: 'OK', embedding: makeBasisVector512(replayAxis) },
        ]);
        const aiCallsBeforeTcpLoss = fakeAi.callCounter;

        const tcpForm = buildScanFormData({
          stationId: st,
          deviceId: dev,
          requestId: tcpLossReqId,
          challengeToken: chTcpLoss.challengeToken,
          jpegBuffer: jpegA,
        });
        const serializedTcp = new Response(tcpForm);
        const tcpContentType = serializedTcp.headers.get('content-type');
        const tcpBodyBuf = Buffer.from(await serializedTcp.arrayBuffer());

        await assert.rejects(() =>
          fetch(`http://127.0.0.1:${faultPort}/api/checkins/camera/v2/scan`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${freshStaffPhone.tokens.accessToken}`,
              [CAMERA_GRANT_HEADER]: grant1.grantToken,
              'Content-Type': tcpContentType,
              'Content-Length': String(tcpBodyBuf.byteLength),
            },
            body: tcpBodyBuf,
          }),
        );

        // DB already committed exactly 1 Checkin + 1 quota deduction despite lost TCP response!
        assert.equal(fakeAi.callCounter, aiCallsBeforeTcpLoss + 1);
        assert.equal(
          await db.client.checkin.count({
            where: { memberId: replayMember.id },
          }),
          1,
        );

        // Retry #1 (same process, same grant + challenge + requestId + frame) -> 200 ACCEPTED, 0 AI calls, 0 new checkins!
        const retrySameGrant = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          buildScanFormData({
            stationId: st,
            deviceId: dev,
            requestId: tcpLossReqId,
            challengeToken: chTcpLoss.challengeToken,
            jpegBuffer: jpegA,
          }),
          {
            token: freshStaffPhone.tokens.accessToken,
            cameraGrant: grant1.grantToken,
          },
        );
        assert.equal(retrySameGrant.status, 200);
        assert.equal(retrySameGrant.body.checkinStatus, CheckinStatus.ACCEPTED);
        assert.equal(fakeAi.callCounter, aiCallsBeforeTcpLoss + 1);

        // Changed frame on same requestId -> 409 REPLAY_PAYLOAD_MISMATCH
        const changedFrameSameGrant = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          buildScanFormData({
            stationId: st,
            deviceId: dev,
            requestId: tcpLossReqId,
            challengeToken: chTcpLoss.challengeToken,
            jpegBuffer: jpegB,
          }),
          {
            token: freshStaffPhone.tokens.accessToken,
            cameraGrant: grant1.grantToken,
          },
        );
        assert.equal(changedFrameSameGrant.status, 409);
        assert.equal(
          changedFrameSameGrant.body.code,
          CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
        );

        // Simulate API process restart / ephemeral memory wipe + re-pair on same station by same actor!
        securityService.stations.clear();
        securityService.grantsById.clear();
        securityService.grantsByHashHex.clear();
        securityService.challengesByHashHex.clear();
        securityService.replayEntries.clear();

        const postRestartGrant = await pairStation(
          st,
          CameraGrantPurpose.SCAN,
          freshStaffDesk,
          freshStaffPhone,
          dev,
        );
        const chPostRestart = await issueScanChallenge(
          st,
          dev,
          freshStaffPhone.tokens.accessToken,
          postRestartGrant.grantToken,
        );

        // Retry #2 after restart + re-pair (same requestId + same frame + fresh challenge) -> hits durable DB record!
        const retryPostRestart = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          buildScanFormData({
            stationId: st,
            deviceId: dev,
            requestId: tcpLossReqId,
            challengeToken: chPostRestart.challengeToken,
            jpegBuffer: jpegA,
          }),
          {
            token: freshStaffPhone.tokens.accessToken,
            cameraGrant: postRestartGrant.grantToken,
          },
        );
        assert.equal(retryPostRestart.status, 200);
        assert.equal(
          retryPostRestart.body.checkinStatus,
          CheckinStatus.ACCEPTED,
        );
        assert.equal(retryPostRestart.body.memberCode, replayMember.memberCode);
        assert.equal(
          fakeAi.callCounter,
          aiCallsBeforeTcpLoss + 1,
          'Post-restart durable replay must NOT invoke AI again',
        );
        assert.equal(
          await db.client.checkin.count({
            where: { memberId: replayMember.id },
          }),
          1,
          'Post-restart durable replay must NOT create a second Checkin row',
        );
        const replayQuotaAfter =
          await db.client.subscriptionQuota.findFirstOrThrow({
            where: { subscriptionId: replaySub.id },
          });
        assert.equal(replayQuotaAfter.used, 0);

        // Changed frame after restart on same requestId -> 409 REPLAY_PAYLOAD_MISMATCH from durable DB!
        securityService.replayEntries.delete(tcpLossReqId);
        const chPostRestartMutated = await issueScanChallenge(
          st,
          dev,
          freshStaffPhone.tokens.accessToken,
          postRestartGrant.grantToken,
        );
        const mutatedAfterRestart = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          buildScanFormData({
            stationId: st,
            deviceId: dev,
            requestId: tcpLossReqId,
            challengeToken: chPostRestartMutated.challengeToken,
            jpegBuffer: jpegB,
          }),
          {
            token: freshStaffPhone.tokens.accessToken,
            cameraGrant: postRestartGrant.grantToken,
          },
        );
        assert.equal(mutatedAfterRestart.status, 409);
        assert.equal(
          mutatedAfterRestart.body.code,
          CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
        );

        // Different station (context change) by same actor with same requestId -> 409 REPLAY_GRANT_MISMATCH
        const rePairedGrant2 = await pairStation(
          st2,
          CameraGrantPurpose.SCAN,
          freshStaffDesk2,
          freshStaffPhone2,
          dev2,
        );
        const chWrongStation = await issueScanChallenge(
          st2,
          dev2,
          freshStaffPhone2.tokens.accessToken,
          rePairedGrant2.grantToken,
        );
        const wrongStationReplay = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          buildScanFormData({
            stationId: st2,
            deviceId: dev2,
            requestId: tcpLossReqId,
            challengeToken: chWrongStation.challengeToken,
            jpegBuffer: jpegA,
          }),
          {
            token: freshStaffPhone2.tokens.accessToken,
            cameraGrant: rePairedGrant2.grantToken,
          },
        );
        assert.equal(wrongStationReplay.status, 409);
        assert.equal(
          wrongStationReplay.body.code,
          CameraStationErrorCode.REPLAY_GRANT_MISMATCH,
        );

        // Different actor (Admin) replaying Staff's requestId -> 409 REPLAY_GRANT_MISMATCH
        const adminGrant = await pairStation(
          'p5-admin-iso-st',
          CameraGrantPurpose.SCAN,
          adminDesk,
          adminPhone,
          'dev_admin_iso_01',
        );
        const chAdminIso = await issueScanChallenge(
          'p5-admin-iso-st',
          'dev_admin_iso_01',
          adminPhone.tokens.accessToken,
          adminGrant.grantToken,
        );
        const wrongActorReplay = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          buildScanFormData({
            stationId: 'p5-admin-iso-st',
            deviceId: 'dev_admin_iso_01',
            requestId: tcpLossReqId,
            challengeToken: chAdminIso.challengeToken,
            jpegBuffer: jpegA,
          }),
          {
            token: adminPhone.tokens.accessToken,
            cameraGrant: adminGrant.grantToken,
          },
        );
        assert.equal(wrongActorReplay.status, 409);
        assert.equal(
          wrongActorReplay.body.code,
          CameraStationErrorCode.REPLAY_GRANT_MISMATCH,
        );

        // Revoked grant CANNOT replay cached outcome -> 401
        await apiJson(`checkins/camera/v2/stations/${st}/revoke`, {
          method: 'POST',
          token: freshStaffDesk.tokens.accessToken,
          body: {},
        });
        const revokedReplayAttempt = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'scan'],
          buildScanFormData({
            stationId: st,
            deviceId: dev,
            requestId: tcpLossReqId,
            challengeToken: chPostRestart.challengeToken,
            jpegBuffer: jpegA,
          }),
          {
            token: freshStaffPhone.tokens.accessToken,
            cameraGrant: postRestartGrant.grantToken,
          },
        );
        assert.equal(revokedReplayAttempt.status, 401);

        // 4d. Refund vs Face Check-in serialization on UNUSED paid package (both directions, including UNLIMITED!)
        // Direction 1: Scan holds member lock inside tx while ADMIN calls POST /payments/:id/refund -> Scan ACCEPTED, Refund 409!
        {
          const m1 = await createTestMember('Hoàn Tiền Đua Hướng 1');
          await enrollMemberThreeSamples(m1.id, makePersonSampleTriplet(160));
          const sub1 = await (
            await apiJson('subscriptions', {
              method: 'POST',
              token: freshStaffDesk.tokens.accessToken,
              body: {
                memberId: m1.id,
                planId: unlimitedPlan.id,
                paymentStatus: 'PENDING',
              },
            })
          ).json();
          const pay1 = await (
            await apiJson(`subscriptions/${sub1.id}/payments`, {
              method: 'POST',
              token: freshStaffDesk.tokens.accessToken,
              body: {
                amount: 600000,
                method: 'CASH',
                status: 'PAID',
              },
            })
          ).json();

          const gRef1 = await pairStation(
            'p5-refund-dir1',
            CameraGrantPurpose.SCAN,
            adminDesk,
            adminPhone,
            'dev_ref_dir1',
          );
          const chRef1 = await issueScanChallenge(
            'p5-refund-dir1',
            'dev_ref_dir1',
            adminPhone.tokens.accessToken,
            gRef1.grantToken,
          );
          fakeAi.enqueue([
            { status: 'OK', embedding: makeBasisVector512(160) },
          ]);

          const enteredTx = createDeferred();
          const releaseTx = createDeferred();
          const adminClaims = JSON.parse(
            Buffer.from(
              adminPhone.tokens.accessToken.split('.')[1],
              'base64url',
            ).toString('utf8'),
          );

          const scanPromise = securityService.executeProtectedOperation(
            {
              user: {
                id: adminPhone.user.id,
                roles: adminPhone.user.roles,
                sessionId: adminClaims.sid,
              },
              rawGrantToken: gRef1.grantToken,
              stationId: 'p5-refund-dir1',
              deviceId: 'dev_ref_dir1',
              purpose: CameraGrantPurpose.SCAN,
              requestId: 'pscn_refund_dir1_01',
              challengeToken: chRef1.challengeToken,
              captureSessionId: null,
              payload: {
                purpose: CameraGrantPurpose.SCAN,
                stationId: 'p5-refund-dir1',
                captureSessionId: null,
                frames: [jpegA],
              },
            },
            async (ctx) => {
              const out = await faceScanV2.processPhoneScan({
                requestId: ctx.requestId,
                payloadDigest: ctx.payloadDigest,
                grantRevision: ctx.grantRevision,
                actorId: ctx.actorId,
                deskSessionId: ctx.deskSessionId,
                phoneSessionId: ctx.phoneSessionId,
                stationId: ctx.stationId,
                frameBytes: jpegA,
                stationCallbacks: {
                  reverifyAfterAsyncWork: () =>
                    securityService.reverifyScanOperationAfterAsyncWork(ctx),
                  assertPreCommitSync: () =>
                    securityService.assertScanOperationStillCurrentSync(ctx),
                },
                hooks: {
                  onBeforeTransactionCommit: async () => {
                    enteredTx.resolve();
                    await releaseTx.promise;
                  },
                },
              });
              return out.phoneResponse;
            },
          );

          await enteredTx.promise;

          const refundPromise = apiJson(`payments/${pay1.id}/refund`, {
            method: 'POST',
            token: adminDesk.tokens.accessToken,
            body: {
              reason: 'Khách xin hoàn tiền gói chưa dùng',
              method: 'CASH',
              expectedAmount: 600000,
              confirmedExternal: true,
            },
          });

          // Give refund transaction 80ms to block on member_profiles FOR UPDATE, then release scan commit
          await new Promise((r) => setTimeout(r, 80));
          releaseTx.resolve();

          const [scanRes1, refundHttp1] = await Promise.all([
            scanPromise,
            refundPromise,
          ]);
          assert.equal(scanRes1.checkinStatus, CheckinStatus.ACCEPTED);
          assert.equal(
            refundHttp1.status,
            409,
            'Refund must fail 409 when concurrent face check-in consumed/used the package first',
          );
        }

        // Direction 2: Refund commits first while scan was in AI inference -> Refund SUCCEEDS, Scan REJECTED!
        {
          const m2 = await createTestMember('Hoàn Tiền Đua Hướng 2');
          await enrollMemberThreeSamples(m2.id, makePersonSampleTriplet(170));
          const sub2 = await (
            await apiJson('subscriptions', {
              method: 'POST',
              token: freshStaffDesk.tokens.accessToken,
              body: {
                memberId: m2.id,
                planId: finitePlan.id,
                paymentStatus: 'PENDING',
              },
            })
          ).json();
          const pay2 = await (
            await apiJson(`subscriptions/${sub2.id}/payments`, {
              method: 'POST',
              token: freshStaffDesk.tokens.accessToken,
              body: {
                amount: 250000,
                method: 'CASH',
                status: 'PAID',
              },
            })
          ).json();

          const gRef2 = await pairStation(
            'p5-refund-dir2',
            CameraGrantPurpose.SCAN,
            adminDesk,
            adminPhone,
            'dev_ref_dir2',
          );
          const chRef2 = await issueScanChallenge(
            'p5-refund-dir2',
            'dev_ref_dir2',
            adminPhone.tokens.accessToken,
            gRef2.grantToken,
          );
          fakeAi.enqueue([
            { status: 'OK', embedding: makeBasisVector512(170) },
          ]);

          const adminClaims = JSON.parse(
            Buffer.from(
              adminPhone.tokens.accessToken.split('.')[1],
              'base64url',
            ).toString('utf8'),
          );

          const scanRes2 = await securityService.executeProtectedOperation(
            {
              user: {
                id: adminPhone.user.id,
                roles: adminPhone.user.roles,
                sessionId: adminClaims.sid,
              },
              rawGrantToken: gRef2.grantToken,
              stationId: 'p5-refund-dir2',
              deviceId: 'dev_ref_dir2',
              purpose: CameraGrantPurpose.SCAN,
              requestId: 'pscn_refund_dir2_01',
              challengeToken: chRef2.challengeToken,
              captureSessionId: null,
              payload: {
                purpose: CameraGrantPurpose.SCAN,
                stationId: 'p5-refund-dir2',
                captureSessionId: null,
                frames: [jpegA],
              },
            },
            async (ctx) => {
              const out = await faceScanV2.processPhoneScan({
                requestId: ctx.requestId,
                payloadDigest: ctx.payloadDigest,
                grantRevision: ctx.grantRevision,
                actorId: ctx.actorId,
                deskSessionId: ctx.deskSessionId,
                phoneSessionId: ctx.phoneSessionId,
                stationId: ctx.stationId,
                frameBytes: jpegA,
                stationCallbacks: {
                  reverifyAfterAsyncWork: () =>
                    securityService.reverifyScanOperationAfterAsyncWork(ctx),
                  assertPreCommitSync: () =>
                    securityService.assertScanOperationStillCurrentSync(ctx),
                },
                hooks: {
                  onBeforeTransactionLock: async () => {
                    const refRes = await apiJson(`payments/${pay2.id}/refund`, {
                      method: 'POST',
                      token: adminDesk.tokens.accessToken,
                      body: {
                        reason: 'Hoàn tiền trước khi khách vào cổng',
                        method: 'CASH',
                        expectedAmount: 250000,
                        confirmedExternal: true,
                      },
                    });
                    assert.equal(refRes.status, 200);
                  },
                },
              });
              return out.phoneResponse;
            },
          );

          assert.equal(scanRes2.checkinStatus, CheckinStatus.REJECTED);
          const sub2After = await db.client.subscription.findUniqueOrThrow({
            where: { id: sub2.id },
            include: { quotas: true },
          });
          assert.equal(sub2After.status, 'CANCELLED');
          assert.equal(sub2After.quotas[0].used, 0);
        }

        // Verify durable operation records & logs never store raw JPEG bytes, base64 images, or vectors
        const opRows = await db.client.faceEnrollmentOperationRecord.findMany({
          where: { operation: 'PHONE_SCAN_CHECKIN_V2' },
        });
        assert.ok(opRows.length >= 2);
        const serializedOpRows = JSON.stringify(opRows);
        assert.equal(serializedOpRows.includes('data:image'), false);
        assert.equal(serializedOpRows.includes('memberIdPhotoUrl'), false);
        assert.equal(serializedOpRows.includes('identityEmbedding'), false);

        const logsText = capturedLogger.dumpText();
        assert.equal(logsText.includes('data:image'), false);
        assert.equal(logsText.includes(adminGrant.grantToken), false);

        void checkinsService;
        void http;
      },
    );

    await t.test(
      '6. Coordinator interim-review regressions: commit/revocation linearization (including deferred tx return), FOR SHARE auth row locking, complete-gallery epoch/digest rematch, consent-revoked replay refusal, >60s uncertain-retry recovery, and unmatched durable record bounds',
      async () => {
        async function createSubscribedScanSubject(name, sampleVectors) {
          const member = await createTestMember(name);
          const enrollment = await enrollMemberThreeSamples(
            member.id,
            sampleVectors,
          );
          const subRes = await apiJson('subscriptions', {
            method: 'POST',
            token: staffDesk.tokens.accessToken,
            body: {
              memberId: member.id,
              planId: finitePlan.id,
              paymentStatus: 'PAID',
            },
          });
          assert.equal(subRes.status, 201);
          return { member, enrollment };
        }

        async function createScanEnvelope(stationId, requestId) {
          const { desk: envDesk, phone: envPhone } =
            await createDedicatedStaffPair('regenv');
          const deviceId = `dev_${stationId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
          const grant = await pairStation(
            stationId,
            CameraGrantPurpose.SCAN,
            envDesk,
            envPhone,
            deviceId,
          );
          const ch = await issueScanChallenge(
            stationId,
            deviceId,
            envPhone.tokens.accessToken,
            grant.grantToken,
          );
          const jpeg = await makeScanJpeg('#445566');
          return {
            stationId,
            deviceId,
            requestId,
            grant,
            jpeg,
            challengeToken: ch.challengeToken,
            envDesk,
            envPhone,
          };
        }

        function sendEnvelope(e) {
          return postMultipartViaNextProxy(
            ['checkins', 'camera', 'v2', 'scan'],
            buildScanFormData({
              stationId: e.stationId,
              deviceId: e.deviceId,
              requestId: e.requestId,
              challengeToken: e.challengeToken,
              jpegBuffer: e.jpeg,
            }),
            {
              token: e.envPhone.tokens.accessToken,
              cameraGrant: e.grant.grantToken,
            },
          );
        }

        // 6a. Finding 1A: Revoke during saveDurableOperationInTx await rolls back checkin & quota (0 committed)
        {
          const { member } = await createSubscribedScanSubject(
            'Reg Late Revoke SaveOp',
            makePersonSampleTriplet(470),
          );
          const e = await createScanEnvelope(
            'reg-late-revoke-saveop',
            'pscn_reg_late_revoke_01',
          );
          fakeAi.enqueue([
            { status: 'OK', embedding: makeBasisVector512(470) },
          ]);

          const reached = createDeferred();
          const release = createDeferred();
          const origSave = faceEnrollmentV2.saveDurableOperationInTx;
          faceEnrollmentV2.saveDurableOperationInTx = async function (
            tx,
            args,
          ) {
            const res = await origSave.call(this, tx, args);
            if (args.requestId === e.requestId) {
              reached.resolve();
              await release.promise;
            }
            return res;
          };

          try {
            const pendingScan = sendEnvelope(e);
            await reached.promise;
            const revokeRes = await apiJson(
              `checkins/camera/v2/stations/${e.stationId}/revoke`,
              {
                method: 'POST',
                token: e.envDesk.tokens.accessToken,
                body: { reason: 'Revoke during uncommitted durable write' },
              },
            );
            assert.equal(revokeRes.status, 200);
            release.resolve();

            const scanRes = await pendingScan;
            assert.equal(scanRes.status, 401);
            assert.equal(
              await db.client.checkin.count({ where: { memberId: member.id } }),
              0,
              'Checkin must roll back when station is revoked before commit permit acquisition',
            );
            const quota = await db.client.subscriptionQuota.findFirstOrThrow({
              where: { subscription: { memberId: member.id } },
            });
            assert.equal(quota.used, 0);
          } finally {
            release.resolve();
            faceEnrollmentV2.saveDurableOperationInTx = origSave;
          }
        }

        // 6b. Finding 1B: Deferred $transaction callback return AFTER acquireScanCommitPermitInTx
        //     serializes desk revoke, pairing replacement, and phone disconnect behind PostgreSQL COMMIT!
        for (const invalidationKind of ['REVOKE', 'REPLACE', 'DISCONNECT']) {
          const axis =
            invalidationKind === 'REVOKE'
              ? 476
              : invalidationKind === 'REPLACE'
                ? 480
                : 484;
          const { member } = await createSubscribedScanSubject(
            `Reg Commit Permit ${invalidationKind}`,
            makePersonSampleTriplet(axis),
          );
          const stId = `reg-permit-${invalidationKind.toLowerCase()}`;
          const reqId = `pscn_permit_${invalidationKind.toLowerCase()}_01`;
          const e = await createScanEnvelope(stId, reqId);
          fakeAi.enqueue([
            { status: 'OK', embedding: makeBasisVector512(axis) },
          ]);

          const enteredFinalCommit = createDeferred();
          const releaseFinalCommit = createDeferred();
          const origProcess = faceScanV2.processPhoneScan;
          faceScanV2.processPhoneScan = async function (scanParams) {
            if (scanParams.requestId === reqId) {
              return origProcess.call(this, {
                ...scanParams,
                hooks: {
                  ...(scanParams.hooks ?? {}),
                  onAfterFinalGuardsBeforeTransactionReturn: async () => {
                    enteredFinalCommit.resolve();
                    await releaseFinalCommit.promise;
                  },
                },
              });
            }
            return origProcess.call(this, scanParams);
          };

          try {
            const pendingScan = sendEnvelope(e);
            await enteredFinalCommit.promise;

            let invalidationSettled = false;
            const pendingInvalidation = (
              invalidationKind === 'REVOKE'
                ? apiJson(`checkins/camera/v2/stations/${stId}/revoke`, {
                    method: 'POST',
                    token: e.envDesk.tokens.accessToken,
                    body: {
                      reason: 'Revoke during final COMMIT critical section',
                    },
                  })
                : invalidationKind === 'REPLACE'
                  ? apiJson(`checkins/camera/v2/stations/${stId}/pairings`, {
                      method: 'POST',
                      token: e.envDesk.tokens.accessToken,
                      body: {
                        purpose: CameraGrantPurpose.SCAN,
                        replaceExisting: true,
                      },
                    })
                  : apiJson('checkins/camera/v2/phone/disconnect', {
                      method: 'POST',
                      token: e.envPhone.tokens.accessToken,
                      headers: { [CAMERA_GRANT_HEADER]: e.grant.grantToken },
                      body: { stationId: stId, deviceId: e.deviceId },
                    })
            ).then((r) => {
              invalidationSettled = true;
              return r;
            });

            await new Promise((r) => setTimeout(r, 60));
            assert.equal(
              invalidationSettled,
              false,
              `${invalidationKind} must wait behind an already-authorized commit permit until COMMIT finishes`,
            );

            releaseFinalCommit.resolve();
            const [scanRes, invRes] = await Promise.all([
              pendingScan,
              pendingInvalidation,
            ]);

            assert.equal(scanRes.status, 200);
            assert.equal(scanRes.body.checkinStatus, CheckinStatus.ACCEPTED);
            assert.equal(
              invalidationKind === 'REPLACE' ? invRes.status : invRes.status,
              invalidationKind === 'REPLACE' ? 201 : 200,
            );
            assert.equal(
              await db.client.checkin.count({ where: { memberId: member.id } }),
              1,
            );

            // Subsequent challenge/scan with old grant is now rejected 401
            const afterCh = await apiJson(
              'checkins/camera/v2/phone/challenges',
              {
                method: 'POST',
                token: e.envPhone.tokens.accessToken,
                headers: { [CAMERA_GRANT_HEADER]: e.grant.grantToken },
                body: {
                  stationId: stId,
                  deviceId: e.deviceId,
                  purpose: CameraGrantPurpose.SCAN,
                },
              },
            );
            assert.equal(afterCh.status, 401);
          } finally {
            releaseFinalCommit.resolve();
            faceScanV2.processPhoneScan = origProcess;
          }
        }

        // 6c. Finding 1C: PostgreSQL FOR SHARE row locks serialize concurrent session logout behind scan COMMIT
        {
          const { desk: tempDesk, phone: tempPhone } =
            await createDedicatedStaffPair('forshare');
          const tempPhoneSid = JSON.parse(
            Buffer.from(
              tempPhone.tokens.accessToken.split('.')[1],
              'base64url',
            ).toString('utf8'),
          ).sid;

          const { member } = await createSubscribedScanSubject(
            'Reg Session FOR SHARE Lock',
            makePersonSampleTriplet(488),
          );
          const stId = 'reg-session-for-share';
          const devId = 'dev_for_share_01';
          const grant = await pairStation(
            stId,
            CameraGrantPurpose.SCAN,
            tempDesk,
            tempPhone,
            devId,
          );
          const ch = await issueScanChallenge(
            stId,
            devId,
            tempPhone.tokens.accessToken,
            grant.grantToken,
          );
          const jpeg = await makeScanJpeg('#556677');
          fakeAi.enqueue([
            { status: 'OK', embedding: makeBasisVector512(488) },
          ]);

          const holdingRowLocks = createDeferred();
          const releaseRowLocks = createDeferred();
          const origProcess = faceScanV2.processPhoneScan;
          faceScanV2.processPhoneScan = async function (scanParams) {
            if (scanParams.requestId === 'pscn_for_share_logout_01') {
              return origProcess.call(this, {
                ...scanParams,
                hooks: {
                  onBeforeTransactionCommit: async () => {
                    holdingRowLocks.resolve();
                    await releaseRowLocks.promise;
                  },
                },
              });
            }
            return origProcess.call(this, scanParams);
          };

          try {
            const pendingScan = postMultipartViaNextProxy(
              ['checkins', 'camera', 'v2', 'scan'],
              buildScanFormData({
                stationId: stId,
                deviceId: devId,
                requestId: 'pscn_for_share_logout_01',
                challengeToken: ch.challengeToken,
                jpegBuffer: jpeg,
              }),
              {
                token: tempPhone.tokens.accessToken,
                cameraGrant: grant.grantToken,
              },
            );

            await holdingRowLocks.promise;

            let sessionDeleteDone = false;
            const deleteSessionPromise = db.client.authSession
              .delete({ where: { id: tempPhoneSid } })
              .then(() => {
                sessionDeleteDone = true;
              });

            await new Promise((r) => setTimeout(r, 60));
            assert.equal(
              sessionDeleteDone,
              false,
              'DELETE FROM auth_sessions must block on FOR SHARE lock while scan transaction is committing',
            );

            releaseRowLocks.resolve();
            const [scanRes] = await Promise.all([
              pendingScan,
              deleteSessionPromise,
            ]);

            assert.equal(scanRes.status, 200);
            assert.equal(scanRes.body.checkinStatus, CheckinStatus.ACCEPTED);
            assert.equal(
              await db.client.checkin.count({ where: { memberId: member.id } }),
              1,
            );
          } finally {
            releaseRowLocks.resolve();
            faceScanV2.processPhoneScan = origProcess;
          }
        }

        // 6d. Finding 2: Gallery mutations after scoring (new other member, replacement of other member, legacy photo)
        {
          // Case I: New other member B makes query ambiguous (margin 0.01 < 0.08)
          const q = makeBasisVector512(492);
          const vecA = new Array(512).fill(0);
          vecA[492] = 0.6;
          vecA[493] = 0.8;
          const vecB = new Array(512).fill(0);
          vecB[492] = 0.59;
          vecB[494] = Math.sqrt(1 - 0.59 * 0.59);

          const { member: candA } = await createSubscribedScanSubject(
            'Reg Gallery Epoch Cand A',
            [vecA, vecA, vecA],
          );
          const candB = await createTestMember('Reg Gallery Epoch Cand B');
          const e1 = await createScanEnvelope(
            'reg-gallery-new-other',
            'pscn_gallery_new_other_01',
          );
          fakeAi.enqueue([{ status: 'OK', embedding: q }]);

          const origProcess = faceScanV2.processPhoneScan;
          faceScanV2.processPhoneScan = async function (scanParams) {
            if (scanParams.requestId === e1.requestId) {
              return origProcess.call(this, {
                ...scanParams,
                hooks: {
                  onBeforeTransactionLock: async () => {
                    await enrollMemberThreeSamples(candB.id, [
                      vecB,
                      vecB,
                      vecB,
                    ]);
                  },
                },
              });
            }
            return origProcess.call(this, scanParams);
          };
          try {
            const res1 = await sendEnvelope(e1);
            assert.equal(res1.status, 200);
            assert.equal(
              res1.body.outcome,
              FaceRecognitionOutcomeCode.AMBIGUOUS_MATCH,
            );
            assert.equal(res1.body.checkinStatus, null);
            assert.equal(
              await db.client.checkin.count({ where: { memberId: candA.id } }),
              0,
            );
          } finally {
            faceScanV2.processPhoneScan = origProcess;
          }

          // Case II: Replacement of existing other member C makes query ambiguous (margin 0.02 < 0.08)
          const q2 = makeBasisVector512(496);
          const vecD = new Array(512).fill(0);
          vecD[496] = 0.61;
          vecD[497] = Math.sqrt(1 - 0.61 * 0.61);
          const vecCInitial = makeBasisVector512(498);
          const vecCReplaced = new Array(512).fill(0);
          vecCReplaced[496] = 0.59;
          vecCReplaced[499] = Math.sqrt(1 - 0.59 * 0.59);

          const { member: candD } = await createSubscribedScanSubject(
            'Reg Gallery Replace Winner D',
            [vecD, vecD, vecD],
          );
          const candC = await createTestMember('Reg Gallery Replace Other C');
          await enrollMemberThreeSamples(candC.id, [
            vecCInitial,
            vecCInitial,
            vecCInitial,
          ]);

          const e2 = await createScanEnvelope(
            'reg-gallery-replace-other',
            'pscn_gallery_replace_other_01',
          );
          fakeAi.enqueue([{ status: 'OK', embedding: q2 }]);

          faceScanV2.processPhoneScan = async function (scanParams) {
            if (scanParams.requestId === e2.requestId) {
              return origProcess.call(this, {
                ...scanParams,
                hooks: {
                  onBeforeTransactionLock: async () => {
                    await enrollMemberThreeSamples(candC.id, [
                      vecCReplaced,
                      vecCReplaced,
                      vecCReplaced,
                    ]);
                  },
                },
              });
            }
            return origProcess.call(this, scanParams);
          };
          try {
            const res2 = await sendEnvelope(e2);
            assert.equal(res2.status, 200);
            assert.equal(
              res2.body.outcome,
              FaceRecognitionOutcomeCode.AMBIGUOUS_MATCH,
            );
            assert.equal(res2.body.checkinStatus, null);
            assert.equal(
              await db.client.checkin.count({ where: { memberId: candD.id } }),
              0,
            );
          } finally {
            faceScanV2.processPhoneScan = origProcess;
          }

          // Case III: Unindexed legacy photo added between scoring and transaction lock -> INDEX_NOT_READY, 0 checkins
          const q3 = makeBasisVector512(500);
          const { member: candE } = await createSubscribedScanSubject(
            'Reg Gallery Legacy Block E',
            makePersonSampleTriplet(500),
          );
          const legacyOther = await createTestMember(
            'Reg Legacy Unindexed Other',
          );
          const e3 = await createScanEnvelope(
            'reg-gallery-legacy-mut',
            'pscn_gallery_legacy_mut_01',
          );
          fakeAi.enqueue([{ status: 'OK', embedding: q3 }]);

          faceScanV2.processPhoneScan = async function (scanParams) {
            if (scanParams.requestId === e3.requestId) {
              return origProcess.call(this, {
                ...scanParams,
                hooks: {
                  onBeforeTransactionLock: async () => {
                    await db.client.memberProfile.update({
                      where: { id: legacyOther.id },
                      data: {
                        idPhotoUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
                        facePhotoVersion: 'a'.repeat(32),
                      },
                    });
                  },
                },
              });
            }
            return origProcess.call(this, scanParams);
          };
          try {
            const res3 = await sendEnvelope(e3);
            assert.equal(res3.status, 200);
            assert.equal(
              res3.body.outcome,
              FaceRecognitionOutcomeCode.INDEX_NOT_READY,
            );
            assert.equal(res3.body.checkinStatus, null);
            assert.equal(
              await db.client.checkin.count({ where: { memberId: candE.id } }),
              0,
            );
          } finally {
            faceScanV2.processPhoneScan = origProcess;
            await db.client.memberProfile.update({
              where: { id: legacyOther.id },
              data: { idPhotoUrl: null, facePhotoVersion: null },
            });
            identityIndex.markReadinessDirty();
          }
        }

        // 6e. Finding 3: Replay after member consent revocation refuses positive acknowledgement across BOTH in-memory and durable replay
        {
          const { member } = await createSubscribedScanSubject(
            'Reg Consent Replay Member',
            makePersonSampleTriplet(504),
          );
          const e = await createScanEnvelope(
            'reg-consent-replay-st',
            'pscn_consent_replay_01',
          );
          fakeAi.enqueue([
            { status: 'OK', embedding: makeBasisVector512(504) },
          ]);

          const first = await sendEnvelope(e);
          assert.equal(first.status, 200);
          assert.equal(first.body.checkinStatus, CheckinStatus.ACCEPTED);

          // Revoke member's face enrollment via HTTP
          const revokeFace = await apiJson(
            `members/${member.id}/face-enrollment/revoke`,
            {
              method: 'POST',
              token: staffDesk.tokens.accessToken,
              body: {
                reason: 'Member withdrew biometric consent',
                idempotencyKey: 'reg_revoke_consent_01',
              },
            },
          );
          assert.equal(revokeFace.status, 200);

          // Completed in-memory replay -> refused 409 SCAN_REPLAY_CONSENT_REVOKED, historical checkin preserved!
          const memReplay = await sendEnvelope(e);
          assert.equal(memReplay.status, 409);
          assert.equal(
            memReplay.body.code,
            FaceScanErrorCode.SCAN_REPLAY_CONSENT_REVOKED,
          );
          assert.equal(memReplay.body.checkinStatus, undefined);

          // Durable DB replay (re-paired station + fresh challenge, same requestId + frame) -> also refused 409!
          const freshGrant = await pairStation(
            e.stationId,
            CameraGrantPurpose.SCAN,
            e.envDesk,
            e.envPhone,
            e.deviceId,
          );
          const freshCh = await issueScanChallenge(
            e.stationId,
            e.deviceId,
            e.envPhone.tokens.accessToken,
            freshGrant.grantToken,
          );
          const durableReplay = await postMultipartViaNextProxy(
            ['checkins', 'camera', 'v2', 'scan'],
            buildScanFormData({
              stationId: e.stationId,
              deviceId: e.deviceId,
              requestId: e.requestId,
              challengeToken: freshCh.challengeToken,
              jpegBuffer: e.jpeg,
            }),
            {
              token: e.envPhone.tokens.accessToken,
              cameraGrant: freshGrant.grantToken,
            },
          );
          assert.equal(durableReplay.status, 409);
          assert.equal(
            durableReplay.body.code,
            FaceScanErrorCode.SCAN_REPLAY_CONSENT_REVOKED,
          );
          assert.equal(
            await db.client.faceEnrollment.count({
              where: { memberId: member.id, status: 'ACTIVE' },
            }),
            0,
          );
          assert.equal(
            await db.client.checkin.count({ where: { memberId: member.id } }),
            1,
            'Original committed business checkin row must remain intact',
          );
        }

        // 6f. Finding 4 end-to-end: Repeated TCP response loss beyond 60s anti-passback + recovery produces 1 checkin & 1 quota used
        {
          const { desk: lossDesk, phone: lossPhone } =
            await createDedicatedStaffPair('tcploss');
          const { member } = await createSubscribedScanSubject(
            'Reg TCP Loss Recovery Member',
            makePersonSampleTriplet(508),
          );
          const stId = 'reg-tcp-loss-recovery';
          const devId = 'dev_tcp_loss_01';
          const grant = await pairStation(
            stId,
            CameraGrantPurpose.SCAN,
            lossDesk,
            lossPhone,
            devId,
          );
          const jpeg = await makeScanJpeg('#667788');
          fakeAi.enqueue([
            { status: 'OK', embedding: makeBasisVector512(508) },
          ]);

          // Real TCP proxy that forwards request to Nest, lets Nest commit, then destroys TCP response socket 3 times!
          let dropNextResponses = 3;
          const apiPort = Number(new URL(base).port);
          const dropProxy = net.createServer((clientSock) => {
            const upstream = net.connect(apiPort, '127.0.0.1');
            clientSock.pipe(upstream);
            upstream.once('data', (chunk) => {
              if (dropNextResponses > 0) {
                dropNextResponses -= 1;
                upstream.destroy();
                clientSock.destroy();
                return;
              }
              clientSock.write(chunk);
              upstream.pipe(clientSock);
            });
            upstream.on('error', () => clientSock.destroy());
            clientSock.on('error', () => upstream.destroy());
          });
          await new Promise((resolve) =>
            dropProxy.listen(0, '127.0.0.1', resolve),
          );
          const dropPort = dropProxy.address().port;
          const dropNextProxy = loadNextProxyRoute(
            `http://127.0.0.1:${dropPort}/api`,
          );

          const loopModPath = path.join(
            WEB_ROOT,
            'src/features/checkins/phone-face-scan-loop.ts',
          );
          const captureModPath = path.join(
            WEB_ROOT,
            'src/features/checkins/phone-enrollment-capture.ts',
          );
          const transpileWeb = (fp) =>
            ts.transpileModule(fs.readFileSync(fp, 'utf8'), {
              compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022,
              },
            }).outputText;

          const capExports = {};
          vm.runInNewContext(transpileWeb(captureModPath), {
            exports: capExports,
            module: { exports: capExports },
            require: (id) =>
              id === '@gym/contracts' ? require('@gym/contracts') : require(id),
            Blob,
            URL,
            Uint8Array,
            Uint8ClampedArray,
            Float32Array,
            Error,
            TypeError,
            Math,
            Number,
            Promise,
            setTimeout,
            clearTimeout,
          });
          const loopExports = {};
          vm.runInNewContext(transpileWeb(loopModPath), {
            exports: loopExports,
            module: { exports: loopExports },
            require: (id) => {
              if (id === '@gym/contracts') return require('@gym/contracts');
              if (id === './phone-enrollment-capture') return capExports;
              return require(id);
            },
            Blob,
            File: globalThis.File,
            FormData,
            AbortController,
            Uint8Array,
            Float32Array,
            Error,
            TypeError,
            Date,
            Math,
            Number,
            Set,
            Map,
            Promise,
            crypto: require('node:crypto').webcrypto,
            setTimeout,
            clearTimeout,
          });

          let virtualNow = Date.now();
          let mintedSeq = 0;
          const seenReqIds = [];

          const phoneController =
            loopExports.createAutomaticPhoneScanController({
              stationId: stId,
              deviceId: devId,
              getVideo: () => ({
                readyState: 4,
                videoWidth: 720,
                videoHeight: 960,
                ended: false,
              }),
              captureFrame: async () => ({
                blob: new Blob([jpeg], { type: 'image/jpeg' }),
                byteLength: jpeg.byteLength,
                width: 720,
                height: 960,
                qualityUsed: 0.85,
                sharpnessScore: 30,
                meanLuma: 110,
                lumaGrid: new Float32Array(64).fill(110),
              }),
              issueChallenge: async () =>
                issueScanChallenge(
                  stId,
                  devId,
                  lossPhone.tokens.accessToken,
                  grant.grantToken,
                ),
              submitScanMultipart: async (fd) => {
                seenReqIds.push(fd.get('requestId'));
                const serialized = new Response(fd);
                const ct = serialized.headers.get('content-type');
                const buf = Buffer.from(await serialized.arrayBuffer());
                const nextReq = new NextRequest(
                  'https://gym.local/api/gym/checkins/camera/v2/scan',
                  {
                    method: 'POST',
                    headers: {
                      'content-type': ct,
                      'content-length': String(buf.byteLength),
                      authorization: `Bearer ${lossPhone.tokens.accessToken}`,
                      [CAMERA_GRANT_HEADER]: grant.grantToken,
                    },
                    body: buf,
                  },
                );
                const res = await dropNextProxy.POST(nextReq, {
                  params: Promise.resolve({
                    path: ['checkins', 'camera', 'v2', 'scan'],
                  }),
                });
                const body = await res.json().catch(() => null);
                if (!res.ok) {
                  // Next proxy returns 502 when upstream TCP socket drops!
                  throw Object.assign(
                    new Error(body?.message ?? `HTTP ${res.status}`),
                    {
                      name: 'ApiError',
                      status: res.status,
                      details: body,
                    },
                  );
                }
                return body;
              },
              onStatusChange: () => undefined,
              onGrantInvalidated: () => {
                throw new Error('Grant must not be invalidated on TCP drop');
              },
              now: () => virtualNow,
              scheduleTimer: () => 1,
              clearScheduledTimer: () => undefined,
              createRequestId: () => `pscn_e2e_drop_${++mintedSeq}`,
            });

          try {
            // 4 ticks while TCP responses are dropped -> 3 attempts with pscn_e2e_drop_1, then halted!
            for (let i = 0; i < 4; i++) {
              await phoneController.runSingleTickForTest();
              virtualNow += 20_000;
            }
            assert.equal(new Set(seenReqIds).size, 1);
            assert.equal(phoneController.isHaltedByUncertainty(), true);

            // DB already committed Checkin #1 on attempt 1; move checkedInAt back 75s (> 60s anti-passback!)
            // so a fresh request WOULD have charged a second session if phone had minted pscn_e2e_drop_2!
            const committedRow = await db.client.checkin.findFirstOrThrow({
              where: { memberId: member.id },
            });
            await db.client.checkin.update({
              where: { id: committedRow.id },
              data: { checkedInAt: new Date(Date.now() - 75_000) },
            });

            // Network recovers (`dropNextResponses === 0`) -> retryUnresolvedOperation resolves original checkin!
            const recoveredOk =
              await phoneController.retryUnresolvedOperation();
            assert.equal(recoveredOk, true);
            assert.equal(new Set(seenReqIds).size, 1);
            assert.equal(
              await db.client.checkin.count({ where: { memberId: member.id } }),
              1,
              'Must NOT create a second checkin after >60s response-loss recovery',
            );
            const quotaAfter =
              await db.client.subscriptionQuota.findFirstOrThrow({
                where: { subscription: { memberId: member.id } },
              });
            assert.equal(quotaAfter.used, 0);
          } finally {
            phoneController.stopAndAbort();
            await new Promise((resolve) => dropProxy.close(resolve));
          }
        }

        // 6g. Unmatched durable operation record TTL/cap bounds & matched business idempotency preservation
        {
          const matchedCountBefore =
            await db.client.faceEnrollmentOperationRecord.count({
              where: {
                operation: 'PHONE_SCAN_CHECKIN_V2',
                memberId: { not: null },
              },
            });
          assert.ok(matchedCountBefore >= 4);

          // Seed 260 synthetic unmatched rows in face_enrollment_operation_records, then run 1 NO_FACE scan
          const nowDate = new Date();
          await db.client.faceEnrollmentOperationRecord.createMany({
            data: Array.from({ length: 260 }, (_, idx) => ({
              operation: 'PHONE_SCAN_CHECKIN_V2',
              requestId: `pscn_seed_unmatched_${idx}_${randomBytes(3).toString('hex')}`,
              actorId: staffDesk.user.id,
              payloadDigest: '0'.repeat(64),
              memberId: null,
              enrollmentId: null,
              responseStatus: 200,
              responseBody: {
                kind: 'UNMATCHED',
                stationId: 'reg-cap-station',
                outcome: 'NO_FACE',
                reasonCode: 'NO_FACE',
                message: 'seed',
                evaluatedAt: nowDate.toISOString(),
              },
              expiresAt: new Date(nowDate.getTime() + 180_000),
            })),
          });

          const eCap = await createScanEnvelope(
            'reg-cap-station',
            'pscn_cap_trigger_01',
          );
          fakeAi.enqueue([{ status: 'NO_FACE' }]);
          const capRes = await sendEnvelope(eCap);
          assert.equal(capRes.status, 200);

          const unmatchedAfter =
            await db.client.faceEnrollmentOperationRecord.count({
              where: {
                operation: 'PHONE_SCAN_CHECKIN_V2',
                memberId: null,
                enrollmentId: null,
              },
            });
          assert.ok(
            unmatchedAfter <= FACE_PHONE_SCAN_SPEC.maxUnmatchedDurableRecords,
            `Unmatched durable records (${unmatchedAfter}) must be capped at ${FACE_PHONE_SCAN_SPEC.maxUnmatchedDurableRecords}`,
          );

          const matchedCountAfter =
            await db.client.faceEnrollmentOperationRecord.count({
              where: {
                operation: 'PHONE_SCAN_CHECKIN_V2',
                memberId: { not: null },
              },
            });
          assert.equal(
            matchedCountAfter,
            matchedCountBefore,
            'Pruning unmatched scan records must NEVER delete matched business idempotency rows',
          );
        }
      },
    );

    await t.test(
      '5. Packaged real Python buffalo_m ONNX provider end-to-end scan smoke (runtime integration only, no biometric accuracy claim)',
      { timeout: 90000 },
      async () => {
        if (
          !fs.existsSync(LOCAL_POC_PYTHON) ||
          !fs.existsSync(LOCAL_POC_MODEL_DIR) ||
          !fs.existsSync(DEMO_SAMPLE_IMAGE)
        ) {
          return;
        }

        const realProvider = new PythonBuffaloMEmbeddingProvider({
          get(key) {
            const map = {
              FACE_V2_ENABLED: 'true',
              FACE_V2_PYTHON_PATH: LOCAL_POC_PYTHON,
              FACE_V2_MODEL_DIR: LOCAL_POC_MODEL_DIR,
              FACE_V2_WARMUP_ON_BOOT: 'false',
              FACE_V2_INFERENCE_TIMEOUT_MS: '20000',
              FACE_V2_STARTUP_TIMEOUT_MS: '60000',
            };
            return map[key];
          },
        });

        try {
          await realProvider.warmup();
          faceScanV2.embeddingProvider = realProvider;

          // Prepare 3 enrollment samples from local fixture Person A (same crop family as P4 smoke)
          const s1 = await sharp(DEMO_SAMPLE_IMAGE)
            .extract({ left: 713, top: 300, width: 450, height: 600 })
            .resize(720, 960, { fit: 'cover' })
            .jpeg({ quality: 85 })
            .toBuffer();
          const s2 = await sharp(DEMO_SAMPLE_IMAGE)
            .extract({ left: 700, top: 292, width: 465, height: 620 })
            .modulate({ brightness: 1.04 })
            .resize(720, 960, { fit: 'cover' })
            .jpeg({ quality: 83 })
            .toBuffer();
          const s3 = await sharp(DEMO_SAMPLE_IMAGE)
            .extract({ left: 724, top: 308, width: 440, height: 586 })
            .modulate({ brightness: 0.96 })
            .resize(720, 960, { fit: 'cover' })
            .jpeg({ quality: 82 })
            .toBuffer();

          const [a1, a2, a3] = await Promise.all([
            realProvider.analyzeSampleJpeg(s1),
            realProvider.analyzeSampleJpeg(s2),
            realProvider.analyzeSampleJpeg(s3),
          ]);
          assert.equal(a1.status, 'OK');
          assert.equal(a2.status, 'OK');
          assert.equal(a3.status, 'OK');

          const smokeMember = await createTestMember('Real ONNX Smoke Member');
          await apiJson('subscriptions', {
            method: 'POST',
            token: adminDesk.tokens.accessToken,
            body: {
              memberId: smokeMember.id,
              planId: unlimitedPlan.id,
              paymentStatus: 'PAID',
            },
          });
          const smokeEnrollment = await enrollMemberThreeSamples(
            smokeMember.id,
            [a1.embedding, a2.embedding, a3.embedding],
          );

          const stSmoke = 'p5-onnx-smoke-st';
          const devSmoke = 'dev_onnx_smoke_01';
          const { desk: smokeDesk, phone: smokePhone } =
            await createDedicatedStaffPair('onnxsmoke');
          const gSmoke = await pairStation(
            stSmoke,
            CameraGrantPurpose.SCAN,
            smokeDesk,
            smokePhone,
            devSmoke,
          );

          // Slightly re-framed query JPEG of Person A
          const queryPersonA = await sharp(DEMO_SAMPLE_IMAGE)
            .extract({ left: 708, top: 296, width: 455, height: 606 })
            .resize(720, 960, { fit: 'cover' })
            .jpeg({ quality: 84 })
            .toBuffer();
          const chMatch = await issueScanChallenge(
            stSmoke,
            devSmoke,
            smokePhone.tokens.accessToken,
            gSmoke.grantToken,
          );
          const matchSmokeRes = await postMultipartViaNextProxy(
            ['checkins', 'camera', 'v2', 'scan'],
            buildScanFormData({
              stationId: stSmoke,
              deviceId: devSmoke,
              requestId: 'pscn_real_onnx_match_01',
              challengeToken: chMatch.challengeToken,
              jpegBuffer: queryPersonA,
            }),
            {
              token: smokePhone.tokens.accessToken,
              cameraGrant: gSmoke.grantToken,
            },
          );
          assert.equal(matchSmokeRes.status, 200);
          assert.equal(
            matchSmokeRes.body.outcome,
            FaceRecognitionOutcomeCode.MATCHED_MEMBER,
          );
          assert.equal(
            matchSmokeRes.body.checkinStatus,
            CheckinStatus.ACCEPTED,
          );
          assert.equal(matchSmokeRes.body.memberCode, smokeMember.memberCode);

          const smokeCheckinRow = await db.client.checkin.findFirstOrThrow({
            where: { memberId: smokeMember.id },
          });
          assert.equal(
            smokeCheckinRow.verificationSource,
            CheckinVerificationSource.FACE_SERVER_VERIFIED,
          );
          assert.equal(
            smokeCheckinRow.verifiedEnrollmentId,
            smokeEnrollment.id,
          );

          // Multi-face group image -> MULTIPLE_FACES, zero new checkins
          const multiFaceGroup = await sharp(DEMO_SAMPLE_IMAGE)
            .resize(960, 640, { fit: 'inside' })
            .jpeg({ quality: 84 })
            .toBuffer();
          const chMulti = await issueScanChallenge(
            stSmoke,
            devSmoke,
            smokePhone.tokens.accessToken,
            gSmoke.grantToken,
          );
          const multiSmokeRes = await postMultipartViaNextProxy(
            ['checkins', 'camera', 'v2', 'scan'],
            buildScanFormData({
              stationId: stSmoke,
              deviceId: devSmoke,
              requestId: 'pscn_real_onnx_multi_01',
              challengeToken: chMulti.challengeToken,
              jpegBuffer: multiFaceGroup,
            }),
            {
              token: smokePhone.tokens.accessToken,
              cameraGrant: gSmoke.grantToken,
            },
          );
          assert.equal(multiSmokeRes.status, 200);
          assert.equal(
            multiSmokeRes.body.outcome,
            FaceRecognitionOutcomeCode.MULTIPLE_FACES,
          );
          assert.equal(multiSmokeRes.body.checkinStatus, null);
        } finally {
          faceScanV2.embeddingProvider = fakeAi;
          await realProvider.onModuleDestroy();
        }
      },
    );
  },
);
