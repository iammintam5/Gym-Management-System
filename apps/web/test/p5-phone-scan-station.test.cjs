/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const contracts = require('@gym/contracts');

function loadTsModule(relPath, extraGlobals = {}, customRequire = null) {
  const fullPath = path.join(__dirname, '..', relPath);
  const transpiled = ts.transpileModule(fs.readFileSync(fullPath, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;

  const exportsObj = {};
  const moduleDir = path.dirname(fullPath);

  const sandboxRequire = (specifier) => {
    if (specifier === '@/components/shared/theme-select')
      return { ThemeSelect: 'ThemeSelect' };
    if (customRequire) {
      const resolved = customRequire(specifier);
      if (resolved !== undefined) return resolved;
    }
    if (specifier === '@gym/contracts') return contracts;
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const candidateTs = path.resolve(moduleDir, `${specifier}.ts`);
      if (fs.existsSync(candidateTs)) {
        const relCandidate = path.relative(
          path.join(__dirname, '..'),
          candidateTs,
        );
        return loadTsModule(relCandidate, extraGlobals, customRequire);
      }
    }
    return require(specifier);
  };

  const sandbox = {
    exports: exportsObj,
    module: { exports: exportsObj },
    require: sandboxRequire,
    Blob,
    File,
    FormData,
    Headers,
    Response,
    AbortController,
    DOMException,
    URL,
    URLSearchParams,
    Uint8Array,
    Uint8ClampedArray,
    Float32Array,
    TypeError,
    Error,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Set,
    Map,
    JSON,
    Promise,
    Intl,
    crypto,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    ...extraGlobals,
  };
  vm.runInNewContext(transpiled, sandbox, { filename: fullPath });
  return exportsObj;
}

function createRealApiClientRuntime(fetchImpl, options = {}) {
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
    Error,
    Array,
    Promise,
    JSON,
    Map,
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

function makeSyntheticJpegBlob(byteSize) {
  const bytes = new Uint8Array(Math.max(4, byteSize));
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xe0;
  bytes[bytes.length - 2] = 0xff;
  bytes[bytes.length - 1] = 0xd9;
  return new Blob([bytes], { type: 'image/jpeg' });
}

function makeSharpPatternRgba(width, height, shiftX = 0) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const checker =
        (Math.floor((x + shiftX) / 3) + Math.floor(y / 3)) % 2 === 0;
      const val = checker ? 190 : 52;
      data[idx] = val;
      data[idx + 1] = val;
      data[idx + 2] = val;
      data[idx + 3] = 255;
    }
  }
  return { width, height, data };
}

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => {
      store.set(key, String(value));
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    rawMap: store,
  };
}

function createComponentTestHarness(relPath, options = {}) {
  const states = [];
  const refs = [];
  const effectDeps = [];
  const cleanups = [];
  const callbacks = [];
  const callbackDeps = [];
  const effects = [];
  const timers = new Map();
  const intervals = new Map();
  const docListeners = new Map();
  const winListeners = new Map();

  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;
  let callbackCursor = 0;
  let timerSeq = 0;

  const sessionStorage = options.sessionStorage ?? createMemoryStorage();
  const router = options.router ?? { replace() {}, push() {} };
  const mockDocument = {
    visibilityState: options.visibilityState ?? 'visible',
    addEventListener(type, fn) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type) ?? [];
      docListeners.set(
        type,
        list.filter((item) => item !== fn),
      );
    },
    createElement: options.createElement ?? (() => ({})),
  };

  const mockWindow = {
    isSecureContext: options.isSecureContext ?? true,
    location: {
      protocol: options.protocol ?? 'https:',
      hostname: options.hostname ?? 'gym.local',
      search: options.search ?? '?station=front-door',
    },
    sessionStorage,
    setTimeout(fn, delay = 0) {
      const id = ++timerSeq;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    setInterval(fn, delay = 0) {
      const id = ++timerSeq;
      intervals.set(id, { fn, delay });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    addEventListener(type, fn) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type) ?? [];
      winListeners.set(
        type,
        list.filter((item) => item !== fn),
      );
    },
  };

  const mockNavigator = {
    mediaDevices: options.mediaDevices ?? {
      async getUserMedia() {
        throw new Error('Unexpected getUserMedia call');
      },
    },
  };

  class RealShapeApiError extends Error {
    constructor(status, message, details = null) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.details = details;
    }
  }

  const reactMock = {
    useMemo(fn) {
      return fn();
    },
    useState(initial) {
      const index = stateCursor++;
      if (!(index in states)) {
        states[index] = typeof initial === 'function' ? initial() : initial;
      }
      return [
        states[index],
        (next) => {
          states[index] =
            typeof next === 'function' ? next(states[index]) : next;
        },
      ];
    },
    useRef(initial) {
      const index = refCursor++;
      if (!(index in refs)) {
        refs[index] = { current: initial };
      }
      return refs[index];
    },
    useCallback(fn, deps) {
      const index = callbackCursor++;
      if (
        !callbackDeps[index] ||
        deps.some((val, idx) => val !== callbackDeps[index][idx])
      ) {
        callbacks[index] = fn;
        callbackDeps[index] = deps;
      }
      return callbacks[index];
    },
    useEffect(fn, deps) {
      const index = effectCursor++;
      if (
        !deps ||
        !effectDeps[index] ||
        deps.some((val, idx) => val !== effectDeps[index][idx])
      ) {
        effectDeps[index] = deps;
        effects.push(() => {
          if (typeof cleanups[index] === 'function') {
            cleanups[index]();
          }
          cleanups[index] = fn();
        });
      }
    },
  };

  const authState = {
    isAuthenticated: options.isAuthenticated ?? true,
    user: {
      id: 'usr-staff-1',
      roles: options.roles ?? [contracts.UserRole.STAFF],
    },
  };

  const useAuthStoreMock = Object.assign(
    (selector) => (selector ? selector(authState) : authState),
    {
      persist: {
        hasHydrated: () => options.hydrated ?? true,
        onFinishHydration: () => () => undefined,
      },
    },
  );

  const invalidatedKeys = [];
  const queryClientMock = {
    invalidateQueries: async ({ queryKey }) => {
      invalidatedKeys.push(Array.from(queryKey));
    },
  };

  const apiClientMock = options.apiClient ?? {
    async get() {
      throw new Error('Unexpected GET');
    },
    async post() {
      throw new Error('Unexpected POST');
    },
  };

  const extraGlobals = {
    performance: options.performance ?? performance,
    window: mockWindow,
    document: mockDocument,
    navigator: mockNavigator,
  };

  const loaded = loadTsModule(relPath, extraGlobals, (specifier) => {
    if (specifier === 'react') return reactMock;
    if (specifier === 'react/jsx-runtime') {
      return {
        jsx: (type, props) => ({ type, props }),
        jsxs: (type, props) => ({ type, props }),
        Fragment: 'Fragment',
      };
    }
    if (specifier === 'next/link') return { default: 'a' };
    if (specifier === 'next/navigation') {
      return {
        useRouter: () => router,
        useSearchParams: () =>
          new URLSearchParams(mockWindow.location.search.replace(/^\?/, '')),
      };
    }
    if (specifier === 'lucide-react') {
      return new Proxy({}, { get: (_, key) => String(key) });
    }
    if (specifier === '@tanstack/react-query') {
      return {
        useQueryClient: () => queryClientMock,
      };
    }
    if (specifier === '@/lib/camera-stream')
      return loadTsModule('src/lib/camera-stream.ts', {
        setTimeout: mockWindow.setTimeout,
        clearTimeout: mockWindow.clearTimeout,
      });
    if (specifier === '@/lib/utils') {
      return {
        cn: (...vals) => vals.filter(Boolean).join(' '),
        formatTimeVi: (iso) => String(iso).slice(11, 19),
      };
    }
    if (specifier === '@/services/api-client') {
      return {
        apiClient: apiClientMock,
        ApiClientError: RealShapeApiError,
      };
    }
    if (specifier === '@/features/members/face-conflicts')
      return { FaceConflicts: 'FaceConflicts' };
    if (specifier === '@/features/members/member-photo-flow')
      return { getFaceConflicts: () => [] };
    if (specifier === '@/features/checkins/station')
      return loadTsModule('src/features/checkins/station.ts');
    if (specifier === '@/stores/auth-store') {
      return {
        useAuthStore: useAuthStoreMock,
      };
    }
    if (specifier === './phone-face-presence' && options.presenceOverride)
      return options.presenceOverride;
    if (specifier === './phone-face-scan-loop' && options.scanLoopOverride) {
      return {
        ...loadTsModule('src/features/checkins/phone-face-scan-loop.ts'),
        ...options.scanLoopOverride,
      };
    }
    return undefined;
  });

  function collectNodes(node) {
    if (!node || typeof node !== 'object') return [];
    if (Array.isArray(node)) return node.flatMap(collectNodes);
    const elementChildren = collectNodes(node.props?.children);
    return [node, ...elementChildren];
  }

  function collectText(node) {
    if (node == null || typeof node === 'boolean') return '';
    if (Array.isArray(node)) return node.map(collectText).join(' ');
    if (typeof node !== 'object') return String(node);
    return collectText(node.props?.children);
  }

  return {
    RealShapeApiError,
    sessionStorage,
    mockDocument,
    mockWindow,
    invalidatedKeys,
    refs,
    timers,
    intervals,
    render(exportName, props = {}) {
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
      callbackCursor = 0;
      return loaded[exportName](props);
    },
    async flushEffectsAndTimers(maxDelay = 50) {
      for (const runEffect of effects.splice(0)) {
        runEffect();
      }
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.delay <= maxDelay) {
          timers.delete(id);
          entry.fn();
        }
      }
      for (let i = 0; i < 8; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
    dispatchDocumentEvent(type) {
      for (const fn of docListeners.get(type) ?? []) {
        fn();
      }
    },
    dispatchWindowEvent(type) {
      for (const fn of winListeners.get(type) ?? []) {
        fn();
      }
    },
    unmountAll() {
      for (let i = 0; i < cleanups.length; i++) {
        if (typeof cleanups[i] === 'function') {
          cleanups[i]();
          cleanups[i] = undefined;
        }
      }
    },
    collectNodes,
    collectText,
  };
}

