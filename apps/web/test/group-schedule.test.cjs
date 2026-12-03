/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, nodes, text } = require('./helpers/component-harness.cjs');
const id = '11111111-1111-4111-8111-111111111111';
const future = (hours) => new Date(Date.now() + hours * 3600000).toISOString();
const schedule = {
  id,
  className: 'Yoga',
  trainerName: 'HLV An',
  startsAt: future(5),
  endsAt: future(6),
  status: 'SCHEDULED',
  remainingSlots: 10,
  capacity: 20,
};
const file = 'src/features/member-portal/member-schedule.tsx';
test('member detail confirms reserve once, refreshes own booking and never calls PT endpoints', async () => {
  const calls = [];
  let booking = null,
    release;
  const api = async (url) => {
    calls.push(url);
    if (url === '/class-schedules/' + id) return schedule;
    if (url.startsWith('/class-bookings/my?scheduleId='))
      return { data: booking ? [booking] : [] };
    if (url.includes('/quotas'))
      return [{ service: 'CLASS', allocated: 8, remaining: 7 }];
    throw Error('Unexpected ' + url);
  };
  let posts = 0;
  api.post = async (url, body) => {
    posts++;
    assert.equal(url, '/class-bookings');
    assert.equal(body.scheduleId, id);
    await new Promise((resolve) => (release = resolve));
    booking = {
      ...schedule,
      id: 'booking-1',
      scheduleId: id,
      status: 'BOOKED',
    };
  };
  const h = harness(file, api);
  h.render('MemberScheduleDetail', { id });
  await h.flush();
  let tree = h.render('MemberScheduleDetail', { id });
  nodes(tree)
    .find((n) => n.type === 'button' && text(n) === 'Đăng ký lớp')
    .props.onClick();
  tree = h.render('MemberScheduleDetail', { id });
  const dialog = nodes(tree).find((n) => n.type === 'ConfirmDialog');
  assert.match(dialog.props.description, /Yoga/);
  dialog.props.onConfirm();
  dialog.props.onConfirm();
  assert.equal(posts, 1);
  release();
  await h.flush();
  tree = h.render('MemberScheduleDetail', { id });
  assert.match(text(tree), /Bạn đã đăng ký/);
  assert.ok(!calls.some((url) => /pt-|trainers/.test(url)));
  h.unmount();
});
test('member detail blocks no quota and late cancellation; booking is read by exact schedule', async () => {
  const api = async (url) =>
    url === '/class-schedules/' + id
      ? schedule
      : url.startsWith('/class-bookings/my?')
        ? {
            data: [
              {
                ...schedule,
                id: 'booking-2',
                scheduleId: id,
                startsAt: future(1),
                status: 'BOOKED',
              },
            ],
          }
        : [];
  const h = harness(file, api);
  h.render('MemberScheduleDetail', { id });
  await h.flush();
  let tree = h.render('MemberScheduleDetail', { id });
  assert.equal(
    nodes(tree).find((n) => n.type === 'button' && text(n) === 'Hủy chỗ').props
      .disabled,
    true,
  );
  assert.match(text(tree), /ít nhất 2 tiếng/);
  h.unmount();
  const empty = harness(file, async (url) =>
    url === '/class-schedules/' + id
      ? schedule
      : url.includes('/my?')
        ? { data: [] }
        : [],
  );
  empty.render('MemberScheduleDetail', { id });
  await empty.flush();
  tree = empty.render('MemberScheduleDetail', { id });
  assert.equal(
    nodes(tree).find((n) => n.type === 'button' && text(n) === 'Đăng ký lớp')
      .props.disabled,
    true,
  );
  assert.match(text(tree), /chưa có lượt lớp/);
  empty.unmount();
});
