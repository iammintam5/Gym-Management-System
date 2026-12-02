import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  FACE_ENROLLMENT_SAMPLE_RULES,
  FACE_STORAGE_RETENTION_POLICY,
  FaceStorageErrorCode,
} from '@gym/contracts';
import {
  assertValidStorageBucketName,
  encodeStorageObjectPath,
  validateJpegSampleBytes,
} from '../v2/face-v2-domain.helpers';
import {
  FaceStorageException,
  type CreateSignedReadUrlInput,
  type DeletePrivateFaceObjectInput,
  type DeletePrivateFaceObjectResult,
  type PrivateBucketVerificationResult,
  type PrivateFaceStoragePort,
  type PutPrivateFaceObjectInput,
  type PutPrivateFaceObjectResult,
  type SignedReadUrlResult,
} from './private-face-storage.interface';

interface StoredFakeObject {
  bucket: string;
  objectKey: string;
  contentType: 'image/jpeg';
  body: Buffer;
  byteLength: number;
  sha256: string;
  uploadedAt: string;
}

export interface InMemoryPrivateStorageOptions {
  bucket?: string;
  signedUrlTtlSeconds?: number;
  signingSecret?: string;
  bucketIsPublic?: boolean;
  nowFn?: () => number;
}

/**
 * Deterministic in-memory private storage fake for unit, migration, and rollback tests.
 * Enforces identical private-bucket, JPEG/size, no-overwrite, and expiring signed-URL invariants
 * without making any external network or Supabase calls.
 */
export class InMemoryPrivateFaceStorageAdapter implements PrivateFaceStoragePort {
  readonly providerKind = 'local-fake' as const;
  readonly configuredBucket: string;

  private readonly objects = new Map<string, StoredFakeObject>();
  private readonly signedUrlTtlSeconds: number;
  private readonly signingSecret: string;
  private readonly nowFn: () => number;
  private bucketIsPublic: boolean;
  private failPutCount = 0;
  private failSignCount = 0;
  private failDeleteCount = 0;

