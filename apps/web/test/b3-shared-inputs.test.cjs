/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, nodes, text } = require('./helpers/component-harness.cjs');
test('shared member lookup debounces, rejects stale responses, preserves phone identity and clears results on edit', async () => {
  const calls = [];
  let finishOld;
  const changes = [];
  const api = (url, options) => {
    calls.push({ url, options });
    return url.includes('old')
      ? new Promise((resolve) => {
          finishOld = resolve;
        })
      : Promise.resolve({
          data: [
            { id: 'member-b', fullName: 'Đặng Minh', phone: '0901234567' },
          ],
        });
  };
  const h = harness('src/components/shared/member-combobox.tsx', api);
  const props = { value: null, onChange: (value) => changes.push(value) };
  let tree;
  const render = () => (tree = h.render('MemberCombobox', props));
  render();
  let input = nodes(tree).find((node) => node.type === 'input');
  input.props.onFocus({ currentTarget: { select() {} } });
  render();
  await h.flush(0);
  assert.equal(calls.length, 0);
  input = nodes(tree).find((node) => node.type === 'input');
  input.props.onChange({ target: { value: 'old' } });
  render();
  await h.flush(249);
  assert.equal(calls.length, 0);
  await h.flush(250);
  assert.equal(calls.length, 1);
  input = nodes(render()).find((node) => node.type === 'input');
  input.props.onChange({ target: { value: 'dang' } });
  render();
  await h.flush(250);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.signal.aborted, true);
  finishOld({
    data: [{ id: 'old', fullName: 'Wrong Old Member', phone: null }],
  });
  await h.flush(0);
  render();
  assert.doesNotMatch(text(tree), /Wrong Old Member/);
  assert.match(text(tree), /Đặng Minh/);
  assert.match(text(tree), /0901234567/);
  nodes(tree)
    .find((node) => node.type === 'button' && text(node).includes('Đặng Minh'))
    .props.onClick();
  assert.equal(changes.at(-1).id, 'member-b');
  props.value = changes.at(-1);
  render();
  input = nodes(tree).find((node) => node.type === 'input');
  assert.match(input.props.value, /Đặng Minh.*0901234567/);
  input.props.onChange({ target: { value: 'new' } });
  assert.equal(changes.at(-1), null);
  h.unmount();
});
test('date field displays DD/MM/YYYY while emitting ISO; invalid dates cannot leave a valid old value', () => {
  const h = harness('src/components/shared/date-field.tsx', () => {});
  const changes = [];
  let validity = '';
  const props = {
    value: '2028-02-29',
    onChange: (event) => changes.push(event.target.value),
  };
  let tree = h.render('DateField', props);
  assert.equal(tree.props.value, '29/02/2028');
  assert.equal(tree.props.placeholder, 'DD/MM/YYYY');
  const change = (value) =>
    tree.props.onChange({
      target: {
        value,
        setCustomValidity: (message) => {
          validity = message;
        },
      },
      currentTarget: { value },
    });
  change('31/02/2028');
  assert.ok(validity);
  assert.equal(changes.at(-1), '');
  change('02/04/2028');
  assert.equal(validity, '');
  assert.equal(changes.at(-1), '2028-04-02');
  change('29/02/2027');
  assert.ok(validity);
  assert.equal(changes.at(-1), '');
});

test('birthday numeric mask inserts slashes, bounds segments and allows deleting separators', () => {
  const h = harness('src/components/shared/date-field.tsx', () => {});
  const values = [];
  const props = {
    value: '',
    numericMask: true,
    onChange: (e) => values.push(e.target.value),
  };
  let tree = h.render('DateField', props);
  const change = (raw, inputType = 'insertText') => {
    const target = { value: raw, setCustomValidity() {} };
    tree.props.onChange({
      target,
      currentTarget: target,
      nativeEvent: { inputType },
    });
    tree = h.render('DateField', props);
    return tree.props.value;
  };
  assert.equal(change('1'), '1');
  assert.equal(change('10'), '10/');
  assert.equal(change('10/1'), '10/1');
  assert.equal(change('10/13'), '10/1');
  assert.equal(change('10/12'), '10/12/');
  assert.equal(change('10121998'), '10/12/1998');
  assert.equal(values.at(-1), '1998-12-10');
  assert.equal(change('101219989'), '10/12/1998');
  assert.equal(change('10', 'deleteContentBackward'), '10');
  assert.equal(change(''), '');
  assert.equal(change('34'), '');
  assert.equal(change('00'), '');
});
