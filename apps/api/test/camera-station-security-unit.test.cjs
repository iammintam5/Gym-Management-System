require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setImmediate } = require('node:timers');
const {
  CAMERA_STATION_V2_RULES,
  CameraGrantPurpose,
  CameraStationErrorCode,
  CheckinStatus,
  EnrollmentCaptureTargetType,
  FaceRecognitionOutcomeCode,
  UserRole,
  isMatchedCameraScanResult,
} = require('@gym/contracts');
const {
  CameraStationSecurityService,
} = require('../dist/modules/checkins/camera-station-security.service');

function createInMemorySessionDb() {
  const users = new Map();
  const sessions = new Map();

  function addUser(id, roles, isActive = true) {
    users.set(id, {
      id,
      isActive,
      roles: roles.map((code) => ({ role: { code } })),
    });
  }

  function addSession(id, userId, expiresAtMs) {
    sessions.set(id, {
      id,
      userId,
      expiresAt: new Date(expiresAtMs),
    });
  }

  function setUserActive(userId, isActive) {
    const user = users.get(userId);
    if (user) user.isActive = isActive;
  }

  function deleteSession(sessionId) {
    sessions.delete(sessionId);
  }

  function expireSession(sessionId, pastMs) {
    const session = sessions.get(sessionId);
    if (session) session.expiresAt = new Date(pastMs);
  }

  const client = {
    authSession: {
      findUnique: async ({ where }) => {
        const session = sessions.get(where.id);
        if (!session) return null;
        const user = users.get(session.userId);
        if (!user) return null;
        return { ...session, user };
      },
      findMany: async ({ where }) => {
        const ids = where?.id?.in ?? [];
        const found = [];
        for (const id of ids) {
          const session = sessions.get(id);
          if (session) {
            const user = users.get(session.userId);
            if (user) found.push({ ...session, user });
          }
        }
        return found;
      },
    },
  };

  client.$queryRaw = async (query) => {
    const ids = query.values;
    assert.ok(query.strings.join('').includes('camera-live-staff-sessions-v1'));
    return ids.flatMap((id) => {
      const session = sessions.get(id),
        user = session && users.get(session.userId);
      return user
        ? [
            {
              ...session,
              expiresAt: new Date(session.expiresAt),
              isActive: user.isActive,
              roleCodes: user.roles.map((r) => r.role.code),
            },
          ]
        : [];
    });
  };
  return {
    db: { client },
    addUser,
    addSession,
    setUserActive,
    deleteSession,
    expireSession,
  };
}

function assertStationError(err, expectedStatus, expectedCode) {
  assert.ok(
    err && typeof err.getStatus === 'function',
    `Expected HttpException, got ${err}`,
  );
  assert.equal(err.getStatus(), expectedStatus);
  const body = err.getResponse();
  assert.equal(body.code, expectedCode);
}

test('Shared phone: one grant switches between scan and desk-bound enrollment without bypassing operation fences', async (t) => {
  const now = 1_800_000_000_000;
  const store = createInMemorySessionDb();
  const actor = randomUUID(),
    deskSid = randomUUID(),
    phoneSid = randomUUID();
  store.addUser(actor, [UserRole.STAFF]);
  store.addSession(deskSid, actor, now + 3_600_000);
  store.addSession(phoneSid, actor, now + 3_600_000);
  const desk = { id: actor, roles: [UserRole.STAFF], sessionId: deskSid };
  const phone = { ...desk, sessionId: phoneSid };
  const service = new CameraStationSecurityService(store.db, {
    now: () => now,
  });
  t.after(() => service.onModuleDestroy());
  const stationId = 'shared-phone';
  const deviceId = 'one-phone-001';
  const pairing = await service.createPairingCode(
    stationId,
    { purpose: CameraGrantPurpose.STATION },
    desk,
  );
  const grant = await service.redeemPairingCode(
    { stationId, deviceId, pairingCode: pairing.pairingCode },
    phone,
  );
  const challenge = (purpose) =>
    service.issueChallenge(
      { stationId, deviceId, purpose },
      grant.grantToken,
      phone,
    );
  const openCapture = () =>
    service.createEnrollmentCaptureSession(
      stationId,
      {
        targetType: EnrollmentCaptureTargetType.EXISTING_MEMBER,
        memberId: randomUUID(),
        consentConfirmed: true,
      },
      desk,
    );
  const execute = (issued, requestId, callback) =>
    service.executeProtectedOperation(
      {
        user: phone,
        rawGrantToken: grant.grantToken,
        stationId,
        deviceId,
        purpose: CameraGrantPurpose.SCAN,
        requestId,
        challengeToken: issued.challengeToken,
        payload: {
          purpose: CameraGrantPurpose.SCAN,
          stationId,
          frames: [Buffer.from('frame')],
        },
      },
      callback,
    );
  const oldChallenge = await challenge(CameraGrantPurpose.SCAN);
  const issued = await challenge(CameraGrantPurpose.SCAN);
  let enter, finish;
  const started = new Promise((resolve) => {
    enter = resolve;
  });
  const deferred = new Promise((resolve) => {
    finish = resolve;
  });
  const pending = execute(issued, 'shared_scan_pending', async () => {
    enter();
    await deferred;
    return 'old scan';
  });
  const rejected = assert.rejects(pending, (err) => {
    assertStationError(
      err,
      409,
      CameraStationErrorCode.CAPTURE_SESSION_INVALID_STATE,
    );
    return true;
  });
  await started;
  const capture = await openCapture();
  const hb = await service.phoneHeartbeat(
    { stationId, deviceId },
    grant.grantToken,
    phone,
  );
  assert.equal(hb.grant.grantId, grant.grant.grantId);
  assert.equal(
    hb.activeCaptureAssignment.captureSessionId,
    capture.captureSessionId,
  );
  await assert.rejects(challenge(CameraGrantPurpose.SCAN), (err) => {
    assertStationError(
      err,
      409,
      CameraStationErrorCode.CAPTURE_SESSION_INVALID_STATE,
    );
    return true;
  });
  const captureChallenge = await service.issueChallenge(
    {
      stationId,
      deviceId,
      purpose: CameraGrantPurpose.ENROLL_CAPTURE,
      captureSessionId: capture.captureSessionId,
    },
    grant.grantToken,
    phone,
  );
  assert.equal(captureChallenge.purpose, CameraGrantPurpose.ENROLL_CAPTURE);
  await service.cancelEnrollmentCaptureSession(
    stationId,
    capture.captureSessionId,
    desk,
  );
  finish();
  await rejected;
  await assert.rejects(
    execute(oldChallenge, 'old_scan_challenge', async () => 'should not run'),
    (err) => {
      assertStationError(
        err,
        409,
        CameraStationErrorCode.CAPTURE_SESSION_INVALID_STATE,
      );
      return true;
    },
  );
  assert.equal(
    await execute(
      await challenge(CameraGrantPurpose.SCAN),
      'shared_scan_resumed',
      async (ctx) => {
        assert.equal(ctx.purpose, CameraGrantPurpose.SCAN);
        return 'resumed';
      },
    ),
    'resumed',
  );
  const after = await service.phoneHeartbeat(
    { stationId, deviceId },
    grant.grantToken,
    phone,
  );
  assert.equal(after.grant.grantId, grant.grant.grantId);
  assert.equal(after.activeCaptureAssignment, null);
  await assert.rejects(challenge(CameraGrantPurpose.STATION), (err) => {
    assertStationError(
      err,
      403,
      CameraStationErrorCode.CAMERA_GRANT_PURPOSE_MISMATCH,
    );
    return true;
  });
  store.deleteSession(deskSid);
  await assert.rejects(
    service.phoneHeartbeat({ stationId, deviceId }, grant.grantToken, phone),
  );
});

