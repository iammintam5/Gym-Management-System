import { createHash } from 'node:crypto';
import {
  FACE_ENROLLMENT_MODEL_SPEC,
  FACE_EVALUATION_PROTOCOL as RULES,
  FACE_SCAN_PROVISIONAL_THRESHOLDS as CURRENT,
  type FaceEvaluationDataset,
  type FaceEvaluationTrial,
  type FaceEvaluationThresholds,
  type FaceEvaluationThresholdLock,
  type FaceEvaluationCounts,
  type FaceEvaluationReport,
} from '@gym/contracts';

function requireCondition(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) throw new Error(message);
}
function object(value: unknown): Record<string, unknown> {
  requireCondition(
    typeof value === 'object' && value !== null && !Array.isArray(value),
    'Expected evaluation object',
  );
  return value as Record<string, unknown>;
}
function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): void {
  requireCondition(
    Object.keys(value).every((k) => keys.includes(k)),
    'Unexpected evaluation field; do not include images, vectors, names or credentials',
  );
}
function finite(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max
  );
}
const participant = (value: unknown): value is string =>
  typeof value === 'string' && /^P\d{2,4}$/.test(value);
const label = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hash = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function parseFaceEvaluationDataset(
  input: unknown,
): FaceEvaluationDataset {
  const data = object(input);
  exactKeys(data, [
    'schemaVersion',
    'studyId',
    'evidenceKind',
    'modelVersion',
    'preprocessVersion',
    'galleryParticipantIds',
    'enrollmentSessionIds',
    'enrollmentCaptureSha256',
    'trials',
  ]);
  requireCondition(
    data.schemaVersion === 1 && label(data.studyId),
    'Invalid evaluation schema/study',
  );
  requireCondition(
    ['VOLUNTEER', 'FIXTURE', 'SYNTHETIC'].includes(String(data.evidenceKind)),
    'Invalid evidence kind',
  );
  requireCondition(
    data.modelVersion === FACE_ENROLLMENT_MODEL_SPEC.modelVersion &&
      data.preprocessVersion === FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
    'Model/preprocess mismatch',
  );
  requireCondition(
    Array.isArray(data.galleryParticipantIds) &&
      data.galleryParticipantIds.length > 0 &&
      data.galleryParticipantIds.length <= 1000 &&
      data.galleryParticipantIds.every(participant),
    'Invalid gallery pseudonyms',
  );
  requireCondition(
    new Set(data.galleryParticipantIds).size ===
      data.galleryParticipantIds.length,
    'Duplicate gallery participant',
  );
  requireCondition(
    Array.isArray(data.enrollmentSessionIds) &&
      data.enrollmentSessionIds.length > 0 &&
      data.enrollmentSessionIds.every(label),
    'Enrollment sessions required',
  );
  requireCondition(
    Array.isArray(data.enrollmentCaptureSha256) &&
      data.enrollmentCaptureSha256.length > 0 &&
      data.enrollmentCaptureSha256.every(digest),
    'Enrollment capture digests required',
  );
  requireCondition(
    Array.isArray(data.trials) &&
      data.trials.length > 0 &&
      data.trials.length <= RULES.maxTrials,
    'Invalid trial count',
  );
  const ids = new Set<string>(),
    captures = new Set<string>();
  const splitBySession = new Map<string, string>();
  for (const raw of data.trials) {
    const row = object(raw);
    exactKeys(row, [
      'trialId',
      'participantId',
      'captureSessionId',
      'captureSha256',
      'split',
      'presentation',
      'analysis',
      'top1ParticipantId',
      'top1Cosine',
      'top2Cosine',
      'endToEndMs',
    ]);
    requireCondition(
      label(row.trialId) && !ids.has(row.trialId),
      'Invalid/duplicate trial ID',
    );
    ids.add(row.trialId);
    requireCondition(
      participant(row.participantId) && label(row.captureSessionId),
      'Use participant pseudonyms and capture sessions',
    );
    requireCondition(
      digest(row.captureSha256) &&
        !captures.has(row.captureSha256) &&
        !data.enrollmentCaptureSha256.includes(row.captureSha256),
      'Capture reuse across enrollment/trials is not allowed',
    );
    captures.add(row.captureSha256);
    requireCondition(
      ['CALIBRATION', 'EVALUATION'].includes(String(row.split)),
      'Invalid trial split',
    );
    requireCondition(
      !data.enrollmentSessionIds.includes(row.captureSessionId),
      'Queries must be captured in a different session from enrollment',
    );
    const previous = splitBySession.get(row.captureSessionId);
    requireCondition(
      !previous || previous === row.split,
      'A capture session cannot cross calibration and evaluation',
    );
    splitBySession.set(row.captureSessionId, String(row.split));
    requireCondition(
      ['LIVE', 'PRINT', 'SCREEN', 'VIDEO'].includes(String(row.presentation)),
      'Invalid presentation',
    );
    requireCondition(
      ['OK', 'NO_FACE', 'MULTIPLE_FACES', 'LOW_QUALITY'].includes(
        String(row.analysis),
      ),
      'Invalid analysis status',
    );
    if (row.analysis === 'OK') {
      requireCondition(
        participant(row.top1ParticipantId) &&
          data.galleryParticipantIds.includes(row.top1ParticipantId),
        'Top1 must be a gallery pseudonym',
      );
      requireCondition(
        finite(row.top1Cosine, -1.002, 1.002),
        'Invalid cosine score',
      );
      requireCondition(
        data.galleryParticipantIds.length === 1
          ? row.top2Cosine === null
          : finite(row.top2Cosine, -1.002, row.top1Cosine),
        'Top2 must be the next DISTINCT participant; required for multi-person gallery',
      );
    } else {
      requireCondition(
        row.top1ParticipantId === null &&
          row.top1Cosine === null &&
          row.top2Cosine === null,
        'Quality rejection must not contain a guessed identity',
      );
    }
    requireCondition(
      row.endToEndMs === undefined ||
        finite(row.endToEndMs, 0, RULES.maxEndToEndMs),
      'Invalid complete end-to-end timing',
    );
  }
  return structuredClone(data) as unknown as FaceEvaluationDataset;
}

