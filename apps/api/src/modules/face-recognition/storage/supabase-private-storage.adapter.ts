import { performance } from 'node:perf_hooks';
import {
  FACE_ENROLLMENT_SAMPLE_RULES,
  FACE_STORAGE_RETENTION_POLICY,
  FaceStorageErrorCode,
} from '@gym/contracts';
import {
  encodeStorageObjectPath,
  validateJpegSampleBytes,
} from '../v2/face-v2-domain.helpers';
import type { SupabasePrivateFaceStorageConfig } from './private-face-storage.config';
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

export type FetchLike = typeof fetch;

interface SupabaseBucketMetadataResponse {
  id?: unknown;
  name?: unknown;
  public?: unknown;
}

interface SupabaseSignResponse {
  signedURL?: unknown;
  signedUrl?: unknown;
}

interface SupabaseErrorPayload {
  statusCode?: unknown;
  error?: unknown;
  message?: unknown;
}

interface BoundedHttpResponse {
  status: number;
  ok: boolean;
  bodyText: string;
}

type ParsedJsonObjectResult<T> = { ok: true; value: T } | { ok: false };

const TIMEOUT_ABORT_MARKER = 'FACE_STORAGE_REQUEST_TIMEOUT';
const OVERSIZE_ABORT_MARKER = 'FACE_STORAGE_RESPONSE_TOO_LARGE';

/**
 * SDK-free Supabase Storage v1 private object adapter using built-in Node fetch.
 * - Never auto-creates buckets.
 * - Fails closed unless bucket metadata explicitly confirms `public === false`.
 * - Enforces an end-to-end deadline covering HTTP headers AND full response body reading/parsing,
 *   active socket/stream cancellation (`AbortController` + `reader.cancel`), and a strict finite
 *   response-byte cap (`maxResponseBytes`, default 64 KiB) across metadata, upload, sign, delete,
 *   and upstream error payloads.
 * - Rejects public URLs, cross-origin redirects, path traversal, and oversized/non-JPEG payloads.
 * - Redacts service credentials and signed URL tokens from all thrown errors.
 */
export class SupabasePrivateStorageAdapter implements PrivateFaceStoragePort {
  readonly providerKind = 'supabase' as const;
  readonly configuredBucket: string;
  readonly maxResponseBytes: number;

  private verifiedPrivateUntilMs = 0;
  private lastVerifiedAtIso: string | null = null;

