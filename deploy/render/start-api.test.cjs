'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { prepareEnvironment } = require('./start-api.cjs');
const ref = 'abcdefghijklmnopqrst';
const valid = {
  PORT: '10000',
  API_PORT: '4100',
  AURA_EXPECTED_SUPABASE_PROJECT_REF: ref,
  DATABASE_URL: `postgresql://postgres.${ref}:fake@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres`,
  FACE_STORAGE_SUPABASE_URL: `https://${ref}.supabase.co`,
  FACE_STORAGE_PROVIDER: 'supabase',
  FACE_STORAGE_SERVICE_ROLE_KEY: 'local-fixture-only',
  FACE_V2_MODEL_DIR: '/models',
  FACE_V2_PYTHON_PATH: '/usr/local/bin/python',
};
test('Render PORT wins; caller values remain unchanged and boot warmup is explicit', () => {
  const result = prepareEnvironment(valid);
  assert.equal(result.API_PORT, '10000');
  assert.equal(valid.API_PORT, '4100');
  assert.equal(result.FACE_V2_WARMUP_ON_BOOT, 'false');
});
test('a different database or storage project fails before app bootstrap without leaking credentials', () => {
  for (const delta of [
    {
      DATABASE_URL:
        'postgresql://postgres:private-password@db.otherproject.supabase.co/db',
    },
    { FACE_STORAGE_SUPABASE_URL: 'https://otherproject.supabase.co' },
    { AURA_EXPECTED_SUPABASE_PROJECT_REF: '' },
  ])
    assert.throws(
      () => prepareEnvironment({ ...valid, ...delta }),
      (error) => !error.message.includes('private-password'),
    );
});
test('invalid ports and unavailable face runtimes fail closed', () => {
  for (const delta of [
    { PORT: '0' },
    { PORT: '65536' },
    { PORT: 'abc' },
    { FACE_V2_AI_ENABLED: 'false' },
    { FACE_V2_MODEL_DIR: '' },
    { FACE_STORAGE_PROVIDER: 'disabled' },
  ]) {
    assert.throws(() => prepareEnvironment({ ...valid, ...delta }));
  }
});