export function faceEvaluationThresholdsCurrent(): FaceEvaluationThresholds {
  return {
    matchCosine: CURRENT.scanMatchCosineThreshold,
    ambiguousFloorCosine: CURRENT.scanAmbiguousFloorCosineThreshold,
    top2Margin: CURRENT.scanTop2MarginMin,
  };
}

export function classifyFaceEvaluationTrial(
  row: FaceEvaluationTrial,
  thresholds: FaceEvaluationThresholds,
): string | null {
  if (row.analysis !== 'OK' || row.top1Cosine === null) return null;
  return row.top1Cosine >= thresholds.matchCosine &&
    (row.top2Cosine === null ||
      row.top1Cosine - row.top2Cosine >= thresholds.top2Margin)
    ? row.top1ParticipantId
    : null;
}

export function summarizeFaceEvaluationTrials(
  rows: readonly FaceEvaluationTrial[],
  gallery: readonly string[],
  thresholds: FaceEvaluationThresholds,
): FaceEvaluationCounts {
  const counts: FaceEvaluationCounts = {
    total: rows.length,
    knownTrials: 0,
    unknownTrials: 0,
    correctlyIdentified: 0,
    wrongIdentity: 0,
    knownNotIdentified: 0,
    unknownAccepted: 0,
    unknownRejected: 0,
    qualityRejected: 0,
    knownNotIdentifiedRate: null,
    falsePositiveIdentificationRate: null,
  };
  for (const row of rows) {
    const predicted = classifyFaceEvaluationTrial(row, thresholds);
    if (row.analysis !== 'OK') counts.qualityRejected++;
    if (gallery.includes(row.participantId)) {
      counts.knownTrials++;
      if (predicted === row.participantId) counts.correctlyIdentified++;
      else if (predicted !== null) counts.wrongIdentity++;
      else counts.knownNotIdentified++;
    } else {
      counts.unknownTrials++;
      if (predicted) counts.unknownAccepted++;
      else counts.unknownRejected++;
    }
  }
  counts.knownNotIdentifiedRate = counts.knownTrials
    ? (counts.knownNotIdentified + counts.wrongIdentity) / counts.knownTrials
    : null;
  counts.falsePositiveIdentificationRate = counts.unknownTrials
    ? counts.unknownAccepted / counts.unknownTrials
    : null;
  return counts;
}

