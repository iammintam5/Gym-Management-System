require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout, clearTimeout } = require('node:timers');
const { setTimeout: sleep } = require('node:timers/promises');
const { ReadableStream } = require('node:stream/web');
const { spawnSync } = require('node:child_process');
const { createHash, createHmac, randomUUID } = require('node:crypto');
const sharp = require('sharp');
const { ConfigService } = require('@nestjs/config');
const {
  FACE_ENROLLMENT_MODEL_SPEC,
  FaceEnrollmentStatus,
  FaceMigrationConsentStatus,
  FaceMigrationDryRunDisposition,
  FaceMigrationDryRunReasonCode,
  FaceMigrationModelSuitability,
  FaceStorageErrorCode,
} = require('@gym/contracts');
const {
  createPrivateFaceStorageFromConfig,
} = require('../dist/modules/face-recognition/face-recognition.module');
const {
  resolvePrivateFaceStorageConfig,
} = require('../dist/modules/face-recognition/storage/private-face-storage.config');
const {
  SupabasePrivateStorageAdapter,
} = require('../dist/modules/face-recognition/storage/supabase-private-storage.adapter');
const {
  InMemoryPrivateFaceStorageAdapter,
} = require('../dist/modules/face-recognition/storage/in-memory-private-storage.adapter');
const {
  buildOwnedEnrollmentSampleKey,
} = require('../dist/modules/face-recognition/v2/face-v2-domain.helpers');
const {
  createFixtureDryRunDataSource,
  runFaceMigrationDryRunAudit,
} = require('../dist/modules/face-recognition/migration/face-migration-dry-run.service');

async function makeSampleJpegBuffer(
  width = 360,
  height = 480,
  color = '#445566',
) {
  return sharp({
    create: { width, height, channels: 3, background: color },
  })
    .jpeg({ quality: 82 })
    .toBuffer();
}

/**
 * Localhost-only (127.0.0.1) mock Supabase Storage v1 HTTP server fixture.
 * Never opens external sockets or makes outbound requests.
 */
