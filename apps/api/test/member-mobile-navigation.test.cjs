const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../dist/app.module');
const { setupApp } = require('../dist/config/setup-app');
const { DatabaseService } = require('../dist/modules/database/database.module');
test('Member mobile booking detail filters remain owner scoped; PAST retains cancelled/rebooked futures and paginates before returning', async (t) => {
  assert.equal(new URL(process.env.DATABASE_URL).hostname, '127.0.0.1');
  const app = await NestFactory.create(AppModule, {
    logger: false,
    abortOnError: false,
  });
  setupApp(app);
  await app.listen(0, '127.0.0.1');
  t.after(() => app.close());
  const db = app.get(DatabaseService).client,
    base = await app.getUrl();
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'member@gym.com',
      password: 'Member@123456',
    }),
  });
  assert.equal(login.status, 200);
  const token = (await login.json()).tokens.accessToken;
  const user = await db.user.findUniqueOrThrow({
    where: { email: 'member@gym.com' },
  });
  const member = await db.memberProfile.findUniqueOrThrow({
    where: { userId: user.id },
  });
  const parent = await db.classBooking.findFirstOrThrow({
    where: { memberId: member.id },
    include: { schedule: true },
  });
  const fixtures = [];
  t.after(async () => {
    const ids = fixtures.map((f) => f.id),
      schedules = fixtures.map((f) => f.scheduleId);
    await db.classBookingEvent.deleteMany({
      where: { bookingId: { in: ids } },
    });
    await db.classBooking.deleteMany({ where: { id: { in: ids } } });
    await db.classSchedule.deleteMany({ where: { id: { in: schedules } } });
  });
  for (const [i, status, offset] of [
    [0, 'BOOKED', 5],
    [1, 'CANCELLED', 6],
    [2, 'BOOKED', -5],
    [3, 'BOOKED', 7],
  ]) {
    const start = new Date(Date.now() + offset * 86400000);
    const schedule = await db.classSchedule.create({
      data: {
        classId: parent.schedule.classId,
        trainerId: parent.schedule.trainerId,
        startsAt: start,
        endsAt: new Date(start.getTime() + 3600000),
        capacity: 20,
      },
    });
    const row = await db.classBooking.create({
      data: {
        scheduleId: schedule.id,
        memberId: member.id,
        subscriptionId: parent.subscriptionId,
        quotaId: parent.quotaId,
        status,
      },
    });
    fixtures.push(row);
    if (i === 3)
      await db.classBookingEvent.create({
        data: {
          bookingId: row.id,
          scheduleId: schedule.id,
          memberId: member.id,
          subscriptionId: row.subscriptionId,
          quotaId: row.quotaId,
          eventType: 'CANCELLED_BY_MEMBER',
          quotaEffect: 'NONE',
        },
      });
  }
  const get = async (query) => {
    const response = await fetch(base + '/api/class-bookings/my?' + query, {
      headers: { Authorization: 'Bearer ' + token },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const exact = await get('scheduleId=' + fixtures[0].scheduleId);
  assert.deepEqual(
    exact.data.map((r) => r.id),
    [fixtures[0].id],
  );
  assert.deepEqual(
    (await get('bookingId=' + fixtures[1].id)).data.map((r) => r.id),
    [fixtures[1].id],
  );
  const other = await db.classBooking.findFirstOrThrow({
    where: { memberId: { not: member.id } },
  });
  assert.equal((await get('bookingId=' + other.id)).data.length, 0);
  assert.equal(
    (
      await get(
        'scheduleId=' + fixtures[0].scheduleId + '&bookingId=' + other.id,
      )
    ).meta.total,
    0,
  );
  const past = await get('view=PAST&limit=100');
  const ids = new Set(past.data.map((r) => r.id));
  assert.equal(ids.has(fixtures[0].id), false);
  for (const row of fixtures.slice(1)) assert.ok(ids.has(row.id));
  assert.ok(past.data.every((row) => row.memberId === member.id));
  const first = await get('view=PAST&limit=1&page=1'),
    second = await get('view=PAST&limit=1&page=2');
  assert.equal(first.data.length, 1);
  assert.equal(first.meta.total, past.meta.total);
  assert.notEqual(first.data[0].id, second.data[0].id);
  const invalid = await fetch(
    base + '/api/class-bookings/my?scheduleId=invalid',
    { headers: { Authorization: 'Bearer ' + token } },
  );
  assert.equal(invalid.status, 400);
});
