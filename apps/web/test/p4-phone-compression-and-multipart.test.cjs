/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const contracts = require('@gym/contracts');

function loadTsModule(relPath, extraGlobals = {}) {
  const fullPath = path.join(__dirname, '..', relPath);
  const transpiled = ts.transpileModule(fs.readFileSync(fullPath, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  const exportsObj = {};
  const sandbox = {
    exports: exportsObj,
    module: { exports: exportsObj },
    require: (id) => {
      if (id === '@gym/contracts') return contracts;
      return require(id);
    },
    Blob,
    File,
    FormData,
    Headers,
    Response,
    AbortController,
    DOMException,
    URL,
    Uint8Array,
    Uint8ClampedArray,
    Float32Array,
    TypeError,
    Error,
    Date,
    Math,
    Number,
    JSON,
    Promise,
    crypto,
    setTimeout,
    clearTimeout,
    ...extraGlobals,
  };
  vm.runInNewContext(transpiled, sandbox, { filename: fullPath });
  return exportsObj;
}

function createApiClientRuntime(fetchImpl, options = {}) {
  const tokens = new Map([
    ['access_token', options.accessToken ?? 'tok_initial'],
    ['refresh_token', options.refreshToken ?? 'ref_initial'],
  ]);
  const exportsObj = {};
  const fullPath = path.join(__dirname, '../src/services/api-client.ts');
  const transpiled = ts.transpileModule(fs.readFileSync(fullPath, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  vm.runInNewContext(transpiled, {
    exports: exportsObj,
    module: { exports: exportsObj },
    Date,
    Headers,
    FormData,
    Blob,
    Response,
    window:
      options.withWindow === false ? undefined : { location: { href: '' } },
    fetch: fetchImpl,
    require: (name) => {
      if (name.includes('auth-tokens')) {
        return {
          ACCESS_TOKEN_KEY: 'access_token',
          REFRESH_TOKEN_KEY: 'refresh_token',
          getToken: async (k) => tokens.get(k),
          setToken: (k, v) => tokens.set(k, v),
          clearTokens: () => tokens.clear(),
        };
      }
      return {
        useAuthStore: {
          getState: () => ({ logout() {} }),
        },
      };
    },
  });
  return exportsObj;
}

function makeSharpPatternRgba(width, height, shiftX = 0) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const checker =
        (Math.floor((x + shiftX) / 3) + Math.floor(y / 3)) % 2 === 0;
      const val = checker ? 185 : 58;
      data[idx] = val;
      data[idx + 1] = val;
      data[idx + 2] = val;
      data[idx + 3] = 255;
    }
  }
  return { width, height, data };
}

function makeUniformRgba(width, height, grayValue) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const idx = i * 4;
    data[idx] = grayValue;
    data[idx + 1] = grayValue;
    data[idx + 2] = grayValue;
    data[idx + 3] = 255;
  }
  return { width, height, data };
}

function makeSyntheticJpegBlob(byteLength, mimeType = 'image/jpeg') {
  const bytes = new Uint8Array(Math.max(4, byteLength));
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xe0;
  for (let i = 4; i < bytes.length - 2; i++) {
    bytes[i] = (i * 31) & 0xff;
  }
  bytes[bytes.length - 2] = 0xff;
  bytes[bytes.length - 1] = 0xd9;
  return new Blob([bytes], { type: mimeType });
}

