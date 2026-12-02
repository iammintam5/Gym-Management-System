const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ForbiddenException } = require('@nestjs/common');
const {
  CameraComparisonService,
} = require('../dist/modules/checkins/camera-comparison.service');
const {
  FaceOrphanCleanupJob,
} = require('../dist/modules/face-recognition/storage/face-orphan-cleanup.job');
const { FaceRecognitionOutcomeCode: O } = require('@gym/contracts');
const defer = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
function harness() {
  let now = Date.now(),
    latest = null,
    valid = true,
    listener,
    profileHook = null,
    freshHook = null;
  const user = { id: 'owner', sessionId: 'desk' };
  const security = {
    registerScanArtifactInvalidator(fn) {
      listener = fn;
      return () => {
        listener = null;
      };
    },
    peekCommittedPhoneScan() {
      return latest;
    },
    peekDeskScanEvent(st, u) {
      return u.id === 'owner' ? latest : null;
    },
    async readDeskStationState(st, u) {
      if (u.id !== 'owner') throw new ForbiddenException();
      return {};
    },
    toPhoneScanResponse(r) {
      return r;
    },
    getDeskScanSessionBinding() {
      return latest ? { deskSessionId: 'desk', phoneSessionId: 'phone' } : null;
    },
  };
  const scans = {
    isComparisonEnrollmentCurrent() {
      return valid;
    },
    async assertPhoneScanReplayFreshness(args) {
      if (freshHook) await freshHook(args);
    },
  };
  const enrollment = {
    async getMemberFaceEnrollmentStatus() {
      if (profileHook) await profileHook();
      return {
        activeEnrollment: { id: 'enroll', revision: 1 },
        previewSignedUrl: 'https://private.invalid/signed',
        previewExpiresAt: new Date(now + 30000).toISOString(),
      };
    },
  };
  const service = new CameraComparisonService(security, scans, enrollment);
  service.now = () => now;
  const event = (id = 'event-1', outcome = O.MATCHED_MEMBER) => ({
    eventId: id,
    receivedAt: new Date(now).toISOString(),
    result: {
      outcome,
      requestId: 'request',
      grantRevision: 1,
      checkin:
        outcome === O.MATCHED_MEMBER
          ? { memberId: 'member', memberIdPhotoUrl: null }
          : null,
      verifiedProvenance: {
        verifiedEnrollmentId: 'enroll',
        verifiedEnrollmentRevision: 1,
      },
    },
  });
  function capture(id = 'event-1', station = 'station', size = 16) {
    latest = event(id);
    const input = Buffer.alloc(size, 23);
    service.capture(station, 'request', user, input);
    return input;
  }
  return {
    service,
    user,
    capture,
    event,
    setLatest(v) {
      latest = v;
    },
    advance(ms) {
      now += ms;
    },
    invalidate() {
      listener?.('station');
      latest = null;
    },
    setValid(v) {
      valid = v;
    },
    setProfile(fn) {
      profileHook = fn;
    },
    setFresh(fn) {
      freshHook = fn;
    },
  };
}
test('P6 copies compressed frames, serves owner only, expiry zeroes RAM without extending TTL on replay', async () => {
  const h = harness();
  try {
    const input = h.capture(),
      retained = h.service.frames.get('event-1').bytes;
    assert.notEqual(input, retained);
    await assert.rejects(
      h.service.read('station', 'event-1', { id: 'other' }),
      { status: 403 },
    );
    assert.equal(h.service.getDiagnostics().frames, 1);
    let liveCheck = false;
    h.setFresh(async (args) => {
      if (args.liveSessions) liveCheck = true;
    });
    const response = await h.service.read('station', 'event-1', h.user);
    assert.equal(
      response.capturedPhotoDataUrl,
      'data:image/jpeg;base64,' + input.toString('base64'),
    );
    assert.equal(liveCheck, true);
    h.advance(59000);
    h.service.capture('station', 'request', h.user, input);
    h.advance(1001);
    assert.equal(h.service.getDiagnostics().frames, 0);
    assert.ok(retained.every((b) => b === 0));
    assert.ok(input.every((b) => b === 23));
  } finally {
    h.service.onModuleDestroy();
  }
});
test('P6 retains previous matched comparison across empty frames, erases on revoke and consent fences', () => {
  const h = harness();
  try {
    h.capture();
    const saved = h.service.frames.get('event-1').bytes;
    h.setLatest(h.event('empty', O.NO_FACE));
    const state = h.service.decorate(
      { stationId: 'station', latestOutcome: h.event('empty', O.NO_FACE) },
      h.user,
    );
    assert.equal(state.latestOutcome.result.outcome, O.NO_FACE);
    assert.equal(state.comparisonEvent.eventId, 'event-1');
    h.setValid(false);
    assert.equal(h.service.getDiagnostics().frames, 0);
    assert.ok(saved.every((b) => b === 0));
    h.setValid(true);
    h.capture();
    h.invalidate();
    assert.equal(h.service.getDiagnostics().frames, 0);
  } finally {
    h.service.onModuleDestroy();
  }
});
test('P6 comparison cache remains bounded through 1000 frames and zeroes evicted buffers', () => {
  const h = harness();
  try {
    h.capture('old', 'old-station', 512 * 1024);
    const saved = h.service.frames.get('old').bytes;
    for (let i = 0; i < 1000; i++)
      h.capture('event-' + i, 'station-' + i, 512 * 1024);
    const d = h.service.getDiagnostics();
    assert.equal(d.retainedBytes, 4 * 1024 * 1024);
    assert.equal(d.frames, 8);
    assert.ok(saved.every((b) => b === 0));
    const frames = [...h.service.frames.values()];
    h.service.onModuleDestroy();
    assert.ok(frames.every((f) => f.bytes.every((b) => b === 0)));
  } finally {
    h.service.onModuleDestroy();
  }
});
test('P6 late signing cannot return a replaced, revoked, expired or shutdown frame', async () => {
  for (const action of ['replace', 'revoke', 'expire', 'shutdown', 'consent']) {
    const h = harness(),
      gate = defer(),
      entered = defer();
    h.capture();
    h.setProfile(async () => {
      entered.resolve();
      await gate.promise;
    });
    const read = h.service.read('station', 'event-1', h.user);
    await entered.promise;
    if (action === 'replace') h.capture('event-new');
    if (action === 'revoke') h.invalidate();
    if (action === 'expire') h.advance(60001);
    if (action === 'shutdown') h.service.onModuleDestroy();
    if (action === 'consent') h.setValid(false);
    gate.resolve();
    await assert.rejects(read);
    h.service.onModuleDestroy();
  }
});
test('P6 caps concurrent photo reads, releases capacity and rechecks live session binding after signing', async () => {
  const h = harness(),
    gate = defer();
  h.capture();
  h.setProfile(() => gate.promise);
  try {
    const pending = Array.from({ length: 4 }, () =>
      h.service.read('station', 'event-1', h.user),
    );
    await assert.rejects(h.service.read('station', 'event-1', h.user), {
      status: 429,
    });
    h.setFresh(async (args) => {
      if (args.liveSessions) throw new ForbiddenException();
    });
    gate.resolve();
    const results = await Promise.allSettled(pending);
    assert.ok(results.every((x) => x.status === 'rejected'));
    assert.equal(h.service.getDiagnostics().activeReads, 0);
    assert.equal(h.service.getDiagnostics().frames, 0);
  } finally {
    gate.resolve();
    h.service.onModuleDestroy();
  }
});
test('P6 orphan scheduler is bounded, single-flight, cancellable, and skips disabled/non-cloud storage', async () => {
  const gate = defer();
  let calls = 0,
    signal;
  const staging = {
    async runBoundedOrphanCleanup(opts) {
      calls++;
      assert.equal(opts.limit, 10);
      signal = opts.signal;
      await gate.promise;
      return { cleanedUpCount: 0, retryScheduledCount: 0 };
    },
  };
  const job = new FaceOrphanCleanupJob(
    staging,
    { providerKind: 'supabase', isAvailable: () => true },
    { get: () => true },
  );
  const one = job.runOnce(),
    two = job.runOnce();
  assert.equal(calls, 1);
  const stopped = job.onModuleDestroy();
  assert.equal(signal.aborted, true);
  gate.resolve();
  await Promise.all([one, two, stopped]);
  await job.runOnce();
  assert.equal(calls, 1);
  for (const [provider, enabled] of [
    ['local-fake', true],
    ['supabase', false],
    ['supabase', 'invalid'],
  ]) {
    const skip = new FaceOrphanCleanupJob(
      staging,
      { providerKind: provider, isAvailable: () => true },
      { get: () => enabled },
    );
    await skip.runOnce();
    await skip.onModuleDestroy();
    assert.equal(calls, 1);
  }
});
