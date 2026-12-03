const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../dist/app.module');
const { setupApp } = require('../dist/config/setup-app');
const { DatabaseService } = require('../dist/modules/database/database.module');

test('Explicit class qualifications and self-profile permissions', async (t) => {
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
  const request = (url, token, body, method = body ? 'POST' : 'GET') =>
    fetch(`${base}/api/${url}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const login = async (email, password) => {
    const res = await request('auth/login', null, { email, password });
    assert.equal(res.status, 200);
    return (await res.json()).tokens.accessToken;
  };
  const admin = await login('admin@gym.com', 'Admin@123456');
  const staff = await login('staff@gym.com', 'Staff@123456');
  const member = await login('member@gym.com', 'Member@123456');
  const a = await db.gymClass.create({
    data: { name: `QA Subject A ${randomUUID()}` },
  });
  const b = await db.gymClass.create({
    data: { name: `QA Subject B ${randomUUID()}` },
  });
  const disabled = await db.gymClass.create({
    data: { name: `QA Inactive ${randomUUID()}`, isActive: false },
  });
  const email = `qa-qualification-${randomUUID()}@example.invalid`;
  const created = await request('employees', admin, {
    fullName: 'QA Qualified Coach',
    email,
    password: 'QaPassword@123',
    role: 'TRAINER',
    canTeachClasses: true,
    canCoachPt: false,
    classIds: [a.id],
  });
  assert.equal(created.status, 201);
  const coach = await created.json();
  const trainer = await login(email, 'QaPassword@123');
  const patch = (body) =>
    request(`employees/${coach.id}`, admin, body, 'PATCH');
  const start = new Date(Date.now() + 14 * 86400000);
  const end = new Date(start.getTime() + 3600000);
  const schedule = {
    classId: a.id,
    trainerId: coach.id,
    startsAt: start.toISOString(),
    endsAt: end.toISOString(),
    capacity: 10,
  };
  let scheduled;

  await t.test(
    'qualified filter follows IDs across renames and exposes no unrelated subjects',
    async () => {
      const yes = await request(`trainers?service=CLASS&classId=${a.id}`);
      const no = await request(`trainers?service=CLASS&classId=${b.id}`);
      assert.equal(yes.status, 200);
      assert.equal(
        (await yes.json()).some((row) => row.id === coach.id),
        true,
      );
      assert.equal(
        (await no.json()).some((row) => row.id === coach.id),
        false,
      );
      await db.gymClass.update({
        where: { id: a.id },
        data: { name: `Renamed ${a.name}` },
      });
      const renamed = await request(`trainers?classId=${a.id}`);
      const row = (await renamed.json()).find((row) => row.id === coach.id);
      assert.equal(
        row.qualifiedClasses.find((subject) => subject.id === a.id).name,
        `Renamed ${a.name}`,
      );
      assert.equal((await request('trainers?classId=not-a-uuid')).status, 400);
    },
  );
  await t.test(
    'wrong subject is rejected at HTTP boundary without writing a schedule',
    async () => {
      const before = await db.classSchedule.count({
        where: { trainerId: coach.id },
      });
      assert.equal(
        (
          await request('class-schedules', staff, {
            ...schedule,
            classId: b.id,
          })
        ).status,
        400,
      );
      assert.equal(
        await db.classSchedule.count({ where: { trainerId: coach.id } }),
        before,
      );
      const legacyRes = await request('employees', admin, {
        email: `${randomUUID()}@example.invalid`,
        fullName: 'QA Unmapped Coach',
        role: 'TRAINER',
        specialties: [a.name],
        canTeachClasses: true,
        canCoachPt: false,
      });
      assert.equal(legacyRes.status, 201);
      const legacy = await legacyRes.json();
      assert.equal(
        (
          await request('class-schedules', staff, {
            ...schedule,
            trainerId: legacy.id,
          })
        ).status,
        400,
      );
      await db.user.update({
        where: { id: coach.userId },
        data: { isActive: false },
      });
      assert.equal(
        (await request('class-schedules', staff, schedule)).status,
        400,
      );
      await db.user.update({
        where: { id: coach.userId },
        data: { isActive: true },
      });
      const result = await request('class-schedules', staff, schedule);
      assert.equal(result.status, 201);
      scheduled = await result.json();
    },
  );
  await t.test(
    'qualification input rejects unknown, inactive, duplicate and null IDs atomically',
    async () => {
      for (const classIds of [
        [randomUUID()],
        [disabled.id],
        [a.id, a.id],
        null,
      ]) {
        const res = await patch({ classIds });
        assert.equal(res.status, 400);
        assert.equal(
          await db.employeeClassQualification.count({
            where: { employeeId: coach.id },
          }),
          1,
        );
      }
      const res = await request('employees', admin, {
        fullName: 'QA Staff Cannot Teach',
        email: `${randomUUID()}@example.invalid`,
        role: 'STAFF',
        classIds: [a.id],
      });
      assert.equal(res.status, 400);
    },
  );
  await t.test(
    'multi-subject assignment and future-schedule removal guard preserve history',
    async () => {
      assert.equal((await patch({ classIds: [a.id, b.id] })).status, 200);
      assert.equal((await patch({ classIds: [b.id] })).status, 409);
      assert.equal(
        await db.employeeClassQualification.count({
          where: { employeeId: coach.id },
        }),
        2,
      );
      await db.classSchedule.update({
        where: { id: scheduled.id },
        data: { status: 'COMPLETED' },
      });
      assert.equal((await patch({ classIds: [b.id] })).status, 200);
      const historical = await request(
        `class-schedules/${scheduled.id}`,
        admin,
      );
      assert.equal(historical.status, 200);
      assert.equal((await historical.json()).trainerId, coach.id);
    },
  );
  await t.test(
    'inactive subjects can be retained, never newly assigned or scheduled',
    async () => {
      await db.gymClass.update({
        where: { id: b.id },
        data: { isActive: false },
      });
      assert.equal(
        (await patch({ classIds: [b.id], phone: '0901234567' })).status,
        200,
      );
      assert.equal(
        (
          await request('class-schedules', staff, {
            ...schedule,
            classId: b.id,
          })
        ).status,
        409,
      );
      const res = await request(`trainers?classId=${b.id}`);
      assert.deepEqual(await res.json(), []);
    },
  );
  await t.test(
    'trainer self-service allows phone only; identity and qualification stay unchanged',
    async () => {
      const before = await db.employeeProfile.findUnique({
        where: { id: coach.id },
      });
      for (const body of [
        { fullName: 'Changed' },
        { specialization: 'Yoga' },
        { specialties: ['Yoga'] },
        { classIds: [a.id] },
        { canTeachClasses: false },
        { hiredAt: '2026-01-01' },
      ]) {
        assert.equal(
          (await request('employees/me', trainer, body, 'PATCH')).status,
          400,
        );
      }
      const res = await request(
        'employees/me',
        trainer,
        { phone: '0907654321' },
        'PATCH',
      );
      assert.equal(res.status, 200);
      const after = await db.employeeProfile.findUnique({
        where: { id: coach.id },
      });
      assert.equal(after.fullName, before.fullName);
      assert.equal(after.specialization, before.specialization);
      assert.equal(after.phone, '0907654321');
      assert.equal(
        (
          await request(
            `employees/${coach.id}`,
            staff,
            { classIds: [a.id] },
            'PATCH',
          )
        ).status,
        403,
      );
    },
  );
  await t.test(
    'member may edit phone/gender, never identity/photo/roles',
    async () => {
      const beforeRes = await request('members/me', member);
      const before = await beforeRes.json();
      for (const body of [
        { fullName: 'Changed' },
        { dateOfBirth: '2000-01-01' },
        { idPhotoUrl: null },
        { roles: ['ADMIN'] },
      ]) {
        assert.equal(
          (await request('members/me', member, body, 'PATCH')).status,
          400,
        );
      }
      const res = await request(
        'members/me',
        member,
        { phone: '0900011223', gender: 'OTHER' },
        'PATCH',
      );
      assert.equal(res.status, 200);
      const after = await res.json();
      assert.equal(after.fullName, before.fullName);
      assert.equal(after.dateOfBirth, before.dateOfBirth);
      assert.equal(after.gender, 'OTHER');
      assert.equal(after.phone, '0900011223');
      await request(
        'members/me',
        member,
        { phone: before.phone ?? '', gender: before.gender },
        'PATCH',
      );
    },
  );
  await t.test(
    'removing a qualification races safely with a new schedule',
    async () => {
      assert.equal((await patch({ classIds: [a.id] })).status, 200);
      const [removed, booked] = await Promise.all([
        patch({ classIds: [] }),
        request('class-schedules', staff, schedule),
      ]);
      assert.ok(
        (removed.status === 200 && booked.status === 400) ||
          (removed.status === 409 && booked.status === 201),
      );
      const futureCount = await db.classSchedule.count({
        where: { trainerId: coach.id, classId: a.id, status: 'SCHEDULED' },
      });
      const qualificationCount = await db.employeeClassQualification.count({
        where: { employeeId: coach.id, classId: a.id },
      });
      assert.ok(futureCount === 0 || qualificationCount === 1);
    },
  );
});
