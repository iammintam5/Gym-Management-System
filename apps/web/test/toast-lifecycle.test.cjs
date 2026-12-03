/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
test('toast tolerates a modal being disconnected before passive effects and during cleanup', () => {
  let effect;
  let calls = 0;
  const element = {
    isConnected: false,
    showPopover() {
      calls++;
    },
    hidePopover() {
      calls++;
    },
    matches() {
      return true;
    },
  };
  const source = ts.transpileModule(
    fs.readFileSync(
      path.join(__dirname, '../src/components/ui/toast.tsx'),
      'utf8',
    ) + '\nexport { ToastViewport as TestViewport };',
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText;
  const exports = {};
  vm.runInNewContext(source, {
    exports,
    require(name) {
      if (name === 'react')
        return {
          createContext: () => ({}),
          useRef: () => ({ current: element }),
          useEffect: (fn) => {
            effect = fn;
          },
        };
      if (name === 'react/jsx-runtime')
        return { jsx: () => ({}), jsxs: () => ({}) };
      return {};
    },
  });
  exports.TestViewport({ children: null, modalRoot: null });
  assert.doesNotThrow(() => effect());
  assert.equal(calls, 0);
  element.isConnected = true;
  exports.TestViewport({ children: null, modalRoot: null });
  const cleanup = effect();
  assert.equal(calls, 2);
  element.isConnected = false;
  assert.doesNotThrow(() => cleanup());
  assert.equal(calls, 2);
});