test('apiClient.post/patch/put preserves FormData boundary (never JSON.stringify) including across 401 token refresh retry', async () => {
  const capturedCalls = [];
  const runtime = createApiClientRuntime(async (url, init) => {
    capturedCalls.push({ url, init });
    if (capturedCalls.length === 1) {
      return new Response(JSON.stringify({ message: 'Token expired' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (String(url).endsWith('/auth/refresh')) {
      return Response.json({
        accessToken: 'tok_refreshed_v2',
        refreshToken: 'ref_refreshed_v2',
      });
    }
    return Response.json({
      outcome: 'STAGED_FOR_DRAFT',
      acceptedSampleCount: 3,
    });
  });

  const fd = new FormData();
  fd.append('stationId', 'front-door');
  fd.append('samples', makeSyntheticJpegBlob(120 * 1024), 'sample-1-front.jpg');

  const res = await runtime.apiClient.post(
    '/checkins/camera/v2/phone/enrollments',
    fd,
    {
      headers: {
        'x-camera-grant': 'cg_secret_grant_token',
        'content-type': 'should-be-stripped-for-browser-boundary',
      },
    },
  );

  assert.equal(res.outcome, 'STAGED_FOR_DRAFT');
  assert.equal(capturedCalls.length, 3);

  // Initial FormData call and post-refresh retry must BOTH pass actual FormData without Content-Type override
  for (const callIdx of [0, 2]) {
    const reqInit = capturedCalls[callIdx].init;
    assert.equal(reqInit.body instanceof FormData, true);
    assert.equal(reqInit.headers.get('content-type'), null);
    assert.equal(
      reqInit.headers.get('x-camera-grant'),
      'cg_secret_grant_token',
    );
  }
  assert.equal(
    capturedCalls[2].init.headers.get('authorization'),
    'Bearer tok_refreshed_v2',
  );

  // Plain JSON objects still serialize as JSON with application/json header
  await runtime.apiClient.post('/members/face-enrollment-drafts', {
    consentConfirmed: true,
  });
  const jsonCall = capturedCalls[3].init;
  assert.equal(typeof jsonCall.body, 'string');
  assert.equal(jsonCall.headers.get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(jsonCall.body), { consentConfirmed: true });
});

test('phone compression scales aspect-preserving <=960px, steps quality .85->.82->.80, keeps unmirrored pixels, and rejects unusable frames', async () => {
  const captureMod = loadTsModule(
    'src/features/checkins/phone-enrollment-capture.ts',
  );

  // 1. Aspect ratio & max 960px / <= 1,000,000 pixel bounds
  const portrait = {
    ...captureMod.computeScaledCaptureDimensions(1080, 1440),
  };
  assert.deepEqual(portrait, { width: 720, height: 960, scale: 960 / 1440 });
  assert.ok(portrait.width * portrait.height <= 1_000_000);

  const landscape = {
    ...captureMod.computeScaledCaptureDimensions(1920, 1080),
  };
  assert.deepEqual(landscape, { width: 960, height: 540, scale: 0.5 });

  const alreadySmall = {
    ...captureMod.computeScaledCaptureDimensions(640, 480),
  };
  assert.deepEqual(alreadySmall, { width: 640, height: 480, scale: 1 });

  assert.throws(() => captureMod.computeScaledCaptureDimensions(96, 128), {
    code: 'FRAME_DIMENSIONS_TOO_SMALL',
  });

  // 2. Quality stepping: stops at 0.85 when <= 200 KiB; steps 0.85 -> 0.82 -> 0.80 when > 200 KiB
  const triedQualitiesFast = [];
  const fastCanvas = {
    width: 720,
    height: 960,
    getContext: () => null,
    toBlob(cb, mime, quality) {
      triedQualitiesFast.push({ mime, quality });
      cb(makeSyntheticJpegBlob(145 * 1024));
    },
  };
  const fastCompressed =
    await captureMod.compressCanvasToVerifiedJpeg(fastCanvas);
  assert.equal(fastCompressed.qualityUsed, 0.85);
  assert.deepEqual(triedQualitiesFast, [{ mime: 'image/jpeg', quality: 0.85 }]);

  const triedQualitiesStepped = [];
  const steppedCanvas = {
    width: 720,
    height: 960,
    getContext: () => null,
    toBlob(cb, mime, quality) {
      triedQualitiesStepped.push(quality);
      if (quality === 0.85) return cb(makeSyntheticJpegBlob(260 * 1024));
      if (quality === 0.82) return cb(makeSyntheticJpegBlob(215 * 1024));
      return cb(makeSyntheticJpegBlob(188 * 1024));
    },
  };
  const stepped = await captureMod.compressCanvasToVerifiedJpeg(steppedCanvas);
  assert.deepEqual(triedQualitiesStepped, [0.85, 0.82, 0.8]);
  assert.equal(stepped.qualityUsed, 0.8);
  assert.equal(stepped.blob.size, 188 * 1024);

  // Hard 512 KiB ceiling rejected without dropping quality below 0.80 or shrinking image
  const overHardCapCanvas = {
    width: 720,
    height: 960,
    getContext: () => null,
    toBlob(cb) {
      cb(makeSyntheticJpegBlob(540 * 1024));
    },
  };
  await assert.rejects(
    () => captureMod.compressCanvasToVerifiedJpeg(overHardCapCanvas),
    { code: 'SAMPLE_BYTES_OUT_OF_RANGE' },
  );

  // PNG fallback or invalid JPEG magic rejected
  const pngFallbackCanvas = {
    width: 720,
    height: 960,
    getContext: () => null,
    toBlob(cb) {
      cb(
        new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d])], {
          type: 'image/png',
        }),
      );
    },
  };
  await assert.rejects(
    () => captureMod.compressCanvasToVerifiedJpeg(pngFallbackCanvas),
    { code: 'JPEG_ENCODE_FAILED' },
  );

  // 3. Unmirrored draw verification + clarity/stability checks
  const drawOps = [];
  const urlsCreated = [];
  const urlsRevoked = [];
  const urlRegistry = captureMod.createObjectUrlRegistry({
    createObjectURL: () => {
      const u = `blob:safari-preview-${urlsCreated.length + 1}`;
      urlsCreated.push(u);
      return u;
    },
    revokeObjectURL: (u) => urlsRevoked.push(u),
  });

  let probeCall = 0;
  const createSharpStableCanvas = () => ({
    width: 0,
    height: 0,
    getContext() {
      return {
        drawImage(src, dx, dy, dw, dh) {
          drawOps.push({ dx, dy, dw, dh });
        },
        getImageData(_x, _y, w, h) {
          probeCall += 1;
          return makeSharpPatternRgba(w, h, probeCall === 2 ? 0 : 0);
        },
      };
    },
    toBlob(cb, _mime, quality) {
      assert.equal(quality, 0.85);
      cb(makeSyntheticJpegBlob(132 * 1024));
    },
  });

  const sample = await captureMod.captureStableCompressedSample({
    video: {
      readyState: 4,
      videoWidth: 1080,
      videoHeight: 1440,
      ended: false,
      // Even if DOM video element has CSS -scale-x-100, canvas drawImage uses positive unflipped coords
      className: 'h-full w-full object-cover -scale-x-100',
    },
    ordinal: 1,
    pose: contracts.EnrollmentCapturePose.FRONT,
    urlRegistry,
    createCanvas: createSharpStableCanvas,
    waitMs: async () => undefined,
  });

  assert.equal(sample.width, 720);
  assert.equal(sample.height, 960);
  assert.equal(sample.qualityUsed, 0.85);
  assert.equal(sample.byteLength, 132 * 1024);
  assert.equal(
    drawOps.every((op) => op.dx === 0 && op.dy === 0 && op.dw > 0 && op.dh > 0),
    true,
  );

  // Blurry uniform grey frame rejected
  const blurryMetrics = captureMod.extractCenterLumaAndSharpness(
    makeUniformRgba(96, 128, 120),
    null,
  );
  assert.equal(blurryMetrics.usable, false);
  assert.equal(blurryMetrics.rejectCode, 'FRAME_TOO_BLURRY');

  // Dark frame rejected
  const darkMetrics = captureMod.extractCenterLumaAndSharpness(
    makeUniformRgba(96, 128, 10),
    null,
  );
  assert.equal(darkMetrics.usable, false);
  assert.equal(darkMetrics.rejectCode, 'FRAME_TOO_DARK');

  // High motion between frame 1 and frame 2 rejected
  const frame1 = captureMod.extractCenterLumaAndSharpness(
    makeSharpPatternRgba(96, 128, 0),
    null,
  );
  const inverted = makeSharpPatternRgba(96, 128, 3);
  const motionMetrics = captureMod.extractCenterLumaAndSharpness(
    inverted,
    frame1.lumaGrid,
  );
  assert.equal(motionMetrics.usable, false);
  assert.equal(motionMetrics.rejectCode, 'FRAME_UNSTABLE_MOTION');
});

