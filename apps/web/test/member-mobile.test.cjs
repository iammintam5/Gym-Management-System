/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, nodes, text } = require('./helpers/component-harness.cjs');
const id = '11111111-1111-4111-8111-111111111111';
test('member notification targets derive from allowlisted event IDs and ignore arbitrary URLs', () => {
  const h = harness(
    'src/features/member-portal/member-notification-target.ts',
    async () => {},
  );
  const map = (data) =>
    JSON.parse(JSON.stringify(h.render('memberNotificationTarget', { data })));
  assert.equal(map({ href: 'https://evil.invalid' }), null);
  assert.equal(
    map({ type: 'UNKNOWN', scheduleId: id, href: '/dashboard/reports' }),
    null,
  );
  assert.deepEqual(
    map({
      type: 'CLASS_SCHEDULE_CANCELLED',
      bookingId: id,
      href: 'https://evil.invalid',
    }),
    {
      href: '/dashboard/member/schedule/history?booking=' + id,
      label: 'Xem lịch của tôi',
    },
  );
  assert.equal(
    map({ type: 'CLASS_SCHEDULE_CANCELLED', scheduleId: '../admin' }),
    null,
  );
  assert.equal(
    map({ type: 'PAYMENT_CONFIRMED', paymentId: id }).href,
    '/dashboard/member/billing/receipts/' + id,
  );
});
test('Vietnam day ranges and date navigation handle leap days and reject impossible dates', () => {
  const h = harness(
    'src/features/member-portal/member-dates.ts',
    async () => {},
  );
  assert.equal(h.render('isMemberDate', '2028-02-29'), true);
  assert.equal(h.render('isMemberDate', '2026-02-29'), false);
  assert.throws(() => h.render('memberDayRange', '2026-13-01'));
});
test('notification list paginates without duplicates and failed read keeps unread state', async () => {
  let failRead = true;
  const calls = [];
  const item = {
    id,
    title: 'Phòng tập đổi lịch',
    body: 'Lớp Yoga đổi sang 18:00',
    createdAt: '2026-12-03T00:00:00Z',
    isRead: false,
    data: { type: 'CLASS_SCHEDULE_RESCHEDULED', scheduleId: id },
  };
  const api = async (url) => {
    calls.push(url);
    return {
      data: url.includes('page=2')
        ? [item, { ...item, id: '22222222-2222-4222-8222-222222222222' }]
        : [item],
      unreadCount: 1,
      meta: {
        page: url.includes('page=2') ? 2 : 1,
        hasMore: !url.includes('page=2'),
      },
    };
  };
  api.patch = async () => {
    if (failRead) throw Error('offline');
  };
  const h = harness('src/features/member-portal/member-notifications.tsx', api);
  h.render('MemberNotifications', {});
  await h.flush();
  let tree = h.render('MemberNotifications', {});
  nodes(tree)
    .find((n) => n.type === 'details')
    .props.onToggle({ currentTarget: { open: true } });
  await h.flush();
  tree = h.render('MemberNotifications', {});
  assert.match(
    nodes(tree).find((n) => n.type === 'DataState').props.error,
    /Không thể cập nhật trạng thái/,
  );
  assert.ok(nodes(tree).some((n) => n.props?.['aria-label'] === 'Chưa đọc'));
  failRead = false;
  nodes(tree)
    .find((n) => n.type === 'details')
    .props.onToggle({ currentTarget: { open: true } });
  await h.flush();
  tree = h.render('MemberNotifications', {});
  assert.ok(!nodes(tree).some((n) => n.props?.['aria-label'] === 'Chưa đọc'));
  await nodes(tree)
    .find((n) => n.type === 'MemberMore')
    .props.onClick();
  await h.flush();
  tree = h.render('MemberNotifications', {});
  assert.equal(nodes(tree).filter((n) => n.type === 'details').length, 2);
  assert.ok(
    calls.every((url) => url.startsWith('/notifications/my?limit=15&page=')),
  );
  h.unmount();
});

test('member class subjects read the paginated API envelope', async () => {
  const calls = [];
  const h = harness(
    'src/features/member-portal/member-schedule.tsx',
    async (url) => {
      calls.push(url);
      if (url.startsWith('/classes?'))
        return {
          data: [{ id, name: 'Yoga' }],
          meta: { page: 1, totalPages: 1 },
        };
      if (url.includes('/quotas')) return [{ service: 'CLASS', remaining: 5 }];
      return { data: [], meta: { page: 1, totalPages: 1 } };
    },
  );
  h.render('MemberSchedule', {});
  await h.flush();
  const tree = h.render('MemberSchedule', {});
  assert.ok(nodes(tree).some((n) => n.type === 'option' && text(n) === 'Yoga'));
  assert.ok(calls.includes('/classes?isActive=true&limit=100&page=1'));
  h.unmount();
});

test('native Back keeps a dirty form across Next history replacements until discard is confirmed', async () => {
  let h;
  let index = 0;
  const entries = [{ __NA: true }];
  const history = {
    get state() {
      return entries[index];
    },
    pushState(state) {
      entries.splice(index + 1);
      entries.push(state);
      index++;
    },
    replaceState(state) {
      entries[index] = state;
    },
    back() {
      this.go(-1);
    },
    go(delta) {
      index += delta;
      h.dispatchWindow('popstate', {
        state: entries[index],
        stopImmediatePropagation() {},
      });
    },
  };
  h = harness(
    'src/features/member-portal/use-member-navigation-guard.tsx',
    async () => {},
    {
      history,
      location: { href: 'http://localhost/dashboard/member/account' },
    },
  );
  h.render('useMemberNavigationGuard');
  await h.flush();
  history.pushState({ __NA: true }, '', '/dashboard/member/account/profile');
  // Next replaces state during later route commits and drops unrelated keys.
  history.replaceState({ __NA: true }, '', '/dashboard/member/account/profile');
  h.render('useMemberNavigationGuard').registerDirty(true);
  history.go(-1);
  assert.equal(index, 1);
  let guard = h.render('useMemberNavigationGuard');
  assert.equal(guard.dialog.type, 'DiscardChangesDialog');
  guard.dialog.props.onKeepEditing();
  assert.equal(index, 1);
  history.go(-1);
  guard = h.render('useMemberNavigationGuard');
  guard.dialog.props.onDiscard();
  assert.equal(index, 0);
  assert.equal(history.state.__NA, true);
  h.unmount();
});
