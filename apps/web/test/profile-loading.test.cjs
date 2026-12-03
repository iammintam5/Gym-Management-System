/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, nodes, text } = require('./helpers/component-harness.cjs');

function setup(role) {
  let resolveProfile, rejectProfile;
  let pending = new Promise((resolve, reject) => {
    resolveProfile = resolve;
    rejectProfile = reject;
  });
  const writes = [];
  const auth = {
    user: {
      id: 'qa-profile-user',
      roles: [role],
      fullName: 'QA Profile',
      phone: '0900000000',
      email: 'profile@example.invalid',
    },
    setUser(value) {
      auth.user = value;
    },
    logout() {},
  };
  const api = async (url, init) => {
    if (init?.method === 'PATCH') {
      writes.push(JSON.parse(init.body));
      return {};
    }
    if (url === '/auth/me') return { ...auth.user };
    if (url === '/notifications/my') return { data: [] };
    if (url === '/members/me' || url === '/employees/me') return pending;
    throw Error('Unexpected request ' + url);
  };
  const h = harness(
    'src/components/layout/administrative-dashboard-shell.tsx',
    api,
    { auth },
  );
  let tree;
  const render = () => (tree = h.render('DashboardShell', { children: null }));
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      render();
      await h.flush(0);
    }
    return render();
  };
  const open = async () => {
    await settle();
    nodes(tree)
      .find((n) => n.props?.id === 'account-menu-trigger')
      .props.onClick();
    render();
    nodes(tree)
      .find(
        (n) =>
          n.props?.role === 'menuitem' && text(n).trim() === 'Hồ sơ cá nhân',
      )
      .props.onClick();
    await settle();
  };
  const save = () =>
    nodes(tree).find(
      (n) => n.type === 'button' && text(n).trim() === 'Lưu thay đổi',
    );
  return {
    open,
    settle,
    save,
    get tree() {
      return tree;
    },
    writes,
    resolveProfile: (value) => resolveProfile(value),
    rejectProfile: (error) => rejectProfile(error),
    retryWith: (value) => {
      pending = Promise.resolve(value);
    },
  };
}

test('refreshing the auth store does not cancel member details or allow an empty gender save', async () => {
  const h = setup('MEMBER');
  await h.open();
  assert.equal(h.save().props.disabled, true);
  h.resolveProfile({
    fullName: 'QA Profile',
    phone: '0900000000',
    gender: 'MALE',
    dateOfBirth: '1998-04-05',
  });
  await h.settle();
  assert.equal(h.save().props.disabled, false);
  const date = nodes(h.tree).find((n) => n.type === 'DateField');
  assert.equal(date.props.value, '1998-04-05');
  assert.equal(date.props.readOnly, true);
  assert.equal(
    nodes(h.tree).find((n) => n.props?.id === 'account-gender').props.value,
    'MALE',
  );
  h.save().props.onClick();
  await h.settle();
  assert.deepEqual(h.writes, [{ gender: 'MALE' }]);
  assert.equal(
    nodes(h.tree).find(
      (n) => n.type === 'input' && n.props.value === '0900000000',
    ).props.readOnly,
    true,
  );
});

test('profile load failures disable saving and can retry without replacing identity with defaults', async () => {
  const h = setup('TRAINER');
  await h.open();
  h.rejectProfile(Error('Temporary failure'));
  await h.settle();
  assert.equal(h.save().props.disabled, true);
  assert.ok(text(h.tree).includes('Chưa tải được hồ sơ'));
  h.retryWith({
    fullName: 'QA Profile',
    phone: '0900000000',
    specialization: 'Old Text',
    qualifiedClasses: [{ id: 'yoga', name: 'Yoga' }],
    canTeachClasses: true,
  });
  nodes(h.tree)
    .find((n) => n.type === 'button' && text(n).trim() === 'Thử lại')
    .props.onClick();
  await h.settle();
  assert.equal(h.save().props.disabled, false);
  assert.ok(
    nodes(h.tree).some(
      (n) => n.type === 'input' && n.props.value === 'Yoga' && n.props.readOnly,
    ),
  );
  assert.ok(text(h.tree).includes('Lớp nhóm'));
});
