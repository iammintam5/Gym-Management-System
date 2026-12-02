import { FaceStorageErrorCode } from '@gym/contracts';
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

/**
 * Default fail-closed adapter active when private face storage is not configured.
 * Allows the legacy application to boot normally while explicitly rejecting v2 storage calls
 * rather than falling back to public or database-inline storage.
 */
export class DisabledPrivateFaceStorageAdapter implements PrivateFaceStoragePort {
  readonly providerKind = 'disabled' as const;
  readonly configuredBucket = null;

  constructor(private readonly unavailableReason?: string) {}

  isAvailable(): boolean {
    return false;
  }

  private failClosed(): never {
    throw new FaceStorageException(
      FaceStorageErrorCode.FACE_STORAGE_UNAVAILABLE,
      this.unavailableReason ??
        'Private face enrollment storage is not configured on this server.',
      503,
    );
  }

  verifyBucketPrivacy(): Promise<PrivateBucketVerificationResult> {
    return Promise.reject(this.createError());
  }

  putObject(
    _input: PutPrivateFaceObjectInput,
  ): Promise<PutPrivateFaceObjectResult> {
    return Promise.reject(this.createError());
  }

  createSignedReadUrl(
    _input: CreateSignedReadUrlInput,
  ): Promise<SignedReadUrlResult> {
    return Promise.reject(this.createError());
  }

  deleteObject(
    _input: DeletePrivateFaceObjectInput,
  ): Promise<DeletePrivateFaceObjectResult> {
    return Promise.reject(this.createError());
  }

  private createError(): FaceStorageException {
    try {
      this.failClosed();
    } catch (error) {
      return error as FaceStorageException;
    }
  }
}
