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

const timingModule = () =>
  loadTsModule('src/features/checkins/phone-scan-timing.ts');
const matched = () => ({
  outcome: contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER,
  memberFullName: 'PRIVATE NAME',
  memberCode: 'MEM-PRIVATE',
});
test('timing separates positive detection, compression, challenge, HTTP and scheduler delay', async () => {
  const { createPhoneScanTimingSession } = timingModule();
  let time = 0;
  const samples = [];
  const timing = createPhoneScanTimingSession({
    now: () => time,
    onSample: (s) => samples.push(s),
  });
  const stage = async (ms, result) => {
    time += ms;
    return result;
  };
  await timing.probe(() => stage(10, 'PENDING'));
  time += 250;
  await timing.probe(() => stage(20, 'PRESENT'));
  await timing.capture(() => stage(70, { blob: new Blob(['private']) }));
  await timing.challenge(() => stage(400, 'secret grant'));
  await timing.request(() => stage(8000, matched()));
  timing.resultHandled(contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER);
  assert.equal(samples.length, 1);
  const s = samples[0];
  assert.deepEqual(
    [
      s.totalMs,
      s.probeMs,
      s.captureMs,
      s.challengeMs,
      s.requestMs,
      s.otherMs,
      s.attempts,
    ],
    [8750, 30, 70, 400, 8000, 250, 1],
  );
  assert.equal(s.origin, 'FIRST_POSITIVE_PROBE');
  assert.equal(s.uiDelayMs, null);
  assert.equal(JSON.stringify(s).includes('PRIVATE'), false);
  assert.equal(JSON.stringify(s).includes('secret'), false);
});
test('network retry timing remains one sample; failed transport never fabricates success', async () => {
  const { createPhoneScanTimingSession } = timingModule();
  let time = 0;
  const samples = [];
  const timing = createPhoneScanTimingSession({
    now: () => time,
    onSample: (s) => samples.push(s),
  });
  await timing.capture(async () => {
    time += 50;
    return {};
  });
  await assert.rejects(
    timing.request(async () => {
      time += 5000;
      throw Error('lost');
    }),
  );
  timing.resultHandled(contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER);
  assert.equal(samples.length, 0);
  time += 600;
  await timing.request(async () => {
    time += 2000;
    return matched();
  });
  timing.resultHandled(contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].attempts, 2);
  assert.equal(samples[0].requestMs, 7000);
  assert.equal(samples[0].otherMs, 600);
  timing.resultHandled(contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER);
  assert.equal(samples.length, 1);
});
test('empty scene and discarded stationary captures emit no samples and next capture resets the candidate', async () => {
  const { createPhoneScanTimingSession } = timingModule();
  let time = 0;
  const samples = [];
  const timing = createPhoneScanTimingSession({
    now: () => time,
    onSample: (s) => samples.push(s),
  });
  for (let i = 0; i < 100; i++) {
    await timing.probe(async () => {
      time += 10;
      return 'ABSENT';
    });
    time += 1000;
  }
  assert.equal(samples.length, 0);
  await timing.capture(async () => {
    time += 50;
    return {};
  });
  time += 120000;
  await timing.capture(async () => {
    time += 20;
    return {};
  });
  await timing.request(async () => {
    time += 100;
    return matched();
  });
  timing.resultHandled(contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER);
  assert.equal(samples[0].totalMs, 120);
  assert.equal(samples[0].origin, 'CAPTURE_FALLBACK');
});
test('disposal suppresses late results; observer failure never propagates into check-in retry', async () => {
  const { createPhoneScanTimingSession } = timingModule();
  let finish;
  const samples = [];
  const timing = createPhoneScanTimingSession({
    now: () => 0,
    onSample: (s) => samples.push(s),
  });
  await timing.capture(async () => ({}));
  const pending = timing.request(() => new Promise((r) => (finish = r)));
  timing.dispose();
  finish(matched());
  await pending;
  timing.resultHandled(contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER);
  assert.equal(samples.length, 0);
  const bad = createPhoneScanTimingSession({
    now: () => 0,
    onSample: () => {
      throw Error('observer');
    },
  });
  await bad.capture(async () => ({}));
  await bad.request(async () => matched());
  assert.doesNotThrow(() =>
    bad.resultHandled(contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER),
  );
});
test('timing buffer is bounded and rejects nonfinite durations and identifier/secret fields', () => {
  const { appendPhoneScanTiming, formatPhoneScanTimings } = timingModule();
  let rows = [];
  const sample = {
    origin: 'FIRST_POSITIVE_PROBE',
    outcome: contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER,
    totalMs: 100,
    probeMs: 1,
    captureMs: 2,
    challengeMs: 3,
    requestMs: 90,
    otherMs: 4,
    attempts: 1,
    uiDelayMs: 10,
  };
  for (let i = 0; i < 25; i++)
    rows = appendPhoneScanTiming(rows, {
      ...sample,
      memberId: 'PRIVATE_ID',
      grantToken: 'SECRET',
    });
  assert.equal(rows.length, 20);
  assert.equal(JSON.stringify(rows).includes('SECRET'), false);
  assert.equal(JSON.stringify(rows).includes('PRIVATE_ID'), false);
  assert.equal(
    appendPhoneScanTiming(rows, { ...sample, totalMs: NaN }).length,
    20,
  );
  assert.equal(
    appendPhoneScanTiming([], { ...sample, origin: 'PRIVATE_ID' }).length,
    0,
  );
  const text = formatPhoneScanTimings(rows);
  assert.equal(text.includes('PRIVATE_ID'), false);
  assert.equal(text.includes('SECRET'), false);
  assert.ok(text.includes('excludes visitor-entry wait'));
});
test('UI timing uses two frames and cancels on hidden or unmount without recording stale delays', () => {
  let time = 10,
    seq = 0;
  const frames = new Map(),
    listeners = new Set(),
    values = [];
  const doc = {
    visibilityState: 'visible',
    addEventListener: (_, fn) => listeners.add(fn),
    removeEventListener: (_, fn) => listeners.delete(fn),
  };
  const mod = loadTsModule('src/features/checkins/phone-scan-timing.ts', {
    performance: { now: () => time },
    document: doc,
    window: {
      requestAnimationFrame: (fn) => {
        frames.set(++seq, fn);
        return seq;
      },
      cancelAnimationFrame: (id) => frames.delete(id),
    },
  });
  const fire = () => {
    const [id, fn] = frames.entries().next().value;
    frames.delete(id);
    fn();
  };
  const stop = mod.observePhoneTimingUiDelay(0, (v) => values.push(v));
  fire();
  assert.equal(values.length, 0);
  time = 20;
  fire();
  assert.deepEqual(values, [20]);
  assert.equal(listeners.size, 0);
  stop();
  mod.observePhoneTimingUiDelay(20, (v) => values.push(v));
  fire();
  doc.visibilityState = 'hidden';
  for (const fn of [...listeners]) fn();
  assert.equal(frames.size, 0);
  assert.equal(listeners.size, 0);
  assert.deepEqual(values, [20]);
  doc.visibilityState = 'visible';
  const unmount = mod.observePhoneTimingUiDelay(20, (v) => values.push(v));
  unmount();
  assert.equal(frames.size, 0);
  assert.equal(listeners.size, 0);
});
test('server stage diagnostics are copied as bounded numeric fields and exported without private metadata', async () => {
  const mod = timingModule();
  const stages = Object.fromEntries(
    contracts.CAMERA_SCAN_SERVER_STAGES.map((key) => [
      key,
      { totalMs: 10, count: 1, private: 'DO_NOT_COPY' },
    ]),
  );
  const raw = {
    scope: 'CONTROLLER_BODY_EXCLUDES_AUTH_GUARDS',
    stagesInclusive: true,
    totalMs: 100,
    stages,
    memberId: 'DO_NOT_COPY',
  };
  const clean = mod.sanitizeCameraScanServerTiming(raw);
  assert.ok(clean);
  assert.equal(JSON.stringify(clean).includes('DO_NOT_COPY'), false);
  stages.AI.totalMs = NaN;
  assert.equal(mod.sanitizeCameraScanServerTiming(raw), undefined);
  assert.equal(clean.stages.AI.totalMs, 10);
  stages.AI.totalMs = 10;
  stages.AI.count = 1025;
  assert.equal(mod.sanitizeCameraScanServerTiming(raw), undefined);
  stages.AI.count = 1;
  let sample;
  const timing = mod.createPhoneScanTimingSession({
    now: () => 0,
    onSample: (s) => (sample = s),
  });
  await timing.capture(async () => ({}));
  await timing.request(async () => ({ ...matched(), serverTiming: raw }));
  timing.resultHandled(contracts.FaceRecognitionOutcomeCode.MATCHED_MEMBER);
  assert.ok(sample.serverTiming);
  const rows = mod.appendPhoneScanTiming([], sample);
  const csv = mod.formatPhoneScanTimings(rows);
  assert.ok(csv.includes('server_ai_ms'));
  assert.ok(csv.includes('100,10,10,10,10,10,10,10,1,1,1'));
  assert.equal(csv.includes('DO_NOT_COPY'), false);
});