test('multipart builder omits client-chosen member/vector fields, enforces <2 MiB cap, and Safari lifecycle cleans up tracks & URLs', async () => {
  const captureMod = loadTsModule(
    'src/features/checkins/phone-enrollment-capture.ts',
  );

  const threeSamples = [
    {
      ordinal: 1,
      pose: contracts.EnrollmentCapturePose.FRONT,
      blob: makeSyntheticJpegBlob(150 * 1024),
      byteLength: 150 * 1024,
    },
    {
      ordinal: 2,
      pose: contracts.EnrollmentCapturePose.LEFT_SLIGHT,
      blob: makeSyntheticJpegBlob(140 * 1024),
      byteLength: 140 * 1024,
    },
    {
      ordinal: 3,
      pose: contracts.EnrollmentCapturePose.RIGHT_SLIGHT,
      blob: makeSyntheticJpegBlob(145 * 1024),
      byteLength: 145 * 1024,
    },
  ];

  const { formData, estimatedBytes } =
    captureMod.buildEnrollmentMultipartFormData({
      stationId: 'front-door',
      deviceId: 'dev_iphone_safari_01',
      captureSessionId: '11111111-2222-4333-8444-555555555555',
      requestId: 'penr_test_000001',
      challengeToken: 'chl_opaque_token_value_12345678901234567890',
      samples: threeSamples,
    });

  assert.ok(
    estimatedBytes <
      contracts.FACE_PHONE_COMPRESSION_SPEC.nextProxyBodyCapBytes,
  );
  const keys = Array.from(formData.keys());
  assert.equal(keys.includes('memberId'), false);
  assert.equal(keys.includes('draftReference'), false);
  assert.equal(keys.includes('actorId'), false);
  assert.equal(keys.includes('modelVersion'), false);
  assert.equal(keys.includes('embedding'), false);
  assert.equal(formData.getAll('samples').length, 3);

  // Over-budget multipart batch rejected before sending
  assert.throws(
    () =>
      captureMod.buildEnrollmentMultipartFormData({
        stationId: 'front-door',
        deviceId: 'dev_iphone_safari_01',
        captureSessionId: '11111111-2222-4333-8444-555555555555',
        requestId: 'penr_test_over',
        challengeToken: 'chl_opaque_token_value_12345678901234567890',
        samples: [1, 2, 3, 4].map((ordinal) => ({
          ordinal,
          pose: contracts.EnrollmentCapturePose.FRONT,
          blob: makeSyntheticJpegBlob(500 * 1024),
          byteLength: 500 * 1024,
        })),
      }),
    { code: 'MULTIPART_BATCH_TOO_LARGE' },
  );

  // Safari HTTPS & permission guidance
  const insecureErr = captureMod.classifyPhoneCameraError(null, {
    isSecureContext: false,
    protocol: 'http:',
    hostname: '192.168.1.25',
    hasMediaDevices: false,
  });
  assert.equal(insecureErr.kind, 'INSECURE_CONTEXT_HTTPS_REQUIRED');
  assert.ok(insecureErr.guidance.includes('HTTPS'));

  const deniedErr = captureMod.classifyPhoneCameraError(
    { name: 'NotAllowedError' },
    {
      isSecureContext: true,
      protocol: 'https:',
      hostname: 'gym.local',
      hasMediaDevices: true,
    },
  );
  assert.equal(deniedErr.kind, 'PERMISSION_DENIED');
  assert.ok(deniedErr.guidance.includes('Safari'));

  // Track & ObjectURL cleanup + single-flight uploader with bounded 1 retry
  let stoppedTracks = 0;
  const fakeVideo = {
    srcObject: {
      getTracks: () => [{ stop: () => (stoppedTracks += 1) }],
    },
  };
  captureMod.stopMediaStreamTracks(
    {
      getTracks: () => [
        { stop: () => (stoppedTracks += 1) },
        { stop: () => (stoppedTracks += 1) },
      ],
    },
    fakeVideo,
  );
  assert.equal(stoppedTracks, 3);
  assert.equal(fakeVideo.srcObject, null);

  const revokedUrls = [];
  const registry = captureMod.createObjectUrlRegistry({
    createObjectURL: () => `blob:id-${Math.random()}`,
    revokeObjectURL: (u) => revokedUrls.push(u),
  });
  const u1 = registry.create(makeSyntheticJpegBlob(2048));
  registry.create(makeSyntheticJpegBlob(2048));
  assert.equal(registry.activeCount(), 2);
  registry.revoke(u1);
  assert.equal(registry.activeCount(), 1);
  registry.revokeAll();
  assert.equal(registry.activeCount(), 0);
  assert.equal(revokedUrls.length, 2);

  let sendCount = 0;
  let releaseFirst;
  const uploader = captureMod.createSingleFlightEnrollmentUploader({
    maxRetries: 1,
    retryDelayMs: 100,
    waitMs: async () => undefined,
  });
  const firstRun = uploader.run(async () => {
    sendCount += 1;
    if (sendCount === 1) {
      await new Promise((r) => {
        releaseFirst = r;
      });
      throw new TypeError('Failed to fetch');
    }
    return { ok: true };
  });

  assert.equal(uploader.isInFlight(), true);
  await assert.rejects(() => uploader.run(async () => ({ ok: false })));
  releaseFirst();
  const settled = await firstRun;
  assert.deepEqual(settled, { ok: true });
  assert.equal(sendCount, 2);
  assert.equal(uploader.isInFlight(), false);
});