  constructor(options: InMemoryPrivateStorageOptions = {}) {
    const bucket = options.bucket ?? 'face-enrollments-private';
    assertValidStorageBucketName(bucket);
    this.configuredBucket = bucket;
    this.signedUrlTtlSeconds =
      options.signedUrlTtlSeconds ??
      FACE_STORAGE_RETENTION_POLICY.defaultSignedUrlTtlSeconds;
    this.signingSecret =
      options.signingSecret ?? 'local-fake-only-signing-key-not-for-prod';
    this.bucketIsPublic = options.bucketIsPublic ?? false;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  isAvailable(): boolean {
    return true;
  }

  setBucketPublicForTest(isPublic: boolean): void {
    this.bucketIsPublic = isPublic;
  }

  injectPutFailuresForTest(count: number): void {
    this.failPutCount = Math.max(0, count);
  }

  injectSignFailuresForTest(count: number): void {
    this.failSignCount = Math.max(0, count);
  }

  injectDeleteFailuresForTest(count: number): void {
    this.failDeleteCount = Math.max(0, count);
  }

  hasObjectForTest(objectKey: string, bucket = this.configuredBucket): boolean {
    return this.objects.has(`${bucket}:${objectKey}`);
  }

  listObjectKeysForTest(bucket = this.configuredBucket): string[] {
    const prefix = `${bucket}:`;
    return [...this.objects.keys()]
      .filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length))
      .sort();
  }

  private assertConfiguredBucket(bucket?: string): string {
    const resolved = bucket ?? this.configuredBucket;
    if (resolved !== this.configuredBucket) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_BUCKET_INVALID,
        'Requested bucket does not match configured private bucket.',
        400,
      );
    }
    return resolved;
  }

  async verifyBucketPrivacy(): Promise<PrivateBucketVerificationResult> {
    if (this.bucketIsPublic) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_BUCKET_NOT_PRIVATE,
        'Configured fake face storage bucket is marked public; failing closed.',
        503,
      );
    }
    return {
      bucket: this.configuredBucket,
      isPrivate: true,
      verifiedAt: new Date(this.nowFn()).toISOString(),
    };
  }

  async putObject(
    input: PutPrivateFaceObjectInput,
  ): Promise<PutPrivateFaceObjectResult> {
    const bucket = this.assertConfiguredBucket(input.bucket);
    await this.verifyBucketPrivacy();

    if (input.contentType !== FACE_ENROLLMENT_SAMPLE_RULES.allowedContentType) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_PAYLOAD_INVALID,
        `Only ${FACE_ENROLLMENT_SAMPLE_RULES.allowedContentType} uploads are permitted.`,
        400,
      );
    }

    encodeStorageObjectPath(input.objectKey);
    const { byteLength, sha256 } = validateJpegSampleBytes(
      input.body,
      input.expectedSha256,
    );

    if (this.failPutCount > 0) {
      this.failPutCount -= 1;
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
        'Simulated private storage upload failure.',
        503,
      );
    }

    const mapKey = `${bucket}:${input.objectKey}`;
    if (this.objects.has(mapKey)) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_OBJECT_CONFLICT,
        'Object key already exists in fake private storage.',
        409,
      );
    }

    const uploadedAt = new Date(this.nowFn()).toISOString();
    this.objects.set(mapKey, {
      bucket,
      objectKey: input.objectKey,
      contentType: 'image/jpeg',
      body: Buffer.from(input.body),
      byteLength,
      sha256,
      uploadedAt,
    });

    return {
      bucket,
      objectKey: input.objectKey,
      byteLength,
      sha256,
      contentType: 'image/jpeg',
      uploadedAt,
    };
  }

  async createSignedReadUrl(
    input: CreateSignedReadUrlInput,
  ): Promise<SignedReadUrlResult> {
    const bucket = this.assertConfiguredBucket(input.bucket);
    await this.verifyBucketPrivacy();

    const encodedPath = encodeStorageObjectPath(input.objectKey);
    const expiresInSeconds = input.expiresInSeconds ?? this.signedUrlTtlSeconds;

    if (
      !Number.isInteger(expiresInSeconds) ||
      expiresInSeconds < FACE_STORAGE_RETENTION_POLICY.minSignedUrlTtlSeconds ||
      expiresInSeconds > FACE_STORAGE_RETENTION_POLICY.maxSignedUrlTtlSeconds
    ) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
        'Invalid signed URL TTL.',
        400,
      );
    }

    if (this.failSignCount > 0) {
      this.failSignCount -= 1;
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
        'Simulated signed URL failure.',
        503,
      );
    }

    const mapKey = `${bucket}:${input.objectKey}`;
    if (!this.objects.has(mapKey)) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_OBJECT_NOT_FOUND,
        'Private object not found.',
        404,
      );
    }

    const expiresAtMs = this.nowFn() + expiresInSeconds * 1000;
    const sig = this.signToken(bucket, input.objectKey, expiresAtMs);
    const token = Buffer.from(
      JSON.stringify({ b: bucket, k: input.objectKey, exp: expiresAtMs, sig }),
      'utf8',
    ).toString('base64url');
    const encodedBucket = encodeURIComponent(bucket);

    return {
      bucket,
      objectKey: input.objectKey,
      signedUrl: `https://local-fake-storage.invalid/storage/v1/object/sign/${encodedBucket}/${encodedPath}?token=${token}`,
      expiresInSeconds,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  readViaSignedUrlForTest(signedUrl: string, atMs = this.nowFn()): Buffer {
    let parsed: URL;
    try {
      parsed = new URL(signedUrl);
    } catch {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_PUBLIC_URL_FORBIDDEN,
        'Malformed signed URL.',
        403,
      );
    }
    if (parsed.pathname.includes('/object/public/')) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_PUBLIC_URL_FORBIDDEN,
        'Public URL access forbidden.',
        403,
      );
    }
    const token = parsed.searchParams.get('token');
    if (!token) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_PUBLIC_URL_FORBIDDEN,
        'Missing signed URL token.',
        403,
      );
    }

    let decoded: { b?: string; k?: string; exp?: number; sig?: string };
    try {
      decoded = JSON.parse(
        Buffer.from(token, 'base64url').toString('utf8'),
      ) as {
        b?: string;
        k?: string;
        exp?: number;
        sig?: string;
      };
    } catch {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_PUBLIC_URL_FORBIDDEN,
        'Invalid signed URL token encoding.',
        403,
      );
    }

    if (
      typeof decoded.b !== 'string' ||
      typeof decoded.k !== 'string' ||
      typeof decoded.exp !== 'number' ||
      typeof decoded.sig !== 'string' ||
      decoded.b !== this.configuredBucket
    ) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_PUBLIC_URL_FORBIDDEN,
        'Invalid signed URL claims.',
        403,
      );
    }

    const expectedSig = this.signToken(decoded.b, decoded.k, decoded.exp);
    const sigBuf = Buffer.from(decoded.sig, 'hex');
    const expBuf = Buffer.from(expectedSig, 'hex');
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_PUBLIC_URL_FORBIDDEN,
        'Signed URL signature mismatch.',
        403,
      );
    }

    if (atMs > decoded.exp) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_PUBLIC_URL_FORBIDDEN,
        'Signed URL has expired.',
        403,
      );
    }

    const stored = this.objects.get(`${decoded.b}:${decoded.k}`);
    if (!stored) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_OBJECT_NOT_FOUND,
        'Object no longer exists.',
        404,
      );
    }
    return Buffer.from(stored.body);
  }

  async deleteObject(
    input: DeletePrivateFaceObjectInput,
  ): Promise<DeletePrivateFaceObjectResult> {
    const bucket = this.assertConfiguredBucket(input.bucket);
    await this.verifyBucketPrivacy();
    encodeStorageObjectPath(input.objectKey);

    if (this.failDeleteCount > 0) {
      this.failDeleteCount -= 1;
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
        'Simulated private storage delete failure.',
        503,
      );
    }

    const existed = this.objects.delete(`${bucket}:${input.objectKey}`);
    return {
      bucket,
      objectKey: input.objectKey,
      deleted: existed,
      alreadyAbsent: !existed,
    };
  }

  private signToken(bucket: string, key: string, exp: number): string {
    return createHmac('sha256', this.signingSecret)
      .update(`${bucket}\n${key}\n${exp}`)
      .digest('hex');
  }
}