async function startMockSupabaseStorageServer(options = {}) {
  const expectedSecret = options.serviceRoleKey;
  const signingSecret = options.signingSecret ?? 'mock-sign-secret';
  const state = {
    bucketExists: options.bucketExists ?? true,
    bucketPublic: options.bucketPublic ?? false,
    bucketName: options.bucketName ?? 'face-enrollments-private',
    returnPublicUrlOnSign: false,
    returnCrossOriginOnSign: false,
    stallNextMs: 0,
    failNextStatus: null,
    objects: new Map(),
    bucketCreateAttempts: 0,
    receivedPaths: [],
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    state.receivedPaths.push(`${req.method} ${url.pathname}`);

    if (state.stallNextMs > 0) {
      const waitMs = state.stallNextMs;
      state.stallNextMs = 0;
      await sleep(waitMs);
    }

    // Signed URL object download route (uses query token, not service role key)
    if (
      req.method === 'GET' &&
      url.pathname.startsWith('/storage/v1/object/sign/')
    ) {
      const token = url.searchParams.get('token') || '';
      try {
        const claims = JSON.parse(
          Buffer.from(token, 'base64url').toString('utf8'),
        );
        const expectedSig = createHmac('sha256', signingSecret)
          .update(`${claims.bucket}\n${claims.key}\n${claims.exp}`)
          .digest('hex');
        if (claims.sig !== expectedSig || Date.now() > claims.exp) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({ statusCode: '403', error: 'Invalid token' }),
          );
          return;
        }
        const stored = state.objects.get(`${claims.bucket}:${claims.key}`);
        if (!stored) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ statusCode: '404', message: 'Not found' }));
          return;
        }
        res.writeHead(200, { 'content-type': stored.contentType });
        res.end(stored.body);
        return;
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ statusCode: '400', error: 'Malformed token' }),
        );
        return;
      }
    }

    // Verify server-only credentials on management/object endpoints
    const authHeader = req.headers['authorization'];
    const apiKey = req.headers['apikey'];
    if (
      authHeader !== `Bearer ${expectedSecret}` ||
      apiKey !== expectedSecret
    ) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ statusCode: '401', message: 'Unauthorized' }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/storage/v1/bucket') {
      state.bucketCreateAttempts += 1;
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Bucket creation forbidden' }));
      return;
    }

    if (state.failNextStatus !== null) {
      const code = state.failNextStatus;
      state.failNextStatus = null;
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          statusCode: String(code),
          message: `Upstream failed (echo secret ${expectedSecret} should be redacted)`,
        }),
      );
      return;
    }

    // GET /storage/v1/bucket/:bucketId
    if (
      req.method === 'GET' &&
      url.pathname.startsWith('/storage/v1/bucket/')
    ) {
      const requestedBucket = decodeURIComponent(
        url.pathname.slice('/storage/v1/bucket/'.length),
      );
      if (!state.bucketExists || requestedBucket !== state.bucketName) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ statusCode: '404', message: 'Bucket not found' }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: state.bucketName,
          name: state.bucketName,
          public: state.bucketPublic,
        }),
      );
      return;
    }

    // POST /storage/v1/object/sign/:bucket/*
    if (
      req.method === 'POST' &&
      url.pathname.startsWith('/storage/v1/object/sign/')
    ) {
      const rest = url.pathname.slice('/storage/v1/object/sign/'.length);
      const slash = rest.indexOf('/');
      const bucket = decodeURIComponent(rest.slice(0, slash));
      const key = rest
        .slice(slash + 1)
        .split('/')
        .map(decodeURIComponent)
        .join('/');

      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

      if (!state.objects.has(`${bucket}:${key}`)) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ statusCode: '404', message: 'Object not found' }),
        );
        return;
      }

      if (state.returnPublicUrlOnSign) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            signedURL: `/object/public/${encodeURIComponent(bucket)}/${rest.slice(slash + 1)}`,
          }),
        );
        return;
      }

      if (state.returnCrossOriginOnSign) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            signedURL: `https://evil.example.invalid/storage/v1/object/sign/${encodeURIComponent(bucket)}/${rest.slice(slash + 1)}?token=1234567890`,
          }),
        );
        return;
      }

      const exp = Date.now() + Number(body.expiresIn || 60) * 1000;
      const sig = createHmac('sha256', signingSecret)
        .update(`${bucket}\n${key}\n${exp}`)
        .digest('hex');
      const token = Buffer.from(
        JSON.stringify({ bucket, key, exp, sig }),
        'utf8',
      ).toString('base64url');

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          signedURL: `/object/sign/${encodeURIComponent(bucket)}/${rest.slice(slash + 1)}?token=${token}`,
        }),
      );
      return;
    }

    // POST or DELETE /storage/v1/object/:bucket/*
    if (url.pathname.startsWith('/storage/v1/object/')) {
      const rest = url.pathname.slice('/storage/v1/object/'.length);
      const slash = rest.indexOf('/');
      const bucket = decodeURIComponent(rest.slice(0, slash));
      const key = rest
        .slice(slash + 1)
        .split('/')
        .map(decodeURIComponent)
        .join('/');
      const mapKey = `${bucket}:${key}`;

      if (req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const rawBody = Buffer.concat(chunks);
        if (req.headers['x-upsert'] === 'false' && state.objects.has(mapKey)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              statusCode: '409',
              error: 'Duplicate',
              message: 'The resource already exists',
            }),
          );
          return;
        }
        state.objects.set(mapKey, {
          contentType:
            req.headers['content-type'] || 'application/octet-stream',
          body: rawBody,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ Key: `${bucket}/${key}` }));
        return;
      }

      if (req.method === 'DELETE') {
        if (!state.objects.has(mapKey)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({ statusCode: '404', message: 'Object not found' }),
          );
          return;
        }
        state.objects.delete(mapKey);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Successfully deleted' }));
        return;
      }
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unknown endpoint' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('P3 private storage configuration fails closed and protects legacy boot', async (t) => {
  await t.test(
    'missing config returns disabled adapter; legacy app boots while v2 storage returns 503',
    async () => {
      const adapter = createPrivateFaceStorageFromConfig(new ConfigService({}));
      assert.equal(adapter.providerKind, 'disabled');
      assert.equal(adapter.isAvailable(), false);
      assert.equal(adapter.configuredBucket, null);

      const jpeg = await makeSampleJpegBuffer();
      for (const call of [
        () => adapter.verifyBucketPrivacy(),
        () =>
          adapter.putObject({
            objectKey:
              'enrollments/v1/members/a/b/sample-1-abcdef0123456789.jpg',
            contentType: 'image/jpeg',
            body: jpeg,
          }),
        () =>
          adapter.createSignedReadUrl({
            objectKey:
              'enrollments/v1/members/a/b/sample-1-abcdef0123456789.jpg',
          }),
        () =>
          adapter.deleteObject({
            objectKey:
              'enrollments/v1/members/a/b/sample-1-abcdef0123456789.jpg',
          }),
      ]) {
        await assert.rejects(call, (err) => {
          assert.equal(err.getStatus(), 503);
          assert.equal(err.code, FaceStorageErrorCode.FACE_STORAGE_UNAVAILABLE);
          return true;
        });
      }
    },
  );

  await t.test(
    'rejects NEXT_PUBLIC secret leaks, production local-fake, HTTP non-localhost, and placeholder keys',
    () => {
      assert.throws(
        () =>
          resolvePrivateFaceStorageConfig(
            new ConfigService({
              NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY: 'leaked-secret-value',
            }),
          ),
        (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
      );

      assert.throws(
        () =>
          resolvePrivateFaceStorageConfig(
            new ConfigService({
              NODE_ENV: 'production',
              FACE_STORAGE_PROVIDER: 'local-fake',
            }),
          ),
        (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
      );

      assert.throws(
        () =>
          resolvePrivateFaceStorageConfig(
            new ConfigService({
              NODE_ENV: 'development',
              FACE_STORAGE_PROVIDER: 'supabase',
              FACE_STORAGE_SUPABASE_URL: 'http://example.invalid',
              FACE_STORAGE_SERVICE_ROLE_KEY: 's'.repeat(40),
            }),
          ),
        (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
      );

      assert.throws(
        () =>
          resolvePrivateFaceStorageConfig(
            new ConfigService({
              NODE_ENV: 'development',
              FACE_STORAGE_PROVIDER: 'supabase',
              FACE_STORAGE_SUPABASE_URL:
                'https://user:pass@project.supabase.co',
              FACE_STORAGE_SERVICE_ROLE_KEY: 's'.repeat(40),
            }),
          ),
        (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
      );

      assert.throws(
        () =>
          resolvePrivateFaceStorageConfig(
            new ConfigService({
              NODE_ENV: 'development',
              FACE_STORAGE_PROVIDER: 'supabase',
              FACE_STORAGE_SUPABASE_URL: 'https://project.supabase.co',
              FACE_STORAGE_SERVICE_ROLE_KEY:
                'replace-with-service-role-key-000000',
            }),
          ),
        (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
      );
    },
  );
});

test('P3 SDK-free SupabasePrivateStorageAdapter over localhost HTTP fixture', async (t) => {
  const testSecret = 'test_only_ephemeral_service_role_' + randomUUID();
  const mock = await startMockSupabaseStorageServer({
    serviceRoleKey: testSecret,
    bucketName: 'face-enrollments-private',
  });
  t.after(() => mock.close());

  const makeAdapter = (timeoutMs = 2000) => {
    const resolved = resolvePrivateFaceStorageConfig(
      new ConfigService({
        NODE_ENV: 'test',
        FACE_STORAGE_PROVIDER: 'supabase',
        FACE_STORAGE_SUPABASE_URL: mock.baseUrl,
        FACE_STORAGE_SERVICE_ROLE_KEY: testSecret,
        FACE_STORAGE_BUCKET: 'face-enrollments-private',
        FACE_STORAGE_SIGNED_URL_TTL_SECONDS: '60',
        FACE_STORAGE_REQUEST_TIMEOUT_MS: String(timeoutMs),
      }),
    );
    return new SupabasePrivateStorageAdapter(resolved);
  };

  const jpeg = await makeSampleJpegBuffer();
  const jpegSha = createHash('sha256').update(jpeg).digest('hex');

  await t.test(
    'fails closed when bucket is public or missing and never attempts bucket creation',
    async () => {
      mock.state.bucketPublic = true;
      const publicBucketAdapter = makeAdapter();
      await assert.rejects(
        () =>
          publicBucketAdapter.putObject({
            objectKey: buildOwnedEnrollmentSampleKey({
              memberId: randomUUID(),
              enrollmentAttemptId: randomUUID(),
              ordinal: 1,
            }),
            contentType: 'image/jpeg',
            body: jpeg,
          }),
        (err) =>
          err.code === FaceStorageErrorCode.FACE_STORAGE_BUCKET_NOT_PRIVATE,
      );

      mock.state.bucketPublic = false;
      mock.state.bucketExists = false;
      const missingBucketAdapter = makeAdapter();
      await assert.rejects(
        () => missingBucketAdapter.verifyBucketPrivacy(),
        (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_BUCKET_INVALID,
      );
      assert.equal(mock.state.bucketCreateAttempts, 0);
      mock.state.bucketExists = true;
    },
  );

  await t.test(
    'enforces bounded upload size, JPEG magic bytes, path encoding, signed URL validation, and idempotent delete',
    async () => {
      const adapter = makeAdapter();

      // Oversized > 512 KiB rejected before network
      const oversized = Buffer.concat([jpeg, Buffer.alloc(525_000, 0xaa)]);
      await assert.rejects(
        () =>
          adapter.putObject({
            objectKey:
              'enrollments/v1/members/m1/a1/sample-1-abcdef0123456789.jpg',
            contentType: 'image/jpeg',
            body: oversized,
          }),
        (err) =>
          err.code === FaceStorageErrorCode.FACE_STORAGE_PAYLOAD_TOO_LARGE,
      );

      // Non-JPEG magic bytes rejected
      const fakePng = Buffer.from(
        '89504e470d0a1a0a0000000d4948445200000010',
        'hex',
      );
      await assert.rejects(
        () =>
          adapter.putObject({
            objectKey:
              'enrollments/v1/members/m1/a1/sample-1-abcdef0123456789.jpg',
            contentType: 'image/jpeg',
            body: fakePng,
          }),
        (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_PAYLOAD_INVALID,
      );

      // Path traversal rejected
      for (const badKey of [
        '../secret.jpg',
        'enrollments/v1/../../etc/passwd',
        'enrollments/v1/%2e%2e/sample.jpg',
        'https://example.invalid/sample.jpg',
        '/leading-slash/sample.jpg',
      ]) {
        await assert.rejects(
          () =>
            adapter.putObject({
              objectKey: badKey,
              contentType: 'image/jpeg',
              body: jpeg,
            }),
          (err) =>
            err.code === FaceStorageErrorCode.FACE_STORAGE_OBJECT_KEY_INVALID,
        );
      }

      // Path segment encoding with reserved URL chars ('+', space, '#')
      const specialKey = 'enrollments/v1/folder+one/sub #two/sample 1.jpg';
      const putRes = await adapter.putObject({
        objectKey: specialKey,
        contentType: 'image/jpeg',
        body: jpeg,
        expectedSha256: jpegSha,
      });
      assert.equal(putRes.byteLength, jpeg.length);
      assert.equal(putRes.sha256, jpegSha);

      // Duplicate key rejected (x-upsert: false)
      await assert.rejects(
        () =>
          adapter.putObject({
            objectKey: specialKey,
            contentType: 'image/jpeg',
            body: jpeg,
          }),
        (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_OBJECT_CONFLICT,
      );

      // Signed URL issuance & fetch round-trip
      const signed = await adapter.createSignedReadUrl({
        objectKey: specialKey,
        expiresInSeconds: 30,
      });
      assert.ok(
        signed.signedUrl.includes('/object/sign/face-enrollments-private/'),
      );
      assert.equal(signed.signedUrl.includes('/object/public/'), false);

      const downloaded = await globalThis.fetch(signed.signedUrl);
      assert.equal(downloaded.status, 200);
      const downloadedBytes = Buffer.from(await downloaded.arrayBuffer());
      assert.deepEqual(downloadedBytes, jpeg);

      // Tampered signed URL rejected by server
      const tamperedParsed = new URL(signed.signedUrl);
      tamperedParsed.searchParams.set('token', 'tampered-invalid-token-value');
      const tamperedRes = await globalThis.fetch(tamperedParsed.toString());
      assert.equal(tamperedRes.status >= 400, true);

      // Public URL or cross-origin URL returned by upstream is rejected fail-closed
      mock.state.returnPublicUrlOnSign = true;
      await assert.rejects(
        () => adapter.createSignedReadUrl({ objectKey: specialKey }),
        (err) =>
          err.code === FaceStorageErrorCode.FACE_STORAGE_PUBLIC_URL_FORBIDDEN,
      );
      mock.state.returnPublicUrlOnSign = false;

      mock.state.returnCrossOriginOnSign = true;
      await assert.rejects(
        () => adapter.createSignedReadUrl({ objectKey: specialKey }),
        (err) =>
          err.code === FaceStorageErrorCode.FACE_STORAGE_PUBLIC_URL_FORBIDDEN,
      );
      mock.state.returnCrossOriginOnSign = false;

      // Delete once -> deleted:true; delete again -> idempotent alreadyAbsent:true
      const del1 = await adapter.deleteObject({ objectKey: specialKey });
      assert.deepEqual(del1, {
        bucket: 'face-enrollments-private',
        objectKey: specialKey,
        deleted: true,
        alreadyAbsent: false,
      });
      const del2 = await adapter.deleteObject({ objectKey: specialKey });
      assert.deepEqual(del2, {
        bucket: 'face-enrollments-private',
        objectKey: specialKey,
        deleted: false,
        alreadyAbsent: true,
      });
    },
  );

  await t.test(
    'enforces request timeout and redacts credentials from upstream error messages',
    async () => {
      const fastTimeoutAdapter = makeAdapter(1000);
      mock.state.stallNextMs = 1500;
      await assert.rejects(
        () => fastTimeoutAdapter.verifyBucketPrivacy(),
        (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_TIMEOUT,
      );

      const normalAdapter = makeAdapter(2000);
      await normalAdapter.verifyBucketPrivacy();
      mock.state.failNextStatus = 500;
      await assert.rejects(
        () =>
          normalAdapter.putObject({
            objectKey: buildOwnedEnrollmentSampleKey({
              memberId: randomUUID(),
              enrollmentAttemptId: randomUUID(),
              ordinal: 1,
            }),
            contentType: 'image/jpeg',
            body: jpeg,
          }),
        (err) => {
          assert.equal(
            err.code,
            FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
          );
          const serialized = JSON.stringify(err.getResponse()) + err.message;
          assert.equal(serialized.includes(testSecret), false);
          return true;
        },
      );
    },
  );

  await t.test(
    'InMemoryPrivateFaceStorageAdapter enforces signed URL expiry and bucket privacy',
    async () => {
      let clockMs = 1_700_000_000_000;
      const fake = new InMemoryPrivateFaceStorageAdapter({
        nowFn: () => clockMs,
      });
      const key = buildOwnedEnrollmentSampleKey({
        memberId: randomUUID(),
        enrollmentAttemptId: randomUUID(),
        ordinal: 1,
      });
      await fake.putObject({
        objectKey: key,
        contentType: 'image/jpeg',
        body: jpeg,
      });
      const signed = await fake.createSignedReadUrl({
        objectKey: key,
        expiresInSeconds: 30,
      });
      assert.deepEqual(
        fake.readViaSignedUrlForTest(signed.signedUrl, clockMs),
        jpeg,
      );
      clockMs += 31_000;
      assert.throws(
        () => fake.readViaSignedUrlForTest(signed.signedUrl, clockMs),
        (err) =>
          err.code === FaceStorageErrorCode.FACE_STORAGE_PUBLIC_URL_FORBIDDEN,
      );
    },
  );
});

test('P3 dry-run migration audit uses DI fixtures, never fetches URLs, never infers consent, and redacts sensitive fields', async () => {
  const validJpeg = await makeSampleJpegBuffer(360, 480);
  const validDataUri = `data:image/jpeg;base64,${validJpeg.toString('base64')}`;
  const validMd5 = createHash('md5').update(validDataUri).digest('hex');

  const tinyJpeg = await makeSampleJpegBuffer(64, 64);
  const tinyDataUri = `data:image/jpeg;base64,${tinyJpeg.toString('base64')}`;

  const memberIds = {
    validLegacy: '11111111-1111-4111-8111-111111111111',
    driftedLegacy: '22222222-2222-4222-8222-222222222222',
    externalUrl: '33333333-3333-4333-8333-333333333333',
    tinyImage: '44444444-4444-4444-8444-444444444444',
    noPhoto: '55555555-5555-4555-8555-555555555555',
    activeV2: '66666666-6666-4666-8666-666666666666',
    revokedV2: '77777777-7777-4777-8777-777777777777',
  };

  const fixtures = [
    {
      memberId: memberIds.validLegacy,
      isActive: true,
      idPhotoUrl: validDataUri,
      facePhotoVersion: validMd5,
      legacyDescriptor: {
        modelVersion: 'vladmandic-face-api-128d',
        photoVersion: validMd5,
        dimension: 128,
      },
      v2Enrollments: [],
    },
    {
      memberId: memberIds.driftedLegacy,
      isActive: false,
      idPhotoUrl: validDataUri,
      facePhotoVersion: '0'.repeat(32),
      legacyDescriptor: null,
      v2Enrollments: [],
    },
    {
      memberId: memberIds.externalUrl,
      isActive: true,
      idPhotoUrl:
        'https://untrusted-remote.example.invalid/member-secret.jpg?token=secret123',
      facePhotoVersion: null,
      legacyDescriptor: null,
      v2Enrollments: [],
    },
    {
      memberId: memberIds.tinyImage,
      isActive: true,
      idPhotoUrl: tinyDataUri,
      facePhotoVersion: null,
      legacyDescriptor: null,
      v2Enrollments: [],
    },
    {
      memberId: memberIds.noPhoto,
      isActive: true,
      idPhotoUrl: null,
      facePhotoVersion: null,
      legacyDescriptor: null,
      v2Enrollments: [],
    },
    {
      memberId: memberIds.activeV2,
      isActive: true,
      idPhotoUrl: validDataUri,
      facePhotoVersion: validMd5,
      legacyDescriptor: null,
      v2Enrollments: [
        {
          revision: 2,
          status: FaceEnrollmentStatus.ACTIVE,
          modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
          preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
          sampleCount: 3,
          consentAcceptedAt: '2026-11-28T05:00:00.000Z',
          revokedAt: null,
        },
      ],
    },
    {
      memberId: memberIds.revokedV2,
      isActive: true,
      idPhotoUrl: validDataUri,
      facePhotoVersion: validMd5,
      legacyDescriptor: null,
      v2Enrollments: [
        {
          revision: 1,
          status: FaceEnrollmentStatus.REVOKED,
          modelVersion: FACE_ENROLLMENT_MODEL_SPEC.modelVersion,
          preprocessVersion: FACE_ENROLLMENT_MODEL_SPEC.preprocessVersion,
          sampleCount: 3,
          consentAcceptedAt: '2026-11-28T04:00:00.000Z',
          revokedAt: '2026-11-28T05:10:00.000Z',
        },
      ],
    },
  ];

  const report = await runFaceMigrationDryRunAudit({
    dataSource: createFixtureDryRunDataSource(fixtures),
  });

  assert.equal(report.mode, 'DRY_RUN_ONLY');
  assert.equal(report.dataOrigin, 'LOCAL_FIXTURE');
  assert.equal(report.realMemberDataUsed, false);
  assert.equal(report.writesPerformed, 0);
  assert.equal(report.totals.totalMembersScanned, 7);
  assert.equal(report.totals.alreadyEnrolledV2, 1);
  assert.equal(report.totals.revokedDoNotBackfill, 1);
  assert.equal(report.totals.noLegacyPhoto, 1);
  assert.equal(report.totals.legacyPhotoUnusableRetakeRequired, 2);
  assert.equal(report.totals.needsConsentAndReview, 2);
  assert.equal(report.totals.modelSuitabilityUnassessed, 3);

  const byId = new Map(report.members.map((m) => [m.memberId, m]));
  const validLegacyItem = byId.get(memberIds.validLegacy);
  assert.equal(
    validLegacyItem.consentStatus,
    FaceMigrationConsentStatus.MISSING_EXPLICIT_CONSENT,
  );
  assert.equal(
    validLegacyItem.modelSuitability,
    FaceMigrationModelSuitability.UNASSESSED,
  );
  assert.equal(
    validLegacyItem.disposition,
    FaceMigrationDryRunDisposition.NEEDS_CONSENT_AND_REVIEW,
  );
  assert.equal(validLegacyItem.backfillEligibleNow, false);
  assert.ok(
    validLegacyItem.reasonCodes.includes(
      FaceMigrationDryRunReasonCode.LEGACY_DESCRIPTOR_128_INCOMPATIBLE_WITH_512,
    ),
  );
  assert.ok(
    validLegacyItem.reasonCodes.includes(
      FaceMigrationDryRunReasonCode.MODEL_SUITABILITY_UNASSESSED_NO_AI_RUNTIME,
    ),
  );

  const externalItem = byId.get(memberIds.externalUrl);
  assert.equal(externalItem.legacyPhotoSourceKind, 'EXTERNAL_URL_SKIPPED');
  assert.ok(
    externalItem.reasonCodes.includes(
      FaceMigrationDryRunReasonCode.EXTERNAL_URL_NOT_FETCHED,
    ),
  );

  // Ensure report JSON never leaks images, URLs, tokens, or vectors
  const reportJson = JSON.stringify(report);
  assert.equal(reportJson.includes('data:image'), false);
  assert.equal(reportJson.includes('untrusted-remote.example.invalid'), false);
  assert.equal(reportJson.includes('secret123'), false);

  // CLI script check: fixture succeeds, --apply and non-localhost DB fail closed
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-p3-dryrun-'));
  try {
    const fixtureFile = path.join(tmpDir, 'fixtures.json');
    fs.writeFileSync(fixtureFile, JSON.stringify(fixtures));
    const scriptPath = path.resolve(
      __dirname,
      '../dist/scripts/face-migration-dry-run.js',
    );

    const cliOk = spawnSync(
      process.execPath,
      [scriptPath, '--fixture', fixtureFile],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(cliOk.status, 0);
    const cliReport = JSON.parse(cliOk.stdout);
    assert.equal(cliReport.totals.totalMembersScanned, 7);

    const cliApplyBlocked = spawnSync(
      process.execPath,
      [scriptPath, '--fixture', fixtureFile, '--apply'],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.notEqual(cliApplyBlocked.status, 0);
    assert.match(cliApplyBlocked.stderr, /--apply is forbidden in P3/);

    const cliRemoteBlocked = spawnSync(
      process.execPath,
      [scriptPath, '--local-db'],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          DATABASE_URL:
            'postgresql://postgres:placeholder@db.project.supabase.co:5432/postgres',
        },
      },
    );
    assert.notEqual(cliRemoteBlocked.status, 0);
    assert.match(
      cliRemoteBlocked.stderr,
      /restricted to disposable 127\.0\.0\.1/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P3-R1 end-to-end bounded HTTP timeout, byte-limited body stream, active cancellation, and sanitized error bodies', async (t) => {
  const secretKey = 'r3_ephemeral_service_role_secret_' + randomUUID();
  const sampleKey = buildOwnedEnrollmentSampleKey({
    memberId: randomUUID(),
    enrollmentAttemptId: randomUUID(),
    ordinal: 1,
  });
  const jpeg = await makeSampleJpegBuffer();

  await t.test(
    'validates FACE_STORAGE_MAX_RESPONSE_BYTES configuration bounds',
    () => {
      for (const invalidBytes of ['1024', '999999', 'not-an-int']) {
        assert.throws(
          () =>
            resolvePrivateFaceStorageConfig(
              new ConfigService({
                NODE_ENV: 'test',
                FACE_STORAGE_PROVIDER: 'supabase',
                FACE_STORAGE_SUPABASE_URL: 'http://127.0.0.1:54321',
                FACE_STORAGE_SERVICE_ROLE_KEY: secretKey,
                FACE_STORAGE_MAX_RESPONSE_BYTES: invalidBytes,
              }),
            ),
          (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
        );
      }
    },
  );

  await t.test(
    'aborts headers-fast/body-stalled and never-ending streams within deadline with active socket cancellation',
    async () => {
      let mode = 'slow-body';
      let lastRequestClosed = false;
      const timers = new Set();

      const server = http.createServer((req, res) => {
        lastRequestClosed = false;
        res.on('close', () => {
          lastRequestClosed = true;
        });
        req.resume();

        if (
          req.url.startsWith('/storage/v1/bucket/') &&
          mode !== 'slow-body' &&
          mode !== 'never-ending'
        ) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'qa-private',
              name: 'qa-private',
              public: false,
            }),
          );
          return;
        }

        if (mode === 'slow-error-body') {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.flushHeaders();
          const timer = setTimeout(() => {
            timers.delete(timer);
            res.end(
              JSON.stringify({ message: `Delayed failure ${secretKey}` }),
            );
          }, 1500);
          timers.add(timer);
          return;
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.flushHeaders();
        if (mode === 'never-ending') {
          res.write('{"id":"qa-private",');
          return;
        }

        const timer = setTimeout(() => {
          timers.delete(timer);
          res.end(
            JSON.stringify({
              id: 'qa-private',
              name: 'qa-private',
              public: false,
            }),
          );
        }, 1500);
        timers.add(timer);
      });

      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      t.after(async () => {
        for (const timer of timers) clearTimeout(timer);
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      });

      const origin = `http://127.0.0.1:${server.address().port}`;
      const makeBoundedAdapter = (privacyCacheTtlMs = 0) =>
        new SupabasePrivateStorageAdapter({
          provider: 'supabase',
          enabled: true,
          bucket: 'qa-private',
          origin,
          storageApiBaseUrl: `${origin}/storage/v1`,
          serviceRoleKey: secretKey,
          signedUrlTtlSeconds: 60,
          requestTimeoutMs: 1000,
          maxResponseBytes: 8192,
          privacyCacheTtlMs,
        });

      // 1. Headers immediate, JSON body delayed 1500ms > 1000ms deadline
      mode = 'slow-body';
      const adapter1 = makeBoundedAdapter(0);
      const t0 = Date.now();
      await assert.rejects(
        () => adapter1.verifyBucketPrivacy(),
        (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_TIMEOUT,
      );
      const elapsed1 = Date.now() - t0;
      assert.equal(
        elapsed1 < 1400,
        true,
        `Expected <1400ms, got ${elapsed1}ms`,
      );
      await sleep(30);
      assert.equal(lastRequestClosed, true);

      // 2. Never-ending body stream actively cancelled on deadline
      mode = 'never-ending';
      const adapter2 = makeBoundedAdapter(0);
      const t1 = Date.now();
      await assert.rejects(
        () => adapter2.verifyBucketPrivacy(),
        (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_TIMEOUT,
      );
      const elapsed2 = Date.now() - t1;
      assert.equal(
        elapsed2 < 1400,
        true,
        `Expected <1400ms, got ${elapsed2}ms`,
      );
      await sleep(30);
      assert.equal(lastRequestClosed, true);

      // 3. Upstream 500 error body stalled past deadline on upload/delete/sign
      mode = 'slow-error-body';
      const adapter3 = makeBoundedAdapter(60_000);
      for (const op of [
        () =>
          adapter3.putObject({
            objectKey: sampleKey,
            contentType: 'image/jpeg',
            body: jpeg,
          }),
        () => adapter3.createSignedReadUrl({ objectKey: sampleKey }),
        () => adapter3.deleteObject({ objectKey: sampleKey }),
      ]) {
        const started = Date.now();
        await assert.rejects(
          op,
          (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_TIMEOUT,
        );
        assert.equal(Date.now() - started < 1400, true);
      }

      // 4. Custom Web ReadableStream verifies reader.cancel() is invoked (not uncancelled Promise.race)
      let readerCancelled = false;
      const customFetch = async () =>
        new globalThis.Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(Buffer.from('{"id":"qa-private",'));
            },
            cancel() {
              readerCancelled = true;
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      const customAdapter = new SupabasePrivateStorageAdapter(
        {
          provider: 'supabase',
          enabled: true,
          bucket: 'qa-private',
          origin: 'https://project.supabase.co',
          storageApiBaseUrl: 'https://project.supabase.co/storage/v1',
          serviceRoleKey: secretKey,
          signedUrlTtlSeconds: 60,
          requestTimeoutMs: 120,
          maxResponseBytes: 8192,
          privacyCacheTtlMs: 0,
        },
        customFetch,
      );
      await assert.rejects(
        () => customAdapter.verifyBucketPrivacy(),
        (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_TIMEOUT,
      );
      await sleep(20);
      assert.equal(readerCancelled, true);
    },
  );

  await t.test(
    'rejects declared and streamed oversize bodies, truncated/invalid JSON, mid-stream failures, and redacts error tokens',
    async () => {
      let behavior = 'healthy-bucket';
      let chunksEmitted = 0;

      const server = http.createServer((req, res) => {
        req.resume();
        if (
          req.url.startsWith('/storage/v1/bucket/') &&
          behavior !== 'oversize-content-length' &&
          behavior !== 'oversize-stream' &&
          behavior !== 'truncated-bucket-json' &&
          behavior !== 'mid-stream-destroy'
        ) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'qa-private',
              name: 'qa-private',
              public: false,
            }),
          );
          return;
        }

        if (behavior === 'oversize-content-length') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-length': '25000',
          });
          res.end('{"padding":"' + 'x'.repeat(24980) + '"}');
          return;
        }

        if (
          behavior === 'oversize-stream' ||
          behavior === 'oversize-error-stream'
        ) {
          chunksEmitted = 0;
          res.writeHead(behavior === 'oversize-error-stream' ? 500 : 200, {
            'content-type': 'application/json',
          });
          const writeMore = () => {
            if (res.destroyed || res.writableEnded) return;
            if (chunksEmitted >= 20) {
              res.end('"}');
              return;
            }
            chunksEmitted += 1;
            res.write(
              chunksEmitted === 1
                ? '{"pad":"' + 'a'.repeat(1500)
                : 'a'.repeat(1500),
            );
            setTimeout(writeMore, 10);
          };
          writeMore();
          return;
        }

        if (behavior === 'truncated-bucket-json') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"id":"qa-private","public":');
          return;
        }

        if (behavior === 'mid-stream-destroy') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.write('{"id":"qa-private"');
          setTimeout(() => res.destroy(), 15);
          return;
        }

        if (behavior === 'invalid-op-json') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('<html>unexpected gateway html</html>');
          return;
        }

        if (behavior === 'delete-204-empty') {
          res.writeHead(204);
          res.end();
          return;
        }

        if (behavior === 'leaky-500-error') {
          const fakeJwt =
            'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.c2lnbmF0dXJl';
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              statusCode: '500',
              message: `Err key=${secretKey} enc=${encodeURIComponent(secretKey)} Bearer ${secretKey} /object/sign/qa-private/x.jpg?token=signedSecret999 jwt=${fakeJwt}`,
            }),
          );
          return;
        }

        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ statusCode: '404', message: 'Not found' }));
      });

      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      t.after(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      });

      const origin = `http://127.0.0.1:${server.address().port}`;
      const makeAdapter = (privacyCacheTtlMs = 60_000) =>
        new SupabasePrivateStorageAdapter({
          provider: 'supabase',
          enabled: true,
          bucket: 'qa-private',
          origin,
          storageApiBaseUrl: `${origin}/storage/v1`,
          serviceRoleKey: secretKey,
          signedUrlTtlSeconds: 60,
          requestTimeoutMs: 2000,
          maxResponseBytes: 4096,
          privacyCacheTtlMs,
        });

      // Declared Content-Length > 4096
      behavior = 'oversize-content-length';
      await assert.rejects(
        () => makeAdapter(0).verifyBucketPrivacy(),
        (err) =>
          err.code === FaceStorageErrorCode.FACE_STORAGE_RESPONSE_TOO_LARGE,
      );

      // Streamed chunked body > 4096 aborts early without reading all 20 chunks
      behavior = 'oversize-stream';
      await assert.rejects(
        () => makeAdapter(0).verifyBucketPrivacy(),
        (err) =>
          err.code === FaceStorageErrorCode.FACE_STORAGE_RESPONSE_TOO_LARGE,
      );
      assert.equal(
        chunksEmitted <= 6,
        true,
        `Expected early stream stop, emitted ${chunksEmitted}`,
      );

      // Streamed oversize 500 error body on upload/sign/delete
      behavior = 'oversize-error-stream';
      const cachedAdapter = makeAdapter(60_000);
      for (const op of [
        () =>
          cachedAdapter.putObject({
            objectKey: sampleKey,
            contentType: 'image/jpeg',
            body: jpeg,
          }),
        () => cachedAdapter.createSignedReadUrl({ objectKey: sampleKey }),
        () => cachedAdapter.deleteObject({ objectKey: sampleKey }),
      ]) {
        await assert.rejects(
          op,
          (err) =>
            err.code === FaceStorageErrorCode.FACE_STORAGE_RESPONSE_TOO_LARGE,
        );
      }

      // Truncated bucket metadata JSON fails closed with FACE_STORAGE_BUCKET_INVALID
      behavior = 'truncated-bucket-json';
      await assert.rejects(
        () => makeAdapter(0).verifyBucketPrivacy(),
        (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_BUCKET_INVALID,
      );

      // Mid-stream socket reset normalizes to FACE_STORAGE_UPSTREAM_ERROR
      behavior = 'mid-stream-destroy';
      await assert.rejects(
        () => makeAdapter(0).verifyBucketPrivacy(),
        (err) => err.code === FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
      );

      // Invalid HTML/truncated JSON on 200 upload/sign/delete fails closed
      behavior = 'invalid-op-json';
      for (const op of [
        () =>
          cachedAdapter.putObject({
            objectKey: sampleKey,
            contentType: 'image/jpeg',
            body: jpeg,
          }),
        () => cachedAdapter.createSignedReadUrl({ objectKey: sampleKey }),
        () => cachedAdapter.deleteObject({ objectKey: sampleKey }),
      ]) {
        await assert.rejects(
          op,
          (err) =>
            err.code === FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
        );
      }

      // 204 empty delete confirmation remains valid
      behavior = 'delete-204-empty';
      const del204 = await cachedAdapter.deleteObject({ objectKey: sampleKey });
      assert.equal(del204.deleted, true);

      // Upstream 500 error bodies on upload, sign, and delete redact secrets, signed tokens, and JWTs
      behavior = 'leaky-500-error';
      for (const op of [
        () =>
          cachedAdapter.putObject({
            objectKey: sampleKey,
            contentType: 'image/jpeg',
            body: jpeg,
          }),
        () => cachedAdapter.createSignedReadUrl({ objectKey: sampleKey }),
        () => cachedAdapter.deleteObject({ objectKey: sampleKey }),
      ]) {
        await assert.rejects(op, (err) => {
          assert.equal(
            err.code,
            FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
          );
          const combined =
            JSON.stringify(err.getResponse()) + ' ' + err.message;
          assert.equal(combined.includes(secretKey), false);
          assert.equal(combined.includes('signedSecret999'), false);
          assert.equal(combined.includes('eyJhbGciOiJIUzI1NiJ9'), false);
          return true;
        });
      }
    },
  );
});
