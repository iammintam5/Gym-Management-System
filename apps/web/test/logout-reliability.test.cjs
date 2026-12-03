/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
function load(file, imports, globals = {}) {
  const exports = {};
  const code = ts.transpileModule(
    fs.readFileSync(path.join(__dirname, '../src', file), 'utf8'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText;
  vm.runInNewContext(code, {
    exports,
    require(name) {
      if (!(name in imports)) throw Error(name);
      return imports[name];
    },
    Headers,
    AbortController,
    ...globals,
  });
  return exports;
}
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
test('logout is single-flight and leaves the document within 1500ms even if revoke ignores abort', async () => {
  const actions = [],
    timers = new Map();
  let request;
  const auth = load(
    'services/sign-out.ts',
    {
      '@/lib/auth-tokens': {
        ACCESS_TOKEN_KEY: 'access',
        getToken: async () => 'private-token',
        clearTokens: () => actions.push('tokens'),
      },
      '@/stores/auth-store': {
        useAuthStore: {
          getState: () => ({ logout: () => actions.push('store') }),
        },
      },
      '@/services/api-client': {
        beginClientLogout: () => actions.push('fence'),
      },
    },
    {
      fetch: async (url, options) => {
        request = { url, ...options };
        return new Promise(() => {});
      },
      setTimeout: (fn, ms) => {
        assert.equal(ms, 1500);
        timers.set(1, fn);
        return 1;
      },
      clearTimeout: (id) => timers.delete(id),
      window: { location: { replace: (p) => actions.push(p) } },
    },
  );
  const pending = auth.signOut(() => actions.push('queries'));
  assert.equal(auth.signOut(), pending);
  while (!request) await Promise.resolve();
  assert.equal(request.url, '/api/gym/auth/logout');
  assert.equal(request.headers.Authorization, 'Bearer private-token');
  assert.equal(request.keepalive, true);
  timers.get(1)();
  await pending;
  assert.equal(request.signal.aborted, true);
  assert.deepEqual(actions, ['fence', 'tokens', 'queries', 'store', '/login']);
  assert.equal(timers.size, 0);
});
test('logout clears local state and hard-navigates when the network fails', async () => {
  let redirects = 0,
    cleared = 0;
  const auth = load(
    'services/sign-out.ts',
    {
      '@/lib/auth-tokens': {
        ACCESS_TOKEN_KEY: 'access',
        getToken: async () => 'token',
        clearTokens: () => cleared++,
      },
      '@/stores/auth-store': {
        useAuthStore: { getState: () => ({ logout: () => cleared++ }) },
      },
      '@/services/api-client': { beginClientLogout() {} },
    },
    {
      fetch: async () => {
        throw Error('offline');
      },
      setTimeout,
      clearTimeout,
      window: {
        location: {
          replace: (p) => {
            assert.equal(p, '/login');
            redirects++;
          },
        },
      },
    },
  );
  await auth.signOut();
  assert.equal(cleared, 2);
  assert.equal(redirects, 1);
});
function apiRuntime(fetch) {
  const tokens = new Map([
      ['accessToken', 'old-access'],
      ['refreshToken', 'old-refresh'],
    ]),
    writes = [];
  const api = load(
    'services/api-client.ts',
    {
      '@/lib/auth-tokens': {
        ACCESS_TOKEN_KEY: 'accessToken',
        REFRESH_TOKEN_KEY: 'refreshToken',
        getToken: async (key) => tokens.get(key),
        setToken: (key, value) => {
          writes.push(key);
          tokens.set(key, value);
        },
        clearTokens: () => tokens.clear(),
      },
      '@/stores/auth-store': {
        useAuthStore: { getState: () => ({ logout() {} }) },
      },
    },
    { fetch, FormData, window: { location: {} } },
  );
  return { ...api, tokens, writes };
}
test('a refresh finishing after logout cannot restore cookies or retry the protected request', async () => {
  const refresh = deferred();
  let started = false,
    requests = 0;
  const api = apiRuntime(async (url) => {
    if (url.endsWith('/auth/refresh')) {
      started = true;
      return refresh.promise;
    }
    requests++;
    return Response.json({}, { status: 401 });
  });
  const request = api.apiClient.get('/members/me');
  const rejected = assert.rejects(request, /Phiên đăng nhập đã kết thúc/);
  while (!started) await Promise.resolve();
  api.beginClientLogout();
  api.tokens.clear();
  refresh.resolve(
    Response.json({ accessToken: 'late-access', refreshToken: 'late-refresh' }),
  );
  await rejected;
  assert.equal(api.tokens.size, 0);
  assert.equal(api.writes.length, 0);
  assert.equal(requests, 1);
  await assert.rejects(
    api.apiClient.get('/members/me'),
    /Phiên đăng nhập đã kết thúc/,
  );
});
test('a profile body that resolves after logout cannot repopulate the auth shell', async () => {
  const body = deferred();
  let reading = false;
  const api = apiRuntime(async () => ({
    ok: true,
    status: 200,
    json: () => {
      reading = true;
      return body.promise;
    },
  }));
  const request = api.apiClient.get('/auth/me', { skipCache: true });
  const rejected = assert.rejects(request, /Phiên đăng nhập đã kết thúc/);
  while (!reading) await Promise.resolve();
  api.beginClientLogout();
  body.resolve({ id: 'old-user' });
  await rejected;
});
