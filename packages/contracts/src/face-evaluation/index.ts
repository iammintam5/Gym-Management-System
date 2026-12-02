/** Offline P7 QA only. These records are never accepted by camera/check-in APIs. */
export type FaceEvaluationEvidenceKind = 'VOLUNTEER' | 'FIXTURE' | 'SYNTHETIC';
export type FaceEvaluationSplit = 'CALIBRATION' | 'EVALUATION';
export type FaceEvaluationPresentation = 'LIVE' | 'PRINT' | 'SCREEN' | 'VIDEO';
export type FaceEvaluationAnalysis =
  'OK' | 'NO_FACE' | 'MULTIPLE_FACES' | 'LOW_QUALITY';

export interface FaceEvaluationThresholds {
  matchCosine: number;
  ambiguousFloorCosine: number;
  top2Margin: number;
}

export interface FaceEvaluationTrial {
  trialId: string;
  /** P01..P9999 pseudonyms only; no names, member codes or database identifiers. */
  participantId: string;
  captureSessionId: string;
  captureSha256: string;
  split: FaceEvaluationSplit;
  presentation: FaceEvaluationPresentation;
  analysis: FaceEvaluationAnalysis;
  top1ParticipantId: string | null;
  top1Cosine: number | null;
  top2Cosine: number | null;
  /** Only a complete measurement from visitor readiness to UI result belongs here. */
  endToEndMs?: number;
}

export interface FaceEvaluationDataset {
  schemaVersion: 1;
  studyId: string;
  evidenceKind: FaceEvaluationEvidenceKind;
  modelVersion: string;
  preprocessVersion: string;
  galleryParticipantIds: string[];
  enrollmentSessionIds: string[];
  enrollmentCaptureSha256: string[];
  trials: FaceEvaluationTrial[];
}

export interface FaceEvaluationCounts {
  total: number;
  knownTrials: number;
  unknownTrials: number;
  correctlyIdentified: number;
  wrongIdentity: number;
  knownNotIdentified: number;
  unknownAccepted: number;
  unknownRejected: number;
  qualityRejected: number;
  knownNotIdentifiedRate: number | null;
  falsePositiveIdentificationRate: number | null;
}

export interface FaceEvaluationThresholdLock {
  schemaVersion: 1;
  modelVersion: string;
  preprocessVersion: string;
  calibrationDigest: string;
  thresholds: FaceEvaluationThresholds;
  status: 'PROVISIONAL_INSUFFICIENT_DATA' | 'CALIBRATION_CANDIDATE';
  /** Candidate only: never updates the live application's configuration. */
  autoApplied: false;
  fingerprint: string;
}

export interface FaceEvaluationReport {
  evidenceKind: FaceEvaluationEvidenceKind;
  thresholdLock: FaceEvaluationThresholdLock;
  calibration: FaceEvaluationCounts;
  evaluation: FaceEvaluationCounts;
  attackPresentations: Array<{
    presentation: 'PRINT' | 'SCREEN' | 'VIDEO';
    attempts: number;
    matchedIdentity: number;
  }>;
  endToEndMs: {
    count: number;
    p50: number | null;
    p95: number | null;
    max: number | null;
  };
  performanceGate: 'NOT_MEASURED' | 'TARGET_MET' | 'TARGET_MISSED';
  presentationGate:
    | 'NOT_TESTED'
    | 'SPOOF_MATCH_OBSERVED'
    | 'LIMITED_TEST_NO_MATCH_NOT_PAD_CERTIFIED';
  gate:
    | 'NOT_BIOMETRIC_EVIDENCE'
    | 'INSUFFICIENT_DATA'
    | 'IDENTITY_ERRORS_FOUND'
    | 'RECALL_TARGET_MISSED'
    | 'LIMITED_DEMO_EVALUATION_PASSED';
  limitations: string[];
}

export const FACE_EVALUATION_PROTOCOL = {
  schemaVersion: 1,
  maxTrials: 10000,
  maxInputBytes: 4 * 1024 * 1024,
  minEnrolledParticipants: 2,
  minUnknownParticipants: 1,
  minLiveTrialsPerParticipantPerSplit: 5,
  minKnownIdentificationRate: 0.95,
  targetEndToEndP95Ms: 3000,
  maxEndToEndMs: 300000,
} as const;