test('P5 scan frame capture stays unmirrored within <=960px / <=512KiB and multipart FormData omits client identity', async () => {
  const loopMod = loadTsModule('src/features/checkins/phone-face-scan-loop.ts');

  const drawOps = [];
  const createSharpCanvas = () => ({
    width: 0,
    height: 0,
    getContext() {
      return {
        drawImage(_src, dx, dy, dw, dh) {
          drawOps.push({ dx, dy, dw, dh });
        },
        getImageData(_x, _y, w, h) {
          return makeSharpPatternRgba(w, h, 0);
        },
      };
    },
    toBlob(cb, _mime, quality) {
      assert.equal(quality, 0.85);
      cb(makeSyntheticJpegBlob(118 * 1024));
    },
  });

  const frame = await loopMod.captureScanCompressedFrame({
    video: {
      readyState: 4,
      videoWidth: 1080,
      videoHeight: 1440,
      ended: false,
      className: 'h-full w-full object-cover -scale-x-100',
    },
    createCanvas: createSharpCanvas,
    waitMs: async () => undefined,
  });

  assert.equal(frame.width, 720);
  assert.equal(frame.height, 960);
  assert.ok(
    frame.width * frame.height <=
      contracts.FACE_PHONE_SCAN_SPEC.hardMaxDecodedPixels,
  );
  assert.ok(
    frame.byteLength <= contracts.FACE_PHONE_SCAN_SPEC.hardMaxFrameBytes,
  );
  assert.equal(
    drawOps.every((op) => op.dx === 0 && op.dy === 0 && op.dw > 0 && op.dh > 0),
    true,
  );

  const formData = loopMod.buildScanMultipartFormData({
    stationId: 'front-door',
    deviceId: 'dev_scan_iphone_01',
    requestId: 'pscn_0123456789abcdef01234567',
    challengeToken: 'chl_scan_token_12345678901234567890',
    frameBlob: frame.blob,
  });

  const keys = Array.from(formData.keys()).sort();
  assert.deepEqual(keys, [
    'challengeToken',
    'deviceId',
    'frame',
    'requestId',
    'stationId',
  ]);
  for (const forbidden of [
    'memberId',
    'memberCode',
    'userId',
    'actorId',
    'embedding',
    'descriptor',
    'modelVersion',
    'revision',
  ]) {
    assert.equal(formData.has(forbidden), false);
  }
  const uploadedFile = formData.get('frame');
  assert.equal(uploadedFile.size, 118 * 1024);
});

test('HTTP server errors retain uncertain scan identity; ordinary validation errors stay definitive', () => {
  const loopMod = loadTsModule('src/features/checkins/phone-face-scan-loop.ts');
  for (let status = 500; status <= 599; status += 1) {
    assert.equal(
      loopMod.isUncertainRetryableScanError({ status }),
      true,
      String(status),
    );
  }
  for (const status of [400, 401, 403, 404, 409, 413, 422]) {
    assert.equal(
      loopMod.isUncertainRetryableScanError({ status }),
      false,
      String(status),
    );
  }
});

