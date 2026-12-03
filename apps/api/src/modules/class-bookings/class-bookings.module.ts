import { Module } from '@nestjs/common';
import { AuditLogsModule } from '../audit-logs/audit-logs.module';
import { DatabaseModule } from '../database/database.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { QuotasModule } from '../quotas/quotas.module';
import { ClassBookingsController } from './class-bookings.controller';
import { ClassBookingsService } from './class-bookings.service';

@Module({
  imports: [DatabaseModule, QuotasModule, AuditLogsModule, NotificationsModule],
  controllers: [ClassBookingsController],
  providers: [ClassBookingsService],
  exports: [ClassBookingsService],
})
export class ClassBookingsModule {}
