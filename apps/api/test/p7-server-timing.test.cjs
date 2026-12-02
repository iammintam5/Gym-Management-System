'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  withCameraScanServerTiming: run,
  measureCameraScanStage: stage,
  CameraScanStage: decorate,
} = require('../dist/common/diagnostics/camera-scan-timing');
const {
  CAMERA_SCAN_SERVER_STAGES,
  FaceRecognitionOutcomeCode,
} = require('@gym/contracts');
const phone = () => ({
  outcome: FaceRecognitionOutcomeCode.MATCHED_MEMBER,
  memberFullName: 'PRIVATE',
  grantToken: 'PRIVATE',
});
function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}
test('server timing is opt-in, numeric only, fresh per response, and never mutates a cached result', async () => {
  let clock = 0;
  const cached = Object.freeze(phone());
  const promise = Promise.resolve(cached);
  assert.equal(
    run(false, () => promise),
    promise,
  );
  assert.equal(await run(false, () => promise), cached);
  const result = await run(
    true,
    async () => {
      await stage('AI', async () => {
        clock += 17;
      });
      return cached;
    },
    () => clock,
  );
  assert.notEqual(result, cached);
  assert.equal('serverTiming' in cached, false);
  assert.equal(result.serverTiming.totalMs, 17);
  assert.equal(result.serverTiming.stages.AI.totalMs, 17);
  assert.equal(result.serverTiming.stages.AI.count, 1);
  assert.equal(JSON.stringify(result.serverTiming).includes('PRIVATE'), false);
  assert.deepEqual(
    Object.keys(result.serverTiming.stages),
    Array.from(CAMERA_SCAN_SERVER_STAGES),
  );
  const replay = await run(
    true,
    async () => cached,
    () => 100,
  );
  assert.equal(replay.serverTiming.stages.AI.count, 0);
  assert.equal(replay.serverTiming.totalMs, 0);
});
test('server timing isolates interleaved asynchronous requests', async () => {
  const a = deferred(),
    b = deferred();
  let ta = 0,
    tb = 0;
  const pa = run(
    true,
    async () => {
      await stage('AI', async () => {
        ta += 10;
        await a.promise;
        ta += 20;
      });
      return phone();
    },
    () => ta,
  );
  const pb = run(
    true,
    async () => {
      await stage('JPEG', async () => {
        tb += 40;
        await b.promise;
        tb += 50;
      });
      return phone();
    },
    () => tb,
  );
  b.resolve();
  const rb = await pb;
  a.resolve();
  const ra = await pa;
  assert.equal(ra.serverTiming.stages.AI.totalMs, 30);
  assert.equal(ra.serverTiming.stages.JPEG.count, 0);
  assert.equal(rb.serverTiming.stages.JPEG.totalMs, 90);
  assert.equal(rb.serverTiming.stages.AI.count, 0);
});
test('stage decorator preserves receiver, arguments, returns and original errors', async () => {
  let clock = 0;
  const expected = new Error('original');
  class Service {
    constructor() {
      this.calls = 0;
    }
    async work(value) {
      this.calls++;
      clock += 5;
      if (value === expected) throw expected;
      return value;
    }
  }
  const descriptor = Object.getOwnPropertyDescriptor(Service.prototype, 'work');
  decorate('AUTH_READ')(Service.prototype, 'work', descriptor);
  Object.defineProperty(Service.prototype, 'work', descriptor);
  const service = new Service();
  const value = { safe: 1 };
  assert.equal(await service.work(value), value);
  assert.equal(service.calls, 1);
  const res = await run(
    true,
    async () => {
      assert.equal(await service.work(value), value);
      await assert.rejects(
        service.work(expected),
        (error) => error === expected,
      );
      return phone();
    },
    () => clock,
  );
  assert.equal(service.calls, 3);
  assert.equal(res.serverTiming.stages.AUTH_READ.count, 2);
  assert.equal(res.serverTiming.stages.AUTH_READ.totalMs, 10);
  await assert.rejects(
    run(true, () => service.work(expected)),
    (error) => error === expected,
  );
});
test('inclusive parent stages are not summed; late tasks cannot mutate a completed snapshot', async () => {
  let clock = 0;
  const late = deferred();
  let pending;
  const result = await run(
    true,
    async () => {
      await stage('TRANSACTION', async () => {
        clock += 2;
        await stage('AUTH_LOCKS', async () => {
          clock += 5;
        });
        clock += 3;
      });
      pending = stage('AI', async () => {
        await late.promise;
        clock += 100;
      });
      return phone();
    },
    () => clock,
  );
  assert.equal(result.serverTiming.totalMs, 10);
  assert.equal(result.serverTiming.stages.TRANSACTION.totalMs, 10);
  assert.equal(result.serverTiming.stages.AUTH_LOCKS.totalMs, 5);
  const snapshot = JSON.stringify(result.serverTiming);
  late.resolve();
  await pending;
  assert.equal(JSON.stringify(result.serverTiming), snapshot);
});
