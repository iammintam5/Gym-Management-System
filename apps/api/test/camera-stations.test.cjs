require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Module, ValidationPipe } = require('@nestjs/common');
const { NestFactory, APP_GUARD, Reflector } = require('@nestjs/core');
const { JwtService } = require('@nestjs/jwt');
const { ConfigService } = require('@nestjs/config');
const {
  CAMERA_STATION_RULES: rules,
  FaceScanErrorCode,
} = require('@gym/contracts');
const {
  CameraStationsService,
} = require('../dist/modules/checkins/camera-stations.service');
const {
  CameraStationsController,
} = require('../dist/modules/checkins/camera-stations.controller');
const {
  CheckinsService,
} = require('../dist/modules/checkins/checkins.service');
const sharp = require('sharp');
const { JwtAuthGuard } = require('../dist/common/guards/jwt-auth.guard');
const { RolesGuard } = require('../dist/common/guards/roles.guard');
const { JWT_ISSUER, JWT_AUDIENCE } = require('../dist/common/constants/auth');

const memberId = '32f617c9-e116-407d-a0e4-40a907f2cfe8';
const userId = 'cbe98f44-ebcb-4f62-b8d1-ae70f6bc8450';
const photo = 'data:image/jpeg;base64,/9j/2Q==';
const result = {
  id: 'eeb53bbb-f43c-43df-87f8-4cf3281c24c8',
  memberId,
  memberCode: 'HV001',
  memberFullName: 'Camera Test',
  memberIdPhotoUrl: 'https://example.test/original.jpg',
  subscriptionId: null,
  planName: null,
  quotaId: null,
  status: 'REJECTED',
  rejectionReason: 'No active subscription',
  checkedInAt: new Date().toISOString(),
  recordedBy: userId,
  recordedByName: 'Staff',
};

test('station isolation, offline timeout, portrait expiration while heartbeat continues', () => {
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    const service = new CameraStationsService();
    try {
      service.publish('desk-a', result, photo);
      assert.equal(service.read('desk-a').latest.capturedPhoto, photo);
      assert.equal(
        service.read('desk-a').latest.checkin.memberIdPhotoUrl,
        result.memberIdPhotoUrl,
      );
      assert.equal(service.read('desk-b').latest, null);
      now += rules.onlineTimeoutMs + 1;
      assert.equal(service.read('desk-a').online, false);
      service.heartbeat('desk-a');
      assert.equal(service.read('desk-a').online, true);
      now += rules.imageRetentionMs - rules.onlineTimeoutMs;
      service.heartbeat('desk-a');
      assert.equal(service.read('desk-a').latest, null);
      assert.equal(service.read('desk-a').online, true);
    } finally {
      service.onModuleDestroy();
    }
  } finally {
    Date.now = originalNow;
  }
});

test('station storage evicts old stations at the configured bound', () => {
  const service = new CameraStationsService();
  try {
    for (let index = 0; index <= rules.maxStations; index++)
      service.publish(`desk-${index}`, result, photo);
    assert.equal(service.read('desk-0').latest, null);
    assert.equal(
      service.read(`desk-${rules.maxStations}`).latest.capturedPhoto,
      photo,
    );
  } finally {
    service.onModuleDestroy();
  }
});

