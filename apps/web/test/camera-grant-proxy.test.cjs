/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const ts = require('typescript');
const { NextRequest } = require('next/dist/server/web/spec-extension/request');
const contracts = require('@gym/contracts');

function loadProxyRoute() {
  const routePath = path.join(
    __dirname,
    '../src/app/api/gym/[...path]/route.ts',
  );
  const source = fs.readFileSync(routePath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  const mod = { exports: {} };
  vm.runInNewContext(
    transpiled,
    {
      exports: mod.exports,
      module: mod,
      require: (id) => {
        if (id === 'next/server') return { NextRequest };
        if (id === '@gym/contracts') return contracts;
        return require(id);
      },
      process,
      URL,
      Headers,
      Response,
      AbortSignal,
      fetch,
    },
    { filename: routePath },
  );
  return mod.exports;
}

test('Next proxy forwards bounded x-camera-grant alongside JWT Authorization and multipart boundary while dropping unknown headers', async (t) => {
  const captured = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      captured.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        rawBody: Buffer.concat(chunks),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const previousInternalUrl = process.env.API_INTERNAL_URL;
  process.env.API_INTERNAL_URL = `http://127.0.0.1:${port}/api`;
  t.after(async () => {
    if (previousInternalUrl === undefined) delete process.env.API_INTERNAL_URL;
    else process.env.API_INTERNAL_URL = previousInternalUrl;
    await new Promise((resolve) => server.close(resolve));
  });

  const route = loadProxyRoute();
  const syntheticGrant = `cg_${crypto.randomBytes(32).toString('base64url')}`;
  const syntheticJwt = 'eyJhbGciOiJIUzI1NiJ9.synthetic.signature';
  const jpegBytes = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    crypto.randomBytes(2048),
    Buffer.from([0xff, 0xd9]),
  ]);
  const expectedSha256 = crypto
    .createHash('sha256')
    .update(jpegBytes)
    .digest('hex');

  const form = new FormData();
  form.set('stationId', 'front-desk');
  form.set('requestId', 'req-proxy-0001');
  form.set(
    'frame',
    new Blob([jpegBytes], { type: 'image/jpeg' }),
    'capture.jpg',
  );

  const req = new NextRequest(
    new Request('https://192.168.1.10:3000/api/gym/checkins/camera/v2/scan', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${syntheticJwt}`,
        [contracts.CAMERA_GRANT_HEADER]: syntheticGrant,
        [contracts.CAMERA_MEASURE_HEADER]: '1',
        Accept: 'application/json',
        'X-Admin-Override': 'true',
        'X-Forwarded-For': '10.0.0.99',
        'X-Member-Id': 'spoofed-member-id',
        Cookie: 'session=should-not-forward',
      },
      body: form,
    }),
  );

  const res = await route.POST(req, {
    params: Promise.resolve({ path: ['checkins', 'camera', 'v2', 'scan'] }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(captured.length, 1);

  const upstream = captured[0];
  assert.equal(upstream.url, '/api/checkins/camera/v2/scan');
  assert.equal(upstream.headers.authorization, `Bearer ${syntheticJwt}`);
  assert.equal(upstream.headers[contracts.CAMERA_GRANT_HEADER], syntheticGrant);
  assert.equal(upstream.headers.accept, 'application/json');
  assert.equal(upstream.headers[contracts.CAMERA_MEASURE_HEADER], '1');
  assert.match(
    upstream.headers['content-type'],
    /^multipart\/form-data;\s*boundary=/i,
  );

  // Unknown / unrequested headers MUST be dropped
  assert.equal(upstream.headers['x-admin-override'], undefined);
  assert.equal(upstream.headers['x-forwarded-for'], undefined);
  assert.equal(upstream.headers['x-member-id'], undefined);
  assert.equal(upstream.headers.cookie, undefined);

  // Multipart binary body and boundary preserved byte-for-byte
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(
    upstream.headers['content-type'],
  );
  assert.ok(boundaryMatch);
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  assert.ok(upstream.rawBody.includes(Buffer.from(`--${boundary}`)));
  assert.ok(upstream.rawBody.includes(jpegBytes));
  const offset = upstream.rawBody.indexOf(jpegBytes);
  const forwardedSlice = upstream.rawBody.subarray(
    offset,
    offset + jpegBytes.length,
  );
  assert.equal(
    crypto.createHash('sha256').update(forwardedSlice).digest('hex'),
    expectedSha256,
  );

  // Oversized or malformed x-camera-grant header rejected at proxy with 400 before hitting upstream
  for (const invalidGrant of [
    '   ',
    'cg_' + 'A'.repeat(contracts.CAMERA_STATION_V2_RULES.maxGrantTokenLength),
    'cg_bad!chars$here',
  ]) {
    const badReq = new NextRequest(
      new Request(
        'https://192.168.1.10:3000/api/gym/checkins/camera/v2/phone/heartbeat',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${syntheticJwt}`,
            [contracts.CAMERA_GRANT_HEADER]: invalidGrant,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            stationId: 'front-desk',
            deviceId: 'device-0001',
          }),
        },
      ),
    );
    const badRes = await route.POST(badReq, {
      params: Promise.resolve({
        path: ['checkins', 'camera', 'v2', 'phone', 'heartbeat'],
      }),
    });
    assert.equal(badRes.status, 400);
    const badJson = await badRes.json();
    assert.equal(badJson.code, 'CAMERA_GRANT_INVALID');
  }

  assert.equal(
    captured.length,
    1,
    'Invalid grant headers must be rejected at proxy without forwarding upstream',
  );
});
test('server measurement flag is omitted unless the exact opt-in value is present', async (t) => {
  const captured = [];
  const server = http.createServer((req, res) => {
    req.resume();
    captured.push(req.headers);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const previous = process.env.API_INTERNAL_URL;
  process.env.API_INTERNAL_URL = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    if (previous === undefined) delete process.env.API_INTERNAL_URL;
    else process.env.API_INTERNAL_URL = previous;
    await new Promise((r) => server.close(r));
  });
  const route = loadProxyRoute();
  for (const flag of [undefined, '0', 'true', '1,1', '1x', 'A'.repeat(128)]) {
    const headers = { 'content-type': 'application/json' };
    if (flag !== undefined) headers[contracts.CAMERA_MEASURE_HEADER] = flag;
    const request = new NextRequest(
      'http://localhost/api/gym/checkins/camera/v2/scan',
      { method: 'POST', headers, body: '{}' },
    );
    const response = await route.POST(request, {
      params: Promise.resolve({ path: ['checkins', 'camera', 'v2', 'scan'] }),
    });
    assert.equal(response.status, 200);
    assert.equal(captured.at(-1)[contracts.CAMERA_MEASURE_HEADER], undefined);
  }
});
