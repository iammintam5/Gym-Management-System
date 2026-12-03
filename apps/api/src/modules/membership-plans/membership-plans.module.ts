import { Module } from '@nestjs/common';
import { AuditLogsModule } from '../audit-logs/audit-logs.module';
import { DatabaseModule } from '../database/database.module';
import { PtPackagesModule } from '../pt-packages/pt-packages.module';
import {
  MembershipPlansController,
  PublicMembershipPlansController,
} from './membership-plans.controller';
import { MembershipPlansService } from './membership-plans.service';

@Module({
  imports: [DatabaseModule, PtPackagesModule, AuditLogsModule],
  controllers: [MembershipPlansController, PublicMembershipPlansController],
  providers: [MembershipPlansService],
  exports: [MembershipPlansService],
})
export class MembershipPlansModule {}