test('P2 Unit: token/code/challenge hashing, non-matched outcome separation, and restart fail-closed', async (t) => {
  let now = 1_700_000_000_000;
  const store = createInMemorySessionDb();
  const staffId = randomUUID();
  const deskSid = randomUUID();
  const phoneSid = randomUUID();
  store.addUser(staffId, [UserRole.STAFF], true);
  store.addSession(deskSid, staffId, now + 3_600_000);
  store.addSession(phoneSid, staffId, now + 3_600_000);

  const deskUser = { id: staffId, roles: [UserRole.STAFF], sessionId: deskSid };
  const phoneUser = {
    id: staffId,
    roles: [UserRole.STAFF],
    sessionId: phoneSid,
  };

  const service = new CameraStationSecurityService(store.db, {
    now: () => now,
  });
  t.after(() => service.onModuleDestroy());

  const pairing = await service.createPairingCode(
    'front-desk',
    { purpose: CameraGrantPurpose.SCAN },
    deskUser,
  );
  assert.equal(pairing.ttlSeconds, 60);
  assert.match(pairing.pairingCode, /^[A-Z2-9]{4}(?:-[A-Z2-9]{4}){3}$/);

  // Verify raw pairing code is NEVER stored in memory
  const serializedPending = JSON.stringify([
    ...service.pendingPairings.values(),
  ]);
  assert.equal(serializedPending.includes(pairing.pairingCode), false);

  const redeemed = await service.redeemPairingCode(
    {
      stationId: 'front-desk',
      pairingCode: pairing.pairingCode,
      deviceId: 'phone-device-001',
    },
    phoneUser,
  );
  assert.match(redeemed.grantToken, /^cg_[A-Za-z0-9_-]{43}$/);
  assert.equal(redeemed.grant.purpose, CameraGrantPurpose.SCAN);

  // Verify raw grant token is NEVER stored in memory
  const serializedGrants = JSON.stringify([...service.grantsById.values()]);
  assert.equal(serializedGrants.includes(redeemed.grantToken), false);

  const challenge = await service.issueChallenge(
    {
      stationId: 'front-desk',
      deviceId: 'phone-device-001',
      purpose: CameraGrantPurpose.SCAN,
    },
    redeemed.grantToken,
    phoneUser,
  );
  assert.match(challenge.challengeToken, /^cc_[A-Za-z0-9_-]{43}$/);
  const serializedChallenges = JSON.stringify([
    ...service.challengesByHashHex.values(),
  ]);
  assert.equal(serializedChallenges.includes(challenge.challengeToken), false);

  // Recognition outcome separation: NO_FACE, UNKNOWN_PERSON, AMBIGUOUS_MATCH etc. keep checkin === null
  for (const outcome of [
    FaceRecognitionOutcomeCode.NO_FACE,
    FaceRecognitionOutcomeCode.MULTIPLE_FACES,
    FaceRecognitionOutcomeCode.LOW_QUALITY,
    FaceRecognitionOutcomeCode.UNKNOWN_PERSON,
    FaceRecognitionOutcomeCode.AMBIGUOUS_MATCH,
    FaceRecognitionOutcomeCode.INDEX_NOT_READY,
  ]) {
    const unmatched = {
      requestId: 'req-unmatched-01',
      stationId: 'front-desk',
      grantRevision: redeemed.grant.revision,
      outcome,
      checkin: null,
      reasonCode: outcome,
      message: `Frame outcome: ${outcome}`,
      evaluatedAt: new Date(now).toISOString(),
    };
    assert.equal(isMatchedCameraScanResult(unmatched), false);
    const phoneView = service.toPhoneScanResponse(unmatched);
    assert.equal(phoneView.checkinStatus, null);
    assert.equal(phoneView.memberCode, null);
    assert.equal(phoneView.memberFullName, null);
  }

  const matched = {
    requestId: 'req-matched-01',
    stationId: 'front-desk',
    grantRevision: redeemed.grant.revision,
    outcome: FaceRecognitionOutcomeCode.MATCHED_MEMBER,
    checkin: {
      id: randomUUID(),
      memberId: randomUUID(),
      memberCode: 'MEM-12345678',
      memberFullName: 'Nguyen Van A',
      memberIdPhotoUrl: 'https://private.example/secret-portrait.jpg',
      subscriptionId: randomUUID(),
      planName: 'Unlimited',
      quotaId: randomUUID(),
      status: CheckinStatus.ACCEPTED,
      rejectionReason: null,
      checkedInAt: new Date(now).toISOString(),
      recordedBy: staffId,
      recordedByName: 'Staff',
    },
    evaluatedAt: new Date(now).toISOString(),
  };
  assert.equal(isMatchedCameraScanResult(matched), true);
  const phoneMatchedView = service.toPhoneScanResponse(matched);
  assert.equal(phoneMatchedView.checkinStatus, CheckinStatus.ACCEPTED);
  assert.equal(phoneMatchedView.memberCode, 'MEM-12345678');
  assert.equal('memberIdPhotoUrl' in phoneMatchedView, false);
  assert.equal('memberId' in phoneMatchedView, false);
  assert.equal('subscriptionId' in phoneMatchedView, false);

  // Simulate process restart: new service instance has empty state and fails closed on old grant token
  const restartedService = new CameraStationSecurityService(store.db, {
    now: () => now,
  });
  t.after(() => restartedService.onModuleDestroy());

  await assert.rejects(
    restartedService.phoneHeartbeat(
      { stationId: 'front-desk', deviceId: 'phone-device-001' },
      redeemed.grantToken,
      phoneUser,
    ),
    (err) => {
      assertStationError(err, 401, CameraStationErrorCode.CAMERA_GRANT_INVALID);
      return true;
    },
  );
});

