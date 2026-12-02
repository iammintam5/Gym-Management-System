/** Offline matcher load test with deterministic synthetic identities, never accuracy evidence. */
import { performance } from 'node:perf_hooks';
import {
  FACE_ENROLLMENT_MODEL_SPEC as MODEL,
  FaceRecognitionOutcomeCode,
} from '@gym/contracts';
import {
  FaceIdentityIndexService,
  computeCanonicalGalleryDigest,
  type VersionedMemberIdentityEntry,
} from '../modules/face-recognition/v2/face-identity-index.service';
import type { DatabaseService } from '../modules/database/database.module';
import { summarizeFaceEvaluationLatency } from '../modules/face-recognition/evaluation/face-evaluation';

let seed = 147;
function randomUnit(): Float32Array {
  const vector = new Float32Array(512);
  let norm = 0;
  for (let i = 0; i < vector.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    vector[i] = seed / 4294967296 - 0.5;
    norm += vector[i]! ** 2;
  }
  for (let i = 0; i < vector.length; i++)
    vector[i] = vector[i]! / Math.sqrt(norm);
  return vector;
}

export function runFaceIndexBenchmark(iterations = 40) {
  if (!Number.isInteger(iterations) || iterations < 10 || iterations > 1000)
    throw new Error('Benchmark iterations must be 10..1000');
  const matcher = new FaceIdentityIndexService({} as DatabaseService); // Pure snapshot matching path performs no DB calls.
  return [100, 1000].map((memberCount) => {
    const entries: VersionedMemberIdentityEntry[] = Array.from(
      { length: memberCount },
      (_, i) => {
        const identityEmbedding = randomUnit();
        return {
          memberId: `synthetic-${i}`,
          enrollmentId: `synthetic-enrollment-${i}`,
          revision: 1,
          modelVersion: MODEL.modelVersion,
          preprocessVersion: MODEL.preprocessVersion,
          identityEmbedding,
          sampleEmbeddings: Array.from({ length: 3 }, () =>
            Float32Array.from(identityEmbedding),
          ),
          activatedAt: '2026-01-01T00:00:00.000Z',
        };
      },
    );
    const snapshot = {
      indexEpoch: 1,
      galleryDigest: computeCanonicalGalleryDigest(entries),
      modelVersion: MODEL.modelVersion,
      preprocessVersion: MODEL.preprocessVersion,
      memberCount,
      entries,
    };
    const query = Array.from(entries[0]!.identityEmbedding);
    const samples: number[] = [];
    for (let i = 0; i < iterations + 5; i++) {
      const start = performance.now();
      const result = matcher.matchScanEmbedding512(query, snapshot);
      const elapsed = performance.now() - start;
      if (
        result.outcome !== FaceRecognitionOutcomeCode.MATCHED_MEMBER ||
        result.match.memberId !== entries[0]!.memberId
      )
        throw new Error('Synthetic matcher correctness failure');
      if (i >= 5) samples.push(elapsed);
    }
    const latencyMs = summarizeFaceEvaluationLatency(samples);
    return {
      memberCount,
      vectorsPerMember: 4,
      latencyMs,
      snapshotVectorBytes: memberCount * 4 * 512 * 4,
      databaseCalls: 0,
      evidenceKind: 'SYNTHETIC_LOAD_ONLY' as const,
    };
  });
}
if (require.main === module) {
  try {
    console.log(
      JSON.stringify(
        {
          modelVersion: MODEL.modelVersion,
          preprocessVersion: MODEL.preprocessVersion,
          warmupIterations: 5,
          results: runFaceIndexBenchmark(),
        },
        null,
        2,
      ),
    );
  } catch {
    console.error('Offline index benchmark failed');
    process.exitCode = 1;
  }
}
