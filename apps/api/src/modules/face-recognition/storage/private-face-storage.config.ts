import type { ConfigService } from '@nestjs/config';
import {
  FACE_STORAGE_RETENTION_POLICY,
  FaceStorageErrorCode,
  type FaceStorageProviderKind,
} from '@gym/contracts';
import { assertValidStorageBucketName } from '../v2/face-v2-domain.helpers';
import { FaceStorageException } from './private-face-storage.interface';

export interface DisabledPrivateFaceStorageConfig {
  provider: 'disabled';
  enabled: false;
  bucket: null;
}

export interface LocalFakePrivateFaceStorageConfig {
  provider: 'local-fake';
  enabled: true;
  bucket: string;
  signedUrlTtlSeconds: number;
  signingSecret: string;
}

export interface SupabasePrivateFaceStorageConfig {
  provider: 'supabase';
  enabled: true;
  bucket: string;
  storageApiBaseUrl: string;
  origin: string;
  serviceRoleKey: string;
  signedUrlTtlSeconds: number;
  requestTimeoutMs: number;
  privacyCacheTtlMs: number;
  /** Optional bounded HTTP response body limit in bytes (defaults to 64 KiB). */
  maxResponseBytes?: number;
}

export type ResolvedPrivateFaceStorageConfig =
  | DisabledPrivateFaceStorageConfig
  | LocalFakePrivateFaceStorageConfig
  | SupabasePrivateFaceStorageConfig;

const FORBIDDEN_PUBLIC_SECRET_ENV_NAMES = [
  'NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY',
  'NEXT_PUBLIC_FACE_STORAGE_SERVICE_ROLE_KEY',
] as const;

function parseBoundedInt(
  raw: string | number | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (raw === undefined || raw === '') return fallback;
  const parsed = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
      `${name} must be an integer in [${min}, ${max}].`,
      503,
    );
  }
  return parsed;
}

function normalizeSupabaseStorageBaseUrl(
  rawUrl: string,
  nodeEnv: string,
): { storageApiBaseUrl: string; origin: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
      'FACE_STORAGE_SUPABASE_URL must be a valid URL.',
      503,
    );
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
      'FACE_STORAGE_SUPABASE_URL must not contain credentials, query parameters, or fragments.',
      503,
    );
  }

  const isLocalhost =
    parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:') {
    if (
      nodeEnv === 'production' ||
      parsed.protocol !== 'http:' ||
      !isLocalhost
    ) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
        'FACE_STORAGE_SUPABASE_URL must use HTTPS (HTTP is allowed only for 127.0.0.1/localhost in non-production tests).',
        503,
      );
    }
  }

  const trimmedPath = parsed.pathname.replace(/\/+$/, '');
  const basePath = trimmedPath.endsWith('/storage/v1')
    ? trimmedPath
    : `${trimmedPath}/storage/v1`;

  return {
    origin: parsed.origin,
    storageApiBaseUrl: `${parsed.origin}${basePath}`,
  };
}

/**
 * Resolves server-only private face storage configuration.
 * When unconfigured or explicitly disabled, returns `{ provider: 'disabled', enabled: false }`
 * so legacy app boot is completely unaffected while v2 storage operations fail closed.
 */
