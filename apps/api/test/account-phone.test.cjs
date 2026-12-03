const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomInt } = require('node:crypto');
require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../dist/app.module');
const { setupApp } = require('../dist/config/setup-app');
const { DatabaseService } = require('../dist/modules/database/database.module');
const { MembersService } = require('../dist/modules/members/members.service');

test('account phone uniqueness, normalization, concurrent writes and member self protection', async (t) => {
  assert.equal(new URL(process.env.DATABASE_URL).hostname, '127.0.0.1');
  const app = await NestFactory.create(AppModule, {
    logger: false,
    abortOnError: false,
  });
  setupApp(app);
  await app.listen(0, '127.0.0.1');
  t.after(() => app.close());
  const base = await app.getUrl(),
    db = app.get(DatabaseService).client;
  const req = (route, token, body, method = 'POST') =>
    fetch(base + '/api/' + route, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const login = async (email, password) => {
    const res = await req('auth/login', null, { email, password });
    assert.equal(res.status, 200);
    return (await res.json()).tokens.accessToken;
  };
  const admin = await login('admin@gym.com', 'Admin@123456');
  const staff = await login('staff@gym.com', 'Staff@123456');
  const password = 'PhoneTest@123';
  const body = (phone) => ({
    email: randomUUID() + '@phone.invalid',
    fullName: 'Phone QA',
    password,
    ...(phone === undefined ? {} : { phone }),
  });
  const phone = () => '09' + String(randomInt(10000000, 99999999));
  const number = phone(),
    firstBody = body(number);
  const firstRes = await req('members', staff, firstBody);
  assert.equal(firstRes.status, 201);
  const first = await firstRes.json();
  const secondRes = await req('members', staff, body());
  assert.equal(secondRes.status, 201);
  const second = await secondRes.json();

  await t.test(
    'formatted and +84 variants conflict across member and employee accounts',
    async () => {
      for (const variant of [
        number,
        number.slice(0, 4) + ' ' + number.slice(4),
        '+84' + number.slice(1),
        '0084' + number.slice(1),
      ]) {
        for (const role of ['MEMBER', 'STAFF']) {
          const res = await req(
            role === 'MEMBER' ? 'members' : 'employees',
            role === 'MEMBER' ? staff : admin,
            { ...body(variant), ...(role === 'STAFF' ? { role } : {}) },
          );
          assert.equal(res.status, 409, await res.text());
        }
      }
    },
  );
  await t.test(
    'editing member, employee and generic user routes reports 409 and rolls back',
    async () => {
      let res = await req(
        'members/' + second.id,
        staff,
        { phone: number, fullName: 'Must rollback' },
        'PATCH',
      );
      assert.equal(res.status, 409, await res.text());
      res = await req(
        'users/' + second.userId,
        admin,
        { phone: number },
        'PATCH',
      );
      assert.equal(res.status, 409, await res.text());
      assert.equal(
        (await db.memberProfile.findUnique({ where: { id: second.id } }))
          .fullName,
        'Phone QA',
      );
      const employeeRes = await req('employees', admin, {
        ...body(phone()),
        role: 'STAFF',
      });
      assert.equal(employeeRes.status, 201);
      const employee = await employeeRes.json();
      res = await req(
        'employees/' + employee.id,
        admin,
        { phone: number },
        'PATCH',
      );
      assert.equal(res.status, 409, await res.text());
      const employeeToken = await login(employee.email, password);
      res = await req(
        'employees/me',
        employeeToken,
        { phone: number },
        'PATCH',
      );
      assert.equal(res.status, 409, await res.text());
    },
  );
  await t.test(
    'two concurrent registrations for one phone yield exactly one account',
    async () => {
      const value = phone();
      const responses = await Promise.all([
        req('members', staff, body(value)),
        req('employees', admin, {
          ...body('+84' + value.slice(1)),
          role: 'STAFF',
        }),
      ]);
      assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
      const members = await db.memberProfile.count({ where: { phone: value } });
      const employees = await db.employeeProfile.count({
        where: { phone: value },
      });
      assert.equal(members + employees, 1);
    },
  );
  await t.test(
    'member cannot submit phone through HTTP or call service directly; gender remains editable',
    async () => {
      const token = await login(firstBody.email, password);
      for (const value of [phone(), number, '', null]) {
        const res = await req(
          'members/me',
          token,
          { phone: value, gender: 'OTHER' },
          'PATCH',
        );
        assert.equal(res.status, 400);
      }
      await assert.rejects(
        app.get(MembersService).updateSelf(first.userId, { phone: phone() }),
        (e) => e.getStatus() === 403,
      );
      const res = await req('members/me', token, { gender: 'OTHER' }, 'PATCH');
      assert.equal(res.status, 200);
      assert.equal((await res.json()).phone, number);
    },
  );
  await t.test(
    'staff can replace phone and old number becomes reusable; empty phones do not conflict',
    async () => {
      const replacement = phone();
      let res = await req(
        'members/' + first.id,
        staff,
        { phone: '+84' + replacement.slice(1) },
        'PATCH',
      );
      assert.equal(res.status, 200);
      assert.equal((await res.json()).phone, replacement);
      res = await req(
        'members/' + second.id,
        staff,
        { phone: number },
        'PATCH',
      );
      assert.equal(res.status, 200);
      for (let i = 0; i < 2; i++) {
        const empty = await req('members', staff, body(''));
        assert.equal(empty.status, 201);
      }
      await db.user.update({
        where: { id: first.userId },
        data: { isActive: false },
      });
      const blocked = await req('members', staff, body(replacement));
      assert.equal(blocked.status, 409);
    },
  );
});

test('migration reserves legacy duplicates without changing profiles and releases them after correction', async () => {
  assert.equal(new URL(process.env.DATABASE_URL).hostname, '127.0.0.1');
  const { createRequire } = require('node:module');
  const path = require('node:path'),
    fs = require('node:fs');
  const resolver = createRequire(
    path.resolve(__dirname, '../../../packages/database/package.json'),
  );
  const client = new (resolver('pg').Client)({
    connectionString: process.env.DATABASE_URL,
  });
  await client.connect();
  const schema = 'phone_' + randomUUID().replaceAll('-', '');
  try {
    await client.query('CREATE SCHEMA ' + schema);
    await client.query('SET search_path TO ' + schema);
    await client.query(
      'CREATE TABLE member_profiles (id uuid PRIMARY KEY, user_id uuid NOT NULL, phone text); CREATE TABLE employee_profiles (id uuid PRIMARY KEY, user_id uuid NOT NULL, phone text)',
    );
    const a = randomUUID(),
      b = randomUUID(),
      c = randomUUID();
    await client.query(
      'INSERT INTO member_profiles VALUES ($1,$1,$3),($2,$2,$4)',
      [a, b, '0947974568', '+84 947 974 568'],
    );
    const before = (
      await client.query('SELECT * FROM member_profiles ORDER BY id')
    ).rows;
    const sql = fs.readFileSync(
      path.resolve(
        __dirname,
        '../../../packages/database/prisma/migrations/20261203000000_unique_account_phone/migration.sql',
      ),
      'utf8',
    );
    await client.query(sql);
    assert.deepEqual(
      (await client.query('SELECT * FROM member_profiles ORDER BY id')).rows,
      before,
    );
    assert.equal(
      (await client.query('SELECT user_id FROM account_phone_reservations'))
        .rows[0].user_id,
      null,
    );
    await assert.rejects(
      client.query('INSERT INTO employee_profiles VALUES ($1,$1,$2)', [
        c,
        '0947 974 568',
      ]),
      (e) => e.code === '23505',
    );
    await client.query('UPDATE member_profiles SET phone=NULL WHERE id=$1', [
      b,
    ]);
    assert.equal(
      (await client.query('SELECT user_id FROM account_phone_reservations'))
        .rows[0].user_id,
      a,
    );
    await client.query('UPDATE member_profiles SET phone=NULL WHERE id=$1', [
      a,
    ]);
    assert.equal(
      (
        await client.query(
          'SELECT count(*)::int AS n FROM account_phone_reservations',
        )
      ).rows[0].n,
      0,
    );
    await client.query('INSERT INTO employee_profiles VALUES ($1,$1,$2)', [
      c,
      '+84 947 974 568',
    ]);
    assert.equal(
      (await client.query('SELECT phone FROM employee_profiles')).rows[0].phone,
      '0947974568',
    );
  } finally {
    await client.query('ROLLBACK');
    await client.query('SET search_path TO public');
    await client.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await client.end();
  }
});