function hasCoverage(
  rows: readonly FaceEvaluationTrial[],
  gallery: readonly string[],
): boolean {
  const counts = new Map<string, number>();
  for (const row of rows) {
    // An empty/blurred outsider frame is not an identity discrimination trial.
    // Keep it in overall rate denominators, but never let it satisfy coverage.
    if (!gallery.includes(row.participantId) && row.analysis !== 'OK') continue;
    counts.set(row.participantId, (counts.get(row.participantId) ?? 0) + 1);
  }
  const eligible = [...counts]
    .filter(([, n]) => n >= RULES.minLiveTrialsPerParticipantPerSplit)
    .map(([id]) => id);
  return (
    gallery.length >= RULES.minEnrolledParticipants &&
    gallery.every((id) => eligible.includes(id)) &&
    eligible.filter((id) => !gallery.includes(id)).length >=
      RULES.minUnknownParticipants
  );
}

function lockBody(data: FaceEvaluationDataset) {
  return {
    schemaVersion: 1 as const,
    modelVersion: data.modelVersion,
    preprocessVersion: data.preprocessVersion,
    calibrationDigest: hash({
      evidenceKind: data.evidenceKind,
      gallery: [...data.galleryParticipantIds].sort(),
      enrollmentSessions: [...data.enrollmentSessionIds].sort(),
      enrollmentCaptures: [...data.enrollmentCaptureSha256].sort(),
      trials: data.trials
        .filter((t) => t.split === 'CALIBRATION' && t.presentation === 'LIVE')
        .sort((a, b) => a.trialId.localeCompare(b.trialId)),
    }),
  };
}

/** Uses calibration LIVE trials only. Evaluation data and attack results never select thresholds. */
export function createFaceEvaluationThresholdLock(
  data: FaceEvaluationDataset,
): FaceEvaluationThresholdLock {
  const rows = data.trials.filter(
    (t) => t.split === 'CALIBRATION' && t.presentation === 'LIVE',
  );
  const enough =
    data.evidenceKind === 'VOLUNTEER' &&
    hasCoverage(rows, data.galleryParticipantIds);
  let thresholds = faceEvaluationThresholdsCurrent();
  if (enough) {
    const candidates: Array<{
      thresholds: FaceEvaluationThresholds;
      errors: number;
      correct: number;
    }> = [];
    for (const matchCosine of [0.5, 0.55, 0.6, 0.65, 0.7])
      for (const top2Margin of [0.08, 0.1, 0.12]) {
        const candidate = {
          matchCosine,
          ambiguousFloorCosine: Math.min(
            CURRENT.scanAmbiguousFloorCosineThreshold,
            matchCosine,
          ),
          top2Margin,
        };
        const result = summarizeFaceEvaluationTrials(
          rows,
          data.galleryParticipantIds,
          candidate,
        );
        candidates.push({
          thresholds: candidate,
          errors: result.wrongIdentity + result.unknownAccepted,
          correct: result.correctlyIdentified,
        });
      }
    candidates.sort(
      (a, b) =>
        a.errors - b.errors ||
        b.correct - a.correct ||
        b.thresholds.matchCosine - a.thresholds.matchCosine ||
        b.thresholds.top2Margin - a.thresholds.top2Margin,
    );
    thresholds = candidates[0]!.thresholds;
  }
  const body = {
    ...lockBody(data),
    thresholds,
    status: enough
      ? ('CALIBRATION_CANDIDATE' as const)
      : ('PROVISIONAL_INSUFFICIENT_DATA' as const),
    autoApplied: false as const,
  };
  return { ...body, fingerprint: hash(body) };
}

export function summarizeFaceEvaluationLatency(
  values: readonly number[],
): FaceEvaluationReport['endToEndMs'] {
  requireCondition(
    values.every((v) => finite(v, 0, RULES.maxEndToEndMs)),
    'Invalid latency sample',
  );
  if (!values.length) return { count: 0, p50: null, p95: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1]!,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1]!,
    max: sorted[sorted.length - 1]!,
  };
}

