/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, nodes, text } = require('./helpers/component-harness.cjs');
const file = 'src/app/dashboard/staff/pos/page.tsx';
const plans = ['basic', 'pro', 'elite'].map((id) => ({
  id,
  name: id,
  price: 100000,
  durationDays: 30,
  isActive: true,
  entitlements: [],
}));
const subscription = (planId, createdAt = '2026-12-01', extra = {}) => ({
  id: planId,
  planId,
  createdAt,
  startDate: createdAt,
  effectiveStatus: 'ACTIVE',
  paymentStatus: 'PAID',
  ...extra,
});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
async function setup(history, catalog = () => ({ data: plans })) {
  const calls = [];
  const api = async (url) => {
    calls.push(url);
    if (url.startsWith('/payments?'))
      return { data: [], meta: { total: 0, totalPages: 0 } };
    if (url.startsWith('/membership-plans?')) return catalog();
    const match =
      url.startsWith('/members/') && url.endsWith('/subscriptions')
        ? [url, url.split('/')[2]]
        : null;
    if (match) return history(match[1]);
    throw Error('Unexpected ' + url);
  };
  const h = harness(file, api);
  let tree;
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      tree = h.render('default');
      await h.flush(0);
    }
    return (tree = h.render('default'));
  };
  await settle();
  assert.equal(calls.filter((url) => url.includes('/subscriptions')).length, 0);
  nodes(tree)
    .find((n) => n.type === 'button' && text(n).trim() === 'Bán gói / Gia hạn')
    .props.onClick();
  await settle();
  return {
    h,
    calls,
    settle,
    get tree() {
      return tree;
    },
    select: async (id) => {
      nodes(tree)
        .find((n) => n.type === 'MemberCombobox')
        .props.onChange(id ? { id, fullName: id, phone: null } : null);
      return settle();
    },
    plan: () =>
      nodes(tree).find(
        (n) =>
          n.type === 'select' && n.props['aria-label'] === 'Gói tập đăng ký',
      ),
    confirm: () =>
      nodes(tree).find(
        (n) =>
          n.type === 'button' && text(n).trim() === 'Xác nhận & Xuất biên lai',
      ),
  };
}

test('POS selects latest non-cancelled member plan even when catalog arrives later; manual choice survives rerenders', async () => {
  const catalog = deferred();
  const s = await setup(
    () => [
      subscription('pro', '2026-10-01'),
      subscription('elite', '2026-12-01'),
      subscription('basic', '2026-12-02', { effectiveStatus: 'CANCELLED' }),
    ],
    () => catalog.promise,
  );
  await s.select('member-a');
  assert.equal(s.plan().props.value, '');
  assert.equal(s.confirm().props.disabled, true);
  catalog.resolve({ data: plans });
  await s.settle();
  assert.equal(s.plan().props.value, 'elite');
  s.plan().props.onChange({ target: { value: 'pro' } });
  await s.settle();
  assert.equal(s.plan().props.value, 'pro');
  assert.equal(
    s.calls.filter((url) => url.includes('/subscriptions')).length,
    1,
  );
});

test('POS resets the plan on member change, ignores late history and leaves new members unselected', async () => {
  const old = deferred();
  const s = await setup((id) =>
    id === 'a' ? old.promise : id === 'b' ? [subscription('pro')] : [],
  );
  await s.select('a');
  assert.equal(s.plan().props.disabled, true);
  await s.select('b');
  assert.equal(s.plan().props.value, 'pro');
  old.resolve([subscription('elite')]);
  await s.settle();
  assert.equal(s.plan().props.value, 'pro');
  await s.select('c');
  assert.equal(s.plan().props.value, '');
  assert.equal(s.confirm().props.disabled, true);
  s.plan().props.onChange({ target: { value: 'basic' } });
  await s.settle();
  assert.equal(s.plan().props.value, 'basic');
  await s.select(null);
  assert.equal(s.plan().props.value, '');
});

test('POS never silently substitutes a discontinued previous plan and retries failed history safely', async () => {
  let fails = true;
  const s = await setup((id) => {
    if (id === 'retired') return [subscription('old-plan')];
    if (fails) throw Error('Offline');
    return [subscription('pro')];
  });
  await s.select('retired');
  assert.equal(s.plan().props.value, '');
  assert.match(text(s.tree), /Gói trước đã ngừng bán/);
  s.plan().props.onChange({ target: { value: 'elite' } });
  await s.settle();
  assert.equal(s.plan().props.value, 'elite');
  await s.select('retry');
  assert.equal(s.plan().props.value, '');
  assert.equal(s.confirm().props.disabled, true);
  assert.match(text(s.tree), /Không thể tải gói trước/);
  fails = false;
  nodes(s.tree)
    .find((n) => n.type === 'button' && text(n).trim() === 'Thử lại')
    .props.onClick();
  await s.settle();
  assert.equal(s.plan().props.value, 'pro');
  assert.equal(s.confirm().props.disabled, false);
});
