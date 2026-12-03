/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const jsx = {
  jsx: (type, props) => ({ type, props }),
  jsxs: (type, props) => ({ type, props }),
};
function load(file, imports = {}) {
  const exports = {};
  const source = ts.transpileModule(
    fs.readFileSync(
      path.join(__dirname, '../src/components/shared', file),
      'utf8',
    ),
    {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
      },
    },
  ).outputText;
  vm.runInNewContext(source, {
    exports,
    require(name) {
      if (name === 'react/jsx-runtime') return jsx;
      if (name in imports) return imports[name];
      throw Error('Unexpected import ' + name);
    },
  });
  return exports;
}
function expand(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(expand);
  if (typeof node.type === 'function') return expand(node.type(node.props));
  return {
    ...node,
    props: { ...node.props, children: expand(node.props?.children) },
  };
}
function nodes(tree) {
  if (!tree || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return [tree, ...nodes(tree.props?.children)];
}
test('all initial-load skeletons expose one accessible status and no interactive placeholders', () => {
  const { LoadingSkeleton } = load('loading-skeleton.tsx');
  for (const variant of [
    'field',
    'inline',
    'list',
    'detail',
    'profile',
    'cards',
    'table',
    'dashboard',
    'schedule',
  ]) {
    const tree = expand(LoadingSkeleton({ variant })),
      all = nodes(tree);
    assert.equal(
      all.filter((n) => n.props.role === 'status').length,
      1,
      variant,
    );
    assert.ok(
      all.some((n) => n.props['aria-hidden'] === 'true'),
      variant,
    );
    assert.ok(
      !all.some((n) => ['input', 'button', 'select'].includes(n.type)),
      variant,
    );
    assert.ok(
      all.some((n) => n.props.className?.includes('motion-safe:animate-pulse')),
      variant,
    );
  }
});
test('data state shows skeleton only before data, preserves content on refresh, and retains retry errors', () => {
  const skeleton = { LoadingSkeleton: 'LoadingSkeleton' };
  const { DataState } = load('data-state.tsx', {
    './loading-skeleton': skeleton,
    'lucide-react': { AlertCircle: 'AlertCircle', RefreshCw: 'RefreshCw' },
    '@/components/ui/button': { Button: 'Button' },
  });
  assert.equal(
    DataState({ loading: true, variant: 'profile' }).type,
    'LoadingSkeleton',
  );
  assert.equal(
    DataState({ loading: true, variant: 'profile' }).props.variant,
    'profile',
  );
  for (const options of [
    { loading: true, hasData: true },
    { refreshing: true, hasData: true },
  ]) {
    const tree = DataState(options);
    assert.equal(tree.props.role, 'status');
    assert.ok(!nodes(tree).some((n) => n.type === 'LoadingSkeleton'));
  }
  let retries = 0;
  const error = DataState({
    error: 'Không thể tải dữ liệu',
    onRetry: () => retries++,
  });
  assert.equal(error.props.role, 'alert');
  nodes(error)
    .find((n) => n.type === 'Button')
    .props.onClick();
  assert.equal(retries, 1);
  assert.equal(DataState({ loading: false }), null);
});
