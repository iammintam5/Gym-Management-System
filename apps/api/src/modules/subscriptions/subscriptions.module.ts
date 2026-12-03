import { Module } from '@nestjs/common';
import { AuditLogsModule } from '../audit-logs/audit-logs.module';
import { DatabaseModule } from '../database/database.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PtPackagesModule } from '../pt-packages/pt-packages.module';
import {
  MemberSubscriptionsController,
  SubscriptionsController,
} from './subscriptions.controller';
import { SubscriptionsService } from './subscriptions.service';

@Module({
  imports: [
    DatabaseModule,
    PtPackagesModule,
    AuditLogsModule,
    NotificationsModule,
  ],
  controllers: [SubscriptionsController, MemberSubscriptionsController],
  providers: [SubscriptionsService],
  exports: [SubscriptionsService],
})
export class SubscriptionsModule {}