test('P5 intentional closure: legacy camera endpoints enforce RBAC and fail closed (410) without roster/photo export or CheckinsService writes', async (t) => {
  const validPortrait =
    'data:image/jpeg;base64,' +
    (
      await sharp({
        create: { width: 360, height: 480, channels: 3, background: '#888888' },
      })
        .jpeg()
        .toBuffer()
    ).toString('base64');
  const secret = randomBytes(48).toString('hex');
  const jwt = new JwtService();
  const checkinCalls = [];
  class TestModule {}
  Module({
    controllers: [CameraStationsController],
    providers: [
      CameraStationsService,
      Reflector,
      {
        provide: CheckinsService,
        useValue: {
          recordCheckin: async (dto, staffId) => {
            checkinCalls.push({ dto, staffId });
            return result;
          },
        },
      },
      { provide: JwtService, useValue: jwt },
      { provide: ConfigService, useValue: { getOrThrow: () => secret } },
      { provide: APP_GUARD, useClass: JwtAuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
    ],
  })(TestModule);
  const app = await NestFactory.create(TestModule, {
    logger: false,
    bodyParser: false,
  });
  app.useBodyParser('json', { limit: '2mb' });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  await app.listen(0, '127.0.0.1');
  t.after(() => app.close());
  const base = await app.getUrl();
  const token = (role) =>
    jwt.sign(
      { sub: userId, type: 'access', roles: [role] },
      {
        secret,
        algorithm: 'HS256',
        expiresIn: '5m',
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      },
    );
  const request = (path, role, body) =>
    fetch(`${base}/api/checkins/camera${path}`, {
      method: body !== undefined ? 'POST' : 'GET',
      headers: {
        ...(role ? { Authorization: `Bearer ${token(role)}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  // Unauthenticated and non-staff roles remain rejected by guards before controller logic
  assert.equal((await request('/desk', null)).status, 401);
  assert.equal((await request('/members', null)).status, 401);
  assert.equal((await request('', null, { memberId })).status, 401);
  assert.equal((await request('/checkin', null, { memberId })).status, 401);

  for (const role of ['MEMBER', 'TRAINER', 'PT']) {
    assert.equal((await request('/desk', role)).status, 403);
    assert.equal((await request('/members', role)).status, 403);
    assert.equal(
      (await request(`/members/${memberId}/photo`, role)).status,
      403,
    );
    assert.equal(
      (
        await request('', role, {
          stationId: 'desk',
          memberId,
          capturedPhoto: validPortrait,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await request('/checkin', role, {
          stationId: 'desk',
          memberId,
          capturedPhoto: validPortrait,
        })
      ).status,
      403,
    );
  }

  // Legacy roster & photo exports fail closed (410 Gone) even for STAFF/ADMIN
  for (const role of ['STAFF', 'ADMIN']) {
    const rosterRes = await request('/members', role);
    assert.equal(rosterRes.status, 410);
    assert.equal(rosterRes.headers.get('cache-control'), 'no-store');
    assert.equal(
      (await rosterRes.json()).code,
      FaceScanErrorCode.LEGACY_CAMERA_ENDPOINT_RETIRED,
    );

    const photoRes = await request(`/members/${memberId}/photo`, role);
    assert.equal(photoRes.status, 410);
    assert.equal(
      (await photoRes.json()).code,
      FaceScanErrorCode.LEGACY_CAMERA_ENDPOINT_RETIRED,
    );
  }

  // Legacy client-chosen memberId write routes (/checkins/camera and /checkins/camera/checkin)
  // fail closed with 410 Gone and NEVER invoke CheckinsService or publish station events
  for (const writePath of ['', '/checkin']) {
    const posted = await request(writePath, 'STAFF', {
      idempotencyKey: 'test-request-0001',
      photoVersion: 'a'.repeat(32),
      stationId: 'desk',
      memberId,
      capturedPhoto: validPortrait,
    });
    assert.equal(posted.status, 410);
    const errBody = await posted.json();
    assert.equal(
      errBody.code,
      FaceScanErrorCode.LEGACY_CAMERA_ENDPOINT_RETIRED,
    );
  }
  assert.equal(checkinCalls.length, 0);

  // Legacy heartbeat also fails closed with 410 Gone
  const hbRes = await request('/desk/heartbeat', 'STAFF', {});
  assert.equal(hbRes.status, 410);
  assert.equal(
    (await hbRes.json()).code,
    FaceScanErrorCode.LEGACY_CAMERA_ENDPOINT_RETIRED,
  );

  // Safe empty station read remains non-crashing for preserved reception monitor polling
  assert.equal((await request('/bad.station', 'STAFF')).status, 400);
  for (const role of ['STAFF', 'ADMIN']) {
    const read = await request('/desk', role);
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('cache-control'), 'no-store');
    const state = await read.json();
    assert.equal(state.online, false);
    assert.equal(state.latest, null);
  }
});
