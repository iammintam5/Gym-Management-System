/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, nodes } = require('./helpers/component-harness.cjs');
test('Staff and Member cannot start administrative report requests or see financial controls', async () => {
  for (const role of ['STAFF', 'MEMBER', 'TRAINER']) {
    let calls = 0;
    const h = harness(
      'src/app/dashboard/reports/page.tsx',
      async () => {
        calls++;
        throw Error('Forbidden request');
      },
      { roles: [role] },
    );
    h.render('default');
    await h.flush();
    const tree = h.render('default');
    assert.equal(calls, 0);
    assert.match(
      nodes(tree).find((node) => node.type === 'DataState').props.error,
      /không có quyền/,
    );
    h.unmount();
  }
});