test('Finding 6 + single-flight: real ApiClientError.details decoding distinguishes CHALLENGE_INVALID_OR_EXPIRED from grant revocation', async () => {
  const loopMod = loadTsModule('src/features/checkins/phone-face-scan-loop.ts');

  // Instantiate actual ApiClientError thrown by src/services/api-client.ts on HTTP 401
  let responseCode =
    contracts.CameraStationErrorCode.CHALLENGE_INVALID_OR_EXPIRED;
  const runtime = createRealApiClientRuntime(async (url) => {
    if (String(url).endsWith('/auth/refresh')) {
      return new Response(
        JSON.stringify({
          accessToken: 'tok_refreshed',
          refreshToken: 'ref_refreshed',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        statusCode: 401,
        code: responseCode,
        message: `HTTP error for ${responseCode}`,
      }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    );
  });

  let caughtChallengeErr = null;
  try {
    await runtime.apiClient.post('/checkins/camera/v2/scan', new FormData());
  } catch (err) {
    caughtChallengeErr = err;
  }

  assert.ok(caughtChallengeErr);
  assert.equal(caughtChallengeErr.name, 'ApiError');
  assert.equal(
    caughtChallengeErr.details?.code,
    contracts.CameraStationErrorCode.CHALLENGE_INVALID_OR_EXPIRED,
  );
  assert.equal(caughtChallengeErr.data, undefined);

  const parsedChallengeErr =
    loopMod.extractScanTransportError(caughtChallengeErr);
  assert.equal(
    parsedChallengeErr.code,
    contracts.CameraStationErrorCode.CHALLENGE_INVALID_OR_EXPIRED,
  );
  assert.equal(
    loopMod.isDefinitiveGrantInvalidationError(parsedChallengeErr),
    false,
  );

  // Contrast: real ApiClientError with CAMERA_GRANT_REVOKED MUST invalidate grant
  responseCode = contracts.CameraStationErrorCode.CAMERA_GRANT_REVOKED;
  let caughtRevokeErr = null;
  try {
    await runtime.apiClient.post('/checkins/camera/v2/scan', new FormData());
  } catch (err) {
    caughtRevokeErr = err;
  }
  const parsedRevokeErr = loopMod.extractScanTransportError(caughtRevokeErr);
  assert.equal(
    parsedRevokeErr.code,
    contracts.CameraStationErrorCode.CAMERA_GRANT_REVOKED,
  );
  assert.equal(
    loopMod.isDefinitiveGrantInvalidationError(parsedRevokeErr),
    true,
  );
});

test('Findings 4 & 5: stationary visitor is NOT re-submitted past 2 minutes, uncertain retry exhaustion halts without minting new requestId, and frame evicts cleanly', async () => {
  const loopMod = loadTsModule('src/features/checkins/phone-face-scan-loop.ts');

  let clockMs = 1_000_000;
  let captureCalls = 0;
  let challengeCalls = 0;
  let currentLumaShift = 0;
  let activeInFlightCount = 0;
  let maxObservedConcurrency = 0;
  let reqSeq = 0;
  const statusHistory = [];
  const invalidatedReasons = [];

  const frameBlobA = makeSyntheticJpegBlob(96 * 1024);
  const frameBlobB = makeSyntheticJpegBlob(92 * 1024);

  const makeGrid = (shift) => {
    const grid = new Float32Array(64);
    for (let i = 0; i < grid.length; i++) {
      grid[i] = ((i + shift) % 2 === 0 ? 180 : 60) + shift;
    }
    return grid;
  };

  let submitBehavior = async () => {
    throw new Error('unconfigured');
  };
  const submittedEnvelopes = [];
  let lastSubmitSignal = null;

  const controller = loopMod.createAutomaticPhoneScanController({
    stationId: 'front-door',
    deviceId: 'dev_scan_iphone_01',
    getVideo: () => ({
      readyState: 4,
      videoWidth: 720,
      videoHeight: 960,
      ended: false,
    }),
    captureFrame: async () => {
      captureCalls += 1;
      const blob = captureCalls === 1 ? frameBlobA : frameBlobB;
      return {
        blob,
        byteLength: blob.size,
        width: 720,
        height: 960,
        qualityUsed: 0.85,
        sharpnessScore: 22,
        meanLuma: 120,
        lumaGrid: makeGrid(currentLumaShift),
      };
    },
    issueChallenge: async () => {
      challengeCalls += 1;
      return {
        challengeId: `cid_${challengeCalls}`,
        stationId: 'front-door',
        grantRevision: 1,
        purpose: contracts.CameraGrantPurpose.SCAN,
        captureSessionId: null,
        challengeToken: `chl_token_${challengeCalls}`,
        expiresAt: '2026-11-29T05:05:00.000Z',
        ttlSeconds: 30,
      };
    },
    submitScanMultipart: async (formData, signal) => {
      activeInFlightCount += 1;
      maxObservedConcurrency = Math.max(
        maxObservedConcurrency,
        activeInFlightCount,
      );
      lastSubmitSignal = signal;
      const frameFile = formData.get('frame');
      submittedEnvelopes.push({
        requestId: formData.get('requestId'),
        challengeToken: formData.get('challengeToken'),
        frameSize: frameFile.size,
      });
      try {
        return await submitBehavior(formData, signal);
      } finally {
        activeInFlightCount -= 1;
      }
    },
    onStatusChange: (snap) => {
      statusHistory.push(snap);
    },
    onGrantInvalidated: (reason) => {
      invalidatedReasons.push(reason);
    },
    now: () => clockMs,
    scheduleTimer: () => 1,
    clearScheduledTimer: () => undefined,
    createRequestId: () => `pscn_req_${++reqSeq}`,
    scanCadenceMs: 900,
    acceptedDisplayHoldMs: 3_000,
    rejectedDisplayHoldMs: 2_000,
    maxUncertainRetries: 2,
    retryBaseBackoffMs: 600,
    retryMaxBackoffMs: 2_400,
    maxUncertainFrameRetentionMs: 120_000,
  });

  // 1. Single-flight + response loss + real ApiClientError.details CHALLENGE_INVALID_OR_EXPIRED refresh
  let unblockFirstSubmit;
  let attemptCounter = 0;
  submitBehavior = async () => {
    attemptCounter += 1;
    if (attemptCounter === 1) {
      await new Promise((resolve) => {
        unblockFirstSubmit = resolve;
      });
      throw new TypeError('Failed to fetch');
    }
    if (attemptCounter === 2) {
      // Actual ApiError shape from api-client.ts (`details.code`, no `.code` or `.data`)
      throw Object.assign(new Error('Camera challenge expired'), {
        name: 'ApiError',
        status: 401,
        details: {
          statusCode: 401,
          code: contracts.CameraStationErrorCode.CHALLENGE_INVALID_OR_EXPIRED,
          message: 'Camera challenge expired',
        },
      });
    }
    return {
      requestId: 'pscn_req_1',
      stationId: 'front-door',
      grantRevision: 1,
      outcome: contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER,
      checkinStatus: contracts.CheckinStatus.ACCEPTED,
      memberCode: 'MEM-SCAN0001',
      memberFullName: 'Nguyễn Minh Quân',
      rejectionReason: null,
      message: 'Đã ghi nhận check-in. Mời hội viên vào tập.',
      evaluatedAt: '2026-11-29T05:00:02.000Z',
    };
  };

  const firstTickPromise = controller.runSingleTickForTest();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.isInFlight(), true);

  // Overlapping tick while in-flight is strictly ignored
  await controller.runSingleTickForTest();
  assert.equal(maxObservedConcurrency, 1);
  assert.equal(captureCalls, 1);

  unblockFirstSubmit();
  await firstTickPromise;
  assert.equal(controller.getPendingEnvelope()?.requestId, 'pscn_req_1');
  assert.equal(invalidatedReasons.length, 0);

  // Retry refreshes expired challenge via real details.code shape and completes ACCEPTED
  clockMs += 700;
  await controller.runSingleTickForTest();
  assert.equal(controller.getPendingEnvelope(), null);
  assert.equal(invalidatedReasons.length, 0);
  assert.deepEqual(submittedEnvelopes, [
    {
      requestId: 'pscn_req_1',
      challengeToken: 'chl_token_1',
      frameSize: frameBlobA.size,
    },
    {
      requestId: 'pscn_req_1',
      challengeToken: 'chl_token_1',
      frameSize: frameBlobA.size,
    },
    {
      requestId: 'pscn_req_1',
      challengeToken: 'chl_token_2',
      frameSize: frameBlobA.size,
    },
  ]);

  // 2. Finding 5: Stationary accepted visitor stays in frame for +70s and +150s (> 2 minutes, > 60s anti-passback)
  //    Controller MUST NOT re-submit while luma grid is unchanged!
  for (const deltaMs of [10_000, 60_000, 80_000]) {
    clockMs += deltaMs; // Cumulative +150,000 ms (2.5 minutes)
    await controller.runSingleTickForTest();
  }
  assert.equal(submittedEnvelopes.length, 3); // Zero new submissions for stationary visitor!

  // Genuine visitor departure / new visitor arrival (scene luma changes significantly)
  currentLumaShift = 45;
  clockMs += 1_500;

  // 3. Finding 4: All responses lost -> exhausts bounded retries on pscn_req_2 and HALTS without minting pscn_req_3!
  const lostReqIds = [];
  submitBehavior = async (fd) => {
    lostReqIds.push(fd.get('requestId'));
    // A lost response followed by HTTP 500/502 must retain one operation identity.
    if (lostReqIds.length === 1) throw new TypeError('Failed to fetch');
    throw Object.assign(new Error('Internal server error'), {
      status: lostReqIds.length === 2 ? 500 : 502,
      details: { message: 'Internal server error' },
    });
  };

  for (let i = 0; i < 6; i++) {
    await controller.runSingleTickForTest();
    clockMs += 12_000; // Spans +72s (> 60s anti-passback), still < 120s frame retention
  }

  assert.deepEqual(lostReqIds, ['pscn_req_2', 'pscn_req_2', 'pscn_req_2']);
  assert.equal(new Set(lostReqIds).size, 1);
  assert.equal(controller.isHaltedByUncertainty(), true);
  assert.equal(statusHistory.at(-1).phase, 'UNCERTAIN_RECOVERY');
  assert.equal(statusHistory.at(-1).canRetrySameRequest, true);

  // Operator clicks "Kiểm tra lại lượt vừa quét" at +72s (past 60s anti-passback) -> re-sends EXACT pscn_req_2!
  const recoveredReqIds = [];
  submitBehavior = async (fd) => {
    recoveredReqIds.push(fd.get('requestId'));
    return {
      requestId: fd.get('requestId'),
      stationId: 'front-door',
      grantRevision: 1,
      outcome: contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER,
      checkinStatus: contracts.CheckinStatus.ACCEPTED,
      memberCode: 'MEM-SCAN0002',
      memberFullName: 'Lê Thanh Tùng',
      rejectionReason: null,
      message: 'Đã ghi nhận check-in.',
      evaluatedAt: '2026-11-29T05:03:00.000Z',
    };
  };

  const resolved = await controller.retryUnresolvedOperation();
  assert.equal(resolved, true);
  assert.deepEqual(recoveredReqIds, ['pscn_req_2']);
  assert.equal(controller.isHaltedByUncertainty(), false);
  assert.equal(statusHistory.at(-1).phase, 'ACCEPTED');

  // 4. Raw frame eviction after maxUncertainFrameRetentionMs (120s): frees Blob while keeping uncertainty latched
  currentLumaShift = 90;
  clockMs += 2_000;
  submitBehavior = async () => {
    throw new TypeError('Failed to fetch');
  };
  await controller.runSingleTickForTest(); // Initial pscn_req_3
  clockMs += 1_500;
  await controller.runSingleTickForTest(); // Retry 1
  clockMs += 3_000;
  await controller.runSingleTickForTest(); // Retry 2 -> halted in UNCERTAIN_RECOVERY
  assert.equal(controller.getPendingEnvelope()?.requestId, 'pscn_req_3');
  assert.notEqual(controller.getPendingEnvelope()?.frameBlob, null);

  // Advance past 120s retention window -> raw frameBlob evicted, uncertainty metadata still blocks new requestId!
  clockMs += 130_000;
  const retryAfterExpiry = await controller.retryUnresolvedOperation();
  assert.equal(retryAfterExpiry, false);
  assert.equal(controller.getPendingEnvelope()?.frameBlob, null);
  assert.equal(controller.isHaltedByUncertainty(), true);
  assert.equal(statusHistory.at(-1).canRetrySameRequest, false);

  await controller.acknowledgeUncertaintyAndReset();
  assert.equal(controller.isHaltedByUncertainty(), false);
  assert.equal(controller.getPendingEnvelope(), null);

  // 5. stopAndAbort() immediately aborts active in-flight request
  currentLumaShift = 15;
  submitBehavior = async (_fd, signal) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () =>
        reject(new DOMException('Aborted', 'AbortError')),
      );
    });

  const abortTick = controller.runSingleTickForTest();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.isInFlight(), true);
  assert.equal(lastSubmitSignal.aborted, false);

  controller.stopAndAbort();
  assert.equal(lastSubmitSignal.aborted, true);
  assert.equal(controller.isRunning(), false);
  await abortTick;
});

