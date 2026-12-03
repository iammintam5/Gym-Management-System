import { Module } from '@nestjs/common';
import { AuditLogsModule } from '../audit-logs/audit-logs.module';
import { DatabaseModule } from '../database/database.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PtPackagesModule } from '../pt-packages/pt-packages.module';
import { SubscriptionFreezesController } from './subscription-freezes.controller';
import { SubscriptionFreezesService } from './subscription-freezes.service';

@Module({
  imports: [
    DatabaseModule,
    PtPackagesModule,
    AuditLogsModule,
    NotificationsModule,
  ],
  controllers: [SubscriptionFreezesController],
  providers: [SubscriptionFreezesService],
  exports: [SubscriptionFreezesService],
})
export class SubscriptionFreezesModule {}
