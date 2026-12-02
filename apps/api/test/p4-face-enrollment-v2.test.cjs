require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Blob } = require('node:buffer');
const { spawn } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const { AbortSignal, FormData, Headers, Response } = globalThis;
const sharp = require('sharp');
const { NestFactory } = require('@nestjs/core');
const { JwtService } = require('@nestjs/jwt');
const { ConfigService } = require('@nestjs/config');
const {
  CAMERA_GRANT_HEADER,
  CameraGrantPurpose,
  CameraStationErrorCode,
  EnrollmentCapturePose,
  EnrollmentCaptureTargetType,
  FACE_ENROLLMENT_MODEL_SPEC,
  FACE_STORAGE_RETENTION_POLICY,
  FaceEnrollmentDraftStatus,
  FaceEnrollmentErrorCode,
  FaceEnrollmentStatus,
  FaceStorageErrorCode,
  FaceStorageObjectStatus,
} = require('@gym/contracts');
const { setupApp } = require('../dist/config/setup-app');
const { DatabaseService } = require('../dist/modules/database/database.module');
const { JWT_ISSUER, JWT_AUDIENCE } = require('../dist/common/constants/auth');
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
const { MembersService } = require('../dist/modules/members/members.service');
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

/**
 * Generates 3 slightly varied 512-D unit-L2 vectors around a person's basis axis
 * so intra-batch pairwise cosine is ~0.98 while distinct axes have cosine ~0.0.
 */
function makePersonSampleTriplet(axisIndex) {
  return [
    makeBasisVector512(axisIndex, (axisIndex + 1) % 512, 0.08),
    makeBasisVector512(axisIndex, (axisIndex + 2) % 512, 0.08),
    makeBasisVector512(axisIndex, (axisIndex + 3) % 512, 0.08),
  ];
}

/**
 * Generates 3 consistent sample vectors whose centroid has exact target cosine `cosTarget`
 * against pure `makeBasisVector512(targetAxis)` (used to test grey-zone [0.44, 0.52) ambiguity).
 */
