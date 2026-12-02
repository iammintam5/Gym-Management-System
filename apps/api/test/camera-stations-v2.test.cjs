require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { NestFactory } = require('@nestjs/core');
const { JwtService } = require('@nestjs/jwt');
const { ConfigService } = require('@nestjs/config');
const {
  CAMERA_GRANT_HEADER,
  CameraGrantPurpose,
  CameraStationErrorCode,
  EnrollmentCaptureTargetType,
} = require('@gym/contracts');
const { AppModule } = require('../dist/app.module');
const { setupApp } = require('../dist/config/setup-app');
const { DatabaseService } = require('../dist/modules/database/database.module');
const { JWT_ISSUER, JWT_AUDIENCE } = require('../dist/common/constants/auth');

test('P2 HTTP Integration: station pairing, grants, RBAC, session/actor isolation, replacement, logout, and disabled-user invalidation', async (t) => {
  const app = await NestFactory.create(AppModule, {
    logger: false,
    abortOnError: false,
  });
  setupApp(app);
  await app.listen(0, '127.0.0.1');
  t.after(() => app.close());

  const base = await app.getUrl();
  const db = app.get(DatabaseService);
  const config = app.get(ConfigService);
  const jwt = app.get(JwtService);
  const accessSecret = config.getOrThrow('JWT_ACCESS_SECRET');

  // Confirm isolated localhost database (never shared Supabase)
  const dbUrl = new URL(config.getOrThrow('DATABASE_URL'));
  assert.equal(dbUrl.hostname, '127.0.0.1');

  const api = (
    path,
    { method = 'GET', token, cameraGrant, body, headers } = {},
  ) =>
    fetch(`${base}/api/${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(cameraGrant ? { [CAMERA_GRANT_HEADER]: cameraGrant } : {}),
        ...(headers ?? {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const login = async (email, password) => {
    const res = await api('auth/login', {
      method: 'POST',
      body: { email, password },
    });
    assert.equal(res.status, 200, `Login failed for ${email}`);
    return res.json();
  };

  const adminDeskLogin = await login('admin@gym.com', 'Admin@123456');
  const adminPhoneLogin = await login('admin@gym.com', 'Admin@123456');
  const staffDeskLogin = await login('staff@gym.com', 'Staff@123456');
  const staffDesk2Login = await login('staff@gym.com', 'Staff@123456');
  const staffPhone1Login = await login('staff@gym.com', 'Staff@123456');
  const staffPhone2Login = await login('staff@gym.com', 'Staff@123456');
  const memberLogin = await login('member@gym.com', 'Member@123456');
  const trainerLogin = await login('pt@gym.com', 'Pt@123456');

  await t.test(
    '1. Unauthenticated, MEMBER, TRAINER, legacy PT, and sid-less JWT rejection',
    async () => {
      // Unauthenticated -> 401
      assert.equal(
        (await api('checkins/camera/v2/stations/front-desk')).status,
        401,
      );
      assert.equal(
        (
          await api('checkins/camera/v2/stations/front-desk/pairings', {
            method: 'POST',
            body: { purpose: CameraGrantPurpose.SCAN },
          })
        ).status,
        401,
      );

      // Real RBAC guard check (MEMBER, TRAINER, and legacy PT JWT role -> 403)
      const legacyPtToken = jwt.sign(
        {
          sub: trainerLogin.user.id,
          roles: ['PT'],
          type: 'access',
          sid: randomUUID(),
        },
        {
          secret: accessSecret,
          algorithm: 'HS256',
          expiresIn: '5m',
          issuer: JWT_ISSUER,
          audience: JWT_AUDIENCE,
        },
      );

      for (const forbiddenToken of [
        memberLogin.tokens.accessToken,
        trainerLogin.tokens.accessToken,
        legacyPtToken,
      ]) {
        assert.equal(
          (
            await api('checkins/camera/v2/stations/front-desk', {
              token: forbiddenToken,
            })
          ).status,
          403,
        );
        assert.equal(
          (
            await api('checkins/camera/v2/stations/front-desk/pairings', {
              method: 'POST',
              token: forbiddenToken,
              body: { purpose: CameraGrantPurpose.SCAN },
            })
          ).status,
          403,
        );
        assert.equal(
          (
            await api('checkins/camera/v2/pairings/redeem', {
              method: 'POST',
              token: forbiddenToken,
              body: {
                stationId: 'front-desk',
                pairingCode: 'ABCD-EFGH-JKLM-NPQR',
                deviceId: 'device-test-001',
              },
            })
          ).status,
          403,
        );
      }

      // Signed STAFF JWT missing sid -> rejected (401 AUTH_SESSION_REQUIRED), never invented
      const missingSidToken = jwt.sign(
        {
          sub: staffDeskLogin.user.id,
          roles: ['STAFF'],
          type: 'access',
        },
        {
          secret: accessSecret,
          algorithm: 'HS256',
          expiresIn: '5m',
          issuer: JWT_ISSUER,
          audience: JWT_AUDIENCE,
        },
      );
      const missingSidRes = await api(
        'checkins/camera/v2/stations/front-desk/pairings',
        {
          method: 'POST',
          token: missingSidToken,
          body: { purpose: CameraGrantPurpose.SCAN },
        },
      );
      assert.equal(missingSidRes.status, 401);
      assert.equal(
        (await missingSidRes.json()).code,
        CameraStationErrorCode.AUTH_SESSION_REQUIRED,
      );

      // Signed STAFF JWT with non-existent sid in auth_sessions -> rejected (401 AUTH_SESSION_INVALID)
      const phantomSidToken = jwt.sign(
        {
          sub: staffDeskLogin.user.id,
          roles: ['STAFF'],
          type: 'access',
          sid: randomUUID(),
        },
        {
          secret: accessSecret,
          algorithm: 'HS256',
          expiresIn: '5m',
          issuer: JWT_ISSUER,
          audience: JWT_AUDIENCE,
        },
      );
      const phantomRes = await api(
        'checkins/camera/v2/stations/front-desk/pairings',
        {
          method: 'POST',
          token: phantomSidToken,
          body: { purpose: CameraGrantPurpose.SCAN },
        },
      );
      assert.equal(phantomRes.status, 401);
      assert.equal(
        (await phantomRes.json()).code,
        CameraStationErrorCode.AUTH_SESSION_INVALID,
      );
    },
  );

  await t.test(
    '2. Query-string secret ban and early DTO input validation',
    async () => {
      for (const badQuery of [
        'token=abc',
        'cameraGrant=cg_123',
        'pairingCode=ABCD',
        'challenge=cc_123',
      ]) {
        const getRes = await api(
          `checkins/camera/v2/stations/front-desk?${badQuery}`,
          { token: staffDeskLogin.tokens.accessToken },
        );
        assert.equal(getRes.status, 400);
        assert.equal(
          (await getRes.json()).code,
          CameraStationErrorCode.QUERY_TOKEN_FORBIDDEN,
        );

        const postRes = await api(
          `checkins/camera/v2/phone/heartbeat?${badQuery}`,
          {
            method: 'POST',
            token: staffPhone1Login.tokens.accessToken,
            body: { stationId: 'front-desk', deviceId: 'device-0001' },
          },
        );
        assert.equal(postRes.status, 400);
        assert.equal(
          (await postRes.json()).code,
          CameraStationErrorCode.QUERY_TOKEN_FORBIDDEN,
        );
      }

      // Reject client-supplied actor/session/memberId fields and oversized inputs
      for (const badRedeemBody of [
        {
          stationId: 'front-desk',
          pairingCode: 'ABCD-EFGH-JKLM-NPQR',
          deviceId: 'device-0001',
          actorId: staffDeskLogin.user.id,
        },
        {
          stationId: 'front-desk',
          pairingCode: 'ABCD-EFGH-JKLM-NPQR',
          deviceId: 'device-0001',
          sessionId: randomUUID(),
        },
        {
          stationId: 'front-desk',
          pairingCode: 'A'.repeat(65),
          deviceId: 'device-0001',
        },
        {
          stationId: 'front-desk',
          pairingCode: 'AB',
          deviceId: 'device-0001',
        },
        {
          stationId: '../traversal',
          pairingCode: 'ABCD-EFGH-JKLM-NPQR',
          deviceId: 'device-0001',
        },
        {
          stationId: 'front-desk',
          pairingCode: 'ABCD-EFGH-JKLM-NPQR',
          deviceId: 'short',
        },
      ]) {
        const res = await api('checkins/camera/v2/pairings/redeem', {
          method: 'POST',
          token: staffPhone1Login.tokens.accessToken,
          body: badRedeemBody,
        });
        assert.equal(res.status, 400);
      }
    },
  );

  await t.test(
    '3. Actor/session isolation, zero actor oracle, simultaneous redeem, replacement, refresh preservation, and scan 503 fail-closed',
    async () => {
      // Cross-actor attempt: Staff Desk issues code; Admin Phone tries wrong code AND exact Staff code
      const staffPairingRes = await api(
        'checkins/camera/v2/stations/iso-desk/pairings',
        {
          method: 'POST',
          token: staffDeskLogin.tokens.accessToken,
          body: { purpose: CameraGrantPurpose.SCAN },
        },
      );
      assert.equal(staffPairingRes.status, 201);
      const staffPairing = await staffPairingRes.json();

      const wrongCodeRes = await api('checkins/camera/v2/pairings/redeem', {
        method: 'POST',
        token: adminPhoneLogin.tokens.accessToken,
        body: {
          stationId: 'iso-desk',
          pairingCode: 'WRNG-WRNG-WRNG-WRNG',
          deviceId: 'admin-phone-01',
        },
      });
      const crossActorExactRes = await api(
        'checkins/camera/v2/pairings/redeem',
        {
          method: 'POST',
          token: adminPhoneLogin.tokens.accessToken,
          body: {
            stationId: 'iso-desk',
            pairingCode: staffPairing.pairingCode,
            deviceId: 'admin-phone-01',
          },
        },
      );
      assert.equal(wrongCodeRes.status, 401);
      assert.equal(crossActorExactRes.status, 401);
      const wrongBody = await wrongCodeRes.json();
      const crossBody = await crossActorExactRes.json();
      // Uniform error code and message: never reveals which actor owned the code
      assert.deepEqual(crossBody, wrongBody);
      assert.equal(
        crossBody.code,
        CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
      );

      // Same-session self-redeem rejected (desk session trying to redeem its own pairing code)
      const selfPairRes = await api(
        'checkins/camera/v2/stations/iso-desk/pairings',
        {
          method: 'POST',
          token: staffDeskLogin.tokens.accessToken,
          body: { purpose: CameraGrantPurpose.SCAN },
        },
      );
      const selfPair = await selfPairRes.json();
      const sameSidRedeem = await api('checkins/camera/v2/pairings/redeem', {
        method: 'POST',
        token: staffDeskLogin.tokens.accessToken,
        body: {
          stationId: 'iso-desk',
          pairingCode: selfPair.pairingCode,
          deviceId: 'same-browser-tab',
        },
      });
      assert.equal(sameSidRedeem.status, 409);
      assert.equal(
        (await sameSidRedeem.json()).code,
        CameraStationErrorCode.CAMERA_GRANT_SESSION_MISMATCH,
      );

      // Simultaneous redemption by two phone sessions of the same Staff actor -> exactly ONE wins
      const racePairRes = await api(
        'checkins/camera/v2/stations/race-desk/pairings',
        {
          method: 'POST',
          token: staffDeskLogin.tokens.accessToken,
          body: { purpose: CameraGrantPurpose.SCAN },
        },
      );
      const racePair = await racePairRes.json();

      const [redeemA, redeemB] = await Promise.all([
        api('checkins/camera/v2/pairings/redeem', {
          method: 'POST',
          token: staffPhone1Login.tokens.accessToken,
          body: {
            stationId: 'race-desk',
            pairingCode: racePair.pairingCode,
            deviceId: 'staff-phone-01',
          },
        }),
        api('checkins/camera/v2/pairings/redeem', {
          method: 'POST',
          token: staffPhone2Login.tokens.accessToken,
          body: {
            stationId: 'race-desk',
            pairingCode: racePair.pairingCode,
            deviceId: 'staff-phone-02',
          },
        }),
      ]);

      const statuses = [redeemA.status, redeemB.status].sort();
      assert.equal(
        statuses[0],
        200,
        `Expected one 200 winner, got ${statuses}`,
      );
      assert.ok(
        [401, 409].includes(statuses[1]),
        `Expected loser 401/409, got ${statuses}`,
      );

      const winnerIsPhone1 = redeemA.status === 200;
      let winningPhoneTokens = winnerIsPhone1
        ? staffPhone1Login.tokens
        : staffPhone2Login.tokens;
      const losingPhoneTokens = winnerIsPhone1
        ? staffPhone2Login.tokens
        : staffPhone1Login.tokens;
      const winningDeviceId = winnerIsPhone1
        ? 'staff-phone-01'
        : 'staff-phone-02';
      const winnerBody = await (winnerIsPhone1 ? redeemA : redeemB).json();
      const firstGrantToken = winnerBody.grantToken;

      // Second phone cannot take over via ordinary redeem
      const takeoverAttempt = await api('checkins/camera/v2/pairings/redeem', {
        method: 'POST',
        token: losingPhoneTokens.accessToken,
        body: {
          stationId: 'race-desk',
          pairingCode: 'ABCD-EFGH-JKLM-NPQR',
          deviceId: 'staff-phone-takeover',
        },
      });
      assert.equal(takeoverAttempt.status, 409);
      assert.equal(
        (await takeoverAttempt.json()).code,
        CameraStationErrorCode.STATION_ALREADY_PAIRED,
      );

      // Refresh BOTH Desk and Winning Phone JWTs -> session IDs preserved, grant remains valid
      const refreshedDeskRes = await api('auth/refresh', {
        method: 'POST',
        body: { refreshToken: staffDeskLogin.tokens.refreshToken },
      });
      assert.equal(refreshedDeskRes.status, 200);
      const refreshedDeskTokens = await refreshedDeskRes.json();

      const refreshedPhoneRes = await api('auth/refresh', {
        method: 'POST',
        body: { refreshToken: winningPhoneTokens.refreshToken },
      });
      assert.equal(refreshedPhoneRes.status, 200);
      winningPhoneTokens = await refreshedPhoneRes.json();

      const hbAfterRefresh = await api('checkins/camera/v2/phone/heartbeat', {
        method: 'POST',
        token: winningPhoneTokens.accessToken,
        cameraGrant: firstGrantToken,
        body: { stationId: 'race-desk', deviceId: winningDeviceId },
      });
      assert.equal(hbAfterRefresh.status, 200);

      // Desk read isolation:
      // -Owning desk session (refreshed) succeeds
      const ownerRead = await api('checkins/camera/v2/stations/race-desk', {
        token: refreshedDeskTokens.accessToken,
      });
      assert.equal(ownerRead.status, 200);
      assert.equal((await ownerRead.json()).paired, true);

      // -Phone session (grant holder) CANNOT read desk results -> 403
      const phoneReadDesk = await api('checkins/camera/v2/stations/race-desk', {
        token: winningPhoneTokens.accessToken,
      });
      assert.equal(phoneReadDesk.status, 403);
      assert.equal(
        (await phoneReadDesk.json()).code,
        CameraStationErrorCode.STATION_NOT_OWNED_BY_SESSION,
      );

      // -Second desk session of same Staff user CANNOT read or revoke -> 403
      assert.equal(
        (
          await api('checkins/camera/v2/stations/race-desk', {
            token: staffDesk2Login.tokens.accessToken,
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await api('checkins/camera/v2/stations/race-desk/revoke', {
            method: 'POST',
            token: staffDesk2Login.tokens.accessToken,
            body: {},
          })
        ).status,
        403,
      );

      // -ADMIN WITHOUT explicit adminOverride CANNOT read or revoke -> 403 (no implicit role-only access!)
      const adminImplicitRead = await api(
        'checkins/camera/v2/stations/race-desk',
        { token: adminDeskLogin.tokens.accessToken },
      );
      assert.equal(adminImplicitRead.status, 403);
      assert.equal(
        (await adminImplicitRead.json()).code,
        CameraStationErrorCode.STATION_NOT_OWNED_BY_SESSION,
      );

      // -STAFF passing adminOverride=true -> 403 ADMIN_OVERRIDE_FORBIDDEN
      const staffFakeOverride = await api(
        'checkins/camera/v2/stations/race-desk?adminOverride=true',
        { token: staffDesk2Login.tokens.accessToken },
      );
      assert.equal(staffFakeOverride.status, 403);
      assert.equal(
        (await staffFakeOverride.json()).code,
        CameraStationErrorCode.ADMIN_OVERRIDE_FORBIDDEN,
      );

      // -ADMIN WITH explicit adminOverride=true CAN read metadata (still without raw tokens)
      const adminExplicitRead = await api(
        'checkins/camera/v2/stations/race-desk?adminOverride=true',
        { token: adminDeskLogin.tokens.accessToken },
      );
      assert.equal(adminExplicitRead.status, 200);

      // Mismatch checks on phone endpoints (device, station, session, scan fail-closed 503)
      const wrongDeviceRes = await api('checkins/camera/v2/phone/heartbeat', {
        method: 'POST',
        token: winningPhoneTokens.accessToken,
        cameraGrant: firstGrantToken,
        body: { stationId: 'race-desk', deviceId: 'wrong-device-id' },
      });
      assert.equal(wrongDeviceRes.status, 403);
      assert.equal(
        (await wrongDeviceRes.json()).code,
        CameraStationErrorCode.CAMERA_GRANT_DEVICE_MISMATCH,
      );

      const wrongSessionRes = await api('checkins/camera/v2/phone/heartbeat', {
        method: 'POST',
        token: losingPhoneTokens.accessToken,
        cameraGrant: firstGrantToken,
        body: { stationId: 'race-desk', deviceId: winningDeviceId },
      });
      assert.equal(wrongSessionRes.status, 403);
      assert.equal(
        (await wrongSessionRes.json()).code,
        CameraStationErrorCode.CAMERA_GRANT_SESSION_MISMATCH,
      );

      const challengeRes = await api('checkins/camera/v2/phone/challenges', {
        method: 'POST',
        token: winningPhoneTokens.accessToken,
        cameraGrant: firstGrantToken,
        body: {
          stationId: 'race-desk',
          deviceId: winningDeviceId,
          purpose: CameraGrantPurpose.SCAN,
        },
      });
      assert.equal(challengeRes.status, 200);
      const challengeBody = await challengeRes.json();

      // P5 active binary scan route enforces auth & SCAN grant precheck, then rejects JSON/Base64 with 415
      const scanJsonRejectedRes = await api('checkins/camera/v2/scan', {
        method: 'POST',
        token: winningPhoneTokens.accessToken,
        cameraGrant: firstGrantToken,
        body: {
          stationId: 'race-desk',
          deviceId: winningDeviceId,
          requestId: 'req-http-scan-01',
          challengeToken: challengeBody.challengeToken,
        },
      });
      assert.equal(scanJsonRejectedRes.status, 415);
      assert.equal(
        (await scanJsonRejectedRes.json()).code,
        'INVALID_MULTIPART_UPLOAD',
      );

      // Pairing without replaceExisting on active station -> 409
      const accidentalReplace = await api(
        'checkins/camera/v2/stations/race-desk/pairings',
        {
          method: 'POST',
          token: refreshedDeskTokens.accessToken,
          body: { purpose: CameraGrantPurpose.ENROLL_CAPTURE },
        },
      );
      assert.equal(accidentalReplace.status, 409);
      assert.equal(
        (await accidentalReplace.json()).code,
        CameraStationErrorCode.STATION_ALREADY_PAIRED,
      );

      // Explicit replacement by owning desk session -> atomically revokes firstGrantToken!
      const explicitReplaceRes = await api(
        'checkins/camera/v2/stations/race-desk/pairings',
        {
          method: 'POST',
          token: refreshedDeskTokens.accessToken,
          body: {
            purpose: CameraGrantPurpose.ENROLL_CAPTURE,
            replaceExisting: true,
          },
        },
      );
      assert.equal(explicitReplaceRes.status, 201);
      const replacePairing = await explicitReplaceRes.json();

      const staleGrantCheck = await api('checkins/camera/v2/phone/heartbeat', {
        method: 'POST',
        token: winningPhoneTokens.accessToken,
        cameraGrant: firstGrantToken,
        body: { stationId: 'race-desk', deviceId: winningDeviceId },
      });
      assert.equal(staleGrantCheck.status, 401);
      assert.equal(
        (await staleGrantCheck.json()).code,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
      );

      // Redeem ENROLL_CAPTURE grant on losingPhoneTokens, open capture session, check purpose isolation
      const enrollGrantRes = await api('checkins/camera/v2/pairings/redeem', {
        method: 'POST',
        token: losingPhoneTokens.accessToken,
        body: {
          stationId: 'race-desk',
          pairingCode: replacePairing.pairingCode,
          deviceId: 'enroll-phone-01',
        },
      });
      assert.equal(enrollGrantRes.status, 200);
      const enrollGrant = await enrollGrantRes.json();

      // ENROLL_CAPTURE grant cannot access SCAN route -> 403 CAMERA_GRANT_PURPOSE_MISMATCH
      const enrollCallingScan = await api('checkins/camera/v2/scan', {
        method: 'POST',
        token: losingPhoneTokens.accessToken,
        cameraGrant: enrollGrant.grantToken,
        body: {
          stationId: 'race-desk',
          deviceId: 'enroll-phone-01',
          requestId: 'req-wrong-purpose-01',
          challengeToken: challengeBody.challengeToken,
        },
      });
      assert.equal(enrollCallingScan.status, 403);
      assert.equal(
        (await enrollCallingScan.json()).code,
        CameraStationErrorCode.CAMERA_GRANT_PURPOSE_MISMATCH,
      );

      // Desk opens EnrollmentCaptureSession -> phone heartbeat sees assignment WITHOUT memberId
      const targetMemberId = randomUUID();
      const captureRes = await api(
        'checkins/camera/v2/stations/race-desk/capture-sessions',
        {
          method: 'POST',
          token: refreshedDeskTokens.accessToken,
          body: {
            targetType: EnrollmentCaptureTargetType.EXISTING_MEMBER,
            memberId: targetMemberId,
            targetSampleCount: 3,
          },
        },
      );
      assert.equal(captureRes.status, 201);
      const captureMeta = await captureRes.json();
      assert.equal(captureMeta.memberId, targetMemberId);

      const enrollHbRes = await api('checkins/camera/v2/phone/heartbeat', {
        method: 'POST',
        token: losingPhoneTokens.accessToken,
        cameraGrant: enrollGrant.grantToken,
        body: { stationId: 'race-desk', deviceId: 'enroll-phone-01' },
      });
      assert.equal(enrollHbRes.status, 200);
      const enrollHb = await enrollHbRes.json();
      assert.equal(
        enrollHb.activeCaptureAssignment.captureSessionId,
        captureMeta.captureSessionId,
      );
      assert.equal('memberId' in enrollHb.activeCaptureAssignment, false);

      // Phone disconnect revokes grant and open capture session
      const disconnectRes = await api('checkins/camera/v2/phone/disconnect', {
        method: 'POST',
        token: losingPhoneTokens.accessToken,
        cameraGrant: enrollGrant.grantToken,
        body: { stationId: 'race-desk', deviceId: 'enroll-phone-01' },
      });
      assert.equal(disconnectRes.status, 200);
      assert.equal(
        (
          await api('checkins/camera/v2/phone/heartbeat', {
            method: 'POST',
            token: losingPhoneTokens.accessToken,
            cameraGrant: enrollGrant.grantToken,
            body: { stationId: 'race-desk', deviceId: 'enroll-phone-01' },
          })
        ).status,
        401,
      );
    },
  );

  await t.test(
    '4. Logout of EITHER bound session and disabled-user invalidation',
    async () => {
      // Case A: Desk logs out -> Phone grant immediately invalidated even while Phone session & JWT are valid
      const deskSessionA = await login('admin@gym.com', 'Admin@123456');
      const phoneSessionA = await login('admin@gym.com', 'Admin@123456');

      const pairA = await (
        await api('checkins/camera/v2/stations/logout-desk-st/pairings', {
          method: 'POST',
          token: deskSessionA.tokens.accessToken,
          body: { purpose: CameraGrantPurpose.SCAN },
        })
      ).json();
      const grantA = await (
        await api('checkins/camera/v2/pairings/redeem', {
          method: 'POST',
          token: phoneSessionA.tokens.accessToken,
          body: {
            stationId: 'logout-desk-st',
            pairingCode: pairA.pairingCode,
            deviceId: 'logout-phone-a',
          },
        })
      ).json();

      const logoutDeskRes = await api('auth/logout', {
        method: 'POST',
        token: deskSessionA.tokens.accessToken,
      });
      assert.equal(logoutDeskRes.status, 200);

      const phoneAfterDeskLogout = await api(
        'checkins/camera/v2/phone/heartbeat',
        {
          method: 'POST',
          token: phoneSessionA.tokens.accessToken,
          cameraGrant: grantA.grantToken,
          body: { stationId: 'logout-desk-st', deviceId: 'logout-phone-a' },
        },
      );
      assert.equal(phoneAfterDeskLogout.status, 401);
      assert.equal(
        (await phoneAfterDeskLogout.json()).code,
        CameraStationErrorCode.CAMERA_GRANT_REVOKED,
      );

      // Case B: Phone logs out -> still-signed Phone JWT rejected AND Desk sees grant auto-revoked
      const deskSessionB = await login('admin@gym.com', 'Admin@123456');
      const phoneSessionB = await login('admin@gym.com', 'Admin@123456');

      const pairB = await (
        await api('checkins/camera/v2/stations/logout-phone-st/pairings', {
          method: 'POST',
          token: deskSessionB.tokens.accessToken,
          body: { purpose: CameraGrantPurpose.SCAN },
        })
      ).json();
      const grantB = await (
        await api('checkins/camera/v2/pairings/redeem', {
          method: 'POST',
          token: phoneSessionB.tokens.accessToken,
          body: {
            stationId: 'logout-phone-st',
            pairingCode: pairB.pairingCode,
            deviceId: 'logout-phone-b',
          },
        })
      ).json();

      assert.equal(
        (
          await api('auth/logout', {
            method: 'POST',
            token: phoneSessionB.tokens.accessToken,
          })
        ).status,
        200,
      );

      const phoneAfterSelfLogout = await api(
        'checkins/camera/v2/phone/heartbeat',
        {
          method: 'POST',
          token: phoneSessionB.tokens.accessToken,
          cameraGrant: grantB.grantToken,
          body: { stationId: 'logout-phone-st', deviceId: 'logout-phone-b' },
        },
      );
      assert.equal(phoneAfterSelfLogout.status, 401);

      const deskReadAfterPhoneLogout = await (
        await api('checkins/camera/v2/stations/logout-phone-st', {
          token: deskSessionB.tokens.accessToken,
        })
      ).json();
      assert.equal(deskReadAfterPhoneLogout.paired, false);
      assert.equal(deskReadAfterPhoneLogout.activeGrant, null);

      // Case C: Disabled user invalidates BOTH desk and phone despite still-signed 15m JWTs
      const staffDeskDisable = await login('staff@gym.com', 'Staff@123456');
      const staffPhoneDisable = await login('staff@gym.com', 'Staff@123456');

      const pairDisable = await (
        await api('checkins/camera/v2/stations/disable-user-st/pairings', {
          method: 'POST',
          token: staffDeskDisable.tokens.accessToken,
          body: { purpose: CameraGrantPurpose.SCAN },
        })
      ).json();
      const grantDisable = await (
        await api('checkins/camera/v2/pairings/redeem', {
          method: 'POST',
          token: staffPhoneDisable.tokens.accessToken,
          body: {
            stationId: 'disable-user-st',
            pairingCode: pairDisable.pairingCode,
            deviceId: 'disable-phone-01',
          },
        })
      ).json();

      const staffUser = await db.client.user.findUnique({
        where: { email: 'staff@gym.com' },
      });
      try {
        const disableRes = await api(`users/${staffUser.id}/status`, {
          method: 'PATCH',
          token: adminDeskLogin.tokens.accessToken,
          body: { isActive: false },
        });
        assert.equal(disableRes.status, 200);

        const disabledPhoneHb = await api(
          'checkins/camera/v2/phone/heartbeat',
          {
            method: 'POST',
            token: staffPhoneDisable.tokens.accessToken,
            cameraGrant: grantDisable.grantToken,
            body: {
              stationId: 'disable-user-st',
              deviceId: 'disable-phone-01',
            },
          },
        );
        assert.equal(disabledPhoneHb.status, 401);
        assert.equal(
          (await disabledPhoneHb.json()).code,
          CameraStationErrorCode.AUTH_SESSION_INVALID,
        );

        const disabledDeskRead = await api(
          'checkins/camera/v2/stations/disable-user-st',
          { token: staffDeskDisable.tokens.accessToken },
        );
        assert.equal(disabledDeskRead.status, 401);
      } finally {
        // Always restore seed staff user active status for subsequent regression tests
        await api(`users/${staffUser.id}/status`, {
          method: 'PATCH',
          token: adminDeskLogin.tokens.accessToken,
          body: { isActive: true },
        });
      }
    },
  );

  await t.test(
    'P7-R1 session JOIN returns equivalent actor/roles/expiry for real PostgreSQL in one call',
    async () => {
      const {
        readLiveCameraSessions,
      } = require('../dist/modules/auth/live-camera-sessions.query');
      const ids = (
        await db.client.authSession.findMany({
          where: { userId: adminDeskLogin.user.id },
          take: 2,
        })
      ).map((s) => s.id);
      assert.equal(ids.length, 2);
      let calls = 0;
      const client = {
        $queryRaw: async (query) => {
          calls++;
          return db.client.$queryRaw(query);
        },
      };
      const rows = await readLiveCameraSessions(client, ids);
      assert.equal(calls, 1);
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.equal(row.userId, adminDeskLogin.user.id);
        assert.equal(row.isActive, true);
        assert.ok(row.expiresAt instanceof Date);
        assert.ok(row.roleCodes.includes('ADMIN'));
        assert.equal('tokenHash' in row, false);
      }
      const absent = await readLiveCameraSessions(client, [randomUUID()]);
      assert.deepEqual(absent, []);
      assert.equal(calls, 2);
    },
  );

  await t.test(
    '5. P2-R1 HTTP boundary deferred-DB races: superseded redeem rejection, mid-redeem ownership isolation, and post-revoke challenge denial',
    async () => {
      const createGate = () => {
        let resolve;
        const promise = new Promise((r) => {
          resolve = r;
        });
        return { promise, resolve };
      };

      const origClient = db.client;
      let activeHold = null;
      db.client = new Proxy(origClient, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (prop !== '$queryRaw')
            return typeof value === 'function' ? value.bind(target) : value;
          return async (...args) => {
            const rows = await value.apply(target, args);
            const query = args[0];
            if (
              activeHold &&
              query?.strings
                ?.join('')
                .includes('camera-live-staff-sessions-v1') &&
              query.values.length === 2
            ) {
              const gate = activeHold;
              activeHold = null;
              gate.entered.resolve();
              await gate.release.promise;
            }
            return rows;
          };
        },
      });

      try {
        // HTTP Race A: Old redeem paused at DB while Desk issues replacement pairing
        const firstRes = await api(
          'checkins/camera/v2/stations/http-race-desk/pairings',
          {
            method: 'POST',
            token: adminDeskLogin.tokens.accessToken,
            body: { purpose: CameraGrantPurpose.SCAN },
          },
        );
        assert.equal(firstRes.status, 201);
        const firstPair = await firstRes.json();

        activeHold = { entered: createGate(), release: createGate() };
        const heldGateA = activeHold;

        const pendingRedeemFetch = api('checkins/camera/v2/pairings/redeem', {
          method: 'POST',
          token: adminPhoneLogin.tokens.accessToken,
          body: {
            stationId: 'http-race-desk',
            pairingCode: firstPair.pairingCode,
            deviceId: 'http-race-phone-1',
          },
        });
        await heldGateA.entered.promise;

        // Non-owning staff desk session still gets 403 while redeem is consumed-but-pending
        const intruderDuringRedeem = await api(
          'checkins/camera/v2/stations/http-race-desk',
          { token: staffDesk2Login.tokens.accessToken },
        );
        assert.equal(intruderDuringRedeem.status, 403);
        assert.equal(
          (await intruderDuringRedeem.json()).code,
          CameraStationErrorCode.STATION_NOT_OWNED_BY_SESSION,
        );

        // Owning desk issues replacement ENROLL_CAPTURE pairing
        const replaceRes = await api(
          'checkins/camera/v2/stations/http-race-desk/pairings',
          {
            method: 'POST',
            token: adminDeskLogin.tokens.accessToken,
            body: {
              purpose: CameraGrantPurpose.ENROLL_CAPTURE,
              replaceExisting: true,
            },
          },
        );
        assert.equal(replaceRes.status, 201);
        const replacePair = await replaceRes.json();

        heldGateA.release.resolve();
        const oldRedeemHttpRes = await pendingRedeemFetch;
        assert.equal(oldRedeemHttpRes.status, 401);
        assert.equal(
          (await oldRedeemHttpRes.json()).code,
          CameraStationErrorCode.PAIRING_CODE_INVALID_OR_EXPIRED,
        );

        // Replacement pairing still redeems cleanly into ENROLL_CAPTURE grant
        const validRedeemRes = await api('checkins/camera/v2/pairings/redeem', {
          method: 'POST',
          token: adminPhoneLogin.tokens.accessToken,
          body: {
            stationId: 'http-race-desk',
            pairingCode: replacePair.pairingCode,
            deviceId: 'http-race-phone-1',
          },
        });
        assert.equal(validRedeemRes.status, 200);
        const validGrant = await validRedeemRes.json();
        assert.equal(
          validGrant.grant.purpose,
          CameraGrantPurpose.ENROLL_CAPTURE,
        );

        const openCapRes = await api(
          'checkins/camera/v2/stations/http-race-desk/capture-sessions',
          {
            method: 'POST',
            token: adminDeskLogin.tokens.accessToken,
            body: {
              targetType: EnrollmentCaptureTargetType.ONBOARDING_DRAFT,
              draftReference: 'draft-http-race-01',
            },
          },
        );
        assert.equal(openCapRes.status, 201);
        const openCap = await openCapRes.json();

        // HTTP Race B: Phone challenge request paused at DB while Desk revokes station
        activeHold = { entered: createGate(), release: createGate() };
        const heldGateB = activeHold;

        const pendingChallengeFetch = api(
          'checkins/camera/v2/phone/challenges',
          {
            method: 'POST',
            token: adminPhoneLogin.tokens.accessToken,
            cameraGrant: validGrant.grantToken,
            body: {
              stationId: 'http-race-desk',
              deviceId: 'http-race-phone-1',
              purpose: CameraGrantPurpose.ENROLL_CAPTURE,
              captureSessionId: openCap.captureSessionId,
            },
          },
        );
        await heldGateB.entered.promise;

        const revokeRes = await api(
          'checkins/camera/v2/stations/http-race-desk/revoke',
          {
            method: 'POST',
            token: adminDeskLogin.tokens.accessToken,
            body: {},
          },
        );
        assert.equal(revokeRes.status, 200);
        assert.equal((await revokeRes.json()).revoked, true);

        heldGateB.release.resolve();
        const postRevokeChallengeRes = await pendingChallengeFetch;
        assert.equal(postRevokeChallengeRes.status, 401);
        assert.equal(
          (await postRevokeChallengeRes.json()).code,
          CameraStationErrorCode.CAMERA_GRANT_REVOKED,
        );
      } finally {
        activeHold = null;
        db.client = origClient;
      }
    },
  );
});