test('onboarding flow enforces ready phone draft, reuses member idempotencyKey on retry, preserves form on conflict, and keeps no-photo registration healthy', async () => {
  const flowMod = loadTsModule('src/features/members/member-photo-flow.ts');

  let state = flowMod.createInitialOnboardingState(1, '2026-11-29');
  const setState = (updater) => {
    state = updater(state);
  };

  state = flowMod.updateOnboardingIdentityFields(state, {
    fullName: 'Lê Hoàng Nam',
    email: 'nam.phone@auragym.vn',
    phone: '0908123456',
    photoCaptureChannel: 'PHONE',
    faceDraftReference: 'fdr_0123456789abcdef0123456789abcdef',
    faceDraftReady: false,
    faceDraftSampleCount: 0,
  });
  state = flowMod.updateOnboardingPlanFields(state, { attachPlan: false });

  let createCalls = 0;
  // 1. Incomplete phone capture draft blocks submission before POST /members
  const unreadyOutcome = await flowMod.runOnboardingSubmission({
    snapshot: state,
    getCurrentSessionId: () => state.sessionId,
    setState,
    selectedPlan: null,
    validatePhoto: async () => ({ valid: true, faceCount: 1 }),
    createMember: async () => {
      createCalls += 1;
      throw new Error('Must not create member while phone draft is incomplete');
    },
    createSubscription: async () => {
      throw new Error('Unused');
    },
  });
  assert.equal(unreadyOutcome.status, 'photo_invalid');
  assert.equal(createCalls, 0);
  assert.equal(state.activeStep, 3);

  // 2. Ready phone draft passes faceEnrollmentDraftRef + stable idempotencyKey and keeps form on 409 conflict
  state = flowMod.updateOnboardingIdentityFields(state, {
    faceDraftReady: true,
    faceDraftSampleCount: 3,
  });
  const sentPayloads = [];
  const conflictErr = Object.assign(
    new Error('Khuôn mặt trùng với hội viên đã đăng ký'),
    {
      details: {
        code: 'DUPLICATE_MEMBER_FACE',
        conflicts: [
          {
            memberId: 'mem-dup',
            memberCode: 'MEM-DUP00001',
            fullName: 'Trần Trùng Mặt',
          },
        ],
      },
    },
  );

  const failedConflict = await flowMod.runOnboardingSubmission({
    snapshot: state,
    getCurrentSessionId: () => state.sessionId,
    setState,
    selectedPlan: null,
    validatePhoto: async () => {
      throw new Error('Client TFJS validator must not run on v2 phone draft');
    },
    createMember: async (payload) => {
      sentPayloads.push(payload);
      throw conflictErr;
    },
    createSubscription: async () => {
      throw new Error('Unused');
    },
  });

  assert.equal(failedConflict.status, 'member_failed');
  assert.equal(sentPayloads.length, 1);
  assert.equal(
    sentPayloads[0].faceEnrollmentDraftRef,
    'fdr_0123456789abcdef0123456789abcdef',
  );
  assert.equal(sentPayloads[0].idPhotoUrl, undefined);
  assert.match(sentPayloads[0].idempotencyKey, /^mbr_[0-9a-f]{32}$/);
  assert.equal(state.activeStep, 3);
  assert.equal(state.fields.fullName, 'Lê Hoàng Nam');
  assert.equal(state.fieldErrors.conflicts.length, 1);

  // Retry with unchanged draft + form reuses exact same idempotencyKey
  const retrySameDraft = await flowMod.runOnboardingSubmission({
    snapshot: state,
    getCurrentSessionId: () => state.sessionId,
    setState,
    selectedPlan: null,
    validatePhoto: async () => ({ valid: true, faceCount: 1 }),
    createMember: async (payload) => {
      sentPayloads.push(payload);
      return {
        id: 'mem-created-v2',
        userId: 'usr-v2',
        memberCode: 'MEM-V2000001',
        fullName: payload.fullName,
        email: payload.email,
        phone: payload.phone ?? null,
        gender: payload.gender ?? null,
        dateOfBirth: null,
        idPhotoUrl: null,
        isActive: true,
        roles: ['MEMBER'],
        createdAt: '2026-11-28T00:00:00.000Z',
        updatedAt: '2026-11-28T00:00:00.000Z',
      };
    },
    createSubscription: async () => {
      throw new Error('Unused');
    },
  });
  assert.equal(retrySameDraft.status, 'completed');
  assert.equal(sentPayloads[1].idempotencyKey, sentPayloads[0].idempotencyKey);

  // 3. Healthy optional no-photo registration remains valid
  let noPhotoState = flowMod.createInitialOnboardingState(2, '2026-11-29');
  noPhotoState = flowMod.updateOnboardingIdentityFields(noPhotoState, {
    fullName: 'Phạm Không Ảnh',
    email: 'nophoto@auragym.vn',
  });
  noPhotoState = flowMod.updateOnboardingPlanFields(noPhotoState, {
    attachPlan: false,
  });

  let noPhotoPayload = null;
  const noPhotoRes = await flowMod.runOnboardingSubmission({
    snapshot: noPhotoState,
    getCurrentSessionId: () => noPhotoState.sessionId,
    setState: (u) => {
      noPhotoState = u(noPhotoState);
    },
    selectedPlan: null,
    validatePhoto: async () => {
      throw new Error('Should not validate empty photo');
    },
    createMember: async (payload) => {
      noPhotoPayload = payload;
      return {
        id: 'mem-nophoto',
        userId: 'usr-nophoto',
        memberCode: 'MEM-NOPHOTO1',
        fullName: payload.fullName,
        email: payload.email,
        phone: null,
        gender: 'MALE',
        dateOfBirth: null,
        idPhotoUrl: null,
        isActive: true,
        roles: ['MEMBER'],
        createdAt: '2026-11-28T00:00:00.000Z',
        updatedAt: '2026-11-28T00:00:00.000Z',
      };
    },
    createSubscription: async () => {
      throw new Error('Unused');
    },
  });
  assert.equal(noPhotoRes.status, 'completed');
  assert.equal(noPhotoPayload.idPhotoUrl, undefined);
  assert.equal(noPhotoPayload.faceEnrollmentDraftRef, undefined);
});
