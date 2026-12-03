const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../dist/app.module');
const { setupApp } = require('../dist/config/setup-app');
const { DatabaseService } = require('../dist/modules/database/database.module');
const { ClassesService } = require('../dist/modules/classes/classes.service');
test('Delete unused subjects is Admin-only, preserves referenced subjects and audits atomically', async (t) => {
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
  const login = async (email, password) => {
    const r = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(r.status, 200);
    return (await r.json()).tokens.accessToken;
  };
  const admin = await login('admin@gym.com', 'Admin@123456'),
    staff = await login('staff@gym.com', 'Staff@123456');
  const del = (id, token = admin) =>
    fetch(base + '/api/classes/' + id, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + token },
    });
  const subject = await db.gymClass.create({
    data: { name: 'QA delete ' + randomUUID() },
  });
  assert.equal((await del(subject.id, staff)).status, 403);
  const history = await db.classSchedule.findFirstOrThrow();
  assert.equal((await del(history.classId)).status, 409);
  const trainer = await db.employeeProfile.findFirstOrThrow();
  await db.employeeClassQualification.create({
    data: { employeeId: trainer.id, classId: subject.id },
  });
  assert.equal((await del(subject.id)).status, 409);
  await db.employeeClassQualification.deleteMany({
    where: { classId: subject.id },
  });
  const service = app.get(ClassesService),
    writer = service.auditLogs,
    original = writer.recordInTx;
  writer.recordInTx = async function (tx, data) {
    if (data.action === 'DELETE_GYM_CLASS') throw Error('QA rollback');
    return original.call(this, tx, data);
  };
  try {
    assert.equal((await del(subject.id)).status, 500);
    assert.ok(await db.gymClass.findUnique({ where: { id: subject.id } }));
  } finally {
    writer.recordInTx = original;
  }
  const res = await del(subject.id);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: subject.id, deleted: true });
  assert.equal(
    await db.gymClass.findUnique({ where: { id: subject.id } }),
    null,
  );
  assert.equal(
    await db.auditLog.count({
      where: { entityId: subject.id, action: 'DELETE_GYM_CLASS' },
    }),
    1,
  );
  assert.equal((await del(subject.id)).status, 404);
});
