require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  readLiveCameraSessions,
} = require('../dist/modules/auth/live-camera-sessions.query');

test('P7-R1 live-session projection makes one parameterized round trip, returns expiry/role state without caching or filtering it', async () => {
  const a = randomUUID(),
    b = randomUUID();
  let calls = 0;
  const rows = [
    {
      id: a,
      userId: randomUUID(),
      expiresAt: new Date(0),
      isActive: false,
      roleCodes: [],
    },
  ];
  const client = {
    $queryRaw: async (query) => {
      calls++;
      assert.deepEqual(query.values, [a, b]);
      const text = query.strings.join('');
      assert.ok(text.includes('camera-live-staff-sessions-v1'));
      assert.equal(text.includes(a), false);
      assert.equal(text.includes(b), false);
      assert.ok(text.includes('"user_roles"'));
      assert.equal(text.includes('token_hash'), false);
      assert.equal(text.includes('expires_at" >'), false);
      return rows;
    },
  };
  assert.equal(await readLiveCameraSessions(client, [a, b]), rows);
  assert.equal(calls, 1);
  rows[0].roleCodes = ['STAFF'];
  await readLiveCameraSessions(client, [a, b]);
  assert.equal(calls, 2);
});

test('P7-R1 invalid or unbounded session identifiers are rejected before SQL construction', async () => {
  let calls = 0;
  const client = {
    $queryRaw: async () => {
      calls++;
      return [];
    },
  };
  for (const ids of [
    [],
    [randomUUID(), randomUUID(), randomUUID()],
    ["';DROP TABLE users;--"],
    ['not-a-uuid'],
  ])
    await assert.rejects(readLiveCameraSessions(client, ids));
  assert.equal(calls, 0);
});