test('P2 Unit: TTL cleanup, hard caps, attempt limits, rate limits, and non-eviction of active grants', async (t) => {
  let now = 1_700_000_000_000;
  const store = createInMemorySessionDb();
  const staffId = randomUUID();
  const deskSid = randomUUID();
  const phoneSid = randomUUID();
  store.addUser(staffId, [UserRole.ADMIN], true);
  store.addSession(deskSid, staffId, now + 86_400_000);
  store.addSession(phoneSid, staffId, now + 86_400_000);

  const deskUser = { id: staffId, roles: [UserRole.ADMIN], sessionId: deskSid };
  const phoneUser = {
    id: staffId,
    roles: [UserRole.ADMIN],
    sessionId: phoneSid,
  };

  const service = new CameraStationSecurityService(store.db, {
    now: () => now,
    rules: {
      maxStations: 3,
      maxActiveGrants: 3,
      maxPendingPairings: 3,
      maxCaptureSessions: 1,
      pairingCodeMaxAttempts: 3,
      maxPairingIssuePerWindow: 8,
      maxPairingRedeemPerWindow: 6,
      maxActiveChallengesPerGrant: 2,
    },
  });
  t.after(() => service.onModuleDestroy());

  // 1. Pairing code TTL expiry (60s)
  const pExp = await service.createPairingCode(
    'station-exp',
    { purpose: CameraGrantPurpose.SCAN },
    deskUser,
  );
  now += CAMERA_STATION_V2_RULES.pairingCodeTtlMs + 1;
  await assert.rejects(
    service.redeemPairingCode(
      {
        stationId: 'station-exp',
        pairingCode: pExp.pairingCode,
        deviceId: 'device-exp-01',
      },
      phoneUser,
    ),
    (err) => {
      assertStationError(
        err,
        401,
        CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
      );
      return true;
    },
  );

  // 2. Per-code attempt cap burns the pending pairing code before expiry
  const pAttempts = await service.createPairingCode(
    'station-attempts',
    { purpose: CameraGrantPurpose.SCAN },
    deskUser,
  );
  for (let i = 0; i < 3; i++) {
    await assert.rejects(
      service.redeemPairingCode(
        {
          stationId: 'station-attempts',
          pairingCode: 'WRNG-WRNG-WRNG-WRNG',
          deviceId: 'device-att-01',
        },
        phoneUser,
      ),
      (err) => {
        assertStationError(
          err,
          401,
          CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
        );
        return true;
      },
    );
  }
  // Even the genuine code is now burned after 3 failed attempts!
  await assert.rejects(
    service.redeemPairingCode(
      {
        stationId: 'station-attempts',
        pairingCode: pAttempts.pairingCode,
        deviceId: 'device-att-01',
      },
      phoneUser,
    ),
    (err) => {
      assertStationError(
        err,
        401,
        CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
      );
      return true;
    },
  );

  // 3. Redeem brute-force rate limit triggers 429 once window cap (6) is reached
  // 5 redeem attempts already occurred in this 60s window; 6th still gets 401, 7th gets 429!
  await assert.rejects(
    service.redeemPairingCode(
      {
        stationId: 'station-attempts',
        pairingCode: 'ZZZZ-ZZZZ-ZZZZ-ZZZZ',
        deviceId: 'device-att-01',
      },
      phoneUser,
    ),
    (err) => {
      assertStationError(
        err,
        401,
        CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
      );
      return true;
    },
  );
  await assert.rejects(
    service.redeemPairingCode(
      {
        stationId: 'station-attempts',
        pairingCode: 'ZZZZ-ZZZZ-ZZZZ-ZZZZ',
        deviceId: 'device-att-01',
      },
      phoneUser,
    ),
    (err) => {
      assertStationError(err, 429, CameraStationErrorCode.PAIRING_RATE_LIMITED);
      return true;
    },
  );

  // Also verify pairing issuance rate-limit triggers 429 once maxPairingIssuePerWindow (8) is reached
  // (1 pairing already issued in this window; 7 more succeed on same station, 9th gets 429)
  for (let i = 0; i < 7; i++) {
    await service.createPairingCode(
      'station-attempts',
      { purpose: CameraGrantPurpose.SCAN },
      deskUser,
    );
  }
  await assert.rejects(
    service.createPairingCode(
      'station-attempts',
      { purpose: CameraGrantPurpose.SCAN },
      deskUser,
    ),
    (err) => {
      assertStationError(err, 429, CameraStationErrorCode.PAIRING_RATE_LIMITED);
      return true;
    },
  );
  // Clear pending pairing on station-attempts before idle cleanup check
  await service.revokeStationByDesk('station-attempts', {}, deskUser);

  // Advance past rate-limit window + idle station cleanup so slots reset cleanly
  now += CAMERA_STATION_V2_RULES.idleStationTtlMs + 1000;

  // 4. Fill all 3 station slots with ACTIVE grants; verify 4th station NEVER evicts active grants
  const activeGrants = [];
  for (let idx = 1; idx <= 3; idx++) {
    const codeRes = await service.createPairingCode(
      `active-st-${idx}`,
      {
        purpose:
          idx === 1
            ? CameraGrantPurpose.SCAN
            : CameraGrantPurpose.ENROLL_CAPTURE,
      },
      deskUser,
    );
    const grantRes = await service.redeemPairingCode(
      {
        stationId: `active-st-${idx}`,
        pairingCode: codeRes.pairingCode,
        deviceId: `device-000${idx}`,
      },
      phoneUser,
    );
    activeGrants.push(grantRes);
  }
  assert.equal(service.getDiagnosticsSnapshot().activeGrantCount, 3);

  // Capture session hard cap (maxCaptureSessions = 1) and TTL cleanup
  const cap1 = await service.createEnrollmentCaptureSession(
    'active-st-2',
    {
      targetType: EnrollmentCaptureTargetType.ONBOARDING_DRAFT,
      draftReference: 'draft-member-01',
    },
    deskUser,
  );
  assert.equal(cap1.stationId, 'active-st-2');
  await assert.rejects(
    service.createEnrollmentCaptureSession(
      'active-st-3',
      {
        targetType: EnrollmentCaptureTargetType.ONBOARDING_DRAFT,
        draftReference: 'draft-member-02',
      },
      deskUser,
    ),
    (err) => {
      assertStationError(
        err,
        503,
        CameraStationErrorCode.CAPTURE_SESSION_CAPACITY_REACHED,
      );
      return true;
    },
  );
  now += CAMERA_STATION_V2_RULES.captureSessionTtlMs + 1;
  const capAfterExpiry = await service.createEnrollmentCaptureSession(
    'active-st-3',
    {
      targetType: EnrollmentCaptureTargetType.ONBOARDING_DRAFT,
      draftReference: 'draft-member-02',
    },
    deskUser,
  );
  assert.equal(capAfterExpiry.stationId, 'active-st-3');

  await assert.rejects(
    service.createPairingCode(
      'active-st-4',
      { purpose: CameraGrantPurpose.SCAN },
      deskUser,
    ),
    (err) => {
      assertStationError(
        err,
        503,
        CameraStationErrorCode.STATION_CAPACITY_REACHED,
      );
      return true;
    },
  );

  // Verify ALL 3 existing active grants remain completely intact (zero silent eviction)
  for (let idx = 0; idx < 3; idx++) {
    const hb = await service.phoneHeartbeat(
      { stationId: `active-st-${idx + 1}`, deviceId: `device-000${idx + 1}` },
      activeGrants[idx].grantToken,
      phoneUser,
    );
    assert.equal(hb.online, true);
  }

  // 5. Per-grant active challenge hard cap (maxActiveChallengesPerGrant = 2)
  await service.issueChallenge(
    {
      stationId: 'active-st-1',
      deviceId: 'device-0001',
      purpose: CameraGrantPurpose.SCAN,
    },
    activeGrants[0].grantToken,
    phoneUser,
  );
  await service.issueChallenge(
    {
      stationId: 'active-st-1',
      deviceId: 'device-0001',
      purpose: CameraGrantPurpose.SCAN,
    },
    activeGrants[0].grantToken,
    phoneUser,
  );
  await assert.rejects(
    service.issueChallenge(
      {
        stationId: 'active-st-1',
        deviceId: 'device-0001',
        purpose: CameraGrantPurpose.SCAN,
      },
      activeGrants[0].grantToken,
      phoneUser,
    ),
    (err) => {
      assertStationError(
        err,
        429,
        CameraStationErrorCode.CHALLENGE_CAPACITY_REACHED,
      );
      return true;
    },
  );

  // 6. Advance past grant TTL: expired grants report CAMERA_GRANT_EXPIRED and free station capacity
  now += CAMERA_STATION_V2_RULES.grantTtlMs + 1;
  await assert.rejects(
    service.phoneHeartbeat(
      { stationId: 'active-st-1', deviceId: 'device-0001' },
      activeGrants[0].grantToken,
      phoneUser,
    ),
    (err) => {
      assertStationError(err, 401, CameraStationErrorCode.CAMERA_GRANT_EXPIRED);
      return true;
    },
  );

  const newStationPairing = await service.createPairingCode(
    'active-st-4',
    { purpose: CameraGrantPurpose.SCAN },
    deskUser,
  );
  assert.equal(newStationPairing.stationId, 'active-st-4');

  // Teardown clears all maps
  service.onModuleDestroy();
  assert.deepEqual(service.getDiagnosticsSnapshot(), {
    stationCount: 0,
    pendingPairingCount: 0,
    activeGrantCount: 0,
    captureSessionCount: 0,
    challengeCount: 0,
    replayEntryCount: 0,
    tombstoneCount: 0,
  });
});