  constructor(
    private readonly config: SupabasePrivateFaceStorageConfig,
    private readonly fetchImpl: FetchLike = globalThis.fetch,
    private readonly nowFn: () => number = () => Date.now(),
  ) {
    this.configuredBucket = config.bucket;
    const configuredMaxBytes =
      config.maxResponseBytes ??
      FACE_STORAGE_RETENTION_POLICY.defaultMaxResponseBytes;
    if (
      !Number.isInteger(configuredMaxBytes) ||
      configuredMaxBytes < FACE_STORAGE_RETENTION_POLICY.minMaxResponseBytes ||
      configuredMaxBytes > FACE_STORAGE_RETENTION_POLICY.maxMaxResponseBytes
    ) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
        `maxResponseBytes must be an integer in [${FACE_STORAGE_RETENTION_POLICY.minMaxResponseBytes}, ${FACE_STORAGE_RETENTION_POLICY.maxMaxResponseBytes}].`,
        503,
      );
    }
    this.maxResponseBytes = configuredMaxBytes;
  }

  isAvailable(): boolean {
    return true;
  }

  private startOperationDeadline(): number {
    return performance.now() + this.config.requestTimeoutMs;
  }

  private assertConfiguredBucket(bucket?: string): string {
    const resolved = bucket ?? this.configuredBucket;
    if (resolved !== this.configuredBucket) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_BUCKET_INVALID,
        'Requested bucket does not match the configured private face storage bucket.',
        400,
      );
    }
    return resolved;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.config.serviceRoleKey}`,
      apikey: this.config.serviceRoleKey,
      ...extra,
    };
  }

  private stripControlCharacters(value: string): string {
    let out = '';
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      out += code <= 0x1f || code === 0x7f ? ' ' : value[i]!;
    }
    return out;
  }

  private sanitizeMessage(raw: string): string {
    const encodedSecret = encodeURIComponent(this.config.serviceRoleKey);
    const redacted = raw
      .split(this.config.serviceRoleKey)
      .join('[REDACTED]')
      .split(encodedSecret)
      .join('[REDACTED]')
      .replace(/token=[^&\s"'<>]+/gi, 'token=[REDACTED]')
      .replace(/\/object\/sign\/[^\s"'<>]+/gi, '/object/sign/[REDACTED]')
      .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
      .replace(/apikey\s*[:=]\s*[^\s"',;]+/gi, 'apikey=[REDACTED]')
      .replace(
        /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
        '[REDACTED_JWT]',
      );
    return this.stripControlCharacters(redacted)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
  }

  private createTimeoutException(): FaceStorageException {
    return new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_TIMEOUT,
      'Private storage provider request timed out.',
      503,
    );
  }

  private createOversizeResponseException(): FaceStorageException {
    return new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_RESPONSE_TOO_LARGE,
      `Private storage provider response exceeded maximum limit of ${this.maxResponseBytes} bytes.`,
      503,
    );
  }

  private isTimeoutAbort(
    controller: AbortController,
    error: unknown,
    deadlineMonoMs: number,
  ): boolean {
    if (performance.now() >= deadlineMonoMs) {
      return true;
    }
    if (controller.signal.aborted) {
      const reason = controller.signal.reason;
      if (reason instanceof Error && reason.message === OVERSIZE_ABORT_MARKER) {
        return false;
      }
      return true;
    }
    if (error instanceof Error) {
      return (
        error.name === 'AbortError' ||
        error.name === 'TimeoutError' ||
        error.message.includes(TIMEOUT_ABORT_MARKER)
      );
    }
    return false;
  }

  /**
   * Executes a single HTTP request with one unified deadline covering connection,
   * headers, and full response body stream consumption, bounded to `maxResponseBytes`
   * with active socket/reader cancellation and deterministic timer/reader cleanup.
   */
  private async executeBoundedRequest(
    url: string,
    init: RequestInit,
    deadlineMonoMs: number,
  ): Promise<BoundedHttpResponse> {
    const remainingMs = deadlineMonoMs - performance.now();
    if (remainingMs <= 0) {
      throw this.createTimeoutException();
    }

    const controller = new AbortController();
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let oversizeAborted = false;

    const onAbort = (): void => {
      if (activeReader) {
        void activeReader
          .cancel(controller.signal.reason)
          .catch(() => undefined);
      }
    };
    controller.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(
      () => controller.abort(new Error(TIMEOUT_ABORT_MARKER)),
      Math.max(1, Math.ceil(remainingMs)),
    );

    try {
      const response = await this.fetchImpl(url, {
        ...init,
        redirect: 'error',
        signal: controller.signal,
      });

      if (controller.signal.aborted || performance.now() >= deadlineMonoMs) {
        await response.body?.cancel().catch(() => undefined);
        throw this.createTimeoutException();
      }

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader !== null && contentLengthHeader.trim() !== '') {
        const declaredBytes = Number(contentLengthHeader);
        if (
          Number.isFinite(declaredBytes) &&
          declaredBytes > this.maxResponseBytes
        ) {
          oversizeAborted = true;
          await response.body
            ?.cancel(new Error(OVERSIZE_ABORT_MARKER))
            .catch(() => undefined);
          controller.abort(new Error(OVERSIZE_ABORT_MARKER));
          throw this.createOversizeResponseException();
        }
      }

      if (!response.body) {
        return {
          status: response.status,
          ok: response.ok,
          bodyText: '',
        };
      }

      activeReader = response.body.getReader();
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      while (true) {
        if (controller.signal.aborted || performance.now() >= deadlineMonoMs) {
          throw this.createTimeoutException();
        }

        const { done, value } = await activeReader.read();

        if (oversizeAborted) {
          throw this.createOversizeResponseException();
        }
        if (controller.signal.aborted || performance.now() >= deadlineMonoMs) {
          throw this.createTimeoutException();
        }

        if (done) {
          break;
        }

        if (value && value.byteLength > 0) {
          totalBytes += value.byteLength;
          if (totalBytes > this.maxResponseBytes) {
            oversizeAborted = true;
            await activeReader
              .cancel(new Error(OVERSIZE_ABORT_MARKER))
              .catch(() => undefined);
            controller.abort(new Error(OVERSIZE_ABORT_MARKER));
            throw this.createOversizeResponseException();
          }
          chunks.push(
            Buffer.from(value.buffer, value.byteOffset, value.byteLength),
          );
        }
      }

      const bodyText =
        chunks.length === 0
          ? ''
          : Buffer.concat(chunks, totalBytes).toString('utf8');

      return {
        status: response.status,
        ok: response.ok,
        bodyText,
      };
    } catch (error) {
      if (error instanceof FaceStorageException) {
        throw error;
      }
      if (oversizeAborted) {
        throw this.createOversizeResponseException();
      }
      if (this.isTimeoutAbort(controller, error, deadlineMonoMs)) {
        throw this.createTimeoutException();
      }
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
        'Private storage provider network or stream failure.',
        503,
      );
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
      if (activeReader) {
        try {
          activeReader.releaseLock();
        } catch {
          // Reader lock may already be released after cancel/close.
        }
      }
    }
  }

  private parseJsonObjectSafe<T extends object>(
    bodyText: string,
  ): ParsedJsonObjectResult<T> {
    const trimmed = bodyText.trim();
    if (!trimmed) {
      return { ok: false };
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        return { ok: false };
      }
      return { ok: true, value: parsed as T };
    } catch {
      return { ok: false };
    }
  }

  private extractUpstreamErrorReason(
    payload: SupabaseErrorPayload | null,
    status: number,
  ): string {
    const rawReason =
      typeof payload?.message === 'string' && payload.message.trim().length > 0
        ? payload.message
        : typeof payload?.error === 'string' && payload.error.trim().length > 0
          ? payload.error
          : `HTTP ${status}`;
    return this.sanitizeMessage(rawReason);
  }

  async verifyBucketPrivacy(): Promise<PrivateBucketVerificationResult> {
    return this.verifyBucketPrivacyInternal(this.startOperationDeadline());
  }

  private async verifyBucketPrivacyInternal(
    deadlineMonoMs: number,
  ): Promise<PrivateBucketVerificationResult> {
    const now = this.nowFn();
    if (now < this.verifiedPrivateUntilMs && this.lastVerifiedAtIso !== null) {
      return {
        bucket: this.configuredBucket,
        isPrivate: true,
        verifiedAt: this.lastVerifiedAtIso,
      };
    }

    // Reset cache before verification so any failure stays closed.
    this.verifiedPrivateUntilMs = 0;
    this.lastVerifiedAtIso = null;

    const encodedBucket = encodeURIComponent(this.configuredBucket);
    const url = `${this.config.storageApiBaseUrl}/bucket/${encodedBucket}`;
    const response = await this.executeBoundedRequest(
      url,
      {
        method: 'GET',
        headers: this.authHeaders({ Accept: 'application/json' }),
      },
      deadlineMonoMs,
    );

    if (response.status === 404 || response.status === 400) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_BUCKET_INVALID,
        'Configured private face storage bucket does not exist or is inaccessible.',
        503,
      );
    }

    if (!response.ok) {
      const errParsed = this.parseJsonObjectSafe<SupabaseErrorPayload>(
        response.bodyText,
      );
      const reason = this.extractUpstreamErrorReason(
        errParsed.ok ? errParsed.value : null,
        response.status,
      );
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
        `Private bucket verification failed (${reason}).`,
        503,
      );
    }

    const parsed = this.parseJsonObjectSafe<SupabaseBucketMetadataResponse>(
      response.bodyText,
    );
    const metadata = parsed.ok ? parsed.value : null;
    if (
      !metadata ||
      typeof metadata.public !== 'boolean' ||
      (metadata.name !== this.configuredBucket &&
        metadata.id !== this.configuredBucket)
    ) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_BUCKET_INVALID,
        'Storage provider returned malformed bucket metadata; failing closed.',
        503,
      );
    }

    if (metadata.public !== false) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_BUCKET_NOT_PRIVATE,
        'Configured face storage bucket is public; refusing all biometric storage operations.',
        503,
      );
    }

    const verifiedAt = new Date(now).toISOString();
    this.lastVerifiedAtIso = verifiedAt;
    this.verifiedPrivateUntilMs = now + this.config.privacyCacheTtlMs;

    return {
      bucket: this.configuredBucket,
      isPrivate: true,
      verifiedAt,
    };
  }

  async putObject(
    input: PutPrivateFaceObjectInput,
  ): Promise<PutPrivateFaceObjectResult> {
    const deadlineMonoMs = this.startOperationDeadline();
    const bucket = this.assertConfiguredBucket(input.bucket);
    if (input.contentType !== FACE_ENROLLMENT_SAMPLE_RULES.allowedContentType) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_PAYLOAD_INVALID,
        `Only ${FACE_ENROLLMENT_SAMPLE_RULES.allowedContentType} uploads are permitted.`,
        400,
      );
    }

    const encodedPath = encodeStorageObjectPath(input.objectKey);
    const { byteLength, sha256 } = validateJpegSampleBytes(
      input.body,
      input.expectedSha256,
    );

    await this.verifyBucketPrivacyInternal(deadlineMonoMs);

    const encodedBucket = encodeURIComponent(bucket);
    const url = `${this.config.storageApiBaseUrl}/object/${encodedBucket}/${encodedPath}`;
    const response = await this.executeBoundedRequest(
      url,
      {
        method: 'POST',
        headers: this.authHeaders({
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'private, no-store, max-age=0',
          'x-upsert': 'false',
        }),
        body: new Uint8Array(input.body),
      },
      deadlineMonoMs,
    );

    if (!response.ok) {
      const parsed = this.parseJsonObjectSafe<SupabaseErrorPayload>(
        response.bodyText,
      );
      const payload = parsed.ok ? parsed.value : null;
      const upstreamStatus = Number(payload?.statusCode ?? response.status);
      const rawReason =
        typeof payload?.message === 'string'
          ? payload.message
          : typeof payload?.error === 'string'
            ? payload.error
            : `HTTP ${response.status}`;

      if (
        response.status === 409 ||
        upstreamStatus === 409 ||
        /duplicate|already exists/i.test(rawReason)
      ) {
        throw new FaceStorageException(
          FaceStorageErrorCode.FACE_STORAGE_OBJECT_CONFLICT,
          'Private storage object key already exists (overwrite forbidden).',
          409,
        );
      }

      if (response.status === 413 || upstreamStatus === 413) {
        throw new FaceStorageException(
          FaceStorageErrorCode.FACE_STORAGE_PAYLOAD_TOO_LARGE,
          'Storage provider rejected object as too large.',
          413,
        );
      }

      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
        `Private object upload failed (${this.extractUpstreamErrorReason(payload, response.status)}).`,
        503,
      );
    }

    if (response.status !== 204) {
      const confirmation = this.parseJsonObjectSafe<Record<string, unknown>>(
        response.bodyText,
      );
      if (!confirmation.ok) {
        throw new FaceStorageException(
          FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
          'Storage provider returned malformed upload confirmation.',
          503,
        );
      }
    }

    return {
      bucket,
      objectKey: input.objectKey,
      byteLength,
      sha256,
      contentType: 'image/jpeg',
      uploadedAt: new Date(this.nowFn()).toISOString(),
    };
  }

  async createSignedReadUrl(
    input: CreateSignedReadUrlInput,
  ): Promise<SignedReadUrlResult> {
    const deadlineMonoMs = this.startOperationDeadline();
    const bucket = this.assertConfiguredBucket(input.bucket);
    const encodedPath = encodeStorageObjectPath(input.objectKey);
    const expiresInSeconds =
      input.expiresInSeconds ?? this.config.signedUrlTtlSeconds;

    if (
      !Number.isInteger(expiresInSeconds) ||
      expiresInSeconds < FACE_STORAGE_RETENTION_POLICY.minSignedUrlTtlSeconds ||
      expiresInSeconds > FACE_STORAGE_RETENTION_POLICY.maxSignedUrlTtlSeconds
    ) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
        `Signed URL TTL must be an integer in [${FACE_STORAGE_RETENTION_POLICY.minSignedUrlTtlSeconds}, ${FACE_STORAGE_RETENTION_POLICY.maxSignedUrlTtlSeconds}] seconds.`,
        400,
      );
    }

    await this.verifyBucketPrivacyInternal(deadlineMonoMs);

    const encodedBucket = encodeURIComponent(bucket);
    const url = `${this.config.storageApiBaseUrl}/object/sign/${encodedBucket}/${encodedPath}`;
    const response = await this.executeBoundedRequest(
      url,
      {
        method: 'POST',
        headers: this.authHeaders({
          'Content-Type': 'application/json',
          Accept: 'application/json',
        }),
        body: JSON.stringify({ expiresIn: expiresInSeconds }),
      },
      deadlineMonoMs,
    );

    const parsed = this.parseJsonObjectSafe<
      SupabaseSignResponse & SupabaseErrorPayload
    >(response.bodyText);
    const payload = parsed.ok ? parsed.value : null;

    if (!response.ok) {
      const upstreamStatus = Number(payload?.statusCode ?? response.status);
      if (
        response.status === 404 ||
        upstreamStatus === 404 ||
        (typeof payload?.message === 'string' &&
          /not found/i.test(payload.message))
      ) {
        throw new FaceStorageException(
          FaceStorageErrorCode.FACE_STORAGE_OBJECT_NOT_FOUND,
          'Private face object was not found for signed URL issuance.',
          404,
        );
      }

      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
        `Failed to create signed read URL (${this.extractUpstreamErrorReason(payload, response.status)}).`,
        503,
      );
    }

    const rawSigned =
      typeof payload?.signedURL === 'string'
        ? payload.signedURL
        : typeof payload?.signedUrl === 'string'
          ? payload.signedUrl
          : null;

    if (!rawSigned) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
        'Storage provider did not return a valid signed URL.',
        503,
      );
    }

    const resolvedUrl = this.resolveAndValidateSignedUrl(
      rawSigned,
      encodedBucket,
      encodedPath,
    );
    const now = this.nowFn();

    return {
      bucket,
      objectKey: input.objectKey,
      signedUrl: resolvedUrl,
      expiresInSeconds,
      expiresAt: new Date(now + expiresInSeconds * 1000).toISOString(),
    };
  }

  private resolveAndValidateSignedUrl(
    rawSigned: string,
    encodedBucket: string,
    encodedPath: string,
  ): string {
    let resolved: URL;
    try {
      if (rawSigned.startsWith('http://') || rawSigned.startsWith('https://')) {
        resolved = new URL(rawSigned);
      } else if (rawSigned.startsWith('/object/')) {
        resolved = new URL(`${this.config.storageApiBaseUrl}${rawSigned}`);
      } else if (rawSigned.startsWith('/')) {
        resolved = new URL(rawSigned, this.config.origin);
      } else {
        resolved = new URL(
          `${this.config.storageApiBaseUrl}/${rawSigned.replace(/^\/+/, '')}`,
        );
      }
    } catch {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
        'Storage provider returned an unparseable signed URL.',
        503,
      );
    }

    if (resolved.origin !== this.config.origin) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_PUBLIC_URL_FORBIDDEN,
        'Signed URL origin does not match configured private storage origin.',
        503,
      );
    }

    const expectedSignSuffix = `/object/sign/${encodedBucket}/${encodedPath}`;
    if (
      resolved.pathname.includes('/object/public/') ||
      !resolved.pathname.endsWith(expectedSignSuffix)
    ) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_PUBLIC_URL_FORBIDDEN,
        'Public or mismatched object URLs are strictly forbidden for biometric samples.',
        503,
      );
    }

    const token = resolved.searchParams.get('token');
    if (!token || token.trim().length < 8) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_PUBLIC_URL_FORBIDDEN,
        'Signed URL is missing a valid short-lived signature token.',
        503,
      );
    }

    return resolved.toString();
  }

  async deleteObject(
    input: DeletePrivateFaceObjectInput,
  ): Promise<DeletePrivateFaceObjectResult> {
    const deadlineMonoMs = this.startOperationDeadline();
    const bucket = this.assertConfiguredBucket(input.bucket);
    const encodedPath = encodeStorageObjectPath(input.objectKey);

    await this.verifyBucketPrivacyInternal(deadlineMonoMs);

    const encodedBucket = encodeURIComponent(bucket);
    const url = `${this.config.storageApiBaseUrl}/object/${encodedBucket}/${encodedPath}`;
    const response = await this.executeBoundedRequest(
      url,
      {
        method: 'DELETE',
        headers: this.authHeaders({ Accept: 'application/json' }),
      },
      deadlineMonoMs,
    );

    if (response.ok) {
      if (response.status !== 204) {
        const confirmation = this.parseJsonObjectSafe<Record<string, unknown>>(
          response.bodyText,
        );
        if (!confirmation.ok) {
          throw new FaceStorageException(
            FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
            'Storage provider returned malformed delete confirmation.',
            503,
          );
        }
      }
      return {
        bucket,
        objectKey: input.objectKey,
        deleted: true,
        alreadyAbsent: false,
      };
    }

    const parsed = this.parseJsonObjectSafe<SupabaseErrorPayload>(
      response.bodyText,
    );
    const payload = parsed.ok ? parsed.value : null;
    const upstreamStatus = Number(payload?.statusCode ?? response.status);
    const message =
      typeof payload?.message === 'string'
        ? payload.message
        : typeof payload?.error === 'string'
          ? payload.error
          : '';

    if (
      response.status === 404 ||
      upstreamStatus === 404 ||
      /not found|no such object/i.test(message)
    ) {
      return {
        bucket,
        objectKey: input.objectKey,
        deleted: false,
        alreadyAbsent: true,
      };
    }

    throw new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_UPSTREAM_ERROR,
      `Private object deletion failed (${this.extractUpstreamErrorReason(payload, response.status)}).`,
      503,
    );
  }
}
