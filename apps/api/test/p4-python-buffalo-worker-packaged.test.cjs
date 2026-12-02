require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout } = require('node:timers');
const sharp = require('sharp');
const {
  FACE_ENROLLMENT_MODEL_SPEC,
  FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS,
  FaceEnrollmentErrorCode,
} = require('@gym/contracts');
const {
  PythonBuffaloMWorkerController,
} = require('../dist/modules/face-recognition/runtime/buffalo_m/python-face-worker-controller.cjs');
const {
  PythonBuffaloMEmbeddingProvider,
} = require('../dist/modules/face-recognition/v2/python-buffalo-m-embedding.provider');
const {
  cosineSimilarity512,
} = require('../dist/modules/face-recognition/v2/face-enrollment-v2.service');
const {
  computeUnitCentroidEmbedding512,
} = require('../dist/modules/face-recognition/v2/face-v2-domain.helpers');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const LOCAL_POC_PYTHON = path.join(
  REPO_ROOT,
  'docs/face-mobile-implementation-2026-11-27/poc/.venv/Scripts/python.exe',
);
const LOCAL_POC_MODEL_DIR = path.join(
  REPO_ROOT,
  'docs/face-mobile-implementation-2026-11-27/poc/.models/buffalo_m_minimal',
);
const DEMO_SAMPLE_IMAGE = path.join(
  REPO_ROOT,
  'apps/web/node_modules/@vladmandic/face-api/demo/sample1.jpg',
);

function makeFakeConfigService(values = {}) {
  return {
    get(key) {
      return values[key];
    },
  };
}

