/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const mod = { exports: {} };
vm.runInNewContext(
  ts.transpileModule(
    fs.readFileSync(
      path.join(__dirname, '../src/features/checkins/station-polling.ts'),
      'utf8',
    ),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText,
  {
    exports: mod.exports,
    module: mod,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
  },
);
const { createStationPoller, withStationDeadline } = mod.exports;
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
function clock() {
  let time = 0,
    next = 0;
  const jobs = new Map();
  return {
    schedule(fn, delay) {
      const id = ++next;
      jobs.set(id, { fn, at: time + delay, delay });
      return id;
    },
    cancel(id) {
      jobs.delete(id);
    },
    async advance(ms) {
      time += ms;
      let count = 0;
      for (;;) {
        const due = [...jobs].find(([, j]) => j.at <= time);
        if (!due) break;
        assert.ok(++count < 100, 'runaway scheduler');
        jobs.delete(due[0]);
        due[1].fn();
        await flush();
      }
    },
    delays() {
      return [...jobs.values()].map((j) => j.delay);
    },
    size: () => jobs.size,
  };
}

test('P6 polling is single-flight, times out ignored transports, backs off and fences old generations', async () => {
  const c = clock();
  const calls = [];
  let errors = 0;
  const p = createStationPoller({
    intervalMs: 2500,
    timeoutMs: 10000,
    maxBackoffMs: 30000,
    schedule: c.schedule,
    cancel: c.cancel,
    task: (signal) => new Promise((resolve) => calls.push({ signal, resolve })),
    onError: () => errors++,
  });
  p.start();
  await c.advance(0);
  assert.equal(calls.length, 1);
  for (let i = 0; i < 5; i++) void p.refresh();
  await flush();
  assert.equal(calls.length, 1);
  await c.advance(10000);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(errors, 1);
  assert.deepEqual(c.delays(), [5000]);
  await c.advance(5000);
  assert.equal(calls.length, 2);
  calls[0].resolve();
  await flush();
  assert.equal(errors, 1);
  p.stop();
  await flush();
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(c.size(), 0);
  p.start();
  await c.advance(0);
  assert.equal(calls.length, 3);
  calls[1].resolve();
  await flush();
  assert.equal(errors, 1);
  calls[2].resolve();
  await flush();
  assert.deepEqual(c.delays(), [2500]);
  p.stop();
  await flush();
  assert.equal(c.size(), 0);
});

test('P6 polling backoff is bounded and no task or callback starts after stop', async () => {
  const c = clock();
  let calls = 0;
  let errors = 0;
  const p = createStationPoller({
    intervalMs: 2500,
    schedule: c.schedule,
    cancel: c.cancel,
    onError: () => errors++,
    task: async () => {
      calls++;
      throw new Error('offline');
    },
  });
  p.start();
  await c.advance(0);
  for (const delay of [5000, 10000, 20000, 30000, 30000]) {
    assert.deepEqual(c.delays(), [delay]);
    await c.advance(delay);
  }
  assert.equal(calls, 6);
  assert.equal(errors, 6);
  p.stop();
  await c.advance(120000);
  assert.equal(calls, 6);
  assert.equal(c.size(), 0);
  const p2 = createStationPoller({
    intervalMs: 1,
    schedule: c.schedule,
    cancel: c.cancel,
    task: async () => {
      calls++;
    },
  });
  p2.start();
  p2.stop();
  await c.advance(0);
  assert.equal(calls, 6);
});

test('P6 request deadline settles even when transport ignores abort; late results cannot win', async () => {
  const c = clock();
  const parent = new AbortController();
  let inner;
  let finish;
  const request = withStationDeadline(
    (signal) => {
      inner = signal;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
    {
      signal: parent.signal,
      timeoutMs: 10000,
      schedule: c.schedule,
      cancel: c.cancel,
    },
  );
  const rejected = assert.rejects(request, (e) => e.name === 'TimeoutError');
  await flush();
  await c.advance(10000);
  await rejected;
  assert.equal(inner.aborted, true);
  assert.equal(c.size(), 0);
  finish('late');
  await flush();
  const p = new AbortController();
  const cancelled = withStationDeadline(() => new Promise(() => {}), {
    signal: p.signal,
    schedule: c.schedule,
    cancel: c.cancel,
  });
  const checked = assert.rejects(cancelled, (e) => e.name === 'AbortError');
  p.abort();
  await checked;
  assert.equal(c.size(), 0);
});