test('P2 Unit: challenge one-use, concurrent/sequential replay deduplication, payload digest check, and revoked in-flight guard', async (t) => {
  let now = 1_700_000_000_000;
  const store = createInMemorySessionDb();
  const staffId = randomUUID();
  const deskSid = randomUUID();
  const phoneSid = randomUUID();
  const phoneSid2 = randomUUID();
  store.addUser(staffId, [UserRole.STAFF], true);
  store.addSession(deskSid, staffId, now + 86_400_000);
  store.addSession(phoneSid, staffId, now + 86_400_000);
  store.addSession(phoneSid2, staffId, now + 86_400_000);

  const deskUser = { id: staffId, roles: [UserRole.STAFF], sessionId: deskSid };
  const phoneUser = {
    id: staffId,
    roles: [UserRole.STAFF],
    sessionId: phoneSid,
  };
  const phoneUser2 = {
    id: staffId,
    roles: [UserRole.STAFF],
    sessionId: phoneSid2,
  };

  const service = new CameraStationSecurityService(store.db, {
    now: () => now,
  });
  t.after(() => service.onModuleDestroy());

  const pair1 = await service.createPairingCode(
    'front-desk',
    { purpose: CameraGrantPurpose.SCAN },
    deskUser,
  );
  const grant1 = await service.redeemPairingCode(
    {
      stationId: 'front-desk',
      pairingCode: pair1.pairingCode,
      deviceId: 'phone-dev-1',
    },
    phoneUser,
  );

  // 1. Concurrent identical retry runs deterministic callback ONLY ONCE and stores zero JPEG bytes
  const ch1 = await service.issueChallenge(
    {
      stationId: 'front-desk',
      deviceId: 'phone-dev-1',
      purpose: CameraGrantPurpose.SCAN,
    },
    grant1.grantToken,
    phoneUser,
  );

  const frameBytesA = Buffer.from(
    'FFD8FFE000104A4649460001synthetic-frame-A',
    'utf8',
  );
  const frameBytesB = Buffer.from(
    'FFD8FFE000104A4649460001synthetic-frame-B',
    'utf8',
  );

  let callbackRuns = 0;
  let releaseInFlight;
  const inFlightBarrier = new Promise((resolve) => {
    releaseInFlight = resolve;
  });

  const makeScanCall = (
    requestId,
    challengeToken,
    frameBuffer,
    purpose = CameraGrantPurpose.SCAN,
  ) =>
    service.executeProtectedOperation(
      {
        user: phoneUser,
        rawGrantToken: grant1.grantToken,
        stationId: 'front-desk',
        deviceId: 'phone-dev-1',
        purpose,
        requestId,
        challengeToken,
        payload: {
          purpose,
          stationId: 'front-desk',
          frames: [frameBuffer],
        },
      },
      async (ctx) => {
        callbackRuns += 1;
        await inFlightBarrier;
        return {
          requestId,
          stationId: ctx.stationId,
          grantRevision: ctx.grantRevision,
          outcome: FaceRecognitionOutcomeCode.NO_FACE,
          checkin: null,
          reasonCode: FaceRecognitionOutcomeCode.NO_FACE,
          message: 'No face detected in frame.',
          evaluatedAt: new Date(now).toISOString(),
        };
      },
      {
        onCommitPublishScanResult: (res) => res,
      },
    );

  const firstCallPromise = makeScanCall(
    'req-scan-0001',
    ch1.challengeToken,
    frameBytesA,
  );
  // Wait a microtask so firstCallPromise enters IN_FLIGHT
  await Promise.resolve();
  await Promise.resolve();

  // Concurrent duplicate with exact same requestId + challenge + frame bytes joins in-flight promise
  const concurrentDuplicatePromise = makeScanCall(
    'req-scan-0001',
    ch1.challengeToken,
    Buffer.from(frameBytesA),
  );

  // Concurrent attempt with same requestId but DIFFERENT frame bytes is rejected immediately
  await assert.rejects(
    makeScanCall('req-scan-0001', ch1.challengeToken, frameBytesB),
    (err) => {
      assertStationError(
        err,
        409,
        CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
      );
      return true;
    },
  );

  // Reusing the one-use challenge for a different requestId is rejected immediately
  await assert.rejects(
    makeScanCall('req-scan-0002', ch1.challengeToken, frameBytesA),
    (err) => {
      assertStationError(
        err,
        409,
        CameraStationErrorCode.CHALLENGE_ALREADY_USED,
      );
      return true;
    },
  );

  // Another distinct request with a fresh challenge while req-scan-0001 is still IN_FLIGHT is bounded (429)
  const chExtra = await service.issueChallenge(
    {
      stationId: 'front-desk',
      deviceId: 'phone-dev-1',
      purpose: CameraGrantPurpose.SCAN,
    },
    grant1.grantToken,
    phoneUser,
  );
  await assert.rejects(
    makeScanCall('req-scan-0003', chExtra.challengeToken, frameBytesA),
    (err) => {
      assertStationError(
        err,
        429,
        CameraStationErrorCode.REPLAY_IN_FLIGHT_CONFLICT,
      );
      return true;
    },
  );

  releaseInFlight();
  const [res1, res2] = await Promise.all([
    firstCallPromise,
    concurrentDuplicatePromise,
  ]);
  assert.equal(callbackRuns, 1, 'Concurrent duplicate must run callback once');
  assert.deepEqual(res1, res2);
  assert.equal(res1.checkin, null);

  // Sequential identical retry returns cached result without re-running callback
  now += 5_000;
  const res3 = await makeScanCall(
    'req-scan-0001',
    ch1.challengeToken,
    frameBytesA,
  );
  assert.equal(
    callbackRuns,
    1,
    'Sequential identical retry must not re-run callback',
  );
  assert.deepEqual(res3, res1);

  // Verify raw JPEG bytes are NOT stored in replayEntries
  const replayEntry = service.replayEntries.get('req-scan-0001');
  assert.equal(replayEntry.state, 'COMPLETED');
  assert.equal(replayEntry.frameCount, 1);
  assert.equal(replayEntry.totalFrameBytes, frameBytesA.length);
  assert.equal(
    JSON.stringify(replayEntry).includes('synthetic-frame-A'),
    false,
    'Replay entry must store digest only, never raw frame bytes',
  );

  // Sequential retry with changed payload rejected
  await assert.rejects(
    makeScanCall('req-scan-0001', ch1.challengeToken, frameBytesB),
    (err) => {
      assertStationError(
        err,
        409,
        CameraStationErrorCode.REPLAY_PAYLOAD_MISMATCH,
      );
      return true;
    },
  );

  // Wrong purpose rejected
  await assert.rejects(
    makeScanCall(
      'req-scan-0001',
      ch1.challengeToken,
      frameBytesA,
      CameraGrantPurpose.ENROLL_CAPTURE,
    ),
    (err) => {
      assertStationError(
        err,
        403,
        CameraStationErrorCode.CAMERA_GRANT_PURPOSE_MISMATCH,
      );
      return true;
    },
  );

  // 2. Revoked / replaced in-flight callback CANNOT publish to desk state or cache result
  const chInFlightRevoke = await service.issueChallenge(
    {
      stationId: 'front-desk',
      deviceId: 'phone-dev-1',
      purpose: CameraGrantPurpose.SCAN,
    },
    grant1.grantToken,
    phoneUser,
  );

  let releaseLateCallback;
  const lateBarrier = new Promise((resolve) => {
    releaseLateCallback = resolve;
  });
  let enteredCallback;
  const enteredPromise = new Promise((resolve) => {
    enteredCallback = resolve;
  });

  const lateInFlightPromise = service.executeProtectedOperation(
    {
      user: phoneUser,
      rawGrantToken: grant1.grantToken,
      stationId: 'front-desk',
      deviceId: 'phone-dev-1',
      purpose: CameraGrantPurpose.SCAN,
      requestId: 'req-late-revoked',
      challengeToken: chInFlightRevoke.challengeToken,
      payload: {
        purpose: CameraGrantPurpose.SCAN,
        stationId: 'front-desk',
        frames: [frameBytesB],
      },
    },
    async (ctx) => {
      enteredCallback();
      await lateBarrier;
      return {
        requestId: 'req-late-revoked',
        stationId: ctx.stationId,
        grantRevision: ctx.grantRevision,
        outcome: FaceRecognitionOutcomeCode.UNKNOWN_PERSON,
        checkin: null,
        reasonCode: FaceRecognitionOutcomeCode.UNKNOWN_PERSON,
        message: 'Late callback after replacement',
        evaluatedAt: new Date(now).toISOString(),
      };
    },
    {
      onCommitPublishScanResult: (res) => res,
    },
  );

  await enteredPromise;

  // Desk explicitly replaces the station grant while lateInFlightPromise is mid-execution!
  const pair2 = await service.createPairingCode(
    'front-desk',
    { purpose: CameraGrantPurpose.SCAN, replaceExisting: true },
    deskUser,
  );
  const grant2 = await service.redeemPairingCode(
    {
      stationId: 'front-desk',
      pairingCode: pair2.pairingCode,
      deviceId: 'phone-dev-2',
    },
    phoneUser2,
  );

  // Replay of req-scan-0001 with revoked grant1 is rejected BEFORE returning cached result
  await assert.rejects(
    makeScanCall('req-scan-0001', ch1.challengeToken, frameBytesA),
    (err) => {
      assertStationError(err, 401, CameraStationErrorCode.CAMERA_GRANT_REVOKED);
      return true;
    },
  );

  // Cross-grant reuse of req-late-revoked / new grant2 checked; now release the late callback
  releaseLateCallback();
  await assert.rejects(lateInFlightPromise, (err) => {
    assertStationError(err, 401, CameraStationErrorCode.CAMERA_GRANT_REVOKED);
    return true;
  });

  // Verify desk state on the new grant2 revision has latestOutcome === null (late callback did NOT publish!)
  const deskStateAfter = await service.readDeskStationState(
    'front-desk',
    deskUser,
  );
  assert.equal(deskStateAfter.activeGrant.grantId, grant2.grant.grantId);
  assert.equal(
    deskStateAfter.latestOutcome,
    null,
    'Revoked in-flight callback must never publish to desk state',
  );
});

function createDeferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function createControllableSessionDb() {
  const base = createInMemorySessionDb();
  const findUniqueHooks = [];
  const findManyHooks = [];

  const originalRead = base.db.client.$queryRaw;
  base.db.client.$queryRaw = async (query) => {
    const snapshot = await originalRead(query);
    const ids = query.values;
    const hooks = ids.length === 1 ? findUniqueHooks : findManyHooks;
    const args = { where: { id: ids.length === 1 ? ids[0] : { in: ids } } };
    const idx = hooks.findIndex((h) => !h.predicate || h.predicate(args));
    if (idx !== -1) {
      const [hook] = hooks.splice(idx, 1);
      hook.entered.resolve(args);
      await hook.release.promise;
    }
    return snapshot;
  };

  return {
    ...base,
    holdNextFindUnique(predicate) {
      const gate = {
        predicate,
        entered: createDeferred(),
        release: createDeferred(),
      };
      findUniqueHooks.push(gate);
      return gate;
    },
    holdNextFindMany(predicate) {
      const gate = {
        predicate,
        entered: createDeferred(),
        release: createDeferred(),
      };
      findManyHooks.push(gate);
      return gate;
    },
  };
}

test('P2-R1 Unit: R1 deferred-DB redeem races — replacement, revoke/ownership visibility during redeem, station non-recreation, and newer owner protection', async (t) => {
  let now = 1_700_100_000_000;
  const store = createControllableSessionDb();

  const staffA = randomUUID();
  const deskASid = randomUUID();
  const phoneASid = randomUUID();
  const staffB = randomUUID();
  const deskBSid = randomUUID();
  const phoneBSid = randomUUID();
  const adminId = randomUUID();
  const adminDeskSid = randomUUID();

  store.addUser(staffA, [UserRole.STAFF], true);
  store.addUser(staffB, [UserRole.STAFF], true);
  store.addUser(adminId, [UserRole.ADMIN], true);
  for (const [sid, uid] of [
    [deskASid, staffA],
    [phoneASid, staffA],
    [deskBSid, staffB],
    [phoneBSid, staffB],
    [adminDeskSid, adminId],
  ]) {
    store.addSession(sid, uid, now + 3_600_000);
  }

  const deskA = { id: staffA, roles: [UserRole.STAFF], sessionId: deskASid };
  const phoneA = { id: staffA, roles: [UserRole.STAFF], sessionId: phoneASid };
  const deskB = { id: staffB, roles: [UserRole.STAFF], sessionId: deskBSid };
  const phoneB = { id: staffB, roles: [UserRole.STAFF], sessionId: phoneBSid };
  const adminDesk = {
    id: adminId,
    roles: [UserRole.ADMIN],
    sessionId: adminDeskSid,
  };

  const service = new CameraStationSecurityService(store.db, {
    now: () => now,
  });
  t.after(() => service.onModuleDestroy());

  // 1. Replacement pairing issued while redeem is awaiting findMany:
  // Old SCAN redeem MUST fail and MUST NOT clobber the replacement ENROLL_CAPTURE pairing
  const firstPairing = await service.createPairingCode(
    'front-desk',
    { purpose: CameraGrantPurpose.SCAN },
    deskA,
  );
  const redeemGate1 = store.holdNextFindMany();
  const oldRedeemPromise = service.redeemPairingCode(
    {
      stationId: 'front-desk',
      pairingCode: firstPairing.pairingCode,
      deviceId: 'phone-a-01',
    },
    phoneA,
  );
  await redeemGate1.entered.promise;
  assert.equal(service.getInFlightRedeemCount(), 1);

  const replacementPairing = await service.createPairingCode(
    'front-desk',
    { purpose: CameraGrantPurpose.ENROLL_CAPTURE, replaceExisting: true },
    deskA,
  );
  assert.ok(replacementPairing.stationRevision > firstPairing.stationRevision);
  assert.equal(service.getInFlightRedeemCount(), 0);

  redeemGate1.release.resolve();
  await assert.rejects(oldRedeemPromise, (err) => {
    assertStationError(
      err,
      401,
      CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
    );
    return true;
  });
  assert.equal(service.getDiagnosticsSnapshot().activeGrantCount, 0);

  // Verify the replacement ENROLL_CAPTURE pairing is still intact and redeems cleanly
  const newEnrollGrant = await service.redeemPairingCode(
    {
      stationId: 'front-desk',
      pairingCode: replacementPairing.pairingCode,
      deviceId: 'phone-a-01',
    },
    phoneA,
  );
  assert.equal(newEnrollGrant.grant.purpose, CameraGrantPurpose.ENROLL_CAPTURE);
  await service.revokeStationByDesk('front-desk', {}, deskA);

  // 2. Consumed-but-pending redemption remains visible to ownership & revoke logic;
  //    revoking during redeem invalidates redeem and never recreates station after idle cleanup
  const secondPairing = await service.createPairingCode(
    'revoke-during-redeem',
    { purpose: CameraGrantPurpose.SCAN },
    deskA,
  );
  const redeemGate2 = store.holdNextFindMany();
  const revokedRedeemPromise = service.redeemPairingCode(
    {
      stationId: 'revoke-during-redeem',
      pairingCode: secondPairing.pairingCode,
      deviceId: 'phone-a-02',
    },
    phoneA,
  );
  await redeemGate2.entered.promise;

  // During consumed-but-pending interval:
  // - Non-owner Staff B cannot read or revoke (403 STATION_NOT_OWNED_BY_SESSION)
  await assert.rejects(
    service.readDeskStationState('revoke-during-redeem', deskB),
    (err) => {
      assertStationError(
        err,
        403,
        CameraStationErrorCode.STATION_NOT_OWNED_BY_SESSION,
      );
      return true;
    },
  );
  await assert.rejects(
    service.revokeStationByDesk('revoke-during-redeem', {}, deskB),
    (err) => {
      assertStationError(
        err,
        403,
        CameraStationErrorCode.STATION_NOT_OWNED_BY_SESSION,
      );
      return true;
    },
  );

  // - Owning Desk A sees hasPendingPairing === true and revokes with revoked === true
  const ownerMidRedeemState = await service.readDeskStationState(
    'revoke-during-redeem',
    deskA,
  );
  assert.equal(ownerMidRedeemState.hasPendingPairing, true);

  const revokeMidRedeem = await service.revokeStationByDesk(
    'revoke-during-redeem',
    {},
    deskA,
  );
  assert.equal(revokeMidRedeem.revoked, true);

  // Advance past idleStationTtlMs and cleanup so station record is removed completely
  now += CAMERA_STATION_V2_RULES.idleStationTtlMs + 1_000;
  service.cleanup(now);
  assert.equal(service.stations.has('revoke-during-redeem'), false);

  // Releasing old redeem must fail closed and NEVER recreate the deleted station
  redeemGate2.release.resolve();
  await assert.rejects(revokedRedeemPromise, (err) => {
    assertStationError(
      err,
      401,
      CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
    );
    return true;
  });
  assert.equal(service.stations.has('revoke-during-redeem'), false);
  assert.equal(service.getDiagnosticsSnapshot().activeGrantCount, 0);

  // 3. Newer owner cannot be overwritten by delayed createPairingCode or delayed revoke
  const delayedStaffAGate = store.holdNextFindUnique(
    (args) => args.where.id === deskASid,
  );
  const delayedCreateByA = service.createPairingCode(
    'contested-desk',
    { purpose: CameraGrantPurpose.SCAN, replaceExisting: true },
    deskA,
  );
  await delayedStaffAGate.entered.promise;

  // Staff B takes ownership and pairs a live grant while Staff A's findUnique is still pending
  const pairB = await service.createPairingCode(
    'contested-desk',
    { purpose: CameraGrantPurpose.ENROLL_CAPTURE },
    deskB,
  );
  const grantB = await service.redeemPairingCode(
    {
      stationId: 'contested-desk',
      pairingCode: pairB.pairingCode,
      deviceId: 'phone-b-01',
    },
    phoneB,
  );

  delayedStaffAGate.release.resolve();
  await assert.rejects(delayedCreateByA, (err) => {
    assertStationError(
      err,
      403,
      CameraStationErrorCode.STATION_NOT_OWNED_BY_SESSION,
    );
    return true;
  });

  // Even a delayed ADMIN override request initiated BEFORE Staff B's newer generation
  // cannot clobber Staff B's newer grant when Staff B replaced an earlier station generation
  const staleAdminRevokeGate = store.holdNextFindUnique(
    (args) => args.where.id === adminDeskSid,
  );
  const staleAdminRevokePromise = service.revokeStationByDesk(
    'contested-desk',
    { adminOverride: true },
    adminDesk,
  );
  await staleAdminRevokeGate.entered.promise;

  // Staff B rotates to a brand-new pairing + grant generation while Admin's findUnique was stalled
  const pairB2 = await service.createPairingCode(
    'contested-desk',
    { purpose: CameraGrantPurpose.SCAN, replaceExisting: true },
    deskB,
  );
  const grantB2 = await service.redeemPairingCode(
    {
      stationId: 'contested-desk',
      pairingCode: pairB2.pairingCode,
      deviceId: 'phone-b-02',
    },
    phoneB,
  );
  assert.notEqual(grantB2.grant.grantId, grantB.grant.grantId);

  staleAdminRevokeGate.release.resolve();
  const staleAdminRevokeResult = await staleAdminRevokePromise;
  assert.equal(staleAdminRevokeResult.revoked, false);

  // Confirm Staff B's newer grantB2 remains completely active and owned by Staff B
  const hbB2 = await service.phoneHeartbeat(
    { stationId: 'contested-desk', deviceId: 'phone-b-02' },
    grantB2.grantToken,
    phoneB,
  );
  assert.equal(hbB2.online, true);
  assert.equal(hbB2.grant.grantId, grantB2.grant.grantId);
});

