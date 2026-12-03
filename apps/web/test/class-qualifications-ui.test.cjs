/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, nodes, text } = require('./helpers/component-harness.cjs');

test('trainer subjects come from the catalog and save explicit IDs, not free-text qualifications', async () => {
  const writes = [];
  const api = async (url, init) => {
    if (url.startsWith('/employees?')) return { data: [] };
    if (url === '/reports/trainer-performance') return { items: [] };
    if (url.startsWith('/classes?'))
      return {
        data: [
          { id: 'subject-yoga', name: 'Yoga', isActive: true },
          { id: 'subject-boxing', name: 'Boxing', isActive: true },
          { id: 'subject-inactive', name: 'Inactive', isActive: false },
        ],
      };
    if (url === '/employees' && init.method === 'POST') {
      writes.push(JSON.parse(init.body));
      return {};
    }
    throw Error('Unexpected request ' + url);
  };
  const h = harness('src/app/dashboard/trainer/page.tsx', api);
  let tree;
  for (let i = 0; i < 4; i++) {
    tree = h.render('default');
    await h.flush(0);
  }
  tree = h.render('default');
  nodes(tree)
    .find(
      (n) => n.type === 'button' && text(n).includes('Thêm huấn luyện viên'),
    )
    .props.onClick();
  tree = h.render('default');
  const field = (predicate) => nodes(tree).find(predicate);
  field(
    (n) => n.type === 'input' && n.props.placeholder === 'VD: Trần Quốc Bảo',
  ).props.onChange({ target: { value: 'QA Coach' } });
  field((n) => n.type === 'input' && n.props.type === 'email').props.onChange({
    target: { value: 'qa@example.invalid' },
  });
  tree = h.render('default');
  let select = field(
    (n) => n.type === 'select' && n.props.id === 'trainer-subject',
  );
  assert.deepEqual(
    nodes(select)
      .filter((n) => n.type === 'option')
      .map((n) => n.props.value),
    ['', 'subject-yoga', 'subject-boxing'],
  );
  select.props.onChange({ target: { value: 'subject-yoga' } });
  tree = h.render('default');
  select = field(
    (n) => n.type === 'select' && n.props.id === 'trainer-subject',
  );
  assert.equal(
    nodes(select).some(
      (n) => n.type === 'option' && n.props.value === 'subject-yoga',
    ),
    false,
  );
  select.props.onChange({ target: { value: 'subject-boxing' } });
  tree = h.render('default');
  assert.equal(
    nodes(tree).some(
      (n) =>
        n.type === 'input' &&
        String(n.props.placeholder).includes('Power Yoga'),
    ),
    false,
  );
  field((n) => n.type === 'StaffFormModal').props.onSubmit({
    preventDefault() {},
  });
  await h.flush(0);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].classIds, ['subject-yoga', 'subject-boxing']);
});

test('changing a schedule subject filters coaches and clears the previous selection', async () => {
  const api = async (url) => {
    if (url.startsWith('/classes?'))
      return {
        data: [
          { id: 'class-a', name: 'Yoga', isActive: true },
          { id: 'class-b', name: 'Boxing', isActive: true },
          { id: 'class-empty', name: 'Pilates', isActive: true },
        ],
      };
    if (url.startsWith('/class-schedules?')) return { data: [] };
    if (url.startsWith('/trainers?'))
      return [
        {
          id: 'coach-a',
          fullName: 'Yoga Coach',
          specialties: [],
          qualifiedClasses: [{ id: 'class-a', isActive: true }],
        },
        {
          id: 'coach-b',
          fullName: 'Boxing Coach',
          specialties: [],
          qualifiedClasses: [{ id: 'class-b', isActive: true }],
        },
        {
          id: 'coach-legacy',
          fullName: 'Unmapped Coach',
          specialties: ['Yoga'],
        },
      ];
    throw Error('Unexpected request ' + url);
  };
  const h = harness('src/app/dashboard/schedule/page.tsx', api);
  let tree;
  for (let i = 0; i < 4; i++) {
    tree = h.render('default');
    await h.flush(0);
  }
  tree = h.render('default');
  nodes(tree)
    .find((n) => n.type === 'button' && text(n).trim() === 'Thêm ca học')
    .props.onClick();
  tree = h.render('default');
  const subjectSelect = () =>
    nodes(tree).find(
      (n) =>
        n.type === 'select' &&
        !nodes(n).some((c) => c.type === 'option' && c.props.value === 'ALL') &&
        nodes(n).some(
          (c) => c.type === 'option' && c.props.value === 'class-a',
        ),
    );
  const coachSelect = () =>
    nodes(tree).find(
      (n) =>
        n.type === 'select' &&
        nodes(n).some(
          (c) => c.type === 'option' && text(c) === 'Chọn HLV phụ trách bộ môn',
        ),
    );
  const values = () =>
    nodes(coachSelect())
      .filter((n) => n.type === 'option')
      .map((n) => n.props.value);
  assert.deepEqual(values(), ['', 'coach-a']);
  coachSelect().props.onChange({ target: { value: 'coach-a' } });
  tree = h.render('default');
  assert.equal(coachSelect().props.value, 'coach-a');
  subjectSelect().props.onChange({ target: { value: 'class-b' } });
  tree = h.render('default');
  assert.equal(coachSelect().props.value, '');
  assert.deepEqual(values(), ['', 'coach-b']);
  subjectSelect().props.onChange({ target: { value: 'class-empty' } });
  tree = h.render('default');
  assert.equal(
    values().some((value) => String(value).startsWith('coach-')),
    false,
  );
  assert.ok(text(coachSelect()).includes('Chưa có HLV được phân bộ môn này'));
});
