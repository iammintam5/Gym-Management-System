/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, nodes, text } = require('./helpers/component-harness.cjs');
const component = 'src/features/checkins/manual-checkin.tsx';
const member = {
  id: 'member-a',
  fullName: 'Nguyễn Văn A',
  phone: '0901234567',
};
const accepted = {
  id: 'checkin-a',
  memberId: member.id,
  memberFullName: member.fullName,
  memberCode: 'MEM-12345678',
  planName: 'AURA PRO',
  status: 'ACCEPTED',
  checkedInAt: '2026-12-04T01:00:00Z',
  rejectionReason: null,
  verificationSource: 'MANUAL',
};
function setup(api) {
  const toasts = [];
  const h = harness(component, api, {
    onToast: (...args) => toasts.push(args),
  });
  let tree;
  const render = () =>
    (tree = h.render('ManualCheckin', { stationId: 'front-desk' }));
  render();
  const choose = (value) => {
    nodes(tree)
      .find((n) => n.type === 'MemberCombobox')
      .props.onChange(value);
    render();
  };
  const submit = () =>
    nodes(tree)
      .find((n) => n.type === 'form')
      .props.onSubmit({ preventDefault() {} });
  return {
    h,
    toasts,
    render,
    choose,
    submit,
    get tree() {
      return tree;
    },
  };
}

test('manual check-in requires a chosen member, submits shared API once and requires next-member reset after success', async () => {
  const calls = [];
  let finish;
  const pending = new Promise((resolve) => (finish = resolve));
  const s = setup(async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return pending;
  });
  assert.equal(
    nodes(s.tree).find((n) => n.props?.type === 'submit').props.disabled,
    true,
  );
  s.choose(member);
  s.submit();
  s.submit();
  s.render();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/checkins');
  assert.equal(calls[0].body.memberId, member.id);
  assert.equal(calls[0].body.gateIdentifier, 'front-desk');
  assert.ok(calls[0].body.idempotencyKey);
  assert.deepEqual(Object.keys(calls[0].body).sort(), [
    'gateIdentifier',
    'idempotencyKey',
    'memberId',
  ]);
  assert.equal(
    nodes(s.tree).find((n) => n.type === 'MemberCombobox').props.disabled,
    true,
  );
  finish(accepted);
  await s.h.flush(0);
  s.render();
  assert.match(text(s.tree), /Cho phép vào tập/);
  assert.equal(s.toasts[0][1], 'success');
  s.submit();
  assert.equal(calls.length, 1);
  nodes(s.tree)
    .find((n) => n.type === 'button' && text(n).trim() === 'Hội viên tiếp theo')
    .props.onClick();
  s.render();
  assert.equal(
    nodes(s.tree).find((n) => n.type === 'MemberCombobox').props.value,
    null,
  );
  s.choose(member);
  s.submit();
  await s.h.flush(0);
  s.render();
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].body.idempotencyKey, calls[1].body.idempotencyKey);
});

test('manual network retry preserves request key; denied admission remains a denial with server explanation', async () => {
  const calls = [];
  const s = setup(async (url, options) => {
    calls.push(JSON.parse(options.body));
    if (calls.length === 1) throw Error('Mất kết nối');
    return {
      ...accepted,
      status: 'REJECTED',
      rejectionReason: 'Gói tập đang bảo lưu',
    };
  });
  s.choose(member);
  s.submit();
  await s.h.flush(0);
  s.render();
  assert.match(text(s.tree), /Mất kết nối/);
  assert.equal(s.toasts.length, 0);
  s.submit();
  await s.h.flush(0);
  s.render();
  assert.equal(calls[0].idempotencyKey, calls[1].idempotencyKey);
  assert.match(text(s.tree), /Chưa đủ điều kiện vào tập/);
  assert.match(text(s.tree), /Gói tập đang bảo lưu/);
  assert.equal(s.toasts[0][1], 'error');
  assert.ok(!text(s.tree).includes('Cho phép vào tập'));
});

test('reception workbench uses only v2 camera control, exposes manual fallback and shows provenance without legacy camera polling', async () => {
  const calls = [];
  const api = async (url) => {
    calls.push(url);
    if (url === '/checkins/today-stats')
      return { total: 2, accepted: 1, rejected: 1 };
    if (url === '/checkins?limit=25')
      return { data: [accepted], meta: { total: 1 } };
    throw Error('Unexpected ' + url);
  };
  const h = harness('src/features/checkins/reception-monitor.tsx', api);
  let tree;
  for (let i = 0; i < 4; i++) {
    tree = h.render('ReceptionMonitor');
    await h.flush(0);
  }
  tree = h.render('ReceptionMonitor');
  assert.equal(
    nodes(tree).filter((n) => n.type === 'DeskScanStationControl').length,
    1,
  );
  assert.equal(nodes(tree).filter((n) => n.type === 'ManualCheckin').length, 1);
  assert.equal(
    calls.some((url) => url.includes('/camera/')),
    false,
  );
  assert.equal(calls.length, 2);
  assert.ok(!text(tree).includes('Chép liên kết'));
  assert.ok(!text(tree).includes('Trạm đang theo dõi'));
  assert.match(text(tree), /Lễ tân ghi nhận/);
  assert.ok(
    nodes(tree).some((n) => String(n.props?.className).includes('md:hidden')),
  );
});