test('PhoneFaceScanStation enforces SCAN purpose isolation, renders zero per-visitor check-in button, avoids gallery calls, and cleans up on hide/revoke/unmount', async () => {
  const sessionStorage = createMemoryStorage();
  sessionStorage.setItem(
    'aura_phone_enroll_grant_v2',
    JSON.stringify({
      stationId: 'front-door',
      deviceId: 'dev_enroll_only',
      grantToken: 'grt_enroll_secret',
      grant: {
        grantId: 'g-enroll',
        stationId: 'front-door',
        revision: 1,
        purpose: contracts.CameraGrantPurpose.ENROLL_CAPTURE,
        deviceId: 'dev_enroll_only',
        issuedAt: '2026-11-29T05:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
        lastSeenAt: '2026-11-29T05:00:00.000Z',
      },
    }),
  );

  const apiCalls = [];
  let stopAndAbortCount = 0;
  let stoppedMediaTracks = 0;
  let heartbeatShouldRevoke = false;
  let activeScanDeps;

  const fakeTrack = {
    onended: null,
    stop() {
      stoppedMediaTracks += 1;
    },
  };
  const fakeStream = {
    getTracks: () => [fakeTrack],
    getVideoTracks: () => [fakeTrack],
  };

  let harnessInstance;
  let redeemResponsePurpose = contracts.CameraGrantPurpose.ENROLL_CAPTURE;

  const apiClient = {
    async get(url) {
      apiCalls.push({ method: 'GET', url });
      throw new Error(`Unexpected GET ${url}`);
    },
    async post(url, body, config) {
      apiCalls.push({ method: 'POST', url, body, config });
      if (url === '/checkins/camera/v2/scan') {
        assert.equal(
          sessionStorage.getItem('aura_phone_scan_unresolved_v2'),
          body.get('requestId'),
        );
        throw new TypeError('Simulated response loss');
      }
      if (url === '/checkins/camera/v2/pairings/redeem') {
        return {
          grantToken: `grt_${redeemResponsePurpose.toLowerCase()}_token`,
          grantHeaderName: contracts.CAMERA_GRANT_HEADER,
          grant: {
            grantId: 'grant-1',
            stationId: body.stationId,
            revision: 1,
            deviceId: body.deviceId,
            purpose: redeemResponsePurpose,
            issuedAt: '2026-11-29T05:00:00.000Z',
            expiresAt: '2099-01-01T00:00:00.000Z',
            lastSeenAt: '2026-11-29T05:00:00.000Z',
          },
        };
      }
      if (url === '/checkins/camera/v2/phone/disconnect') {
        return {
          stationId: body.stationId,
          revoked: true,
          revision: 2,
          revokedAt: '2026-11-29T05:00:05.000Z',
        };
      }
      if (url === '/checkins/camera/v2/phone/heartbeat') {
        if (heartbeatShouldRevoke) {
          throw new harnessInstance.RealShapeApiError(401, 'Grant revoked', {
            statusCode: 401,
            code: contracts.CameraStationErrorCode.CAMERA_GRANT_REVOKED,
            message: 'Grant revoked',
          });
        }
        return {
          stationId: body.stationId,
          online: true,
          grant: {
            grantId: 'grant-1',
            stationId: body.stationId,
            revision: 1,
            deviceId: body.deviceId,
            purpose: contracts.CameraGrantPurpose.SCAN,
            issuedAt: '2026-11-29T05:00:00.000Z',
            expiresAt: '2099-01-01T00:00:00.000Z',
            lastSeenAt: '2026-11-29T05:00:05.000Z',
          },
          activeCaptureAssignment: null,
        };
      }
      throw new Error(`Unexpected POST ${url}`);
    },
  };

  const scanLoopOverride = {
    createAutomaticPhoneScanController(deps) {
      activeScanDeps = deps;
      return {
        start() {
          deps.onStatusChange({
            phase: 'WAITING_VISITOR',
            message: 'Mời hội viên đứng vào khung hình để tự động check-in.',
            memberCode: null,
            memberFullName: null,
            lastOutcome: null,
            checkinStatus: null,
            inFlight: false,
            pendingRequestId: null,
            canRetrySameRequest: false,
          });
        },
        stopAndAbort() {
          stopAndAbortCount += 1;
        },
        isRunning: () => true,
        isInFlight: () => false,
        isHaltedByUncertainty: () => false,
        getPendingEnvelope: () => null,
        retryUnresolvedOperation: async () => false,
        acknowledgeUncertaintyAndReset: async () => undefined,
        runSingleTickForTest: async () => undefined,
      };
    },
  };

  harnessInstance = createComponentTestHarness(
    'src/features/checkins/phone-face-scan-station.tsx',
    {
      sessionStorage,
      apiClient,
      scanLoopOverride,
      mediaDevices: {
        async getUserMedia() {
          return fakeStream;
        },
      },
    },
  );

  let tree = harnessInstance.render('PhoneFaceScanStation');
  await harnessInstance.flushEffectsAndTimers();
  assert.ok(
    harnessInstance.collectText(tree).includes('Ghép nối điện thoại với quầy'),
  );

  // Attempt to redeem an ENROLL_CAPTURE code on /camera/scan -> rejected & disconnected
  const codeInput = harnessInstance
    .collectNodes(tree)
    .find((n) => n.type === 'input' && n.props?.id === 'scan-pairing-code');
  codeInput.props.onChange({ target: { value: 'ABCD-EFGH-JKLM-NPQR' } });
  tree = harnessInstance.render('PhoneFaceScanStation');
  const form = harnessInstance
    .collectNodes(tree)
    .find((n) => n.type === 'form');
  form.props.onSubmit({ preventDefault() {} });
  await harnessInstance.flushEffectsAndTimers();
  tree = harnessInstance.render('PhoneFaceScanStation');

  assert.equal(
    apiCalls.some((c) => c.url === '/checkins/camera/v2/phone/disconnect'),
    true,
  );
  assert.equal(sessionStorage.getItem('aura_phone_station_grant_v2'), null);
  assert.ok(
    harnessInstance
      .collectText(tree)
      .includes('Mã vừa nhập dành cho chụp ảnh đăng ký'),
  );
  assert.notEqual(sessionStorage.getItem('aura_phone_enroll_grant_v2'), null);

  // Redeem a valid SCAN pairing code
  redeemResponsePurpose = contracts.CameraGrantPurpose.SCAN;
  const codeInput2 = harnessInstance
    .collectNodes(tree)
    .find((n) => n.type === 'input' && n.props?.id === 'scan-pairing-code');
  codeInput2.props.onChange({ target: { value: 'SCAN-2345-6789-ABCD' } });
  tree = harnessInstance.render('PhoneFaceScanStation');
  const form2 = harnessInstance
    .collectNodes(tree)
    .find((n) => n.type === 'form');
  form2.props.onSubmit({ preventDefault() {} });
  await harnessInstance.flushEffectsAndTimers();
  tree = harnessInstance.render('PhoneFaceScanStation');
  await harnessInstance.flushEffectsAndTimers();

  const fakeVideoElement = {
    readyState: 4,
    videoWidth: 720,
    videoHeight: 960,
    ended: false,
    srcObject: null,
    addEventListener() {},
    removeEventListener() {},
    async play() {
      return undefined;
    },
  };
  harnessInstance
    .collectNodes(tree)
    .find((n) => n.type === 'video').props.ref.current = fakeVideoElement;

  const enableCamBtn = harnessInstance
    .collectNodes(tree)
    .find(
      (n) =>
        n.type === 'button' &&
        harnessInstance.collectText(n).includes('Bật camera tự động quét'),
    );
  assert.ok(enableCamBtn);
  enableCamBtn.props.onClick();
  await harnessInstance.flushEffectsAndTimers();
  tree = harnessInstance.render('PhoneFaceScanStation');
  await harnessInstance.flushEffectsAndTimers();
  tree = harnessInstance.render('PhoneFaceScanStation');

  const videoNode = harnessInstance
    .collectNodes(tree)
    .find((n) => n.type === 'video');
  assert.ok(videoNode);
  assert.equal(videoNode.props.playsInline, true);
  assert.equal(videoNode.props.autoPlay, true);
  assert.equal(videoNode.props.muted, true);
  assert.ok(videoNode.props.className.includes('-scale-x-100'));

  // Verify NO per-visitor manual check-in button exists during normal operation
  const buttonLabels = harnessInstance
    .collectNodes(tree)
    .filter((n) => n.type === 'button')
    .map((b) => harnessInstance.collectText(b).trim());
  assert.deepEqual(buttonLabels, [
    'Ngắt trạm',
    'Tạm dừng camera',
    'Đang soi gương',
  ]);

  const renderedCopy = harnessInstance.collectText(tree);
  for (const forbiddenTerm of [
    'RBAC',
    'ACID',
    'Anti-passback',
    'POST /',
    'GET /',
    'cosine',
    '512D',
    'buffalo_m',
    'confidence',
  ]) {
    assert.equal(renderedCopy.includes(forbiddenTerm), false);
  }

  assert.equal(
    apiCalls.some((c) => c.url.includes('/checkins/camera/members')),
    false,
  );

  const interruptedForm = new FormData();
  interruptedForm.set('requestId', 'pscn_hide_1');
  await assert.rejects(() =>
    activeScanDeps.submitScanMultipart(
      interruptedForm,
      new AbortController().signal,
    ),
  );
  assert.equal(
    sessionStorage.getItem('aura_phone_scan_unresolved_v2'),
    'pscn_hide_1',
  );

  // Lifecycle: document hidden stops camera tracks and aborts scan loop
  harnessInstance.mockDocument.visibilityState = 'hidden';
  harnessInstance.dispatchDocumentEvent('visibilitychange');
  assert.ok(stopAndAbortCount >= 1);
  assert.ok(stoppedMediaTracks >= 1);
  tree = harnessInstance.render('PhoneFaceScanStation');
  assert.ok(
    harnessInstance.collectText(tree).includes('Lượt quét trước bị gián đoạn'),
  );
  const blockedOpen = harnessInstance
    .collectNodes(tree)
    .find(
      (n) =>
        n.type === 'button' &&
        harnessInstance.collectText(n).includes('Bật camera tự động quét'),
    );
  assert.equal(blockedOpen.props.disabled, true);

  // Real ApiError 401 revocation on heartbeat clears grant and returns to pairing screen
  harnessInstance.mockDocument.visibilityState = 'visible';
  heartbeatShouldRevoke = true;
  harnessInstance.dispatchDocumentEvent('visibilitychange');
  await harnessInstance.flushEffectsAndTimers();
  tree = harnessInstance.render('PhoneFaceScanStation');
  assert.equal(sessionStorage.getItem('aura_phone_station_grant_v2'), null);
  assert.ok(
    harnessInstance.collectText(tree).includes('Ghép nối điện thoại với quầy'),
  );

  harnessInstance.unmountAll();
});

