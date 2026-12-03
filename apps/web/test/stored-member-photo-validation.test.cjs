/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path'),
  vm = require('node:vm'),
  ts = require('typescript');
const contracts = require('@gym/contracts');
const { harness, nodes, text } = require('./helpers/component-harness.cjs');
const moduleFile = path.join(
  __dirname,
  '../src/features/members/member-photo-flow.ts',
);
const exportsObject = {};
vm.runInNewContext(
  ts.transpileModule(fs.readFileSync(moduleFile, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText,
  {
    exports: exportsObject,
    module: { exports: exportsObject },
    require: () => contracts,
  },
);

test('opening a stored Base64 member photo, reopening the form and changing identity fields never runs face validation', async () => {
  const photo = 'data:image/jpeg;base64,AQIDBA==';
  const profile = {
    id: 'member-1',
    memberCode: 'MEM-52D48A95',
    fullName: 'Nguyễn Minh Tuấn',
    phone: '0946598723',
    idPhotoUrl: photo,
    isActive: true,
  };
  const calls = [],
    writes = [],
    probes = [];
  const api = async (url) => {
    calls.push(url);
    if (url.startsWith('/members/directory?'))
      return {
        data: [profile],
        subscriptions: [],
        meta: { total: 1, totalPages: 1 },
      };
    throw Error('Unexpected ' + url);
  };
  api.patch = async (url, payload) => {
    writes.push({ url, payload });
    return { ...profile, ...payload };
  };
  const h = harness('src/app/dashboard/staff/members/page.tsx', api, {
    memberPhotoFlow: exportsObject,
    photoValidator: {
      peek(src) {
        probes.push(src);
        return null;
      },
      async validate(src) {
        probes.push(src);
        return { valid: true, faceCount: 1 };
      },
    },
  });
  let tree;
  const render = () => (tree = h.render('default'));
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      render();
      await h.flush(1000);
    }
    return render();
  };
  await settle();
  const open = async () => {
    nodes(tree)
      .find((n) => n.type === 'button' && text(n).trim() === 'Sửa')
      .props.onClick();
    await settle();
  };
  await open();
  assert.ok(nodes(tree).some((n) => n.props?.src === photo));
  assert.equal(probes.length, 0);
  assert.ok(!text(tree).includes('Đang kiểm tra'));
  assert.ok(!text(tree).includes('Ảnh chụp rõ'));
  const modal = () =>
    nodes(tree).find(
      (n) =>
        n.type === 'StaffFormModal' &&
        n.props.title === 'Sửa thông tin hội viên',
    );
  modal().props.onClose();
  await settle();
  await open();
  assert.equal(probes.length, 0);
  nodes(tree)
    .find((n) => n.type === 'input' && n.props.value === profile.fullName)
    .props.onChange({ target: { value: 'Nguyễn Minh Tuấn Mới' } });
  await settle();
  await modal().props.onSubmit({ preventDefault() {} });
  await settle();
  assert.equal(probes.length, 0);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, '/members/member-1');
  assert.equal(writes[0].payload.fullName, 'Nguyễn Minh Tuấn Mới');
  assert.equal(writes[0].payload.idPhotoUrl, undefined);
  h.unmount();
});