export function evaluateFaceDataset(
  data: FaceEvaluationDataset,
  locked: FaceEvaluationThresholdLock,
): FaceEvaluationReport {
  const expected = createFaceEvaluationThresholdLock(data);
  // Prevent stale gallery/model/calibration/config reuse. Holdout outcomes never influence this lock.
  requireCondition(
    locked.fingerprint === expected.fingerprint &&
      JSON.stringify({ ...expected, ...locked }) === JSON.stringify(expected),
    'Threshold lock changed or calibration dataset mismatch; create a new run',
  );
  const calibrationRows = data.trials.filter(
    (t) => t.split === 'CALIBRATION' && t.presentation === 'LIVE',
  );
  const evaluationRows = data.trials.filter(
    (t) => t.split === 'EVALUATION' && t.presentation === 'LIVE',
  );
  const calibration = summarizeFaceEvaluationTrials(
    calibrationRows,
    data.galleryParticipantIds,
    locked.thresholds,
  );
  const evaluation = summarizeFaceEvaluationTrials(
    evaluationRows,
    data.galleryParticipantIds,
    locked.thresholds,
  );
  const attackPresentations = (['PRINT', 'SCREEN', 'VIDEO'] as const).map(
    (presentation) => {
      const rows = data.trials.filter(
        (t) => t.split === 'EVALUATION' && t.presentation === presentation,
      );
      return {
        presentation,
        attempts: rows.length,
        matchedIdentity: rows.filter(
          (t) => classifyFaceEvaluationTrial(t, locked.thresholds) !== null,
        ).length,
      };
    },
  );
  const errors =
    calibration.wrongIdentity +
    calibration.unknownAccepted +
    evaluation.wrongIdentity +
    evaluation.unknownAccepted;
  const sufficient =
    hasCoverage(evaluationRows, data.galleryParticipantIds) &&
    locked.status === 'CALIBRATION_CANDIDATE';
  const endToEndMs = summarizeFaceEvaluationLatency(
    evaluationRows.flatMap((t) =>
      t.endToEndMs === undefined ? [] : [t.endToEndMs],
    ),
  );
  return {
    evidenceKind: data.evidenceKind,
    thresholdLock: locked,
    calibration,
    evaluation,
    attackPresentations,
    endToEndMs,
    performanceGate:
      !endToEndMs.count || endToEndMs.count !== evaluationRows.length
        ? 'NOT_MEASURED'
        : endToEndMs.p95! <= RULES.targetEndToEndP95Ms
          ? 'TARGET_MET'
          : 'TARGET_MISSED',
    presentationGate: attackPresentations.some((p) => p.matchedIdentity > 0)
      ? 'SPOOF_MATCH_OBSERVED'
      : attackPresentations.some((p) => !p.attempts)
        ? 'NOT_TESTED'
        : 'LIMITED_TEST_NO_MATCH_NOT_PAD_CERTIFIED',
    gate:
      data.evidenceKind !== 'VOLUNTEER'
        ? 'NOT_BIOMETRIC_EVIDENCE'
        : errors
          ? 'IDENTITY_ERRORS_FOUND'
          : !sufficient || !evaluation.correctlyIdentified
            ? 'INSUFFICIENT_DATA'
            : evaluation.correctlyIdentified / evaluation.knownTrials <
                RULES.minKnownIdentificationRate
              ? 'RECALL_TARGET_MISSED'
              : 'LIMITED_DEMO_EVALUATION_PASSED',
    limitations: [
      'Cosine similarity is not a probability or percentage of certainty.',
      'A small volunteer study cannot establish production biometric accuracy.',
      'Rates include all declared LIVE attempts, including quality rejection; they are not certified biometric metrics.',
      'Zero observed mistakes is not a zero error rate; untested populations and conditions remain unknown.',
      'Matched print/screen/video indicates spoof susceptibility; absence of matches does not certify PAD.',
      'Only timings explicitly measured from visitor readiness through the UI are end-to-end; worker/HTTP timings alone are not.',
      'Offline candidate only; live server thresholds remain unchanged.',
    ],
  };
}