test('DeskScanStationControl issues/revokes SCAN pairings, polls typed outcomes with afterEventId, and retired /camera entry avoids gallery calls', async () => {
  const stationMod = loadTsModule('src/features/checkins/station.ts');
  assert.equal(
    stationMod.cameraStationPath('front-door'),
    '/camera/scan?station=front-door',
  );

  const legacyCalls = [];
  const legacyHarness = createComponentTestHarness(
    'src/features/checkins/camera-station.tsx',
    {
      apiClient: {
        async get(url) {
          legacyCalls.push(url);
          throw new Error('Must not fetch legacy gallery');
        },
        async post(url) {
          legacyCalls.push(url);
          throw new Error('Must not post to legacy camera');
        },
      },
    },
  );
  const legacyTree = legacyHarness.render('CameraStation');
  await legacyHarness.flushEffectsAndTimers();
  assert.equal(legacyCalls.length, 0);
  const anchorHrefs = legacyHarness
    .collectNodes(legacyTree)
    .filter((n) => n.type === 'a')
    .map((n) => n.props.href);
  assert.deepEqual(anchorHrefs, [
    '/camera/scan?station=front-door&device=desktop',
    '/camera/enroll?station=front-door',
  ]);

  const deskApiCalls = [];
  let currentStationPayload = {
    stationId: 'front-door',
    revision: 0,
    paired: false,
    online: false,
    lastSeenAt: null,
    hasPendingPairing: false,
    pendingPairingExpiresAt: null,
    activeGrant: null,
    activeCaptureSession: null,
    latestOutcome: null,
  };

  const deskHarness = createComponentTestHarness(
    'src/features/checkins/desk-scan-station-control.tsx',
    {
      apiClient: {
        async get(url) {
          deskApiCalls.push({ method: 'GET', url });
          return currentStationPayload;
        },
        async post(url, body) {
          deskApiCalls.push({ method: 'POST', url, body });
          if (url.endsWith('/pairings')) {
            return {
              stationId: 'front-door',
              purpose: contracts.CameraGrantPurpose.SCAN,
              pairingCode: 'WXYZ-2345-6789-ABCD',
              stationRevision: 1,
              expiresAt: '2099-01-01T05:12:00.000Z',
              ttlSeconds: 60,
            };
          }
          if (url.endsWith('/revoke')) {
            currentStationPayload = {
              ...currentStationPayload,
              paired: false,
              online: false,
              activeGrant: null,
              latestOutcome: null,
            };
            return {
              stationId: 'front-door',
              revoked: true,
              revision: 2,
              revokedAt: '2026-11-29T05:11:00.000Z',
            };
          }
          throw new Error(`Unexpected desk POST ${url}`);
        },
      },
    },
  );

  let deskTree = deskHarness.render('DeskScanStationControl');
  await deskHarness.flushEffectsAndTimers();
  deskTree = deskHarness.render('DeskScanStationControl');

  // Issue SCAN pairing
  const issueBtn = deskHarness
    .collectNodes(deskTree)
    .find(
      (n) =>
        n.type === 'button' &&
        deskHarness.collectText(n).includes('Cấp mã ghép nối điện thoại'),
    );
  issueBtn.props.onClick();
  await deskHarness.flushEffectsAndTimers();
  deskTree = deskHarness.render('DeskScanStationControl');
  assert.ok(deskHarness.collectText(deskTree).includes('WXYZ-2345-6789-ABCD'));

  // Simulate phone paired + matched ACCEPTED scan event arriving on station poll
  currentStationPayload = {
    stationId: 'front-door',
    revision: 2,
    paired: true,
    online: true,
    lastSeenAt: '2026-11-29T05:10:00.000Z',
    hasPendingPairing: false,
    pendingPairingExpiresAt: null,
    activeGrant: {
      grantId: 'g-scan-1',
      stationId: 'front-door',
      revision: 2,
      deviceId: 'dev_scan_01',
      purpose: contracts.CameraGrantPurpose.SCAN,
      issuedAt: '2026-11-29T05:09:50.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
      lastSeenAt: '2026-11-29T05:10:00.000Z',
    },
    activeCaptureSession: null,
    latestOutcome: {
      eventId: 'evt-scan-matched-1',
      receivedAt: '2026-11-29T05:10:00.000Z',
      comparisonPhotoAvailable: false,
      result: {
        requestId: 'pscn_desk_1',
        stationId: 'front-door',
        grantRevision: 2,
        outcome: contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER,
        evaluatedAt: '2026-11-29T05:10:00.000Z',
        checkin: {
          id: 'chk-1',
          memberId: 'mem-1',
          memberCode: 'MEM-DESK0001',
          memberFullName: 'Trần Thu Hà',
          planName: 'Aura Unlimited 12M',
          status: contracts.CheckinStatus.ACCEPTED,
          rejectionReason: null,
          checkedInAt: '2026-11-29T05:10:00.000Z',
        },
      },
    },
  };

  let refreshBtn = deskHarness
    .collectNodes(deskTree)
    .find(
      (n) =>
        n.type === 'button' &&
        n.props['aria-label'] === 'Làm mới trạng thái camera quét',
    );
  refreshBtn.props.onClick();
  await deskHarness.flushEffectsAndTimers();
  deskTree = deskHarness.render('DeskScanStationControl');

  const matchedDeskText = deskHarness.collectText(deskTree);
  assert.ok(matchedDeskText.includes('Trần Thu Hà'));
  assert.ok(matchedDeskText.includes('MEM-DESK0001'));
  assert.ok(matchedDeskText.includes('Cho phép vào tập'));
  assert.deepEqual(deskHarness.invalidatedKeys, [
    ['reception-checkins'],
    ['reception-checkin-stats'],
  ]);

  // Next poll sends ?afterEventId=evt-scan-matched-1 and renders non-matched outcome cleanly
  currentStationPayload = {
    ...currentStationPayload,
    latestOutcome: {
      eventId: 'evt-scan-unknown-2',
      receivedAt: '2026-11-29T05:10:15.000Z',
      comparisonPhotoAvailable: false,
      result: {
        requestId: 'pscn_desk_2',
        stationId: 'front-door',
        grantRevision: 2,
        outcome: contracts.FaceRecognitionOutcomeCode.UNKNOWN_PERSON,
        evaluatedAt: '2026-11-29T05:10:15.000Z',
        checkin: null,
        reasonCode: contracts.FaceRecognitionOutcomeCode.UNKNOWN_PERSON,
        message: 'Khách chưa đăng ký khuôn mặt.',
      },
    },
  };

  refreshBtn = deskHarness
    .collectNodes(deskTree)
    .find(
      (n) =>
        n.type === 'button' &&
        n.props['aria-label'] === 'Làm mới trạng thái camera quét',
    );
  refreshBtn.props.onClick();
  await deskHarness.flushEffectsAndTimers();
  deskTree = deskHarness.render('DeskScanStationControl');

  assert.equal(
    deskApiCalls.some(
      (c) =>
        c.method === 'GET' &&
        c.url ===
          '/checkins/camera/v2/stations/front-door?afterEventId=evt-scan-matched-1',
    ),
    true,
  );
  assert.ok(
    deskHarness
      .collectText(deskTree)
      .includes('Khách chưa có hồ sơ nhận diện khuôn mặt'),
  );

  // Revoke button calls /revoke
  const revokeBtn = deskHarness
    .collectNodes(deskTree)
    .find(
      (n) =>
        n.type === 'button' &&
        deskHarness.collectText(n).includes('Ngắt kết nối'),
    );
  revokeBtn.props.onClick();
  await deskHarness.flushEffectsAndTimers();
  assert.equal(
    deskApiCalls.some(
      (c) =>
        c.method === 'POST' &&
        c.url === '/checkins/camera/v2/stations/front-door/revoke',
    ),
    true,
  );

  deskHarness.unmountAll();
});

