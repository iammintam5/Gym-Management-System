/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
function setup({ stored = null, dark = false, blocked = false } = {}) {
  const attributes = {};
  const classes = new Set();
  let current = stored;
  const listeners = new Map();
  const media = {
    matches: dark,
    addEventListener() {},
    removeEventListener() {},
  };
  const storage = {
    getItem() {
      if (blocked) throw Error('storage unavailable');
      return current;
    },
    setItem(key, value) {
      if (blocked) throw Error('storage unavailable');
      current = value;
    },
  };
  const document = {
    documentElement: {
      dataset: attributes,
      classList: {
        toggle(key, on) {
          if (on) classes.add(key);
          else classes.delete(key);
        },
      },
    },
    querySelector() {
      return null;
    },
  };
  const window = {
    localStorage: storage,
    matchMedia: () => media,
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) || []) fn(event);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
  const exports = {};
  const context = {
    exports,
    window,
    document,
    localStorage: storage,
    Event: class {
      constructor(type) {
        this.type = type;
      }
    },
  };
  const source = ts.transpileModule(
    fs.readFileSync(path.join(__dirname, '../src/lib/theme.ts'), 'utf8'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText;
  vm.runInNewContext(source, context);
  return {
    api: exports,
    context,
    attributes,
    classes,
    media,
    setStored(value) {
      current = value;
    },
    getStored() {
      return current;
    },
    window,
  };
}
test('first-paint uses only saved light or dark and defaults old system choices to dark', () => {
  for (const config of [
    { stored: 'light', dark: true, expected: 'light' },
    { stored: 'dark', dark: false, expected: 'dark' },
    { stored: 'system', dark: false, expected: 'dark' },
    { stored: null, dark: false, expected: 'dark' },
    { blocked: true, dark: false, expected: 'dark' },
  ]) {
    const h = setup(config);
    vm.runInNewContext(h.api.THEME_BOOTSTRAP_SCRIPT, h.context);
    assert.equal(h.attributes.theme, config.expected);
  }
});
test('toggle choices persist without following device preferences, even with storage blocked', () => {
  for (const blocked of [false, true]) {
    const h = setup({ blocked });
    h.api.setThemePreference('light');
    assert.equal(h.api.readThemePreference(), 'light');
    h.media.matches = true;
    h.api.applyThemePreference(h.api.readThemePreference());
    assert.equal(h.attributes.theme, 'light');
    h.api.setThemePreference('dark');
    assert.equal(h.attributes.theme, 'dark');
    assert.equal(h.api.isThemePreference('system'), false);
  }
});
test('cross-tab changes refresh the saved light or dark preference', () => {
  const h = setup({ stored: 'dark' });
  h.api.setThemePreference('light');
  h.setStored('dark');
  h.api.synchronizeStoredTheme();
  assert.equal(h.api.readThemePreference(), 'dark');
  assert.equal(h.attributes.theme, 'dark');
});
test('theme text and action palettes meet 4.5:1 contrast on their intended surfaces', () => {
  const css = fs.readFileSync(
    path.join(__dirname, '../src/app/globals.css'),
    'utf8',
  );
  const area = css.slice(css.indexOf('/* Appearance tokens:'));
  const lum = (hex) => {
    const rgb = hex
      .match(/\w\w/g)
      .map((v) => parseInt(v, 16) / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  };
  const contrast = (a, b) => {
    const x = lum(a),
      y = lum(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  for (const block of [
    area.slice(area.indexOf(':root {'), area.indexOf('.dark,')),
    area.slice(area.indexOf('.dark,'), area.indexOf('@theme inline')),
  ]) {
    const get = (name) => {
      const value = block
        .split('--' + name + ':')[1]
        ?.trim()
        .split(';')[0];
      assert.match(value ?? '', /^#[0-9a-f]{6}$/, name);
      return value.slice(1);
    };
    for (const name of [
      'foreground',
      'secondary-foreground',
      'muted-foreground',
      'subtle-foreground',
      'status-success',
      'status-danger',
      'status-warning',
      'status-info',
      'status-accent',
    ])
      assert.ok(contrast(get(name), get('background')) >= 4.5, name);
    assert.ok(
      contrast(get('primary'), get('primary-foreground')) >= 4.5,
      'primary action label',
    );
    assert.equal(get('brand'), 'ff5500', 'brand orange stays consistent');
    assert.equal(get('chart-1'), 'ff5500', 'charts use brand orange');
    assert.ok(
      contrast(get('sidebar-primary'), get('sidebar-primary-foreground')) >=
        4.5,
      'active navigation label',
    );
  }
});
