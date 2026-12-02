import { FaceOrphanCleanupJob } from './storage/face-orphan-cleanup.job';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { DatabaseModule } from '../database/database.module';
import { FaceEnrollmentService } from './face-enrollment.service';
import { FaceRecognitionService } from './face-recognition.service';
import { FaceMigrationDryRunService } from './migration/face-migration-dry-run.service';
import { DisabledPrivateFaceStorageAdapter } from './storage/disabled-private-storage.adapter';
import { FaceStorageStagingService } from './storage/face-storage-staging.service';
import { InMemoryPrivateFaceStorageAdapter } from './storage/in-memory-private-storage.adapter';
import { resolvePrivateFaceStorageConfig } from './storage/private-face-storage.config';
import {
  PRIVATE_FACE_STORAGE_PORT,
  type PrivateFaceStoragePort,
} from './storage/private-face-storage.interface';
import { SupabasePrivateStorageAdapter } from './storage/supabase-private-storage.adapter';
import { FACE_V2_EMBEDDING_PROVIDER } from './v2/face-v2-embedding-provider.interface';
import { PythonBuffaloMEmbeddingProvider } from './v2/python-buffalo-m-embedding.provider';
import { FaceIdentityIndexService } from './v2/face-identity-index.service';
import { FaceEnrollmentV2Service } from './v2/face-enrollment-v2.service';

export function createPrivateFaceStorageFromConfig(
  configService: ConfigService,
): PrivateFaceStoragePort {
  const resolved = resolvePrivateFaceStorageConfig(configService);
  if (!resolved.enabled) {
    return new DisabledPrivateFaceStorageAdapter();
  }
  if (resolved.provider === 'local-fake') {
    return new InMemoryPrivateFaceStorageAdapter({
      bucket: resolved.bucket,
      signedUrlTtlSeconds: resolved.signedUrlTtlSeconds,
      signingSecret: resolved.signingSecret,
    });
  }
  return new SupabasePrivateStorageAdapter(resolved);
}

@Module({
  imports: [ConfigModule, DatabaseModule],
  providers: [
    FaceRecognitionService,
    FaceEnrollmentService,
    {
      provide: PRIVATE_FACE_STORAGE_PORT,
      inject: [ConfigService],
      useFactory: createPrivateFaceStorageFromConfig,
    },
    PythonBuffaloMEmbeddingProvider,
    {
      provide: FACE_V2_EMBEDDING_PROVIDER,
      useExisting: PythonBuffaloMEmbeddingProvider,
    },
    FaceStorageStagingService,
    FaceOrphanCleanupJob,
    FaceIdentityIndexService,
    FaceEnrollmentV2Service,
    FaceMigrationDryRunService,
  ],
  exports: [
    FaceRecognitionService,
    FaceEnrollmentService,
    PRIVATE_FACE_STORAGE_PORT,
    FACE_V2_EMBEDDING_PROVIDER,
    PythonBuffaloMEmbeddingProvider,
    FaceStorageStagingService,
    FaceIdentityIndexService,
    FaceEnrollmentV2Service,
    FaceMigrationDryRunService,
  ],
})
export class FaceRecognitionModule {}