test('Interrupted scan survives remount and blocks camera until explicit desk reconciliation', async () => {
  const storage = createMemoryStorage();
  const guard = loadTsModule(
    'src/features/checkins/phone-scan-interruption.ts',
  );
  assert.equal(guard.hasUnresolvedPhoneScan(storage), false);
  guard.markPhoneScanUnresolved('pscn_interrupted_1', storage);
  assert.equal(
    storage.getItem(guard.PHONE_SCAN_UNRESOLVED_KEY),
    'pscn_interrupted_1',
  );
  guard.markPhoneScanUnresolved('pscn_interrupted_2', storage);
  assert.equal(
    guard.clearPhoneScanRecovery(storage, 'pscn_interrupted_1'),
    false,
  );
  assert.equal(guard.hasUnresolvedPhoneScan(storage), true);
  storage.setItem(
    'aura_phone_station_grant_v2',
    JSON.stringify({
      stationId: 'front-door',
      deviceId: 'dev_resume_phone',
      grantToken: 'cg_test_only',
      grant: {
        purpose: contracts.CameraGrantPurpose.SCAN,
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
    }),
  );
  let cameraCalls = 0;
  const harness = createComponentTestHarness(
    'src/features/checkins/phone-face-scan-station.tsx',
    {
      sessionStorage: storage,
      mediaDevices: {
        async getUserMedia() {
          cameraCalls += 1;
          throw new Error('must not open');
        },
      },
    },
  );
  let tree = harness.render('PhoneFaceScanStation');
  await harness.flushEffectsAndTimers();
  tree = harness.render('PhoneFaceScanStation');
  assert.ok(harness.collectText(tree).includes('Lượt quét trước bị gián đoạn'));
  let open = harness
    .collectNodes(tree)
    .find(
      (n) =>
        n.type === 'button' &&
        harness.collectText(n).includes('Bật camera tự động quét'),
    );
  assert.equal(open.props.disabled, true);
  await open.props.onClick();
  assert.equal(cameraCalls, 0);
  const ack = harness
    .collectNodes(tree)
    .find(
      (n) =>
        n.type === 'button' &&
        harness.collectText(n).includes('Đã đối chiếu lượt trước tại quầy'),
    );
  ack.props.onClick();
  tree = harness.render('PhoneFaceScanStation');
  open = harness
    .collectNodes(tree)
    .find(
      (n) =>
        n.type === 'button' &&
        harness.collectText(n).includes('Bật camera tự động quét'),
    );
  assert.equal(open.props.disabled, false);
  assert.equal(guard.hasUnresolvedPhoneScan(storage), false);
  harness.unmountAll();
});

test('Unavailable browser storage blocks recording a phone scan before upload', () => {
  const guard = loadTsModule(
    'src/features/checkins/phone-scan-interruption.ts',
  );
  const blocked = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      throw new Error('SecurityError');
    },
    removeItem() {
      throw new Error('SecurityError');
    },
  };
  assert.equal(guard.hasUnresolvedPhoneScan(blocked), true);
  assert.throws(() => guard.markPhoneScanUnresolved('pscn_blocked_1', blocked));
  assert.equal(guard.clearPhoneScanRecovery(blocked), false);
});

test('P6 phone releases a late camera stream after hide, unmount or startup timeout', async () => {
  for (const mode of ['hide', 'unmount', 'timeout']) {
    const storage = createMemoryStorage();
    const grant = {
      purpose: contracts.CameraGrantPurpose.SCAN,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revision: 1,
    };
    storage.setItem(
      'aura_phone_station_grant_v2',
      JSON.stringify({
        stationId: 'front-door',
        deviceId: 'dev_p6',
        grantToken: 'cg_p6',
        grant,
      }),
    );
    let release,
      cameraCalls = 0,
      stopped = 0;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const h = createComponentTestHarness(
      'src/features/checkins/phone-face-scan-station.tsx',
      {
        sessionStorage: storage,
        apiClient: {
          async post() {
            return { online: true, grant };
          },
        },
        mediaDevices: {
          getUserMedia() {
            cameraCalls++;
            return pending;
          },
        },
      },
    );
    let tree = h.render('PhoneFaceScanStation');
    await h.flushEffectsAndTimers();
    tree = h.render('PhoneFaceScanStation');
    h.collectNodes(tree).find((n) => n.type === 'video').props.ref.current = {
      readyState: 4,
      videoWidth: 720,
      videoHeight: 960,
      srcObject: null,
      play: async () => {},
      addEventListener() {},
      removeEventListener() {},
    };
    const open = h
      .collectNodes(tree)
      .find(
        (n) =>
          n.type === 'button' &&
          h.collectText(n).includes('Bật camera tự động quét'),
      );
    const opening = open.props.onClick();
    await h.flushEffectsAndTimers();
    assert.equal(cameraCalls, 1);
    if (mode === 'hide') {
      h.mockDocument.visibilityState = 'hidden';
      h.dispatchDocumentEvent('visibilitychange');
    }
    if (mode === 'unmount') h.unmountAll();
    if (mode === 'timeout') await h.flushEffectsAndTimers(15000);
    release({
      getTracks: () => [
        {
          stop() {
            stopped++;
          },
        },
      ],
      getVideoTracks: () => [],
    });
    await opening;
    await h.flushEffectsAndTimers();
    assert.equal(stopped, 1);
    if (mode === 'hide') {
      h.mockDocument.visibilityState = 'visible';
      h.dispatchDocumentEvent('visibilitychange');
      await h.flushEffectsAndTimers();
      assert.equal(cameraCalls, 1);
    }
    h.unmountAll();
  }
});

