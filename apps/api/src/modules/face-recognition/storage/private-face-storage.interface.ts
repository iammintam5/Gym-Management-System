import { HttpException } from '@nestjs/common';
import type {
  FaceStorageErrorCode,
  FaceStorageProviderKind,
} from '@gym/contracts';

export const PRIVATE_FACE_STORAGE_PORT = Symbol('PRIVATE_FACE_STORAGE_PORT');

export class FaceStorageException extends HttpException {
  readonly code: FaceStorageErrorCode;

  constructor(code: FaceStorageErrorCode, message: string, statusCode = 503) {
    super(
      {
        statusCode,
        code,
        message,
      },
      statusCode,
    );
    this.code = code;
  }
}

export interface PrivateBucketVerificationResult {
  bucket: string;
  isPrivate: true;
  verifiedAt: string;
}

export interface PutPrivateFaceObjectInput {
  bucket?: string;
  objectKey: string;
  contentType: string;
  body: Buffer;
  expectedSha256?: string;
}

export interface PutPrivateFaceObjectResult {
  bucket: string;
  objectKey: string;
  byteLength: number;
  sha256: string;
  contentType: 'image/jpeg';
  uploadedAt: string;
}

export interface CreateSignedReadUrlInput {
  bucket?: string;
  objectKey: string;
  expiresInSeconds?: number;
}

export interface SignedReadUrlResult {
  bucket: string;
  objectKey: string;
  signedUrl: string;
  expiresInSeconds: number;
  expiresAt: string;
}

export interface DeletePrivateFaceObjectInput {
  bucket?: string;
  objectKey: string;
}

export interface DeletePrivateFaceObjectResult {
  bucket: string;
  objectKey: string;
  deleted: boolean;
  alreadyAbsent: boolean;
}

/**
 * Server-only private object storage abstraction for compressed face enrollment samples.
 * Never exposes public bucket URLs, service credentials, or wildcard delete primitives.
 */
export interface PrivateFaceStoragePort {
  readonly providerKind: FaceStorageProviderKind;
  readonly configuredBucket: string | null;
  isAvailable(): boolean;
  verifyBucketPrivacy(): Promise<PrivateBucketVerificationResult>;
  putObject(
    input: PutPrivateFaceObjectInput,
  ): Promise<PutPrivateFaceObjectResult>;
  createSignedReadUrl(
    input: CreateSignedReadUrlInput,
  ): Promise<SignedReadUrlResult>;
  deleteObject(
    input: DeletePrivateFaceObjectInput,
  ): Promise<DeletePrivateFaceObjectResult>;
}
