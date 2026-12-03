/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, nodes, text } = require('./helpers/component-harness.cjs');

test('member account displays phone without an editor and saves gender without resubmitting phone', async () => {
  const profile = {
    id: 'member-1',
    userId: 'user-1',
    phone: '0947974568',
    fullName: 'Member QA',
    email: 'member@example.invalid',
    gender: 'MALE',
  };
  const writes = [];
  const api = async (route) => {
    assert.equal(route, '/members/me');
    return profile;
  };
  api.patch = async (route, body) => {
    writes.push({ route, body });
    return { ...profile, ...body };
  };
  const auth = { user: { id: 'user-1', roles: ['MEMBER'] }, setUser() {} };
  const h = harness('src/features/member-portal/member-account-form.tsx', api, {
    auth,
  });
  let tree;
  const render = () => (tree = h.render('MemberAccountForm', {}));
  render();
  await h.flush(0);
  render();
  await h.flush(0);
  render();
  assert.ok(text(tree).includes(profile.phone));
  assert.equal(
    nodes(tree).some(
      (n) =>
        n.type === 'input' &&
        (n.props.type === 'tel' || n.props.value === profile.phone),
    ),
    false,
  );
  nodes(tree)
    .find((n) => n.type === 'select')
    .props.onChange({ target: { value: 'OTHER' } });
  render();
  await nodes(tree)
    .find((n) => n.type === 'form')
    .props.onSubmit({ preventDefault() {} });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].route, '/members/me');
  assert.deepEqual(Object.keys(writes[0].body), ['gender']);
  assert.equal(writes[0].body.gender, 'OTHER');
});