export function resolvePrivateFaceStorageConfig(
  config: ConfigService,
): ResolvedPrivateFaceStorageConfig {
  for (const forbiddenKey of FORBIDDEN_PUBLIC_SECRET_ENV_NAMES) {
    const leaked = config.get<string>(forbiddenKey);
    if (typeof leaked === 'string' && leaked.trim().length > 0) {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
        `${forbiddenKey} must never be set; service credentials are strictly server-only.`,
        503,
      );
    }
  }

  const rawProvider = (
    config.get<string>('FACE_STORAGE_PROVIDER') ?? 'disabled'
  )
    .trim()
    .toLowerCase();

  if (rawProvider === '' || rawProvider === 'disabled') {
    return { provider: 'disabled', enabled: false, bucket: null };
  }

  if (rawProvider !== 'supabase' && rawProvider !== 'local-fake') {
    throw new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
      'FACE_STORAGE_PROVIDER must be one of: disabled, supabase, local-fake.',
      503,
    );
  }

  const provider = rawProvider as Exclude<FaceStorageProviderKind, 'disabled'>;
  const nodeEnv = (config.get<string>('NODE_ENV') ?? 'development').trim();
  const bucket = (
    config.get<string>('FACE_STORAGE_BUCKET') ?? 'face-enrollments-private'
  ).trim();
  assertValidStorageBucketName(bucket);

  const signedUrlTtlSeconds = parseBoundedInt(
    config.get<string>('FACE_STORAGE_SIGNED_URL_TTL_SECONDS'),
    FACE_STORAGE_RETENTION_POLICY.defaultSignedUrlTtlSeconds,
    FACE_STORAGE_RETENTION_POLICY.minSignedUrlTtlSeconds,
    FACE_STORAGE_RETENTION_POLICY.maxSignedUrlTtlSeconds,
    'FACE_STORAGE_SIGNED_URL_TTL_SECONDS',
  );

  if (provider === 'local-fake') {
    if (nodeEnv === 'production') {
      throw new FaceStorageException(
        FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
        'local-fake face storage provider is forbidden in production.',
        503,
      );
    }
    return {
      provider: 'local-fake',
      enabled: true,
      bucket,
      signedUrlTtlSeconds,
      signingSecret:
        config.get<string>('FACE_STORAGE_FAKE_SIGNING_SECRET') ??
        'local-fake-only-signing-key-not-for-prod',
    };
  }

  const rawUrl = (config.get<string>('FACE_STORAGE_SUPABASE_URL') ?? '').trim();
  const serviceRoleKey = (
    config.get<string>('FACE_STORAGE_SERVICE_ROLE_KEY') ?? ''
  ).trim();

  if (!rawUrl || !serviceRoleKey) {
    throw new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
      'FACE_STORAGE_SUPABASE_URL and FACE_STORAGE_SERVICE_ROLE_KEY are required when FACE_STORAGE_PROVIDER=supabase.',
      503,
    );
  }

  if (
    serviceRoleKey.length < 24 ||
    serviceRoleKey.startsWith('replace-with') ||
    serviceRoleKey.startsWith('change-me')
  ) {
    throw new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_MISCONFIGURED,
      'FACE_STORAGE_SERVICE_ROLE_KEY must be a non-placeholder server credential.',
      503,
    );
  }

  const requestTimeoutMs = parseBoundedInt(
    config.get<string>('FACE_STORAGE_REQUEST_TIMEOUT_MS'),
    FACE_STORAGE_RETENTION_POLICY.defaultRequestTimeoutMs,
    FACE_STORAGE_RETENTION_POLICY.minRequestTimeoutMs,
    FACE_STORAGE_RETENTION_POLICY.maxRequestTimeoutMs,
    'FACE_STORAGE_REQUEST_TIMEOUT_MS',
  );

  const maxResponseBytes = parseBoundedInt(
    config.get<string>('FACE_STORAGE_MAX_RESPONSE_BYTES'),
    FACE_STORAGE_RETENTION_POLICY.defaultMaxResponseBytes,
    FACE_STORAGE_RETENTION_POLICY.minMaxResponseBytes,
    FACE_STORAGE_RETENTION_POLICY.maxMaxResponseBytes,
    'FACE_STORAGE_MAX_RESPONSE_BYTES',
  );

  const { storageApiBaseUrl, origin } = normalizeSupabaseStorageBaseUrl(
    rawUrl,
    nodeEnv,
  );

  return {
    provider: 'supabase',
    enabled: true,
    bucket,
    storageApiBaseUrl,
    origin,
    serviceRoleKey,
    signedUrlTtlSeconds,
    requestTimeoutMs,
    maxResponseBytes,
    privacyCacheTtlMs: 5 * 60 * 1000,
  };
}
