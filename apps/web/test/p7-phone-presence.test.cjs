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

test('presence requires consecutive faces and releases its own detector', async () => {
  const { createPhoneFacePresenceDetector } = loadTsModule(
    'src/features/checkins/phone-face-presence.ts',
  );
  const results = [false, true, true, false, true];
  let loads = 0,
    disposals = 0;
  const detector = createPhoneFacePresenceDetector(async () => {
    loads++;
    return { detect: async () => results.shift(), dispose: () => disposals++ };
  });
  const signal = new AbortController().signal;
  const actual = [];
  for (let i = 0; i < 5; i++) actual.push(await detector.probe({}, signal));
  assert.deepEqual(actual, [
    'ABSENT',
    'PENDING',
    'PRESENT',
    'ABSENT',
    'PENDING',
  ]);
  assert.equal(loads, 1);
  detector.dispose();
  detector.dispose();
  assert.equal(disposals, 1);
});
test('aborted slow load never starts inference and releases late resources', async () => {
  const { createPhoneFacePresenceDetector } = loadTsModule(
    'src/features/checkins/phone-face-presence.ts',
  );
  let release,
    detects = 0,
    disposed = 0;
  const detector = createPhoneFacePresenceDetector(
    () => new Promise((r) => (release = r)),
  );
  const ac = new AbortController();
  const probe = detector.probe({}, ac.signal);
  ac.abort();
  assert.equal(await probe, 'UNAVAILABLE');
  detector.dispose();
  release({
    detect: async () => {
      detects++;
      return true;
    },
    dispose: () => disposed++,
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(detects, 0);
  assert.equal(disposed, 1);
});
function makeLoop(probePresence, failCapture = false, overrides = {}) {
  const mod = loadTsModule('src/features/checkins/phone-face-scan-loop.ts');
  let captures = 0,
    challenges = 0,
    uploads = 0,
    clock = 1000;
  const sent = [];
  const frame = {
    blob: new Blob(['jpeg'], { type: 'image/jpeg' }),
    lumaGrid: new Float32Array(64),
    width: 320,
    height: 240,
    byteLength: 4,
    qualityUsed: 0.8,
    sharpnessScore: 30,
    meanLuma: 100,
  };
  const controller = mod.createAutomaticPhoneScanController({
    stationId: 'desk',
    deviceId: 'phone',
    getVideo: () => ({ readyState: 4, videoWidth: 640, videoHeight: 480 }),
    probePresence,
    captureFrame: async () => {
      captures++;
      if (failCapture) throw new Error('blur');
      return frame;
    },
    issueChallenge: async () => {
      challenges++;
      return {
        purpose: contracts.CameraGrantPurpose.SCAN,
        challengeToken: 'challenge',
      };
    },
    submitScanMultipart: async (fd) => {
      uploads++;
      sent.push(fd);
      throw new TypeError('Failed to fetch');
    },
    onStatusChange: () => {},
    onGrantInvalidated: () => {},
    now: () => clock,
    scheduleTimer: () => 1,
    clearScheduledTimer: () => {},
    createRequestId: () => 'pscn_presence_test',
    ...overrides,
  });
  controller.start();
  return {
    controller,
    sent,
    counts: () => [captures, challenges, uploads],
    advance: (ms) => (clock += ms),
  };
}
test('300 empty probes skip JPEG and server; uncertain retry keeps original photo and key', async () => {
  let presence = 'ABSENT',
    probes = 0;
  const h = makeLoop(async () => {
    probes++;
    return presence;
  });
  for (let i = 0; i < 300; i++) {
    await h.controller.runSingleTickForTest();
    h.advance(1000);
  }
  assert.deepEqual(h.counts(), [0, 0, 0]);
  presence = 'PRESENT';
  await h.controller.runSingleTickForTest();
  assert.deepEqual(h.counts(), [1, 1, 1]);
  const count = probes;
  presence = 'ABSENT';
  h.advance(2000);
  await h.controller.runSingleTickForTest();
  assert.equal(probes, count);
  assert.deepEqual(h.counts(), [1, 1, 2]);
  assert.equal(h.sent[0].get('requestId'), h.sent[1].get('requestId'));
  assert.equal(
    await h.sent[0].get('frame').text(),
    await h.sent[1].get('frame').text(),
  );
  h.controller.stopAndAbort();
});
test('detector failure limits fresh capture attempts to once per 10 seconds', async () => {
  const h = makeLoop(async () => 'UNAVAILABLE', true);
  await h.controller.runSingleTickForTest();
  assert.equal(h.counts()[0], 1);
  for (let i = 0; i < 9; i++) {
    h.advance(1000);
    await h.controller.runSingleTickForTest();
  }
  assert.equal(h.counts()[0], 1);
  h.advance(1000);
  await h.controller.runSingleTickForTest();
  assert.equal(h.counts()[0], 2);
  h.controller.stopAndAbort();
});
test('inference timeout never overlaps another local inference and disposes after settlement', async () => {
  let fireTimeout;
  const timers = new Map();
  let seq = 0;
  const { createPhoneFacePresenceDetector } = loadTsModule(
    'src/features/checkins/phone-face-presence.ts',
    {
      setTimeout: (fn) => {
        const id = ++seq;
        timers.set(id, fn);
        fireTimeout = fn;
        return id;
      },
      clearTimeout: (id) => timers.delete(id),
    },
  );
  let resolveInference,
    calls = 0,
    disposed = 0;
  const detector = createPhoneFacePresenceDetector(async () => ({
    detect: () => {
      calls++;
      return new Promise((r) => (resolveInference = r));
    },
    dispose: () => disposed++,
  }));
  const signal = new AbortController().signal;
  const pending = detector.probe({}, signal);
  await new Promise((r) => setImmediate(r));
  assert.equal(await detector.probe({}, signal), 'PENDING');
  assert.equal(calls, 1);
  fireTimeout();
  assert.equal(await pending, 'UNAVAILABLE');
  assert.equal(await detector.probe({}, signal), 'UNAVAILABLE');
  assert.equal(calls, 1);
  assert.equal(disposed, 0);
  resolveInference(true);
  await new Promise((r) => setImmediate(r));
  assert.equal(disposed, 1);
  assert.equal(timers.size, 0);
  detector.dispose();
  assert.equal(disposed, 1);
});

test('missed detections preserve standing latch; real departure allows same visitor to return', async () => {
  let presence = 'PRESENT',
    scene = new Float32Array(64),
    uploads = 0;
  const h = makeLoop(async () => presence, false, {
    readPresenceLumaGrid: () => scene,
    submitScanMultipart: async () => {
      uploads++;
      return {
        outcome: contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER,
        checkinStatus: contracts.CheckinStatus.ACCEPTED,
        memberCode: 'MEM-TEST',
        memberFullName: 'Test',
        message: 'OK',
      };
    },
  });
  await h.controller.runSingleTickForTest();
  assert.equal(uploads, 1);
  presence = 'ABSENT';
  for (let i = 0; i < 3; i++) {
    h.advance(100000);
    await h.controller.runSingleTickForTest();
  }
  assert.equal(h.counts()[0], 1, 'absence must not encode JPEG');
  presence = 'PRESENT';
  await h.controller.runSingleTickForTest();
  assert.equal(uploads, 1, 'same scene is still standing');
  presence = 'ABSENT';
  scene = new Float32Array(64).fill(100);
  for (let i = 0; i < 2; i++) {
    h.advance(1000);
    await h.controller.runSingleTickForTest();
  }
  presence = 'PRESENT';
  await h.controller.runSingleTickForTest();
  assert.equal(
    uploads,
    2,
    'return after actual departure is a fresh recognition',
  );
  h.controller.stopAndAbort();
});