function makeCorrelatedTriplet(targetAxis, orthogonalAxis, cosTarget) {
  const sinPart = Math.sqrt(Math.max(0, 1 - cosTarget * cosTarget));
  const base = new Array(512).fill(0);
  base[targetAxis % 512] = cosTarget;
  base[orthogonalAxis % 512] = sinPart;
  const jitter = (axis, w) => {
    const copy = [...base];
    copy[axis % 512] += w;
    return normalizeFaceEmbedding512(copy);
  };
  return [
    jitter(orthogonalAxis + 5, 0.02),
    jitter(orthogonalAxis + 6, 0.02),
    jitter(orthogonalAxis + 7, 0.02),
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

class ControllableEmbeddingProvider {
  constructor() {
    this.queue = [];
    this.defaultTriplet = makePersonSampleTriplet(10);
    this.callCounter = 0;
    this.onAnalyzeHook = null;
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
    if (this.onAnalyzeHook) {
      await this.onAnalyzeHook(this.callCounter, jpegBytes);
    }
    const meta = await sharp(jpegBytes).metadata();
    const idx = this.callCounter++;
    const nextItem =
      this.queue.length > 0
        ? this.queue.shift()
        : {
            status: 'OK',
            embedding: this.defaultTriplet[idx % 3],
          };

    if (typeof nextItem === 'function') {
      return nextItem(meta, idx);
    }
    if (nextItem.throwError) {
      throw nextItem.throwError;
    }

    const status = nextItem.status ?? 'OK';
    return {
      status,
      faceCount: status === 'NO_FACE' ? 0 : status === 'MULTI_FACE' ? 2 : 1,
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
      quality:
        status === 'OK'
          ? {
              detScore: nextItem.detScore ?? 0.94,
              bboxWidthPx: nextItem.bboxWidthPx ?? 240,
              bboxHeightPx: nextItem.bboxHeightPx ?? 310,
              faceAreaRatio: 0.11,
              alignedLaplacianVar: nextItem.alignedLaplacianVar ?? 140,
              headRollDeg: 2.5,
              yawEyeRatio: 0.48,
              estimatedPose: EnrollmentCapturePose.FRONT,
            }
          : null,
      embedding: status === 'OK' ? nextItem.embedding : null,
    };
  }
}

test('P4 End-to-End Integration: Next proxy multipart, RBAC, tampering, mid-flight invalidation, global concurrency, P3 cleanup races, replay, and versioned index', async (t) => {
  const cluster = await localPostgres();
  t.after(async () => {
    await cluster.stop();
  });

  assert.equal(new URL(cluster.url).hostname, '127.0.0.1');
  await runSeedOnCluster(cluster.url);

  const prevDbUrl = process.env.DATABASE_URL;
  const prevAccessSecret = process.env.JWT_ACCESS_SECRET;
  const prevRefreshSecret = process.env.JWT_REFRESH_SECRET;
  const prevStorageProvider = process.env.FACE_STORAGE_PROVIDER;
  const prevStorageBucket = process.env.FACE_STORAGE_BUCKET;
  process.env.DATABASE_URL = cluster.url;
  process.env.JWT_ACCESS_SECRET = randomBytes(48).toString('hex');
  process.env.JWT_REFRESH_SECRET = randomBytes(48).toString('hex');
  process.env.FACE_STORAGE_PROVIDER = 'local-fake';
  process.env.FACE_STORAGE_BUCKET = 'face-enrollments-private';

  // Require AppModule AFTER setting process.env.DATABASE_URL so ConfigModule.forRoot()
  // binds strictly to our disposable 127.0.0.1 PostgreSQL cluster.
  delete require.cache[require.resolve('../dist/app.module')];
  const { AppModule } = require('../dist/app.module');

  const fakeAi = new ControllableEmbeddingProvider();

  const app = await NestFactory.create(AppModule, {
    logger: ['error'],
  });
  setupApp(app);
  await app.listen(0, '127.0.0.1');

  t.after(async () => {
    await app.close();
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevAccessSecret === undefined) delete process.env.JWT_ACCESS_SECRET;
    else process.env.JWT_ACCESS_SECRET = prevAccessSecret;
    if (prevRefreshSecret === undefined) delete process.env.JWT_REFRESH_SECRET;
    else process.env.JWT_REFRESH_SECRET = prevRefreshSecret;
    if (prevStorageProvider === undefined)
      delete process.env.FACE_STORAGE_PROVIDER;
    else process.env.FACE_STORAGE_PROVIDER = prevStorageProvider;
    if (prevStorageBucket === undefined) delete process.env.FACE_STORAGE_BUCKET;
    else process.env.FACE_STORAGE_BUCKET = prevStorageBucket;
  });

  const base = await app.getUrl();
  const proxyRoute = loadNextProxyRoute(`${base}/api`);
  const db = app.get(DatabaseService);
  const jwt = app.get(JwtService);
  const config = app.get(ConfigService);
  assert.equal(
    new URL(config.getOrThrow('DATABASE_URL')).hostname,
    '127.0.0.1',
  );
  const accessSecret = config.getOrThrow('JWT_ACCESS_SECRET');
  const fakeStorage = app.get(PRIVATE_FACE_STORAGE_PORT);
  const stagingService = app.get(FaceStorageStagingService);
  const faceEnrollmentV2 = app.get(FaceEnrollmentV2Service);
  faceEnrollmentV2.embeddingProvider = fakeAi;
  const identityIndex = app.get(FaceIdentityIndexService);
  const membersService = app.get(MembersService);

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

  /**
   * Sends a realistic browser FormData request THROUGH the actual Next.js proxy `route.ts`
   * (`apps/web/src/app/api/gym/[...path]/route.ts`) -> live NestJS controller!
   */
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
    return {
      status: res.status,
      body: json,
      rawByteLength: rawBuffer.byteLength,
    };
  }

  const login = async (email, password) => {
    const res = await apiJson('auth/login', {
      method: 'POST',
      body: { email, password },
    });
    if (res.status !== 200) {
      const errText = await res.text();
      assert.equal(res.status, 200, `Login failed (${res.status}): ${errText}`);
    }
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

  async function issueEnrollChallenge(
    stationId,
    deviceId,
    captureSessionId,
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
        purpose: CameraGrantPurpose.ENROLL_CAPTURE,
        captureSessionId,
      },
    });
    assert.equal(res.status, 200);
    return res.json();
  }

  function makeEnrollmentFormData({
    stationId,
    deviceId,
    captureSessionId,
    requestId,
    challengeToken,
    sampleBuffers,
    poses = ['FRONT', 'LEFT_SLIGHT', 'RIGHT_SLIGHT'],
    extraFields = {},
  }) {
    const fd = new FormData();
    fd.append('stationId', stationId);
    fd.append('deviceId', deviceId);
    fd.append('captureSessionId', captureSessionId);
    fd.append('requestId', requestId);
    fd.append('challengeToken', challengeToken);
    if (poses !== null) {
      fd.append('poses', JSON.stringify(poses));
    }
    for (const [k, v] of Object.entries(extraFields)) {
      fd.append(k, v);
    }
    sampleBuffers.forEach((buf, idx) => {
      fd.append(
        'samples',
        new Blob([buf], { type: 'image/jpeg' }),
        `sample-${idx + 1}.jpg`,
      );
    });
    return fd;
  }

  const seededMember = await db.client.memberProfile.findFirstOrThrow({
    orderBy: { createdAt: 'asc' },
  });

  await t.test(
    '1. RBAC rejection (unauthenticated, MEMBER, TRAINER, PT), SCAN purpose isolation, and fail-closed /scan',
    async () => {
      assert.equal(
        (
          await apiJson('members/face-enrollment-drafts', {
            method: 'POST',
            body: { consentConfirmed: true },
          })
        ).status,
        401,
      );
      assert.equal(
        (await apiJson(`members/${seededMember.id}/face-enrollment`)).status,
        401,
      );

      const legacyPtToken = jwt.sign(
        {
          sub: trainerLogin.user.id,
          roles: ['PT'],
          type: 'access',
          sid: randomUUID(),
        },
        {
          secret: accessSecret,
          algorithm: 'HS256',
          expiresIn: '5m',
          issuer: JWT_ISSUER,
          audience: JWT_AUDIENCE,
        },
      );

      for (const tok of [
        memberLogin.tokens.accessToken,
        trainerLogin.tokens.accessToken,
        legacyPtToken,
      ]) {
        assert.equal(
          (
            await apiJson('members/face-enrollment-drafts', {
              method: 'POST',
              token: tok,
              body: { consentConfirmed: true },
            })
          ).status,
          403,
        );
        assert.equal(
          (
            await apiJson(`members/${seededMember.id}/face-enrollment`, {
              token: tok,
            })
          ).status,
          403,
        );
        assert.equal(
          (
            await apiJson(`members/${seededMember.id}/face-enrollment/revoke`, {
              method: 'POST',
              token: tok,
              body: {},
            })
          ).status,
          403,
        );

        const fd = new FormData();
        fd.append('stationId', 'rbac-station');
        const proxyRes = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
          fd,
          { token: tok },
        );
        assert.equal(proxyRes.status, 403);
      }

      // SCAN grant rejected on ENROLL_CAPTURE upload endpoint AND JSON /scan fails closed 415 multipart-required in P5
      const scanIssue = await apiJson(
        'checkins/camera/v2/stations/scan-only-st/pairings',
        {
          method: 'POST',
          token: staffDesk.tokens.accessToken,
          body: { purpose: CameraGrantPurpose.SCAN },
        },
      );
      const scanPairing = await scanIssue.json();
      const scanRedeem = await apiJson('checkins/camera/v2/pairings/redeem', {
        method: 'POST',
        token: staffPhone.tokens.accessToken,
        body: {
          stationId: 'scan-only-st',
          pairingCode: scanPairing.pairingCode,
          deviceId: 'dev_scan_0001',
        },
      });
      const scanGrant = await scanRedeem.json();

      const wrongPurposeUpload = await postMultipartViaNextProxy(
        ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
        new FormData(),
        {
          token: staffPhone.tokens.accessToken,
          cameraGrant: scanGrant.grantToken,
        },
      );
      assert.equal(wrongPurposeUpload.status, 403);
      assert.equal(
        wrongPurposeUpload.body.code,
        CameraStationErrorCode.CAMERA_GRANT_PURPOSE_MISMATCH,
      );

      const scanCheck = await apiJson('checkins/camera/v2/scan', {
        method: 'POST',
        token: staffPhone.tokens.accessToken,
        cameraGrant: scanGrant.grantToken,
        body: {
          stationId: 'scan-only-st',
          deviceId: 'dev_scan_0001',
          requestId: 'req_scan_00001',
          challengeToken: 'chl_placeholder_token_value_1234567890123456',
        },
      });
      assert.equal(scanCheck.status, 415);
      assert.equal(
        (await scanCheck.json()).code,
        FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
      );
    },
  );

  await t.test(
    '2. Missing/unmigrated legacy index fails closed with 503 FACE_INDEX_NOT_READY while optional no-photo registration stays healthy',
    async () => {
      // Seeded DB has members with external idPhotoUrl and zero v2 enrollments
      const stationId = 'legacy-guard-st';
      const deviceId = 'dev_iphone_legacy_01';
      const paired = await pairEnrollStation(
        stationId,
        staffDesk,
        staffPhone,
        deviceId,
      );

      const capRes = await apiJson(
        `checkins/camera/v2/stations/${stationId}/capture-sessions`,
        {
          method: 'POST',
          token: staffDesk.tokens.accessToken,
          body: {
            targetType: EnrollmentCaptureTargetType.EXISTING_MEMBER,
            memberId: seededMember.id,
            targetSampleCount: 3,
            consentConfirmed: true,
          },
        },
      );
      assert.equal(capRes.status, 201);
      const captureSession = await capRes.json();

      const challenge = await issueEnrollChallenge(
        stationId,
        deviceId,
        captureSession.captureSessionId,
        staffPhone.tokens.accessToken,
        paired.grantToken,
      );

      const samples = await Promise.all([
        makePortraitJpeg('#334455'),
        makePortraitJpeg('#354657'),
        makePortraitJpeg('#374859'),
      ]);
      fakeAi.enqueueSamples(
        makePersonSampleTriplet(1).map((embedding) => ({
          status: 'OK',
          embedding,
        })),
      );

      const checkinsBefore = await db.client.checkin.count();
      const uploadRes = await postMultipartViaNextProxy(
        ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
        makeEnrollmentFormData({
          stationId,
          deviceId,
          captureSessionId: captureSession.captureSessionId,
          requestId: 'penr_legacy_block_01',
          challengeToken: challenge.challengeToken,
          sampleBuffers: samples,
        }),
        {
          token: staffPhone.tokens.accessToken,
          cameraGrant: paired.grantToken,
        },
      );

      assert.equal(uploadRes.status, 503);
      assert.equal(
        uploadRes.body.code,
        FaceEnrollmentErrorCode.FACE_INDEX_NOT_READY,
      );
      assert.equal(await db.client.checkin.count(), checkinsBefore);
      assert.equal(await db.client.faceEnrollment.count(), 0);

      // Optional no-photo registration MUST still work cleanly
      const noPhotoRes = await apiJson('members', {
        method: 'POST',
        token: staffDesk.tokens.accessToken,
        body: {
          fullName: 'Hội Viên Không Chụp Ảnh',
          email: 'nophoto.p4@auragym.vn',
          phone: '0909123123',
        },
      });
      assert.equal(noPhotoRes.status, 201);
      const noPhotoMember = await noPhotoRes.json();
      assert.equal(noPhotoMember.idPhotoUrl, null);
    },
  );

  // Clear seeded external legacy photos on this disposable DB to enable clean v2 index tests
  await db.client.memberFaceDescriptor.deleteMany({});
  await db.client.memberProfile.updateMany({
    data: { idPhotoUrl: null, facePhotoVersion: null },
  });
  await identityIndex.rebuildFromDatabase();

  await t.test(
    '3. Actual Next proxy 3-image multipart (<2 MiB), over-limit 413, Base64 JSON 415, pixel-bomb/corrupt 400, target tampering, and consent checks',
    async () => {
      const stationId = 'proxy-boundary-st';
      const deviceId = 'dev_iphone_proxy_01';
      const paired = await pairEnrollStation(
        stationId,
        staffDesk,
        staffPhone,
        deviceId,
      );

      // 3a. Missing explicit consent rejected before mutation
      const unconsentedCap = await apiJson(
        `checkins/camera/v2/stations/${stationId}/capture-sessions`,
        {
          method: 'POST',
          token: staffDesk.tokens.accessToken,
          body: {
            targetType: EnrollmentCaptureTargetType.EXISTING_MEMBER,
            memberId: seededMember.id,
            targetSampleCount: 3,
          },
        },
      );
      assert.equal(unconsentedCap.status, 201);
      const unconsentedSession = await unconsentedCap.json();
      const unconsentedCh = await issueEnrollChallenge(
        stationId,
        deviceId,
        unconsentedSession.captureSessionId,
        staffPhone.tokens.accessToken,
        paired.grantToken,
      );
      const unconsentedUpload = await postMultipartViaNextProxy(
        ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
        makeEnrollmentFormData({
          stationId,
          deviceId,
          captureSessionId: unconsentedSession.captureSessionId,
          requestId: 'penr_unconsented_01',
          challengeToken: unconsentedCh.challengeToken,
          sampleBuffers: [await makePortraitJpeg('#223344')],
          poses: ['FRONT'],
        }),
        {
          token: staffPhone.tokens.accessToken,
          cameraGrant: paired.grantToken,
        },
      );
      assert.equal(unconsentedUpload.status, 400);
      assert.equal(
        unconsentedUpload.body.code,
        FaceEnrollmentErrorCode.CONSENT_REQUIRED,
      );

      // Open consented capture session
      const capRes = await apiJson(
        `checkins/camera/v2/stations/${stationId}/capture-sessions`,
        {
          method: 'POST',
          token: staffDesk.tokens.accessToken,
          body: {
            targetType: EnrollmentCaptureTargetType.EXISTING_MEMBER,
            memberId: seededMember.id,
            targetSampleCount: 3,
            consentConfirmed: true,
          },
        },
      );
      const captureSession = await capRes.json();

      // 3b. Base64 JSON rejected with 415
      const jsonAttempt = await apiJson(
        'checkins/camera/v2/phone/enrollments',
        {
          method: 'POST',
          token: staffPhone.tokens.accessToken,
          cameraGrant: paired.grantToken,
          body: {
            stationId,
            samplesBase64: ['data:image/jpeg;base64,QUFBQQ=='],
          },
        },
      );
      assert.equal(jsonAttempt.status, 415);

      // 3c. Over-2-MiB multipart through Next proxy rejected with 413
      const overProxyFd = makeEnrollmentFormData({
        stationId,
        deviceId,
        captureSessionId: captureSession.captureSessionId,
        requestId: 'penr_over2mib_01',
        challengeToken: 'chl_unused_overlimit_token_1234567890123456',
        sampleBuffers: [
          Buffer.alloc(750 * 1024, 0x41),
          Buffer.alloc(750 * 1024, 0x42),
          Buffer.alloc(750 * 1024, 0x43),
        ],
      });
      const overProxyRes = await postMultipartViaNextProxy(
        ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
        overProxyFd,
        {
          token: staffPhone.tokens.accessToken,
          cameraGrant: paired.grantToken,
        },
      );
      assert.equal(overProxyRes.status, 413);

      // 3d. Phone target-tampering fields (memberId, draftReference, embedding, modelVersion) -> 400 ENROLLMENT_TARGET_TAMPERED
      for (const tamperedField of [
        { memberId: randomUUID() },
        { draftReference: 'fdr_ffffffffffffffffffffffffffffffff' },
        { modelVersion: 'custom-attacker-model' },
        { embedding: '[0.1, 0.2]' },
      ]) {
        const tamperRes = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
          makeEnrollmentFormData({
            stationId,
            deviceId,
            captureSessionId: captureSession.captureSessionId,
            requestId: `penr_tamper_${Object.keys(tamperedField)[0]}`,
            challengeToken: 'chl_tamper_unused_token_123456789012345678',
            sampleBuffers: [await makePortraitJpeg('#334455')],
            poses: ['FRONT'],
            extraFields: tamperedField,
          }),
          {
            token: staffPhone.tokens.accessToken,
            cameraGrant: paired.grantToken,
          },
        );
        assert.equal(tamperRes.status, 400);
        assert.equal(
          tamperRes.body.code,
          FaceEnrollmentErrorCode.ENROLLMENT_TARGET_TAMPERED,
        );
      }

      // 3e. Pixel bomb (>1,000,000 decoded pixels even though <50 KB) -> 400 IMAGE_PIXEL_LIMIT_EXCEEDED
      const pixelBombJpeg = await makePortraitJpeg('#224466', 1100, 1100, 80);
      assert.ok(pixelBombJpeg.byteLength < 60 * 1024);
      const bombCh = await issueEnrollChallenge(
        stationId,
        deviceId,
        captureSession.captureSessionId,
        staffPhone.tokens.accessToken,
        paired.grantToken,
      );
      const bombRes = await postMultipartViaNextProxy(
        ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
        makeEnrollmentFormData({
          stationId,
          deviceId,
          captureSessionId: captureSession.captureSessionId,
          requestId: 'penr_pixel_bomb_01',
          challengeToken: bombCh.challengeToken,
          sampleBuffers: [pixelBombJpeg],
          poses: ['FRONT'],
        }),
        {
          token: staffPhone.tokens.accessToken,
          cameraGrant: paired.grantToken,
        },
      );
      assert.equal(bombRes.status, 400);
      assert.equal(
        bombRes.body.code,
        FaceEnrollmentErrorCode.IMAGE_PIXEL_LIMIT_EXCEEDED,
      );

      // 3f. Healthy 3-image multipart (~130 KB each via noisy realistic pixels, well within 2 MiB) through Next proxy -> 200 OK
      const makeRealisticSizedJpeg = async (seed) => {
        const rawNoise = randomBytes(720 * 960 * 3);
        rawNoise[0] = seed;
        return sharp(rawNoise, {
          raw: { width: 720, height: 960, channels: 3 },
        })
          .blur(2.2)
          .jpeg({ quality: 84 })
          .toBuffer();
      };
      const threeSamples = await Promise.all([
        makeRealisticSizedJpeg(1),
        makeRealisticSizedJpeg(2),
        makeRealisticSizedJpeg(3),
      ]);
      for (const buf of threeSamples) {
        assert.ok(buf.byteLength >= 80 * 1024 && buf.byteLength <= 512 * 1024);
      }

      fakeAi.enqueueSamples(
        makePersonSampleTriplet(5).map((embedding) => ({
          status: 'OK',
          embedding,
        })),
      );

      const validCh = await issueEnrollChallenge(
        stationId,
        deviceId,
        captureSession.captureSessionId,
        staffPhone.tokens.accessToken,
        paired.grantToken,
      );
      const validUpload = await postMultipartViaNextProxy(
        ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
        makeEnrollmentFormData({
          stationId,
          deviceId,
          captureSessionId: captureSession.captureSessionId,
          requestId: 'penr_valid_member1_rev1',
          challengeToken: validCh.challengeToken,
          sampleBuffers: threeSamples,
        }),
        {
          token: staffPhone.tokens.accessToken,
          cameraGrant: paired.grantToken,
        },
      );

      assert.equal(validUpload.status, 200);
      assert.ok(validUpload.rawByteLength < 2 * 1024 * 1024);
      assert.equal(validUpload.body.outcome, 'ENROLLED_ACTIVE');
      assert.equal(validUpload.body.enrollmentRevision, 1);
      assert.equal(validUpload.body.acceptedSampleCount, 3);
      assert.equal('memberId' in validUpload.body, false);

      // Exact replay with same requestId + challengeToken + identical multipart bytes returns cached 200 without creating rev 2
      const exactReplay = await postMultipartViaNextProxy(
        ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
        makeEnrollmentFormData({
          stationId,
          deviceId,
          captureSessionId: captureSession.captureSessionId,
          requestId: 'penr_valid_member1_rev1',
          challengeToken: validCh.challengeToken,
          sampleBuffers: threeSamples,
        }),
        {
          token: staffPhone.tokens.accessToken,
          cameraGrant: paired.grantToken,
        },
      );
      assert.equal(exactReplay.status, 200);
      assert.deepEqual(exactReplay.body, validUpload.body);
      assert.equal(
        await db.client.faceEnrollment.count({
          where: { memberId: seededMember.id },
        }),
        1,
      );

      // Modified payload with same requestId -> 409 REPLAY_PAYLOAD_MISMATCH
      const mutatedReplay = await postMultipartViaNextProxy(
        ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
        makeEnrollmentFormData({
          stationId,
          deviceId,
          captureSessionId: captureSession.captureSessionId,
          requestId: 'penr_valid_member1_rev1',
          challengeToken: validCh.challengeToken,
          sampleBuffers: [
            await makePortraitJpeg('#991122'),
            threeSamples[1],
            threeSamples[2],
          ],
        }),
        {
          token: staffPhone.tokens.accessToken,
          cameraGrant: paired.grantToken,
        },
      );
      assert.equal(mutatedReplay.status, 409);
      assert.equal(
        mutatedReplay.body.code,
        CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
      );
    },
  );

  await t.test(
    '4. Mid-flight station revoke and session logout during AI/upload abort cleanly and preserve active revision 1',
    async () => {
      // 4a. Revoke during AI inference
      const stationId = 'midflight-revoke-st';
      const deviceId = 'dev_iphone_revoke_01';
      const paired = await pairEnrollStation(
        stationId,
        staffDesk,
        staffPhone,
        deviceId,
      );

      const capRes = await apiJson(
        `checkins/camera/v2/stations/${stationId}/capture-sessions`,
        {
          method: 'POST',
          token: staffDesk.tokens.accessToken,
          body: {
            targetType: EnrollmentCaptureTargetType.EXISTING_MEMBER,
            memberId: seededMember.id,
            targetSampleCount: 3,
            consentConfirmed: true,
          },
        },
      );
      const cap = await capRes.json();
      const ch = await issueEnrollChallenge(
        stationId,
        deviceId,
        cap.captureSessionId,
        staffPhone.tokens.accessToken,
        paired.grantToken,
      );

      fakeAi.enqueueSamples(
        makePersonSampleTriplet(5).map((embedding) => ({
          status: 'OK',
          embedding,
        })),
      );

      let revokedOnce = false;
      fakeAi.onAnalyzeHook = async () => {
        if (!revokedOnce) {
          revokedOnce = true;
          const rev = await apiJson(
            `checkins/camera/v2/stations/${stationId}/revoke`,
            {
              method: 'POST',
              token: staffDesk.tokens.accessToken,
              body: {},
            },
          );
          assert.equal(rev.status, 200);
        }
      };

      try {
        const samples = await Promise.all([
          makePortraitJpeg('#445566'),
          makePortraitJpeg('#455667'),
          makePortraitJpeg('#465768'),
        ]);
        const midRevokeRes = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
          makeEnrollmentFormData({
            stationId,
            deviceId,
            captureSessionId: cap.captureSessionId,
            requestId: 'penr_mid_revoke_01',
            challengeToken: ch.challengeToken,
            sampleBuffers: samples,
          }),
          {
            token: staffPhone.tokens.accessToken,
            cameraGrant: paired.grantToken,
          },
        );
        assert.equal(midRevokeRes.status, 401);
        assert.equal(
          midRevokeRes.body.code,
          CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        );
      } finally {
        fakeAi.onAnalyzeHook = null;
      }

      // Verify revision 1 is still ACTIVE and untouched
      const activeAfterRevoke = await db.client.faceEnrollment.findMany({
        where: { memberId: seededMember.id },
      });
      assert.equal(activeAfterRevoke.length, 1);
      assert.equal(activeAfterRevoke[0].revision, 1);
      assert.equal(activeAfterRevoke[0].status, FaceEnrollmentStatus.ACTIVE);

      // 4b. Phone session logout during inference/upload aborts before commit & compensates staged objects
      const tempPhoneLogin = await login('staff@gym.com', 'Staff@123456');
      const tempDecoded = jwt.decode(tempPhoneLogin.tokens.accessToken);
      const pairedLogout = await pairEnrollStation(
        stationId,
        staffDesk,
        tempPhoneLogin,
        'dev_iphone_logout_02',
      );
      const capLogoutRes = await apiJson(
        `checkins/camera/v2/stations/${stationId}/capture-sessions`,
        {
          method: 'POST',
          token: staffDesk.tokens.accessToken,
          body: {
            targetType: EnrollmentCaptureTargetType.EXISTING_MEMBER,
            memberId: seededMember.id,
            targetSampleCount: 3,
            consentConfirmed: true,
          },
        },
      );
      const capLogout = await capLogoutRes.json();
      const chLogout = await issueEnrollChallenge(
        stationId,
        'dev_iphone_logout_02',
        capLogout.captureSessionId,
        tempPhoneLogin.tokens.accessToken,
        pairedLogout.grantToken,
      );

      fakeAi.enqueueSamples(
        makePersonSampleTriplet(5).map((embedding) => ({
          status: 'OK',
          embedding,
        })),
      );

      let deletedSession = false;
      fakeAi.onAnalyzeHook = async () => {
        if (!deletedSession) {
          deletedSession = true;
          await db.client.authSession.delete({
            where: { id: tempDecoded.sid },
          });
        }
      };

      try {
        const logoutUpload = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
          makeEnrollmentFormData({
            stationId,
            deviceId: 'dev_iphone_logout_02',
            captureSessionId: capLogout.captureSessionId,
            requestId: 'penr_mid_logout_01',
            challengeToken: chLogout.challengeToken,
            sampleBuffers: await Promise.all([
              makePortraitJpeg('#556677'),
              makePortraitJpeg('#566778'),
              makePortraitJpeg('#576879'),
            ]),
          }),
          {
            token: tempPhoneLogin.tokens.accessToken,
            cameraGrant: pairedLogout.grantToken,
          },
        );
        assert.equal(logoutUpload.status, 401);
      } finally {
        fakeAi.onAnalyzeHook = null;
      }

      const activeStillOne = await db.client.faceEnrollment.findFirstOrThrow({
        where: {
          memberId: seededMember.id,
          status: FaceEnrollmentStatus.ACTIVE,
        },
      });
      assert.equal(activeStillOne.revision, 1);
    },
  );

  await t.test(
    '5. Concurrent same-face new-member registrations have ONE winner, inactive/expired members block duplicates, distinct-member candidates, grey-zone ambiguity, and self-replacement',
    async () => {
      // Helper to create & capture an onboarding draft with given 3 embeddings
      async function createCapturedOnboardingDraft(
        stationName,
        deskLogin,
        phoneLogin,
        tripletEmbeddings,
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

        const ch = await issueEnrollChallenge(
          stationName,
          devId,
          cap.captureSessionId,
          phoneLogin.tokens.accessToken,
          grant.grantToken,
        );
        fakeAi.enqueueSamples(
          tripletEmbeddings.map((embedding) => ({ status: 'OK', embedding })),
        );

        const up = await postMultipartViaNextProxy(
          ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
          makeEnrollmentFormData({
            stationId: stationName,
            deviceId: devId,
            captureSessionId: cap.captureSessionId,
            requestId: `penr_${stationName}_${randomUUID().slice(0, 8)}`,
            challengeToken: ch.challengeToken,
            sampleBuffers: await Promise.all([
              makePortraitJpeg('#314151'),
              makePortraitJpeg('#324252'),
              makePortraitJpeg('#334353'),
            ]),
          }),
          {
            token: phoneLogin.tokens.accessToken,
            cameraGrant: grant.grantToken,
          },
        );
        assert.equal(up.status, 200);
        assert.equal(up.body.outcome, 'STAGED_FOR_DRAFT');
        return draft;
      }

      // Cross-session draft isolation check first: adminDesk cannot read or consume staffDesk's draft
      const adminPhone = await login('admin@gym.com', 'Admin@123456');
      const twinFaceTriplet = makePersonSampleTriplet(42);

      const draftStaff = await createCapturedOnboardingDraft(
        'conc-staff-st',
        staffDesk,
        staffPhone,
        twinFaceTriplet,
      );
      const crossRead = await apiJson(
        `members/face-enrollment-drafts/${draftStaff.draftReference}`,
        { token: adminDesk.tokens.accessToken },
      );
      assert.equal(crossRead.status, 403);
      assert.equal(
        (await crossRead.json()).code,
        FaceEnrollmentErrorCode.ENROLLMENT_DRAFT_SESSION_MISMATCH,
      );

      // Prepare second CAPTURED draft with the SAME identity on adminDesk
      const draftAdmin = await createCapturedOnboardingDraft(
        'conc-admin-st',
        adminDesk,
        adminPhone,
        twinFaceTriplet,
      );

      // Fire TWO concurrent POST /members requests for the same biometric identity!
      const [regA, regB] = await Promise.all([
        apiJson('members', {
          method: 'POST',
          token: staffDesk.tokens.accessToken,
          body: {
            fullName: 'Song Sinh Một',
            email: 'concurrent.one@auragym.vn',
            faceEnrollmentDraftRef: draftStaff.draftReference,
            idempotencyKey: 'mbr_concurrent_one_001',
          },
        }),
        apiJson('members', {
          method: 'POST',
          token: adminDesk.tokens.accessToken,
          body: {
            fullName: 'Song Sinh Hai',
            email: 'concurrent.two@auragym.vn',
            faceEnrollmentDraftRef: draftAdmin.draftReference,
            idempotencyKey: 'mbr_concurrent_two_002',
          },
        }),
      ]);

      const statuses = [regA.status, regB.status].sort((a, b) => a - b);
      assert.deepEqual(
        statuses,
        [201, 409],
        'Global lock must allow exactly one 201 winner and reject the concurrent duplicate with 409',
      );

      const winnerRes = regA.status === 201 ? regA : regB;
      const loserRes = regA.status === 409 ? regA : regB;
      const winnerMember = await winnerRes.json();
      const loserBody = await loserRes.json();
      assert.equal(
        loserBody.code,
        FaceEnrollmentErrorCode.DUPLICATE_MEMBER_FACE,
      );

      // Distinct-member candidate rule: winner has 3 samples, but conflicts must list winner ONCE!
      assert.equal(loserBody.conflicts.length, 1);
      assert.equal(loserBody.conflicts[0].memberId, winnerMember.id);

      // Loser must leave ZERO orphan User or MemberProfile!
      const loserEmail =
        regA.status === 409
          ? 'concurrent.one@auragym.vn'
          : 'concurrent.two@auragym.vn';
      assert.equal(
        await db.client.user.findUnique({ where: { email: loserEmail } }),
        null,
      );

      // Durable idempotency across simulated cache clear / lost response:
      // Retrying winner's exact POST /members returns same 201 MemberDetail (never 'Email already in use')
      const winnerToken =
        regA.status === 201
          ? staffDesk.tokens.accessToken
          : adminDesk.tokens.accessToken;
      const winnerPayload =
        regA.status === 201
          ? {
              fullName: 'Song Sinh Một',
              email: 'concurrent.one@auragym.vn',
              faceEnrollmentDraftRef: draftStaff.draftReference,
              idempotencyKey: 'mbr_concurrent_one_001',
            }
          : {
              fullName: 'Song Sinh Hai',
              email: 'concurrent.two@auragym.vn',
              faceEnrollmentDraftRef: draftAdmin.draftReference,
              idempotencyKey: 'mbr_concurrent_two_002',
            };

      const durableRetry = await apiJson('members', {
        method: 'POST',
        token: winnerToken,
        body: winnerPayload,
      });
      assert.ok(durableRetry.status === 201 || durableRetry.status === 200);
      assert.equal((await durableRetry.json()).id, winnerMember.id);

      // Reusing winner's idempotencyKey with altered email -> 409 REPLAY_PAYLOAD_MISMATCH
      const durableTampered = await apiJson('members', {
        method: 'POST',
        token: winnerToken,
        body: {
          ...winnerPayload,
          email: 'different.email@auragym.vn',
        },
      });
      assert.equal(durableTampered.status, 409);
      assert.equal(
        (await durableTampered.json()).code,
        CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
      );

      // Deactivate winner's user account (inactive member) -> duplicate guard MUST STILL block!
      await db.client.user.update({
        where: { id: winnerMember.userId },
        data: { isActive: false },
      });

      const inactiveDupDraftRes = await apiJson(
        'members/face-enrollment-drafts',
        {
          method: 'POST',
          token: adminDesk.tokens.accessToken,
          body: { consentConfirmed: true },
        },
      );
      const inactiveDupDraft = await inactiveDupDraftRes.json();
      const inactiveGrant = await pairEnrollStation(
        'inactive-dup-st',
        adminDesk,
        adminPhone,
        'dev_inactive_dup',
      );
      const inactiveCap = await (
        await apiJson(
          'checkins/camera/v2/stations/inactive-dup-st/capture-sessions',
          {
            method: 'POST',
            token: adminDesk.tokens.accessToken,
            body: {
              targetType: EnrollmentCaptureTargetType.ONBOARDING_DRAFT,
              draftReference: inactiveDupDraft.draftReference,
              targetSampleCount: 3,
              consentConfirmed: true,
            },
          },
        )
      ).json();
      const inactiveCh = await issueEnrollChallenge(
        'inactive-dup-st',
        'dev_inactive_dup',
        inactiveCap.captureSessionId,
        adminPhone.tokens.accessToken,
        inactiveGrant.grantToken,
      );
      fakeAi.enqueueSamples(
        twinFaceTriplet.map((embedding) => ({ status: 'OK', embedding })),
      );
      const inactiveDupUpload = await postMultipartViaNextProxy(
        ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
        makeEnrollmentFormData({
          stationId: 'inactive-dup-st',
          deviceId: 'dev_inactive_dup',
          captureSessionId: inactiveCap.captureSessionId,
          requestId: 'penr_inactive_dup_01',
          challengeToken: inactiveCh.challengeToken,
          sampleBuffers: await Promise.all([
            makePortraitJpeg('#443322'),
            makePortraitJpeg('#453423'),
            makePortraitJpeg('#463524'),
          ]),
        }),
        {
          token: adminPhone.tokens.accessToken,
          cameraGrant: inactiveGrant.grantToken,
        },
      );
      assert.equal(inactiveDupUpload.status, 409);
      assert.equal(
        inactiveDupUpload.body.code,
        FaceEnrollmentErrorCode.DUPLICATE_MEMBER_FACE,
      );
      assert.equal(inactiveDupUpload.body.conflicts[0].isActive, false);

      // Grey-zone similarity (~0.48 in [0.44, 0.52)) against seededMember (axis 5) -> 409 AMBIGUOUS_DUPLICATE_FACE
      const greyTriplet = makeCorrelatedTriplet(5, 120, 0.475);
      const greyCap = await (
        await apiJson(
          'checkins/camera/v2/stations/inactive-dup-st/capture-sessions',
          {
            method: 'POST',
            token: adminDesk.tokens.accessToken,
            body: {
              targetType: EnrollmentCaptureTargetType.ONBOARDING_DRAFT,
              draftReference: inactiveDupDraft.draftReference,
              targetSampleCount: 3,
              consentConfirmed: true,
            },
          },
        )
      ).json();
      const greyCh = await issueEnrollChallenge(
        'inactive-dup-st',
        'dev_inactive_dup',
        greyCap.captureSessionId,
        adminPhone.tokens.accessToken,
        inactiveGrant.grantToken,
      );
      fakeAi.enqueueSamples(
        greyTriplet.map((embedding) => ({ status: 'OK', embedding })),
      );
      const greyRes = await postMultipartViaNextProxy(
        ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
        makeEnrollmentFormData({
          stationId: 'inactive-dup-st',
          deviceId: 'dev_inactive_dup',
          captureSessionId: greyCap.captureSessionId,
          requestId: 'penr_grey_ambig_01',
          challengeToken: greyCh.challengeToken,
          sampleBuffers: await Promise.all([
            makePortraitJpeg('#515253'),
            makePortraitJpeg('#525354'),
            makePortraitJpeg('#535455'),
          ]),
        }),
        {
          token: adminPhone.tokens.accessToken,
          cameraGrant: inactiveGrant.grantToken,
        },
      );
      assert.equal(greyRes.status, 409);
      assert.equal(
        greyRes.body.code,
        FaceEnrollmentErrorCode.AMBIGUOUS_DUPLICATE_FACE,
      );

      // Self-replacement on seededMember:
      // Prime preview signed URL cache on rev 1 first to verify immediate cache invalidation!
      const statusBeforeReplace = await (
        await apiJson(
          `members/${seededMember.id}/face-enrollment?includePreview=true`,
          { token: adminDesk.tokens.accessToken },
        )
      ).json();
      assert.equal(statusBeforeReplace.activeEnrollment.revision, 1);
      assert.ok(statusBeforeReplace.previewSignedUrl);
      assert.notEqual(
        identityIndex.getCachedPreviewUrl(seededMember.id, 1),
        null,
      );

      // Attempting to replace seededMember with winnerMember's face (axis 42) fails 409 & keeps rev 1 ACTIVE
      const wrongReplaceCap = await (
        await apiJson(
          'checkins/camera/v2/stations/inactive-dup-st/capture-sessions',
          {
            method: 'POST',
            token: adminDesk.tokens.accessToken,
            body: {
              targetType: EnrollmentCaptureTargetType.EXISTING_MEMBER,
              memberId: seededMember.id,
              targetSampleCount: 3,
              consentConfirmed: true,
            },
          },
        )
      ).json();
      const wrongReplaceCh = await issueEnrollChallenge(
        'inactive-dup-st',
        'dev_inactive_dup',
        wrongReplaceCap.captureSessionId,
        adminPhone.tokens.accessToken,
        inactiveGrant.grantToken,
      );
      fakeAi.enqueueSamples(
        twinFaceTriplet.map((embedding) => ({ status: 'OK', embedding })),
      );
      const wrongReplaceRes = await postMultipartViaNextProxy(
        ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
        makeEnrollmentFormData({
          stationId: 'inactive-dup-st',
          deviceId: 'dev_inactive_dup',
          captureSessionId: wrongReplaceCap.captureSessionId,
          requestId: 'penr_wrong_replace_01',
          challengeToken: wrongReplaceCh.challengeToken,
          sampleBuffers: await Promise.all([
            makePortraitJpeg('#616263'),
            makePortraitJpeg('#626364'),
            makePortraitJpeg('#636465'),
          ]),
        }),
        {
          token: adminPhone.tokens.accessToken,
          cameraGrant: inactiveGrant.grantToken,
        },
      );
      assert.equal(wrongReplaceRes.status, 409);
      assert.equal(
        wrongReplaceRes.body.code,
        FaceEnrollmentErrorCode.DUPLICATE_MEMBER_FACE,
      );

      // Legitimate self-replacement on seededMember (axis 5) -> rev 1 SUPERSEDED, rev 2 ACTIVE, rev 1 preview cache invalidated!
      const selfReplaceCh = await issueEnrollChallenge(
        'inactive-dup-st',
        'dev_inactive_dup',
        wrongReplaceCap.captureSessionId,
        adminPhone.tokens.accessToken,
        inactiveGrant.grantToken,
      );
      fakeAi.enqueueSamples(
        makePersonSampleTriplet(5).map((embedding) => ({
          status: 'OK',
          embedding,
        })),
      );
      const selfReplaceRes = await postMultipartViaNextProxy(
        ['checkins', 'camera', 'v2', 'phone', 'enrollments'],
        makeEnrollmentFormData({
          stationId: 'inactive-dup-st',
          deviceId: 'dev_inactive_dup',
          captureSessionId: wrongReplaceCap.captureSessionId,
          requestId: 'penr_self_replace_ok_02',
          challengeToken: selfReplaceCh.challengeToken,
          sampleBuffers: await Promise.all([
            makePortraitJpeg('#717273'),
            makePortraitJpeg('#727374'),
            makePortraitJpeg('#737475'),
          ]),
        }),
        {
          token: adminPhone.tokens.accessToken,
          cameraGrant: inactiveGrant.grantToken,
        },
      );
      assert.equal(selfReplaceRes.status, 200);
      assert.equal(selfReplaceRes.body.enrollmentRevision, 2);
      assert.equal(identityIndex.getCachedPreviewUrl(seededMember.id, 1), null);

      const history = await db.client.faceEnrollment.findMany({
        where: { memberId: seededMember.id },
        orderBy: { revision: 'asc' },
      });
      assert.equal(history.length, 2);
      assert.equal(history[0].status, FaceEnrollmentStatus.SUPERSEDED);
      assert.equal(history[1].status, FaceEnrollmentStatus.ACTIVE);
    },
  );

  await t.test(
    '6. Atomic rollback on transaction/audit failure, foreign staged handle rejection, P3 cleanup vs P4 activation in BOTH orders, and late-job index fencing',
    async () => {
      // 6a. Forced failure inside caller transaction rolls back BOTH MemberProfile and FaceEnrollment
      const staffDecoded = jwt.decode(staffDesk.tokens.accessToken);
      const callerUser = {
        id: staffDesk.user.id,
        email: staffDesk.user.email,
        roles: staffDesk.user.roles,
        sessionId: staffDecoded.sid,
      };

      const rollbackDraft = await faceEnrollmentV2.createOnboardingDraft(
        { consentConfirmed: true },
        callerUser,
      );
      const stagedForRollback = await stagingService.stageSampleObject({
        ownerDraftRef: rollbackDraft.draftReference,
        enrollmentAttemptId: randomUUID(),
        ordinal: 1,
        jpegBytes: await makePortraitJpeg('#123456'),
      });
      const vec99 = makeBasisVector512(99);
      await db.client.$executeRaw`
        UPDATE "face_enrollment_drafts"
        SET "status" = 'CAPTURED'::"FaceEnrollmentDraftStatus",
            "model_version" = ${FACE_ENROLLMENT_MODEL_SPEC.modelVersion},
            "preprocess_version" = ${FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion},
            "sample_count" = 1,
            "identity_embedding" = ${vec99}::double precision[],
            "prepared_samples" = ${JSON.stringify([
              {
                stagedObjectId: stagedForRollback.stagedObjectId,
                ordinal: 1,
                pose: 'FRONT',
                imageWidth: 720,
                imageHeight: 960,
                detectionScore: 0.95,
                blurScore: 120,
                faceBoxWidth: 220,
                faceBoxHeight: 290,
                embedding: vec99,
              },
            ])}::jsonb
        WHERE "draft_reference" = ${rollbackDraft.draftReference}
      `;

      await assert.rejects(
        () =>
          membersService.create(
            {
              fullName: 'Rollback Atomic Member',
              email: 'atomic.rollback@auragym.vn',
              faceEnrollmentDraftRef: rollbackDraft.draftReference,
            },
            callerUser.id,
            callerUser,
            {
              beforeCommitHook: async () => {
                throw new Error('SIMULATED_AUDIT_OR_DB_COMMIT_FAILURE');
              },
            },
          ),
        /SIMULATED_AUDIT_OR_DB_COMMIT_FAILURE/,
      );

      // Zero orphan User / MemberProfile / FaceEnrollment!
      assert.equal(
        await db.client.user.findUnique({
          where: { email: 'atomic.rollback@auragym.vn' },
        }),
        null,
      );
      const draftStillRecoverable =
        await db.client.faceEnrollmentDraft.findUniqueOrThrow({
          where: { draftReference: rollbackDraft.draftReference },
        });
      assert.equal(
        draftStillRecoverable.status,
        FaceEnrollmentDraftStatus.CAPTURED,
      );

      // 6b. Foreign staged object handle belonging to another member is rejected before mutating anything
      const foreignStaged = await stagingService.stageSampleObject({
        memberId: seededMember.id,
        enrollmentAttemptId: randomUUID(),
        ordinal: 1,
        jpegBytes: await makePortraitJpeg('#654321'),
      });
      const otherMember = await db.client.memberProfile.findFirstOrThrow({
        where: { id: { not: seededMember.id } },
      });
      await assert.rejects(
        () =>
          db.client.$transaction((tx) =>
            stagingService.activateStagedEnrollmentInTransaction(tx, {
              memberId: otherMember.id,
              modelPackName: FACE_ENROLLMENT_MODEL_SPEC.modelPackName,
              modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
              detectorModelVersion:
                FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion,
              preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
              identityEmbedding: makeBasisVector512(150),
              consentAcceptedAt: new Date(),
              consentVersion: 'v1',
              consentActorId: callerUser.id,
              enrolledById: callerUser.id,
              samples: [
                {
                  stagedObjectId: foreignStaged.stagedObjectId,
                  ordinal: 1,
                  pose: EnrollmentCapturePose.FRONT,
                  imageWidth: 720,
                  imageHeight: 960,
                  detectionScore: 0.92,
                  embedding: makeBasisVector512(150),
                },
              ],
            }),
          ),
        (err) => {
          assert.equal(err.getStatus(), 409);
          assert.equal(
            err.getResponse().code,
            FaceStorageErrorCode.FACE_STORAGE_OBJECT_CONFLICT,
          );
          return true;
        },
      );

      // 6c. P3 Cleanup vs P4 Activation — ORDER 1: Cleanup claims expired staged object FIRST -> Activation fails closed (409), preserving seededMember's rev 2!
      const t0 = new Date();
      const raceObjOrder1 = await stagingService.stageSampleObject({
        memberId: seededMember.id,
        enrollmentAttemptId: randomUUID(),
        ordinal: 1,
        jpegBytes: await makePortraitJpeg('#778899'),
        now: t0,
      });
      const afterGrace = new Date(
        t0.getTime() +
          FACE_STORAGE_RETENTION_POLICY.stagingGracePeriodMs +
          5000,
      );
      const cleanupFirst = await stagingService.runBoundedOrphanCleanup({
        now: afterGrace,
      });
      assert.ok(cleanupFirst.cleanedUpCount >= 1);

      await assert.rejects(
        () =>
          db.client.$transaction((tx) =>
            stagingService.activateStagedEnrollmentInTransaction(tx, {
              memberId: seededMember.id,
              modelPackName: FACE_ENROLLMENT_MODEL_SPEC.modelPackName,
              modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
              detectorModelVersion:
                FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion,
              preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
              identityEmbedding: makeBasisVector512(5),
              consentAcceptedAt: afterGrace,
              consentVersion: 'v1',
              consentActorId: callerUser.id,
              enrolledById: callerUser.id,
              samples: [
                {
                  stagedObjectId: raceObjOrder1.stagedObjectId,
                  ordinal: 1,
                  pose: EnrollmentCapturePose.FRONT,
                  imageWidth: 720,
                  imageHeight: 960,
                  detectionScore: 0.92,
                  embedding: makeBasisVector512(5),
                },
              ],
              now: afterGrace,
            }),
          ),
        (err) => {
          assert.equal(err.getStatus(), 409);
          assert.equal(
            err.getResponse().code,
            FaceStorageErrorCode.FACE_STORAGE_OBJECT_CLAIMED_OR_EXPIRED,
          );
          return true;
        },
      );
      const revStill2 = await db.client.faceEnrollment.findFirstOrThrow({
        where: {
          memberId: seededMember.id,
          status: FaceEnrollmentStatus.ACTIVE,
        },
      });
      assert.equal(revStill2.revision, 2);

      // 6d. P3 Cleanup vs P4 Activation — ORDER 2: Activation locks & binds FIRST -> Cleanup skips BOUND object and retains private image!
      const raceObjOrder2 = await stagingService.stageSampleObject({
        memberId: seededMember.id,
        enrollmentAttemptId: randomUUID(),
        ordinal: 1,
        jpegBytes: await makePortraitJpeg('#8899aa'),
        now: t0,
      });
      const activatedRev3 = await db.client.$transaction((tx) =>
        stagingService.activateStagedEnrollmentInTransaction(tx, {
          memberId: seededMember.id,
          modelPackName: FACE_ENROLLMENT_MODEL_SPEC.modelPackName,
          modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
          detectorModelVersion: FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion,
          preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
          identityEmbedding: makeBasisVector512(5),
          consentAcceptedAt: t0,
          consentVersion: 'v1',
          consentActorId: callerUser.id,
          enrolledById: callerUser.id,
          samples: [
            {
              stagedObjectId: raceObjOrder2.stagedObjectId,
              ordinal: 1,
              pose: EnrollmentCapturePose.FRONT,
              imageWidth: 720,
              imageHeight: 960,
              detectionScore: 0.96,
              embedding: makeBasisVector512(5),
            },
          ],
          now: t0,
        }),
      );
      assert.equal(activatedRev3.enrollment.revision, 3);
      identityIndex.publishActivatedEnrollmentAfterCommit({
        memberId: seededMember.id,
        enrollmentId: activatedRev3.enrollment.id,
        revision: 3,
        modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
        preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
        identityEmbedding: makeBasisVector512(5),
        sampleEmbeddings: [makeBasisVector512(5)],
        activatedAt: t0.toISOString(),
      });

      await stagingService.runBoundedOrphanCleanup({ now: afterGrace });
      const boundRow =
        await db.client.faceStorageStagedObject.findUniqueOrThrow({
          where: { id: raceObjOrder2.stagedObjectId },
        });
      assert.equal(boundRow.status, FaceStorageObjectStatus.BOUND);
      assert.equal(
        fakeStorage.hasObjectForTest(
          boundRow.objectKey,
          boundRow.storageBucket,
        ),
        true,
      );

      // 6e. Late-job fencing on FaceIdentityIndexService + Revocation cache invalidation
      identityIndex.publishActivatedEnrollmentAfterCommit({
        memberId: seededMember.id,
        enrollmentId: revStill2.id,
        revision: 2, // Stale revision < 3 must be fenced and ignored!
        modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
        preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
        identityEmbedding: makeBasisVector512(200),
        sampleEmbeddings: [makeBasisVector512(200)],
        activatedAt: t0.toISOString(),
      });
      const snapAfterStale = identityIndex.getReadySnapshotOrThrow();
      const seededInSnap = snapAfterStale.entries.find(
        (e) => e.memberId === seededMember.id,
      );
      assert.equal(seededInSnap.revision, 3);

      // Revoke seededMember's active enrollment via HTTP endpoint -> removes from active index & invalidates preview cache
      await apiJson(
        `members/${seededMember.id}/face-enrollment?includePreview=true`,
        { token: staffDesk.tokens.accessToken },
      );
      assert.notEqual(
        identityIndex.getCachedPreviewUrl(seededMember.id, 3),
        null,
      );

      const revokeHttp = await apiJson(
        `members/${seededMember.id}/face-enrollment/revoke`,
        {
          method: 'POST',
          token: staffDesk.tokens.accessToken,
          body: {
            reason: 'Hội viên yêu cầu rút lại đồng ý lưu khuôn mặt',
            idempotencyKey: 'rev_seeded_member_001',
          },
        },
      );
      assert.equal(revokeHttp.status, 200);
      assert.equal(
        (await revokeHttp.json()).status,
        FaceEnrollmentStatus.REVOKED,
      );
      assert.equal(identityIndex.getCachedPreviewUrl(seededMember.id, 3), null);
      const snapAfterRevoke = identityIndex.getReadySnapshotOrThrow();
      assert.equal(
        snapAfterRevoke.entries.some((e) => e.memberId === seededMember.id),
        false,
      );
    },
  );
});
