const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../dist/app.module');
const { setupApp } = require('../dist/config/setup-app');
const { DatabaseService } = require('../dist/modules/database/database.module');

test('Member next class is filtered and sorted before pagination, with owner isolation', async (t) => {
  assert.equal(new URL(process.env.DATABASE_URL).hostname, '127.0.0.1');
  const app = await NestFactory.create(AppModule, {
    logger: false,
    abortOnError: false,
  });
  setupApp(app);
  await app.listen(0, '127.0.0.1');
  t.after(() => app.close());
  const db = app.get(DatabaseService).client;
  const base = await app.getUrl();
  const seed = await db.user.findUniqueOrThrow({
    where: { email: 'member@gym.com' },
  });
  const role = await db.role.findUniqueOrThrow({ where: { code: 'MEMBER' } });
  const member = await db.memberProfile.create({
    data: {
      fullName: 'Upcoming fixture',
      isTestData: true,
      user: {
        create: {
          email: randomUUID() + '@example.invalid',
          passwordHash: seed.passwordHash,
          roles: { create: { roleId: role.id } },
        },
      },
    },
    include: { user: true },
  });
  const schedule = await db.classSchedule.findFirstOrThrow();
  const plan = await db.membershipPlan.findFirstOrThrow();
  const service = await db.serviceType.findUniqueOrThrow({
    where: { code: 'CLASS' },
  });
  const now = Date.now();
  const sub = await db.subscription.create({
    data: {
      memberId: member.id,
      planId: plan.id,
      startDate: new Date(now - 86400000),
      endDate: new Date(now + 90 * 86400000),
      status: 'ACTIVE',
      paymentStatus: 'PAID',
      agreedPrice: 0,
      quotas: {
        create: {
          serviceTypeId: service.id,
          allocated: 100,
          used: 0,
          reserved: 0,
        },
      },
    },
    include: { quotas: true },
  });
  const make = async (minutes, changes = {}, scheduleChanges = {}) => {
    const ca = await db.classSchedule.create({
      data: {
        classId: schedule.classId,
        trainerId: schedule.trainerId,
        capacity: 30,
        startsAt: new Date(now + minutes * 60000),
        endsAt: new Date(now + (minutes + 60) * 60000),
        ...scheduleChanges,
      },
    });
    return db.classBooking.create({
      data: {
        scheduleId: ca.id,
        memberId: member.id,
        subscriptionId: sub.id,
        quotaId: sub.quotas[0].id,
        ...changes,
      },
    });
  };
  const nearest = await make(10);
  for (let i = 0; i < 24; i++) await make(120 + i * 120);
  await make(-120); // Past, even if the legacy status is still BOOKED.
  await make(1, {}, { status: 'CANCELLED' });
  await make(2, { status: 'CANCELLED' });
  await make(3, { status: 'COMPLETED', attendance: 'PRESENT' });
  await make(4, { attendance: 'PRESENT' });
  const login = async (email) => {
    const res = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'Member@123456' }),
    });
    assert.equal(res.status, 200);
    return (await res.json()).tokens.accessToken;
  };
  const token = await login(member.user.email);
  const get = (query, auth = token) =>
    fetch(base + '/api/class-bookings/my?' + query, {
      headers: { Authorization: 'Bearer ' + auth },
    });
  const res = await get('view=UPCOMING&limit=1');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.meta.total, 25);
  assert.equal(body.data.length, 1);
  assert.equal(body.data[0].id, nearest.id);
  const history = await (await get('status=BOOKED&limit=20')).json();
  assert.equal(
    history.data.some((row) => row.id === nearest.id),
    false,
  );
  const other = await login('member@gym.com');
  const otherBody = await (await get('view=UPCOMING&limit=100', other)).json();
  assert.equal(
    otherBody.data.some((row) => row.memberId === member.id),
    false,
  );
  assert.equal((await get('view=invalid')).status, 400);
  assert.equal((await get('view=UPCOMING&status=CANCELLED')).status, 400);
  assert.equal((await get('view=UPCOMING&attendance=PRESENT')).status, 400);
});