test('P2-R1 Unit: pairing, grant, and auth-session expiry while DB read is pending', async (t) => {
  let now = 1_700_200_000_000;
  const store = createControllableSessionDb();

  const staffId = randomUUID();
  const deskSid = randomUUID();
  const phoneSid = randomUUID();
  const shortLivedPhoneSid = randomUUID();

  store.addUser(staffId, [UserRole.STAFF], true);
  store.addSession(deskSid, staffId, now + 86_400_000);
  store.addSession(phoneSid, staffId, now + 86_400_000);
  store.addSession(shortLivedPhoneSid, staffId, now + 10_000);

  const deskUser = { id: staffId, roles: [UserRole.STAFF], sessionId: deskSid };
  const phoneUser = {
    id: staffId,
    roles: [UserRole.STAFF],
    sessionId: phoneSid,
  };
  const shortPhoneUser = {
    id: staffId,
    roles: [UserRole.STAFF],
    sessionId: shortLivedPhoneSid,
  };

  const service = new CameraStationSecurityService(store.db, {
    now: () => now,
  });
  t.after(() => service.onModuleDestroy());

  // 1. Auth session expires in wall-clock time while DB lookup is pending (even though DB snapshot had future expiresAt at query start)
  const pairShort = await service.createPairingCode(
    'session-exp-desk',
    { purpose: CameraGrantPurpose.SCAN },
    deskUser,
  );
  const sessionExpGate = store.holdNextFindMany();
  const shortRedeemPromise = service.redeemPairingCode(
    {
      stationId: 'session-exp-desk',
      pairingCode: pairShort.pairingCode,
      deviceId: 'short-phone-dev',
    },
    shortPhoneUser,
  );
  await sessionExpGate.entered.promise;

  // Advance clock past shortLivedPhoneSid's 10s expiry (but still within 60s pairing TTL!)
  now += 15_000;
  sessionExpGate.release.resolve();
  await assert.rejects(shortRedeemPromise, (err) => {
    assertStationError(
      err,
      401,
      CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
    );
    return true;
  });
  assert.equal(service.getDiagnosticsSnapshot().activeGrantCount, 0);

  // 2. Pairing TTL expires while redeemPairingCode is awaiting findMany
  const pairExp = await service.createPairingCode(
    'pairing-exp-desk',
    { purpose: CameraGrantPurpose.SCAN },
    deskUser,
  );
  const pairingExpGate = store.holdNextFindMany();
  const expRedeemPromise = service.redeemPairingCode(
    {
      stationId: 'pairing-exp-desk',
      pairingCode: pairExp.pairingCode,
      deviceId: 'phone-exp-dev',
    },
    phoneUser,
  );
  await pairingExpGate.entered.promise;

  now += CAMERA_STATION_V2_RULES.pairingCodeTtlMs + 1;
  pairingExpGate.release.resolve();
  await assert.rejects(expRedeemPromise, (err) => {
    assertStationError(
      err,
      401,
      CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
    );
    return true;
  });
  assert.equal(service.getDiagnosticsSnapshot().activeGrantCount, 0);
  assert.equal(service.getInFlightRedeemCount(), 0);

  // 3. Grant TTL expires while issueChallenge is paused in verifyPhoneGrant's findMany
  const pairGrantExp = await service.createPairingCode(
    'grant-exp-desk',
    { purpose: CameraGrantPurpose.SCAN },
    deskUser,
  );
  const liveGrant = await service.redeemPairingCode(
    {
      stationId: 'grant-exp-desk',
      pairingCode: pairGrantExp.pairingCode,
      deviceId: 'phone-grant-exp',
    },
    phoneUser,
  );

  const grantExpGate = store.holdNextFindMany();
  const expChallengePromise = service.issueChallenge(
    {
      stationId: 'grant-exp-desk',
      deviceId: 'phone-grant-exp',
      purpose: CameraGrantPurpose.SCAN,
    },
    liveGrant.grantToken,
    phoneUser,
  );
  await grantExpGate.entered.promise;

  now += CAMERA_STATION_V2_RULES.grantTtlMs + 1;
  grantExpGate.release.resolve();
  await assert.rejects(expChallengePromise, (err) => {
    assertStationError(err, 401, CameraStationErrorCode.CAMERA_GRANT_EXPIRED);
    return true;
  });
  assert.equal(service.getDiagnosticsSnapshot().challengeCount, 0);
  assert.equal(service.getDiagnosticsSnapshot().activeGrantCount, 0);
});