test('P6 desk ignores late old photos, fetches once per event, clears images on hide and TTL', async () => {
  const makeEvent = (id) => ({
    eventId: id,
    receivedAt: new Date().toISOString(),
    result: {
      outcome: contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER,
      checkin: {
        memberId: id,
        memberFullName: 'Member ' + id,
        memberCode: 'MEM-' + id,
        status: contracts.CheckinStatus.ACCEPTED,
      },
    },
  });
  let event = makeEvent('A'),
    resolveA,
    photoCalls = [];
  const old = new Promise((r) => {
    resolveA = r;
  });
  const payload = (id) => ({
    eventId: id,
    expiresAt: new Date(Date.now() + 50000).toISOString(),
    capturedPhotoDataUrl: 'data:image/jpeg;base64,' + id,
    referencePhotoUrl: 'https://private.invalid/' + id,
  });
  const h = createComponentTestHarness(
    'src/features/checkins/desk-scan-station-control.tsx',
    {
      apiClient: {
        async get(url) {
          if (url.endsWith('/comparison')) {
            photoCalls.push(url);
            return url.includes('/A/') ? old : payload('B');
          }
          return {
            stationId: 'front-door',
            paired: true,
            online: true,
            activeGrant: { purpose: contracts.CameraGrantPurpose.SCAN },
            latestOutcome: event,
            comparisonEvent: event,
            comparisonPhotoAvailable: true,
            cameraState: 'READY',
            lastScanAt: new Date().toISOString(),
          };
        },
      },
    },
  );
  let tree = h.render('DeskScanStationControl');
  await h.flushEffectsAndTimers();
  tree = h.render('DeskScanStationControl');
  const refresh = () =>
    h
      .collectNodes(tree)
      .find((n) => n.props?.['aria-label'] === 'Làm mới trạng thái camera quét')
      .props.onClick();
  event = makeEvent('B');
  refresh();
  await h.flushEffectsAndTimers();
  tree = h.render('DeskScanStationControl');
  resolveA(payload('A'));
  await h.flushEffectsAndTimers();
  tree = h.render('DeskScanStationControl');
  let sources = h
    .collectNodes(tree)
    .map((n) => n.props?.src)
    .filter(Boolean);
  assert.ok(sources.includes('data:image/jpeg;base64,B'));
  assert.equal(sources.includes('data:image/jpeg;base64,A'), false);
  refresh();
  await h.flushEffectsAndTimers();
  assert.equal(photoCalls.length, 2);
  // Virtual timers expire the already rendered image without waiting for another poll.
  const expiry = [...h.timers.entries()].find(
    ([, t]) => t.delay > 40000 && t.delay <= 50000,
  );
  assert.ok(expiry);
  h.timers.delete(expiry[0]);
  expiry[1].fn();
  tree = h.render('DeskScanStationControl');
  assert.equal(
    h
      .collectNodes(tree)
      .some((n) => n.props?.src === 'data:image/jpeg;base64,B'),
    false,
  );
  h.mockDocument.visibilityState = 'hidden';
  h.dispatchDocumentEvent('visibilitychange');
  await h.flushEffectsAndTimers(30000);
  assert.equal(photoCalls.length, 2);
  h.unmountAll();
});
test('phone timing tools appear only on opt-in staff camera and add no check-in button', () => {
  for (const [search, roles, expected] of [
    ['?station=front-door', [contracts.UserRole.STAFF], false],
    ['?station=front-door&measure=1', [contracts.UserRole.STAFF], true],
    ['?station=front-door&measure=1', [contracts.UserRole.MEMBER], false],
  ]) {
    const h = createComponentTestHarness(
      'src/features/checkins/phone-face-scan-station.tsx',
      { search, roles },
    );
    const tree = h.render('PhoneFaceScanStation');
    const text = h.collectText(tree);
    assert.equal(text.includes('Sao chép số đo'), expected);
    assert.equal(
      h
        .collectNodes(tree)
        .some(
          (n) =>
            n.type === 'textarea' &&
            n.props?.['aria-label'] === 'Kết quả đo tốc độ camera',
        ),
      expected,
    );
    assert.equal(
      h
        .collectNodes(tree)
        .some(
          (n) => n.type === 'button' && /^check.in$/i.test(h.collectText(n)),
        ),
      false,
    );
    h.unmountAll();
  }
});
test('opt-in phone timing records the real component transport hooks without leaking identity or changing multipart', async () => {
  let clock = 0,
    deps,
    received;
  const storage = createMemoryStorage();
  const grant = {
    purpose: contracts.CameraGrantPurpose.SCAN,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revision: 1,
  };
  storage.setItem(
    'aura_phone_station_grant_v2',
    JSON.stringify({
      stationId: 'front-door',
      deviceId: 'dev_timing',
      grantToken: 'cg_PRIVATE',
      grant,
    }),
  );
  const track = { stop() {}, onended: null };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  let probeCount = 0;
  const h = createComponentTestHarness(
    'src/features/checkins/phone-face-scan-station.tsx',
    {
      search: '?station=front-door&measure=1',
      sessionStorage: storage,
      performance: { now: () => clock },
      mediaDevices: { getUserMedia: async () => stream },
      presenceOverride: {
        createPhoneFacePresenceDetector: () => ({
          probe: async () => {
            clock += 10;
            return ++probeCount === 1 ? 'PENDING' : 'PRESENT';
          },
          dispose() {},
        }),
      },
      scanLoopOverride: {
        captureScanCompressedFrame: async () => {
          clock += 70;
          return {
            blob: new Blob(['PRIVATE JPEG']),
            lumaGrid: new Float32Array(64),
          };
        },
        createAutomaticPhoneScanController: (input) => {
          deps = input;
          return { start() {}, stopAndAbort() {} };
        },
      },
      apiClient: {
        post: async (url, body, config) => {
          if (url.endsWith('/phone/heartbeat')) return { online: true, grant };
          if (url.endsWith('/phone/challenges')) {
            clock += 400;
            return {
              purpose: contracts.CameraGrantPurpose.SCAN,
              challengeToken: 'PRIVATE_CHALLENGE',
            };
          }
          if (url.endsWith('/scan')) {
            assert.equal(config.headers[contracts.CAMERA_MEASURE_HEADER], '1');
            clock += 8000;
            received = body;
            return {
              outcome: contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER,
              memberFullName: 'PRIVATE PERSON',
              memberCode: 'MEM-PRIVATE',
            };
          }
          throw Error('Unexpected endpoint ' + url);
        },
      },
    },
  );
  let tree = h.render('PhoneFaceScanStation');
  await h.flushEffectsAndTimers();
  tree = h.render('PhoneFaceScanStation');
  h.collectNodes(tree).find((n) => n.type === 'video').props.ref.current = {
    readyState: 4,
    videoWidth: 720,
    videoHeight: 960,
    srcObject: null,
    play: async () => {},
    addEventListener() {},
    removeEventListener() {},
  };
  h.collectNodes(tree)
    .find(
      (n) =>
        n.type === 'button' &&
        h.collectText(n).includes('Bật camera tự động quét'),
    )
    .props.onClick();
  await h.flushEffectsAndTimers();
  h.render('PhoneFaceScanStation');
  await h.flushEffectsAndTimers();
  h.render('PhoneFaceScanStation');
  assert.ok(deps);
  const video = deps.getVideo();
  const signal = new AbortController().signal;
  await deps.probePresence(video, signal);
  clock += 250;
  await deps.probePresence(video, signal);
  await deps.captureFrame(video);
  await deps.issueChallenge(signal);
  const fd = new FormData();
  fd.set('requestId', 'pscn_timing_component');
  fd.set('frame', new Blob(['test frame']));
  const response = await deps.submitScanMultipart(fd, signal);
  assert.equal(received, fd);
  deps.onStatusChange({
    phase: 'ACCEPTED',
    lastOutcome: response.outcome,
    message: 'OK',
    memberCode: response.memberCode,
    memberFullName: response.memberFullName,
    checkinStatus: contracts.CheckinStatus.ACCEPTED,
  });
  tree = h.render('PhoneFaceScanStation');
  await h.flushEffectsAndTimers();
  tree = h.render('PhoneFaceScanStation');
  const text = h.collectNodes(tree).find((n) => n.type === 'textarea')
    .props.value;
  assert.ok(
    text.includes(
      'FIRST_POSITIVE_PROBE,MATCHED_MEMBER,8740,20,70,400,8000,250,',
    ),
  );
  for (const secret of [
    'PRIVATE PERSON',
    'MEM-PRIVATE',
    'PRIVATE_CHALLENGE',
    'PRIVATE JPEG',
    'cg_PRIVATE',
    'pscn_timing_component',
  ])
    assert.equal(text.includes(secret), false);
  assert.equal(
    h
      .collectNodes(tree)
      .find((n) => n.type === 'button' && h.collectText(n) === 'Sao chép số đo')
      .props.disabled,
    false,
  );
  h.unmountAll();
});

