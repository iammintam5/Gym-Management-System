import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { FaceStorageStagingService } from './face-storage-staging.service';
import {
  PRIVATE_FACE_STORAGE_PORT,
  type PrivateFaceStoragePort,
} from './private-face-storage.interface';

/** Expired unbound attempts only. Bound enrollment photos have no automatic deletion deadline. */
@Injectable()
export class FaceOrphanCleanupJob implements OnModuleDestroy {
  private readonly logger = new Logger(FaceOrphanCleanupJob.name);
  private active: Promise<void> | null = null;
  private controller: AbortController | null = null;
  private stopped = false;

  constructor(
    private readonly staging: FaceStorageStagingService,
    @Inject(PRIVATE_FACE_STORAGE_PORT)
    private readonly storage: PrivateFaceStoragePort,
    private readonly config: ConfigService,
  ) {}

  @Cron('0 */5 * * * *', {
    name: 'face-staging-orphans',
    waitForCompletion: true,
    unrefTimeout: true,
  })
  async runOnce(): Promise<void> {
    if (
      this.stopped ||
      this.storage.providerKind !== 'supabase' ||
      !this.storage.isAvailable() ||
      String(this.config.get('FACE_ORPHAN_CLEANUP_ENABLED') ?? 'true')
        .trim()
        .toLowerCase() !== 'true'
    )
      return;
    if (this.active) return this.active;
    const controller = new AbortController();
    this.controller = controller;
    const task = (async () => {
      try {
        const result = await this.staging.runBoundedOrphanCleanup({
          limit: 10,
          signal: controller.signal,
        });
        if (result.cleanedUpCount > 0 || result.retryScheduledCount > 0)
          this.logger.log(
            `Expired unbound face attempts: cleaned ${result.cleanedUpCount}, deferred ${result.retryScheduledCount}.`,
          );
      } catch {
        if (!this.stopped)
          this.logger.warn(
            'Face staging cleanup deferred until next interval.',
          );
      }
    })();
    this.active = task;
    try {
      await task;
    } finally {
      if (this.active === task) {
        this.active = null;
        this.controller = null;
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    this.controller?.abort();
    await this.active;
  }
}
