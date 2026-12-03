/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { harness, nodes, text } = require('./helpers/component-harness.cjs');
function walk(p) {
  return fs
    .readdirSync(p, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory() ? walk(path.join(p, e.name)) : [path.join(p, e.name)],
    );
}
test('solid action and selected surfaces never reuse page text colors with low contrast', () => {
  const root = path.resolve(__dirname, '../../..');
  const problems = [];
  for (const file of [
    ...walk(path.join(root, 'apps/web/src')),
    ...walk(path.join(root, 'packages/ui/src')),
  ].filter((p) => p.endsWith('.tsx'))) {
    const source = fs.readFileSync(file, 'utf8');
    const ast = ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    function visit(node) {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        [
          ts.SyntaxKind.TemplateHead,
          ts.SyntaxKind.TemplateMiddle,
          ts.SyntaxKind.TemplateTail,
        ].includes(node.kind)
      ) {
        const value = source.slice(node.getStart(ast), node.end);
        if (
          /(?:^|\s|['"`])bg-(?:foreground|black|white|primary|(?:emerald|green|blue|rose|red|orange|amber|yellow|violet|indigo)-[5-9]00)(?![\w/-])/.test(
            value,
          ) &&
          /\btext-(?:foreground|secondary-foreground|muted-foreground|subtle-foreground)\b/.test(
            value,
          )
        )
          problems.push(
            path.relative(root, file) +
              ':' +
              (ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1),
          );
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
  }
  assert.deepEqual(
    problems,
    [],
    'Use a selected surface or a contrast-safe action foreground: ' +
      problems.join(', '),
  );
});
test('package filters expose one selected state and preserve its appearance when changing filters', async () => {
  const api = async (url) => {
    if (url.startsWith('/reports/revenue')) return { byPlan: [] };
    return { data: [] };
  };
  const h = harness('src/app/dashboard/admin/page.tsx', api);
  h.render('default');
  await h.flush(0);
  for (const label of ['Tất cả', 'Đang mở bán', 'Ngừng bán']) {
    let tree = h.render('default');
    nodes(tree)
      .find((n) => n.type === 'button' && text(n).trim() === label)
      .props.onClick();
    tree = h.render('default');
    const filters = nodes(tree).filter(
      (n) =>
        n.type === 'button' &&
        ['Tất cả', 'Đang mở bán', 'Ngừng bán'].includes(text(n).trim()),
    );
    assert.equal(filters.filter((n) => n.props['aria-pressed']).length, 1);
    const active = filters.find((n) => n.props['aria-pressed']);
    assert.equal(text(active).trim(), label);
    assert.ok(active.props.className.includes('selection-active'));
    assert.ok(!active.props.className.includes('bg-foreground'));
  }
  h.unmount();
});