test('Shared phone grant survives scan-to-capture and cancellation-to-scan without another pairing', async () => {
  const storage = createMemoryStorage();
  const grant = {
    stationId: 'front-desk',
    deviceId: 'shared-phone-01',
    grantToken: 'cg_shared_test',
    grant: {
      grantId: 'one-grant',
      stationId: 'front-desk',
      revision: 1,
      purpose: contracts.CameraGrantPurpose.STATION,
      deviceId: 'shared-phone-01',
      expiresAt: '2099-01-01T00:00:00.000Z',
    },
  };
  storage.setItem('aura_phone_station_grant_v2', JSON.stringify(grant));
  let assignment = {
    captureSessionId: 'capture-01',
    targetType: 'EXISTING_MEMBER',
    targetSampleCount: 3,
    receivedSampleCount: 0,
    acceptedPoses: [],
    consentConfirmed: true,
    expiresAt: '2099-01-01T00:00:00.000Z',
  };
  const routes = [],
    calls = [];
  const router = { replace: (url) => routes.push(url) };
  const apiClient = {
    async post(url) {
      calls.push(url);
      assert.equal(url, '/checkins/camera/v2/phone/heartbeat');
      return {
        stationId: grant.stationId,
        online: true,
        grant: grant.grant,
        activeCaptureAssignment: assignment,
      };
    },
  };
  const scan = createComponentTestHarness(
    'src/features/checkins/phone-face-scan-station.tsx',
    {
      search: '?station=front-desk',
      sessionStorage: storage,
      router,
      apiClient,
    },
  );
  scan.render('PhoneFaceScanStation');
  await scan.flushEffectsAndTimers();
  assert.deepEqual(routes, ['/camera/enroll?station=front-desk&resume=1']);
  assert.equal(
    JSON.parse(storage.getItem('aura_phone_station_grant_v2')).grantToken,
    grant.grantToken,
  );
  scan.unmountAll();
  const enroll = createComponentTestHarness(
    'src/features/checkins/phone-face-enrollment-station.tsx',
    {
      search: '?station=front-desk',
      sessionStorage: storage,
      router,
      apiClient,
    },
  );
  let tree = enroll.render('PhoneFaceEnrollmentStation');
  await enroll.flushEffectsAndTimers();
  tree = enroll.render('PhoneFaceEnrollmentStation');
  assert.equal(
    enroll.collectNodes(tree).some((n) => n.type === 'form'),
    false,
  );
  assignment = null;
  for (const timer of enroll.intervals.values()) timer.fn();
  await enroll.flushEffectsAndTimers();
  assert.equal(routes.at(-1), '/camera/scan?station=front-desk&resume=1');
  assert.equal(
    JSON.parse(storage.getItem('aura_phone_station_grant_v2')).grant.grantId,
    'one-grant',
  );
  assert.equal(
    calls.some((url) => /redeem|disconnect/.test(url)),
    false,
  );
  enroll.unmountAll();
});

test('Desk enrollment reuses the paired station and cancels only its own late-opened capture when closed', async () => {
  const calls = [];
  let finish;
  const waiting = new Promise((resolve) => {
    finish = resolve;
  });
  const h = createComponentTestHarness(
    'src/features/members/desk-phone-face-enrollment.tsx',
    {
      search: '',
      apiClient: {
        async get(url) {
          return url.includes('/face-enrollment')
            ? { hasActiveV2Enrollment: false }
            : {
                stationId: 'front-desk',
                paired: true,
                online: true,
                activeGrant: { purpose: contracts.CameraGrantPurpose.STATION },
                activeCaptureSession: null,
              };
        },
        async post(url, body) {
          calls.push({ url, body });
          if (url.endsWith('/capture-sessions')) return waiting;
          if (url.endsWith('/capture-sessions/owned-capture/cancel')) return {};
          throw new Error('Unexpected write ' + url);
        },
      },
    },
  );
  const props = {
    mode: 'EXISTING_MEMBER',
    memberId: 'member-a',
    memberName: 'Member A',
  };
  let tree = h.render('DeskPhoneFaceEnrollmentPanel', props);
  await h.flushEffectsAndTimers();
  tree = h.render('DeskPhoneFaceEnrollmentPanel', props);
  const checkbox = h
    .collectNodes(tree)
    .find((n) => n.type === 'input' && n.props.type === 'checkbox');
  checkbox.props.onChange({ target: { checked: true } });
  tree = h.render('DeskPhoneFaceEnrollmentPanel', props);
  const start = h
    .collectNodes(tree)
    .find(
      (n) =>
        n.type === 'button' && h.collectText(n).includes('Mở phiên chụp 3 góc'),
    );
  assert.equal(start.props.disabled, false);
  start.props.onClick();
  await h.flushEffectsAndTimers();
  assert.equal(
    calls[0].url,
    '/checkins/camera/v2/stations/front-desk/capture-sessions',
  );
  assert.equal(calls[0].body.memberId, 'member-a');
  h.unmountAll();
  finish({ captureSessionId: 'owned-capture' });
  await h.flushEffectsAndTimers();
  assert.deepEqual(
    calls.map((x) => x.url),
    [
      '/checkins/camera/v2/stations/front-desk/capture-sessions',
      '/checkins/camera/v2/stations/front-desk/capture-sessions/owned-capture/cancel',
    ],
  );
});

test('desktop camera obtains a server SCAN grant without typing a pairing code and never replaces an active device', async () => {
  const calls = [];
  const grant = {
    grantId: 'desktop-grant',
    stationId: 'front-door',
    revision: 1,
    deviceId: 'desktop_device_123',
    purpose: contracts.CameraGrantPurpose.SCAN,
    issuedAt: new Date().toISOString(),
    expiresAt: '2099-01-01T00:00:00Z',
    lastSeenAt: new Date().toISOString(),
  };
  const h = createComponentTestHarness(
    'src/features/checkins/phone-face-scan-station.tsx',
    {
      search: '?station=front-door&device=desktop',
      apiClient: {
        async post(url, body) {
          calls.push({ url, body });
          if (url.endsWith('/desktop'))
            return {
              grantToken: 'desktop-test-token',
              grant: { ...grant, deviceId: body.deviceId },
            };
          if (url.endsWith('/heartbeat'))
            return {
              stationId: 'front-door',
              online: true,
              grant,
              activeCaptureAssignment: null,
            };
          throw Error('Unexpected ' + url);
        },
      },
    },
  );
  let tree = h.render('PhoneFaceScanStation');
  await h.flushEffectsAndTimers();
  tree = h.render('PhoneFaceScanStation');
  assert.equal(
    h.collectNodes(tree).some((n) => n.props?.id === 'scan-pairing-code'),
    false,
  );
  assert.ok(h.collectText(tree).includes('Dùng camera máy tính'));
  const form = h.collectNodes(tree).find((n) => n.type === 'form');
  form.props.onSubmit({ preventDefault() {} });
  await h.flushEffectsAndTimers();
  tree = h.render('PhoneFaceScanStation');
  assert.equal(calls.filter((c) => c.url.endsWith('/desktop')).length, 1);
  assert.deepEqual(Object.keys(calls[0].body), ['deviceId']);

  assert.equal(
    calls.some((c) => c.url.includes('/pairings')),
    false,
  );
  assert.ok(!h.collectNodes(tree).some((n) => n.type === 'form'));
  assert.ok(h.collectNodes(tree).some((n) => n.type === 'video'));
  assert.ok(
    h
      .collectNodes(tree)
      .some((n) => String(n.props?.className).includes('aspect-video')),
  );
  h.unmountAll();
});

test('desktop camera pairing failure does not redeem or open camera and remains retryable', async () => {
  const calls = [];
  const h = createComponentTestHarness(
    'src/features/checkins/phone-face-scan-station.tsx',
    {
      search: '?station=front-door&device=desktop',
      apiClient: {
        async post(url) {
          calls.push(url);
          throw Error('Already paired');
        },
      },
    },
  );
  let tree = h.render('PhoneFaceScanStation');
  await h.flushEffectsAndTimers();
  tree = h.render('PhoneFaceScanStation');
  h.collectNodes(tree)
    .find((n) => n.type === 'form')
    .props.onSubmit({ preventDefault() {} });
  await h.flushEffectsAndTimers();
  tree = h.render('PhoneFaceScanStation');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].endsWith('/desktop'));
  assert.ok(h.collectNodes(tree).some((n) => n.type === 'form'));
  assert.equal(
    h.collectNodes(tree).find((n) => n.props?.type === 'submit').props.disabled,
    false,
  );
  assert.equal(
    h.collectNodes(tree).some((n) => n.type === 'video'),
    false,
  );
  h.unmountAll();
});
