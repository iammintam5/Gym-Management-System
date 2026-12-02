/** P7 offline evaluator. No Nest bootstrap, network, environment secrets or database access. */
import {
  openSync,
  closeSync,
  readSync,
  fstatSync,
  mkdirSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { FACE_EVALUATION_PROTOCOL } from '@gym/contracts';
import {
  parseFaceEvaluationDataset,
  createFaceEvaluationThresholdLock,
  evaluateFaceDataset,
} from '../modules/face-recognition/evaluation/face-evaluation';

function main(): void {
  const [datasetPath, outputDir, ...extra] = process.argv.slice(2);
  if (!datasetPath || !outputDir || extra.length)
    throw new Error(
      'Usage: node dist/scripts/face-evaluation.js DATASET.json NEW_OUTPUT_DIRECTORY',
    );
  const fd = openSync(resolve(datasetPath), 'r');
  let bytes: Buffer;
  try {
    const stat = fstatSync(fd),
      max = FACE_EVALUATION_PROTOCOL.maxInputBytes;
    if (!stat.isFile() || stat.size > max)
      throw new Error('Evaluation input must be a regular file <=4 MiB');
    const buffer = Buffer.alloc(max + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = readSync(fd, buffer, used, buffer.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used > max) throw new Error('Evaluation input grew beyond 4 MiB');
    bytes = buffer.subarray(0, used);
  } finally {
    closeSync(fd);
  }
  const dataset = parseFaceEvaluationDataset(
    JSON.parse(bytes.toString('utf8')) as unknown,
  );
  const thresholdLock = createFaceEvaluationThresholdLock(dataset);
  const report = evaluateFaceDataset(dataset, thresholdLock);
  const target = resolve(outputDir);
  mkdirSync(target, { recursive: false }); // Each evaluation run is immutable; never overwrite an earlier holdout report.
  writeFileSync(
    resolve(target, 'threshold-lock.json'),
    JSON.stringify(thresholdLock, null, 2) + '\n',
    { flag: 'wx' },
  );
  writeFileSync(
    resolve(target, 'report.json'),
    JSON.stringify(report, null, 2) + '\n',
    { flag: 'wx' },
  );
  console.log(
    JSON.stringify({
      gate: report.gate,
      thresholdFingerprint: thresholdLock.fingerprint,
      liveThresholdsChanged: false,
    }),
  );
}
try {
  main();
} catch {
  console.error(
    'Face evaluation failed: check dataset schema, split/session isolation and new output directory. No images, vectors or secrets are logged.',
  );
  process.exitCode = 1;
}