test('built dist runtime locates packaged manifest, license, and Python scripts after cwd change without referencing docs/', async () => {
  const originalCwd = process.cwd();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-p4-cwd-'));
  try {
    process.chdir(tempDir);

    const distRuntimeDir = path.join(
      REPO_ROOT,
      'apps/api/dist/modules/face-recognition/runtime/buffalo_m',
    );
    const manifestPath = path.join(distRuntimeDir, 'buffalo-m-manifest.json');
    const licensePath = path.join(distRuntimeDir, 'LICENSE.buffalo_m.txt');
    const workerScriptPath = path.join(distRuntimeDir, 'python_face_worker.py');
    const runtimeModulePath = path.join(distRuntimeDir, 'buffalo_m_runtime.py');

    assert.equal(fs.existsSync(manifestPath), true);
    assert.equal(fs.existsSync(licensePath), true);
    assert.equal(fs.existsSync(workerScriptPath), true);
    assert.equal(fs.existsSync(runtimeModulePath), true);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(
      manifest.modelVersion,
      FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
    );
    assert.equal(
      manifest.detectorModelVersion,
      FACE_ENROLLMENT_MODEL_SPEC.detectorModelVersion,
    );
    assert.equal(
      manifest.preprocessVersion,
      FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
    );

    const licenseText = fs.readFileSync(licensePath, 'utf8');
    assert.ok(licenseText.includes('MIT'));
    assert.ok(/non-commercial/i.test(licenseText));

    const workerSource = fs.readFileSync(workerScriptPath, 'utf8');
    assert.equal(/cmd\s*==\s*['"]simulate_hang['"]/.test(workerSource), false);
    assert.equal(/cmd\s*==\s*['"]simulate_crash['"]/.test(workerSource), false);
    assert.equal(workerSource.includes('docs/'), false);
  } finally {
    process.chdir(originalCwd);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('missing Python or missing model weights allows legacy app bootstrap while v2 enrollment fails clearly with 503 FACE_AI_UNAVAILABLE', async () => {
  // 1. Unconfigured provider (default when env vars absent)
  const unconfigured = new PythonBuffaloMEmbeddingProvider(
    makeFakeConfigService({}),
  );
  unconfigured.onApplicationBootstrap();
  assert.equal(unconfigured.isAvailable(), false);

  await assert.rejects(
    () => unconfigured.analyzeSampleJpeg(Buffer.from([0xff, 0xd8, 0xff, 0xd9])),
    (err) => {
      assert.equal(err.getStatus(), 503);
      assert.equal(
        err.getResponse().code,
        FaceEnrollmentErrorCode.FACE_AI_UNAVAILABLE,
      );
      return true;
    },
  );
  await unconfigured.onModuleDestroy();

  // 2. Configured to non-existent Python executable: non-blocking warmup does not crash bootstrap
  const missingPython = new PythonBuffaloMEmbeddingProvider(
    makeFakeConfigService({
      FACE_V2_PYTHON_PATH: path.join(os.tmpdir(), 'missing-python-p4.exe'),
      FACE_V2_MODEL_DIR: os.tmpdir(),
      FACE_V2_WARMUP_ON_BOOT: 'true',
    }),
  );
  missingPython.onApplicationBootstrap();
  await new Promise((r) => setTimeout(r, 150));

  await assert.rejects(
    () =>
      missingPython.analyzeSampleJpeg(Buffer.from([0xff, 0xd8, 0xff, 0xd9])),
    (err) => {
      assert.equal(err.getStatus(), 503);
      assert.equal(
        err.getResponse().code,
        FaceEnrollmentErrorCode.FACE_AI_UNAVAILABLE,
      );
      return true;
    },
  );
  await missingPython.onModuleDestroy();
});

test('built persistent buffalo_m ONNX worker extracts 512-D unit-L2 embeddings after cwd change, rejects backdoor commands, and enforces single-face quality/consistency', async (t) => {
  if (
    !fs.existsSync(LOCAL_POC_PYTHON) ||
    !fs.existsSync(LOCAL_POC_MODEL_DIR) ||
    !fs.existsSync(DEMO_SAMPLE_IMAGE)
  ) {
    t.skip(
      'Local PoC Python venv or buffalo_m weights not present on this machine',
    );
    return;
  }

  const originalCwd = process.cwd();
  const tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-p4-worker-cwd-'));
  process.chdir(tempCwd);

  const controller = new PythonBuffaloMWorkerController({
    pythonPath: LOCAL_POC_PYTHON,
    maxQueueSize: 2,
    defaultTimeoutMs: 5000,
    startupTimeoutMs: 45000,
    workerEnv: {
      FACE_V2_MODEL_DIR: LOCAL_POC_MODEL_DIR,
      FACE_V2_INTRA_THREADS: '2',
    },
  });

  t.after(async () => {
    process.chdir(originalCwd);
    await controller.shutdown();
    fs.rmSync(tempCwd, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });

  const warm = await controller.warmup();
  assert.equal(warm.embeddingDim, 512);
  assert.ok(warm.pid > 0);

  // Verify production worker rejects test backdoor commands
  await assert.rejects(
    () =>
      controller.submit({ type: 'simulate_hang' }, null, { timeoutMs: 2000 }),
    (err) => {
      assert.equal(err.code, 'UNSUPPORTED_COMMAND');
      return true;
    },
  );
  await assert.rejects(
    () =>
      controller.submit({ type: 'simulate_crash' }, null, { timeoutMs: 2000 }),
    (err) => {
      assert.equal(err.code, 'UNSUPPORTED_COMMAND');
      return true;
    },
  );

  // Person A: 3 portrait framing/lighting variations (<1000px long edge, JPEG q=85)
  const personASample1 = await sharp(DEMO_SAMPLE_IMAGE)
    .extract({ left: 713, top: 300, width: 450, height: 600 })
    .resize(720, 960, { fit: 'cover' })
    .jpeg({ quality: 85 })
    .toBuffer();
  const personASample2 = await sharp(DEMO_SAMPLE_IMAGE)
    .extract({ left: 700, top: 292, width: 465, height: 620 })
    .modulate({ brightness: 1.05 })
    .resize(720, 960, { fit: 'cover' })
    .jpeg({ quality: 83 })
    .toBuffer();
  const personASample3 = await sharp(DEMO_SAMPLE_IMAGE)
    .extract({ left: 724, top: 308, width: 440, height: 586 })
    .modulate({ brightness: 0.95 })
    .resize(720, 960, { fit: 'cover' })
    .jpeg({ quality: 82 })
    .toBuffer();

  const resA1 = await controller.analyzeJpeg(personASample1);
  const resA2 = await controller.analyzeJpeg(personASample2);
  const resA3 = await controller.analyzeJpeg(personASample3);

  for (const r of [resA1, resA2, resA3]) {
    assert.equal(r.status, 'OK');
    assert.equal(r.faceCount, 1);
    assert.equal(r.pid, warm.pid);
    assert.equal(r.embedding.length, 512);
    const normSq = Array.from(r.embedding).reduce((acc, v) => acc + v * v, 0);
    assert.ok(normSq > 0.998 && normSq < 1.002);
  }

  const vecA1 = Array.from(resA1.embedding);
  const vecA2 = Array.from(resA2.embedding);
  const vecA3 = Array.from(resA3.embedding);
  assert.ok(
    cosineSimilarity512(vecA1, vecA2) >
      FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS.minIntraBatchPairwiseCosine,
  );
  assert.ok(
    cosineSimilarity512(vecA1, vecA3) >
      FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS.minIntraBatchPairwiseCosine,
  );
  const centroidA = computeUnitCentroidEmbedding512([vecA1, vecA2, vecA3]);
  assert.equal(centroidA.length, 512);

  // Different person crop from group photo -> fails intra-batch consistency against Person A
  const personBCrop = await sharp(DEMO_SAMPLE_IMAGE)
    .extract({ left: 190, top: 170, width: 430, height: 575 })
    .resize(720, 960, { fit: 'cover' })
    .jpeg({ quality: 85 })
    .toBuffer();
  const resB = await controller.analyzeJpeg(personBCrop);
  if (resB.status === 'OK') {
    const crossCos = cosineSimilarity512(vecA1, Array.from(resB.embedding));
    assert.ok(
      crossCos <
        FACE_ENROLLMENT_PROVISIONAL_THRESHOLDS.minIntraBatchPairwiseCosine,
    );
  }

  // Multi-face group image -> MULTI_FACE
  const multiFaceJpeg = await sharp(DEMO_SAMPLE_IMAGE)
    .resize(960, 640, { fit: 'inside' })
    .jpeg({ quality: 85 })
    .toBuffer();
  const multiRes = await controller.analyzeJpeg(multiFaceJpeg);
  assert.equal(multiRes.status, 'MULTI_FACE');
  assert.ok(multiRes.faceCount >= 2);

  // Blank no-face image -> NO_FACE
  const blankJpeg = await sharp({
    create: { width: 480, height: 640, channels: 3, background: '#202428' },
  })
    .jpeg({ quality: 85 })
    .toBuffer();
  const blankRes = await controller.analyzeJpeg(blankJpeg);
  assert.equal(blankRes.status, 'NO_FACE');

  // Tiny face (<80px bbox) -> FACE_TOO_SMALL (or NO_FACE if sub-threshold)
  const tinyFaceThumb = await sharp(personASample1).resize(90, 120).toBuffer();
  const tinyFaceCanvas = await sharp({
    create: { width: 720, height: 960, channels: 3, background: '#18181b' },
  })
    .composite([{ input: tinyFaceThumb, left: 315, top: 420 }])
    .jpeg({ quality: 85 })
    .toBuffer();
  const tinyRes = await controller.analyzeJpeg(tinyFaceCanvas);
  assert.ok(
    tinyRes.status === 'FACE_TOO_SMALL' || tinyRes.status === 'NO_FACE',
  );

  // Heavy blur -> FACE_TOO_BLURRY or NO_FACE
  const blurredJpeg = await sharp(personASample1)
    .blur(18)
    .jpeg({ quality: 85 })
    .toBuffer();
  const blurRes = await controller.analyzeJpeg(blurredJpeg);
  assert.ok(
    blurRes.status === 'FACE_TOO_BLURRY' ||
      blurRes.status === 'NO_FACE' ||
      blurRes.status === 'LOW_DETECTION_SCORE',
  );

  // Extreme 90-degree sideways untagged face -> FACE_POSE_INVALID (or NO_FACE)
  const sidewaysJpeg = await sharp(personASample1)
    .rotate(90)
    .jpeg({ quality: 85 })
    .toBuffer();
  const sidewaysRes = await controller.analyzeJpeg(sidewaysJpeg);
  assert.ok(
    sidewaysRes.status === 'FACE_POSE_INVALID' ||
      sidewaysRes.status === 'NO_FACE',
  );
});
