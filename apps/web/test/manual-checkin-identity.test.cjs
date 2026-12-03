/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test'),
  assert = require('node:assert/strict');
const { harness, nodes, text } = require('./helpers/component-harness.cjs');
const component = 'src/features/checkins/manual-checkin-identity.tsx';
const person = (id) => ({
  id,
  fullName: 'Hội viên ' + id,
  phone: '0901234567',
});
const face = (id, extra = {}) => ({
  memberId: id,
  hasActiveV2Enrollment: true,
  latestRevokedAt: null,
  previewSignedUrl: 'https://private.invalid/' + id,
  previewExpiresAt: new Date(Date.now() + 60000).toISOString(),
  ...extra,
});
async function setup(api, member = person('a')) {
  const h = harness(component, api);
  let tree;
  const render = () => (tree = h.render('ManualCheckinIdentity', { member }));
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      render();
      await h.flush(0);
    }
    return render();
  };
  await settle();
  return {
    h,
    settle,
    render,
    get tree() {
      return tree;
    },
    setMember: (next) => {
      member = next;
    },
  };
}

test('manual identity loads one selected private portrait and never requests a roster or all member photos', async () => {
  const calls = [];
  const s = await setup(async (url) => {
    calls.push(url);
    return face('a');
  });
  assert.deepEqual(calls, ['/members/a/face-enrollment?includePreview=true']);
  assert.equal(
    nodes(s.tree).find((n) => n.type === 'MemberAvatar').props.src,
    'https://private.invalid/a',
  );
  assert.match(text(s.tree), /Ảnh nhận diện/);
  assert.match(text(s.tree), /Hội viên a/);
  s.h.unmount();
  const expired = await setup(async () =>
    face('a', { previewExpiresAt: '2020-01-01T00:00:00Z' }),
  );
  assert.equal(
    nodes(expired.tree).find((n) => n.type === 'MemberAvatar').props.src,
    null,
  );
  expired.h.unmount();
});

test('changing the selected member removes old portrait immediately and ignores late responses', async () => {
  let finish;
  const pending = new Promise((resolve) => (finish = resolve));
  const s = await setup(async (url) =>
    url.includes('/a/') ? pending : face('b'),
  );
  s.setMember(person('b'));
  s.render();
  assert.notEqual(
    nodes(s.tree).find((n) => n.type === 'MemberAvatar').props.src,
    'https://private.invalid/a',
  );
  await s.settle();
  assert.equal(
    nodes(s.tree).find((n) => n.type === 'MemberAvatar').props.src,
    'https://private.invalid/b',
  );
  finish(face('a'));
  await s.settle();
  assert.equal(
    nodes(s.tree).find((n) => n.type === 'MemberAvatar').props.src,
    'https://private.invalid/b',
  );
  s.h.unmount();
});

test('legacy portrait is fetched only for unenrolled members; revoked and failed previews never revive legacy images', async () => {
  const calls = [];
  const legacy = await setup(async (url) => {
    calls.push(url);
    return url.includes('face-enrollment')
      ? face('a', {
          hasActiveV2Enrollment: false,
          previewSignedUrl: null,
          previewExpiresAt: null,
        })
      : { id: 'a', idPhotoUrl: 'data:image/jpeg;base64,AQIDBA==' };
  });
  assert.equal(calls.length, 2);
  assert.equal(
    nodes(legacy.tree).find((n) => n.type === 'MemberAvatar').props.src,
    'data:image/jpeg;base64,AQIDBA==',
  );
  legacy.h.unmount();
  let requests = 0;
  const revoked = await setup(async () => {
    requests++;
    return face('a', {
      hasActiveV2Enrollment: false,
      latestRevokedAt: new Date().toISOString(),
      previewSignedUrl: null,
    });
  });
  assert.equal(requests, 1);
  assert.equal(
    nodes(revoked.tree).find((n) => n.type === 'MemberAvatar').props.src,
    null,
  );
  revoked.h.unmount();
  let fails = true;
  const failed = await setup(async () => {
    if (fails) throw Error('Offline');
    return face('a');
  });
  assert.match(text(failed.tree), /Chưa tải được ảnh/);
  assert.equal(
    nodes(failed.tree).find((n) => n.type === 'MemberAvatar').props.src,
    null,
  );
  fails = false;
  nodes(failed.tree)
    .find((n) => n.type === 'button')
    .props.onClick();
  await failed.settle();
  assert.equal(
    nodes(failed.tree).find((n) => n.type === 'MemberAvatar').props.src,
    'https://private.invalid/a',
  );
  failed.h.unmount();
});
