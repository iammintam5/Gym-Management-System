'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const {
  FACE_ENROLLMENT_MODEL_SPEC: MODEL,
  FaceRecognitionOutcomeCode: OUTCOME,
} = require('@gym/contracts');
const {
  parseFaceEvaluationDataset,
  createFaceEvaluationThresholdLock,
  evaluateFaceDataset,
  classifyFaceEvaluationTrial,
  faceEvaluationThresholdsCurrent,
  summarizeFaceEvaluationLatency,
} = require('../dist/modules/face-recognition/evaluation/face-evaluation');
const {
  FaceIdentityIndexService,
} = require('../dist/modules/face-recognition/v2/face-identity-index.service');
const hash = (s) => createHash('sha256').update(s).digest('hex');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
function dataset() {
  const trials = [];
  for (const split of ['CALIBRATION', 'EVALUATION'])
    for (const participantId of ['P01', 'P02', 'P03'])
      for (let i = 0; i < 5; i++) {
        const trialId = `${split}_${participantId}_${i}`;
        trials.push({
          trialId,
          participantId,
          captureSessionId: split.toLowerCase(),
          captureSha256: hash(trialId),
          split,
          presentation: 'LIVE',
          analysis: 'OK',
          top1ParticipantId: participantId === 'P03' ? 'P01' : participantId,
          top1Cosine: participantId === 'P03' ? 0.2 : 0.8,
          top2Cosine: 0.1,
          endToEndMs: 800 + i * 100,
        });
      }
  return {
    schemaVersion: 1,
    studyId: 'unit-fixture-not-real-volunteers',
    evidenceKind: 'VOLUNTEER',
    modelVersion: MODEL.modelVersion,
    preprocessVersion: MODEL.preprocessVersion,
    galleryParticipantIds: ['P01', 'P02'],
    enrollmentSessionIds: ['enroll'],
    enrollmentCaptureSha256: [hash('enroll')],
    trials,
  };
}
test('P7 rejects identity/secret fields, nonfinite scores, missing distinct top2 and reused capture/session splits', () => {
  for (const change of [
    (d) => {
      d.trials[0].image = 'secret';
    },
    (d) => {
      d.trials[0].participantId = 'Nguyen Van Test';
    },
    (d) => {
      d.trials[0].top1Cosine = NaN;
    },
    (d) => {
      d.trials[0].top2Cosine = null;
    },
    (d) => {
      d.trials[0].top2Cosine = 0.9;
    },
    (d) => {
      d.trials[1].captureSha256 = d.trials[0].captureSha256;
    },
    (d) => {
      d.trials[0].captureSha256 = d.enrollmentCaptureSha256[0];
    },
    (d) => {
      d.trials[0].captureSessionId = 'enroll';
    },
    (d) => {
      d.trials[15].captureSessionId = 'calibration';
    },
    (d) => {
      d.modelVersion = 'legacy-128d';
    },
  ]) {
    const d = dataset();
    change(d);
    assert.throws(() => parseFaceEvaluationDataset(d));
  }
});
test('P7 threshold selection uses calibration only; changing holdout reveals an error without changing the lock', () => {
  const d = parseFaceEvaluationDataset(dataset());
  const lock = createFaceEvaluationThresholdLock(d);
  assert.equal(lock.status, 'CALIBRATION_CANDIDATE');
  const report = evaluateFaceDataset(d, lock);
  assert.equal(report.gate, 'LIMITED_DEMO_EVALUATION_PASSED');
  assert.equal(report.evaluation.correctlyIdentified, 10);
  assert.equal(report.evaluation.unknownRejected, 5);
  const changed = globalThis.structuredClone(d);
  const row = changed.trials.find(
    (t) => t.split === 'EVALUATION' && t.participantId === 'P02',
  );
  row.top1ParticipantId = 'P01';
  row.top1Cosine = 0.99;
  row.top2Cosine = 0.1;
  assert.deepEqual(createFaceEvaluationThresholdLock(changed), lock);
  const bad = evaluateFaceDataset(changed, lock);
  assert.equal(bad.gate, 'IDENTITY_ERRORS_FOUND');
  assert.equal(bad.evaluation.wrongIdentity, 1);
  const tampered = globalThis.structuredClone(lock);
  tampered.thresholds.matchCosine = 0.1;
  assert.throws(() => evaluateFaceDataset(d, tampered));
});
test('P7 one-person data keeps provisional live thresholds; synthetic fixtures never become accuracy evidence', () => {
  const d = dataset();
  d.galleryParticipantIds = ['P01'];
  d.trials = d.trials
    .filter((t) => t.participantId === 'P01')
    .map((t) => ({ ...t, top2Cosine: null }));
  const parsed = parseFaceEvaluationDataset(d),
    lock = createFaceEvaluationThresholdLock(parsed);
  assert.equal(lock.status, 'PROVISIONAL_INSUFFICIENT_DATA');
  assert.deepEqual(lock.thresholds, faceEvaluationThresholdsCurrent());
  assert.equal(evaluateFaceDataset(parsed, lock).gate, 'INSUFFICIENT_DATA');
  assert.equal(
    evaluateFaceDataset(parsed, lock).evaluation
      .falsePositiveIdentificationRate,
    null,
  );
  d.evidenceKind = 'SYNTHETIC';
  const synthetic = parseFaceEvaluationDataset(d);
  assert.equal(
    evaluateFaceDataset(synthetic, createFaceEvaluationThresholdLock(synthetic))
      .gate,
    'NOT_BIOMETRIC_EVIDENCE',
  );
});
test('P7 quality misses stay in denominators and spoof matches are reported separately from live recognition', () => {
  const d = dataset();
  const missed = d.trials.find(
    (t) => t.split === 'EVALUATION' && t.participantId === 'P01',
  );
  Object.assign(missed, {
    analysis: 'LOW_QUALITY',
    top1ParticipantId: null,
    top1Cosine: null,
    top2Cosine: null,
  });
  d.trials.push({
    ...d.trials[1],
    trialId: 'attack',
    captureSha256: hash('attack'),
    split: 'EVALUATION',
    captureSessionId: 'attack-session',
    presentation: 'SCREEN',
    top1Cosine: 0.99,
  });
  const parsed = parseFaceEvaluationDataset(d),
    report = evaluateFaceDataset(
      parsed,
      createFaceEvaluationThresholdLock(parsed),
    );
  assert.equal(report.evaluation.knownTrials, 10);
  assert.equal(report.evaluation.knownNotIdentified, 1);
  assert.equal(report.evaluation.qualityRejected, 1);
  assert.equal(report.evaluation.knownNotIdentifiedRate, 0.1);
  assert.equal(report.gate, 'RECALL_TARGET_MISSED');
  assert.equal(report.presentationGate, 'SPOOF_MATCH_OBSERVED');
  assert.equal(
    report.attackPresentations.find((x) => x.presentation === 'SCREEN')
      .matchedIdentity,
    1,
  );
  assert.equal(
    report.attackPresentations.find((x) => x.presentation === 'PRINT').attempts,
    0,
  );
});
test('P7 p95 uses nearest rank and never invents empty metrics', () => {
  assert.deepEqual(summarizeFaceEvaluationLatency([]), {
    count: 0,
    p50: null,
    p95: null,
    max: null,
  });
  assert.deepEqual(
    summarizeFaceEvaluationLatency(Array.from({ length: 20 }, (_, i) => i + 1)),
    { count: 20, p50: 10, p95: 19, max: 20 },
  );
  assert.throws(() => summarizeFaceEvaluationLatency([Infinity]));
});