test('P2-R1 Unit: R2 revoke/replacement during phone verification, cached replay, duplicate in-flight completion, superseded cleanup, and stale reconciliation', async (t) => {
  let now = 1_700_300_000_000;
  const store = createControllableSessionDb();

  const staffId = randomUUID();
  const deskSid = randomUUID();
  const phoneSid1 = randomUUID();
  const phoneSid2 = randomUUID();

  store.addUser(staffId, [UserRole.STAFF], true);
  store.addSession(deskSid, staffId, now + 86_400_000);
  store.addSession(phoneSid1, staffId, now + 86_400_000);
  store.addSession(phoneSid2, staffId, now + 86_400_000);

  const deskUser = { id: staffId, roles: [UserRole.STAFF], sessionId: deskSid };
  const phone1 = { id: staffId, roles: [UserRole.STAFF], sessionId: phoneSid1 };
  const phone2 = { id: staffId, roles: [UserRole.STAFF], sessionId: phoneSid2 };

  const service = new CameraStationSecurityService(store.db, {
    now: () => now,
  });
  t.after(() => service.onModuleDestroy());

  // 1. Challenge, heartbeat, and disconnect paused in verifyPhoneGrant while desk revokes or replaces
  const p1 = await service.createPairingCode(
    'front-desk',
    { purpose: CameraGrantPurpose.SCAN },
    deskUser,
  );
  const g1 = await service.redeemPairingCode(
    {
      stationId: 'front-desk',
      pairingCode: p1.pairingCode,
      deviceId: 'phone-1',
    },
    phone1,
  );

  const chVerifyGate = store.holdNextFindMany();
  const pendingChallenge = service.issueChallenge(
    {
      stationId: 'front-desk',
      deviceId: 'phone-1',
      purpose: CameraGrantPurpose.SCAN,
    },
    g1.grantToken,
    phone1,
  );
  await chVerifyGate.entered.promise;

  const revokeConfirm = await service.revokeStationByDesk(
    'front-desk',
    {},
    deskUser,
  );
  assert.equal(revokeConfirm.revoked, true);

  chVerifyGate.release.resolve();
  await assert.rejects(pendingChallenge, (err) => {
    assertStationError(err, 401, CameraStationErrorCode.CAMERA_GRANT_REVOKED);
    return true;
  });
  assert.equal(service.getDiagnosticsSnapshot().challengeCount, 0);

  // Old phoneDisconnect paused in verifyPhoneGrant MUST NOT revoke a newer replacement grant!
  const p2 = await service.createPairingCode(
    'front-desk',
    { purpose: CameraGrantPurpose.SCAN },
    deskUser,
  );
  const g2 = await service.redeemPairingCode(
    {
      stationId: 'front-desk',
      pairingCode: p2.pairingCode,
      deviceId: 'phone-1',
    },
    phone1,
  );

  const disconnectGate = store.holdNextFindMany();
  const staleDisconnectPromise = service.phoneDisconnect(
    { stationId: 'front-desk', deviceId: 'phone-1' },
    g2.grantToken,
    phone1,
  );
  await disconnectGate.entered.promise;

  // Replace g2 with g3 on phone2 while g2's phoneDisconnect is awaiting findMany
  const p3 = await service.createPairingCode(
    'front-desk',
    { purpose: CameraGrantPurpose.SCAN, replaceExisting: true },
    deskUser,
  );
  const g3 = await service.redeemPairingCode(
    {
      stationId: 'front-desk',
      pairingCode: p3.pairingCode,
      deviceId: 'phone-2',
    },
    phone2,
  );

  disconnectGate.release.resolve();
  await assert.rejects(staleDisconnectPromise, (err) => {
    assertStationError(err, 401, CameraStationErrorCode.CAMERA_GRANT_REVOKED);
    return true;
  });
  // Verify newer g3 is STILL active!
  const hbG3 = await service.phoneHeartbeat(
    { stationId: 'front-desk', deviceId: 'phone-2' },
    g3.grantToken,
    phone2,
  );
  assert.equal(hbG3.online, true);
  assert.equal(hbG3.grant.grantId, g3.grant.grantId);

  // 2. Revoke during cached COMPLETED replay lookup rejects and never returns cached result
  const chCache = await service.issueChallenge(
    {
      stationId: 'front-desk',
      deviceId: 'phone-2',
      purpose: CameraGrantPurpose.SCAN,
    },
    g3.grantToken,
    phone2,
  );
  const frameBuf = Buffer.from('FFD8FFE0-cache-race-frame', 'utf8');
  let cacheCallbackCount = 0;

  const firstExec = await service.executeProtectedOperation(
    {
      user: phone2,
      rawGrantToken: g3.grantToken,
      stationId: 'front-desk',
      deviceId: 'phone-2',
      purpose: CameraGrantPurpose.SCAN,
      requestId: 'req-cache-hit-race',
      challengeToken: chCache.challengeToken,
      payload: {
        purpose: CameraGrantPurpose.SCAN,
        stationId: 'front-desk',
        frames: [frameBuf],
      },
    },
    async (ctx) => {
      cacheCallbackCount += 1;
      return {
        requestId: 'req-cache-hit-race',
        stationId: ctx.stationId,
        grantRevision: ctx.grantRevision,
        outcome: FaceRecognitionOutcomeCode.NO_FACE,
        checkin: null,
        reasonCode: FaceRecognitionOutcomeCode.NO_FACE,
        message: 'Initial cached scan.',
        evaluatedAt: new Date(now).toISOString(),
      };
    },
  );
  assert.equal(cacheCallbackCount, 1);
  assert.equal(firstExec.outcome, FaceRecognitionOutcomeCode.NO_FACE);

  const cacheVerifyGate = store.holdNextFindMany();
  const cachedRetryPromise = service.executeProtectedOperation(
    {
      user: phone2,
      rawGrantToken: g3.grantToken,
      stationId: 'front-desk',
      deviceId: 'phone-2',
      purpose: CameraGrantPurpose.SCAN,
      requestId: 'req-cache-hit-race',
      challengeToken: chCache.challengeToken,
      payload: {
        purpose: CameraGrantPurpose.SCAN,
        stationId: 'front-desk',
        frames: [frameBuf],
      },
    },
    async () => {
      cacheCallbackCount += 1;
      throw new Error('Must not run callback on replay');
    },
  );
  await cacheVerifyGate.entered.promise;

  // Revoke while cached replay verification is paused in findMany
  const cacheRevoke = await service.revokeStationByDesk(
    'front-desk',
    {},
    deskUser,
  );
  assert.equal(cacheRevoke.revoked, true);

  cacheVerifyGate.release.resolve();
  await assert.rejects(cachedRetryPromise, (err) => {
    assertStationError(err, 401, CameraStationErrorCode.CAMERA_GRANT_REVOKED);
    return true;
  });
  assert.equal(cacheCallbackCount, 1);

  // 3. Duplicate IN_FLIGHT completion race: primary completes, then grant is revoked while
  //    duplicate joiner is paused in assertGrantStillCurrentAfterAsync's findMany
  const p4 = await service.createPairingCode(
    'front-desk',
    { purpose: CameraGrantPurpose.SCAN },
    deskUser,
  );
  const g4 = await service.redeemPairingCode(
    {
      stationId: 'front-desk',
      pairingCode: p4.pairingCode,
      deviceId: 'phone-2',
    },
    phone2,
  );
  const chDup = await service.issueChallenge(
    {
      stationId: 'front-desk',
      deviceId: 'phone-2',
      purpose: CameraGrantPurpose.SCAN,
    },
    g4.grantToken,
    phone2,
  );

  const cbEntered = createDeferred();
  const cbRelease = createDeferred();
  let dupCallbackRuns = 0;

  const runDupOp = () =>
    service.executeProtectedOperation(
      {
        user: phone2,
        rawGrantToken: g4.grantToken,
        stationId: 'front-desk',
        deviceId: 'phone-2',
        purpose: CameraGrantPurpose.SCAN,
        requestId: 'req-dup-inflight-race',
        challengeToken: chDup.challengeToken,
        payload: {
          purpose: CameraGrantPurpose.SCAN,
          stationId: 'front-desk',
          frames: [frameBuf],
        },
      },
      async (ctx) => {
        dupCallbackRuns += 1;
        cbEntered.resolve();
        await cbRelease.promise;
        return {
          requestId: 'req-dup-inflight-race',
          stationId: ctx.stationId,
          grantRevision: ctx.grantRevision,
          outcome: FaceRecognitionOutcomeCode.NO_FACE,
          checkin: null,
          reasonCode: FaceRecognitionOutcomeCode.NO_FACE,
          message: 'Primary completed before revoke.',
          evaluatedAt: new Date(now).toISOString(),
        };
      },
    );

  const primaryDupPromise = runDupOp();
  await cbEntered.promise;
  const joinerDupPromise = runDupOp();
  // Let joiner pass verifyPhoneGrant and await existingReplay.promise
  await new Promise((r) => setImmediate(r));

  // Primary's post-callback assertGrantStillCurrentAfterAsync runs findMany #1 (allowed through),
  // then Joiner's assertGrantStillCurrentAfterAsync runs findMany #2 (held!)
  let postCbFindManyCount = 0;
  const joinerPostAsyncGate = store.holdNextFindMany(() => {
    postCbFindManyCount += 1;
    return postCbFindManyCount === 2;
  });

  cbRelease.resolve();
  const primaryDupResult = await primaryDupPromise;
  assert.equal(primaryDupResult.outcome, FaceRecognitionOutcomeCode.NO_FACE);
  await joinerPostAsyncGate.entered.promise;

  // Revoke station AFTER primary succeeded, WHILE duplicate joiner is paused at findMany!
  const dupRevoked = await service.revokeStationByDesk(
    'front-desk',
    {},
    deskUser,
  );
  assert.equal(dupRevoked.revoked, true);

  joinerPostAsyncGate.release.resolve();
  await assert.rejects(joinerDupPromise, (err) => {
    assertStationError(err, 401, CameraStationErrorCode.CAMERA_GRANT_REVOKED);
    return true;
  });
  assert.equal(dupCallbackRuns, 1);

  // 4. Superseded in-flight operation cleanup MUST NOT delete a newer grant's replay entry
  //    sharing the same requestId
  const p5 = await service.createPairingCode(
    'front-desk',
    { purpose: CameraGrantPurpose.SCAN },
    deskUser,
  );
  const g5 = await service.redeemPairingCode(
    {
      stationId: 'front-desk',
      pairingCode: p5.pairingCode,
      deviceId: 'phone-1',
    },
    phone1,
  );
  const ch5 = await service.issueChallenge(
    {
      stationId: 'front-desk',
      deviceId: 'phone-1',
      purpose: CameraGrantPurpose.SCAN,
    },
    g5.grantToken,
    phone1,
  );

  const oldOpEntered = createDeferred();
  const oldOpRelease = createDeferred();
  const oldSupersededPromise = service.executeProtectedOperation(
    {
      user: phone1,
      rawGrantToken: g5.grantToken,
      stationId: 'front-desk',
      deviceId: 'phone-1',
      purpose: CameraGrantPurpose.SCAN,
      requestId: 'req-collision-001',
      challengeToken: ch5.challengeToken,
      payload: {
        purpose: CameraGrantPurpose.SCAN,
        stationId: 'front-desk',
        frames: [frameBuf],
      },
    },
    async (ctx) => {
      oldOpEntered.resolve();
      await oldOpRelease.promise;
      return {
        requestId: 'req-collision-001',
        stationId: ctx.stationId,
        grantRevision: ctx.grantRevision,
        outcome: FaceRecognitionOutcomeCode.UNKNOWN_PERSON,
        checkin: null,
        reasonCode: FaceRecognitionOutcomeCode.UNKNOWN_PERSON,
        message: 'Old superseded result',
        evaluatedAt: new Date(now).toISOString(),
      };
    },
    { onCommitPublishScanResult: (r) => r },
  );
  await oldOpEntered.promise;

  // Replace g5 with g6 and complete a valid operation on g6 with the SAME requestId
  const p6 = await service.createPairingCode(
    'front-desk',
    { purpose: CameraGrantPurpose.SCAN, replaceExisting: true },
    deskUser,
  );
  const g6 = await service.redeemPairingCode(
    {
      stationId: 'front-desk',
      pairingCode: p6.pairingCode,
      deviceId: 'phone-2',
    },
    phone2,
  );
  const ch6 = await service.issueChallenge(
    {
      stationId: 'front-desk',
      deviceId: 'phone-2',
      purpose: CameraGrantPurpose.SCAN,
    },
    g6.grantToken,
    phone2,
  );

  let g6CallbackRuns = 0;
  const runG6Op = () =>
    service.executeProtectedOperation(
      {
        user: phone2,
        rawGrantToken: g6.grantToken,
        stationId: 'front-desk',
        deviceId: 'phone-2',
        purpose: CameraGrantPurpose.SCAN,
        requestId: 'req-collision-001',
        challengeToken: ch6.challengeToken,
        payload: {
          purpose: CameraGrantPurpose.SCAN,
          stationId: 'front-desk',
          frames: [frameBuf],
        },
      },
      async (ctx) => {
        g6CallbackRuns += 1;
        return {
          requestId: 'req-collision-001',
          stationId: ctx.stationId,
          grantRevision: ctx.grantRevision,
          outcome: FaceRecognitionOutcomeCode.NO_FACE,
          checkin: null,
          reasonCode: FaceRecognitionOutcomeCode.NO_FACE,
          message: 'New healthy grant result',
          evaluatedAt: new Date(now).toISOString(),
        };
      },
      { onCommitPublishScanResult: (r) => r },
    );

  const g6First = await runG6Op();
  assert.equal(g6CallbackRuns, 1);

  // Release old superseded callback -> must reject AND preserve g6's cached replay + desk outcome!
  oldOpRelease.resolve();
  await assert.rejects(oldSupersededPromise, (err) => {
    assertStationError(err, 401, CameraStationErrorCode.CAMERA_GRANT_REVOKED);
    return true;
  });

  const g6CachedRetry = await runG6Op();
  assert.equal(
    g6CallbackRuns,
    1,
    'Old superseded catch block must not delete newer grant replay cache',
  );
  assert.deepEqual(g6CachedRetry, g6First);
  const deskAfterSuperseded = await service.readDeskStationState(
    'front-desk',
    deskUser,
  );
  assert.equal(
    deskAfterSuperseded.latestOutcome.result.message,
    'New healthy grant result',
  );

  // Advance past 60s pairing rate-limit window (still well within 8h grant TTL) before next pairing
  now += CAMERA_STATION_V2_RULES.pairingRateWindowMs + 1_000;

  // 5. Stale reconciliation for a dead-session grant CANNOT revoke a newer healthy grant!
  // Log out phone2 (g6's bound phone session), then start readDeskStationState which enters
  // reconcileStationGrantSessions(g6) and pauses at findMany (having already seen phoneSid2 missing!)
  store.deleteSession(phoneSid2);
  const staleReconcileGate = store.holdNextFindMany();
  const deskReadDuringTransition = service.readDeskStationState(
    'front-desk',
    deskUser,
  );
  await staleReconcileGate.entered.promise;

  // Before g6's stale reconciliation finishes, Desk replaces g6 with healthy g7 on phone1 (whose session IS active!)
  const p7 = await service.createPairingCode(
    'front-desk',
    { purpose: CameraGrantPurpose.ENROLL_CAPTURE, replaceExisting: true },
    deskUser,
  );
  // Note: createPairingCode calls reconcileStationGrantSessions on g6 (which also sees phoneSid2 missing and revokes g6 cleanly),
  // then mints p7; phone1 redeems p7 into healthy g7!
  const g7 = await service.redeemPairingCode(
    {
      stationId: 'front-desk',
      pairingCode: p7.pairingCode,
      deviceId: 'phone-1-healthy',
    },
    phone1,
  );

  // Now release the earlier paused reconciliation from g6!
  staleReconcileGate.release.resolve();
  const reconciledState = await deskReadDuringTransition;
  assert.equal(reconciledState.paired, true);
  assert.equal(reconciledState.activeGrant.grantId, g7.grant.grantId);

  // Healthy g7 MUST still pass phoneHeartbeat and issueChallenge!
  const g7Hb = await service.phoneHeartbeat(
    { stationId: 'front-desk', deviceId: 'phone-1-healthy' },
    g7.grantToken,
    phone1,
  );
  assert.equal(g7Hb.online, true);
  assert.equal(g7Hb.grant.grantId, g7.grant.grantId);
});