test('P7 requires real outsider faces for coverage and complete timing for a latency gate', () => {
  const d = dataset();
  for (const row of d.trials)
    if (row.participantId === 'P03')
      Object.assign(row, {
        analysis: 'NO_FACE',
        top1ParticipantId: null,
        top1Cosine: null,
        top2Cosine: null,
      });
  const parsed = parseFaceEvaluationDataset(d);
  assert.equal(
    evaluateFaceDataset(parsed, createFaceEvaluationThresholdLock(parsed)).gate,
    'INSUFFICIENT_DATA',
  );
  const missing = dataset();
  delete missing.trials[15].endToEndMs;
  const p = parseFaceEvaluationDataset(missing);
  assert.equal(
    evaluateFaceDataset(p, createFaceEvaluationThresholdLock(p))
      .performanceGate,
    'NOT_MEASURED',
  );
  for (const t of missing.trials) t.endToEndMs = 5000;
  const slow = parseFaceEvaluationDataset(missing);
  assert.equal(
    evaluateFaceDataset(slow, createFaceEvaluationThresholdLock(slow))
      .performanceGate,
    'TARGET_MISSED',
  );
});

test('P7 CLI creates immutable aggregate-only runs, refuses oversized inputs and never echoes private failures', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-p7-eval-'));
  try {
    const input = path.join(temp, 'input.json'),
      output = path.join(temp, 'run-1');
    fs.writeFileSync(input, JSON.stringify(dataset()));
    const cli = path.resolve(__dirname, '../dist/scripts/face-evaluation.js');
    const run = () =>
      spawnSync(process.execPath, [cli, input, output], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10000,
        cwd: temp,
      });
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const report = fs.readFileSync(path.join(output, 'report.json'), 'utf8');
    assert.equal(report.includes('captureSha256'), false);
    assert.equal(report.includes('participantId'), false);
    assert.equal(report.includes('embedding'), false);
    const before = fs.readFileSync(path.join(output, 'report.json'));
    assert.notEqual(run().status, 0);
    assert.deepEqual(fs.readFileSync(path.join(output, 'report.json')), before);
    fs.writeFileSync(input, Buffer.alloc(4 * 1024 * 1024 + 1, 65));
    const huge = run();
    assert.notEqual(huge.status, 0);
    assert.ok(huge.stderr.length < 400);
    fs.writeFileSync(
      input,
      JSON.stringify({
        password: 'PRIVATE_SENTINEL',
        image: 'PRIVATE_SENTINEL',
      }),
    );
    const bad = run();
    assert.notEqual(bad.status, 0);
    assert.equal((bad.stdout + bad.stderr).includes('PRIVATE_SENTINEL'), false);
  } finally {
    const resolved = path.resolve(temp);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('aura-p7-eval-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});
test('P7 offline score classifier agrees with production matching at boundary, grey zone and distinct-member margin', () => {
  const matcher = new FaceIdentityIndexService({}),
    q = new Array(512).fill(0);
  q[0] = 1;
  const vec = (score, axis) => {
    const a = new Float32Array(512);
    a[0] = score;
    a[axis] = Math.sqrt(1 - score * score);
    return a;
  };
  for (const [top1, top2] of [
    [0.5, 0.1],
    [0.499, 0.1],
    [0.8, 0.75],
    [0.9, 0.1],
    [0.42, 0.1],
  ]) {
    const entries = [
      ['P01', top1, 1],
      ['P02', top2, 2],
    ].map(([memberId, score, axis]) => ({
      memberId,
      enrollmentId: 'enroll-' + memberId,
      revision: 1,
      modelVersion: MODEL.modelVersion,
      preprocessVersion: MODEL.preprocessVersion,
      identityEmbedding: vec(score, axis),
      sampleEmbeddings: [],
      activatedAt: new Date().toISOString(),
    }));
    const result = matcher.matchScanEmbedding512(q, {
      modelVersion: MODEL.modelVersion,
      preprocessVersion: MODEL.preprocessVersion,
      indexEpoch: 1,
      galleryDigest: 'fixture',
      entries,
      memberCount: 2,
    });
    // Use the exact float32 representation consumed by the production gallery.
    const predicted = classifyFaceEvaluationTrial(
      {
        analysis: 'OK',
        top1ParticipantId: 'P01',
        top1Cosine: entries[0].identityEmbedding[0],
        top2Cosine: entries[1].identityEmbedding[0],
      },
      faceEvaluationThresholdsCurrent(),
    );
    assert.equal(
      predicted,
      result.outcome === OUTCOME.MATCHED_MEMBER ? result.match.memberId : null,
    );
  }
});
