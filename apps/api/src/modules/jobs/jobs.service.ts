import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  AuthUser,
  NotificationEventType,
  SYSTEM_ACTOR_ID,
  SubscriptionStatus,
  UserRole,
} from '@gym/contracts';
import { DatabaseService } from '../database/database.module';
import { NotificationsService } from '../notifications/notifications.service';
import { SubscriptionFreezesService } from '../subscription-freezes/subscription-freezes.service';

const SYSTEM_ACTOR: AuthUser = {
  id: SYSTEM_ACTOR_ID,
  roles: [UserRole.ADMIN],
};

const viDateFormatter = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});

@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly notificationsService: NotificationsService,
    private readonly freezesService: SubscriptionFreezesService,
  ) {}

  /**
   * Daily 00:01 AM - Scan subscriptions expiring in the next 7 days and send deduplicated 7d/1d reminders
   */
  @Cron('1 0 * * *')
  async handleNightlyExpiryScan(): Promise<void> {
    this.logger.log('Starting nightly subscription expiry scan...');
    const result = await this.runExpiryScan();
    this.logger.log(
      `Completed expiry scan: ${result.scanned} subscriptions analyzed, ${result.notified} reminder notifications sent`,
    );
  }

  /**
   * Every minute - Activate due freezes and restore completed freeze periods
   */
  @Cron('0 * * * * *')
  async handleFreezeTransitions(): Promise<void> {
    this.logger.log('Checking scheduled freeze transitions...');
    await this.freezesService.activateDueFreezes();
    const result = await this.runFreezeAutoRestore();
    this.logger.log(
      `Completed freeze auto-restoration: ${result.restored} subscriptions restored to ACTIVE`,
    );
  }

  /**
   * Programmatically invocable expiry scanner (used by cron and integration tests).
   * Emits at most one reminder per subscription expiry date at the 7-day and 1-day milestones.
   */
  async runExpiryScan(
    targetNow?: Date,
  ): Promise<{ scanned: number; notified: number }> {
    const now = targetNow ? new Date(targetNow) : new Date();
    const in7Days = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const expiringSubs = await this.db.client.subscription.findMany({
      where: {
        status: SubscriptionStatus.ACTIVE,
        endDate: {
          gte: now,
          lte: in7Days,
        },
      },
      include: {
        member: { include: { user: true } },
        plan: true,
      },
    });

    let notified = 0;

    for (const sub of expiringSubs) {
      if (!sub.member?.user?.isActive) continue;

      const daysLeft = Math.max(
        0,
        Math.ceil(
          (new Date(sub.endDate).getTime() - now.getTime()) /
            (1000 * 60 * 60 * 24),
        ),
      );
      const milestoneDays = daysLeft <= 1 ? 1 : 7;
      const endDateIso = new Date(sub.endDate).toISOString().slice(0, 10);
      const eventKey = `expiry-reminder:${sub.id}:${endDateIso}:${milestoneDays}d`;

      const title =
        milestoneDays === 1
          ? 'Gói tập hết hạn vào ngày mai'
          : 'Gói tập sắp hết hạn';
      const formattedEndDate = viDateFormatter.format(new Date(sub.endDate));
      const body =
        daysLeft <= 1
          ? `Gói tập ${sub.plan.name} của bạn sẽ hết hạn vào ngày ${formattedEndDate}. Vui lòng gia hạn để không bị gián đoạn tập luyện.`
          : `Gói tập ${sub.plan.name} của bạn sẽ hết hạn sau ${daysLeft} ngày (ngày ${formattedEndDate}). Vui lòng gia hạn để không bị gián đoạn tập luyện.`;

      const outcome = await this.notificationsService.notifySingleWithDedupe({
        userId: sub.member.userId,
        eventKey,
        title,
        body,
        data: {
          subscriptionId: sub.id,
          type: NotificationEventType.EXPIRY_REMINDER,
          daysLeft,
          milestoneDays,
          href: '/dashboard/member/billing',
        },
      });

      if (outcome.created) {
        notified += 1;
      }
    }

    return { scanned: expiringSubs.length, notified };
  }

  /**
   * Programmatically invocable freeze auto-restoration (used by cron and integration tests)
   */
  async runFreezeAutoRestore(targetNow?: Date): Promise<{ restored: number }> {
    const now = targetNow ? new Date(targetNow) : new Date();

    const dueFreezes = await this.db.client.subscriptionFreeze.findMany({
      where: {
        status: 'APPROVED',
        endsAt: { lte: now },
        restoredAt: null,
        subscription: { status: { not: SubscriptionStatus.CANCELLED } },
      },
      include: {
        subscription: {
          include: {
            member: true,
            plan: true,
          },
        },
      },
    });

    let restored = 0;

    for (const freeze of dueFreezes) {
      try {
        await this.freezesService.unfreeze(freeze.id, SYSTEM_ACTOR, now);

        if (freeze.subscription?.member) {
          await this.notificationsService.notifySingleWithDedupe({
            userId: freeze.subscription.member.userId,
            eventKey: `freeze-restored:${freeze.id}`,
            title: 'Bảo lưu gói tập đã kết thúc',
            body: `Thời gian bảo lưu gói tập ${freeze.subscription.plan.name} của bạn đã kết thúc. Gói tập đã được tự động mở lại và thời hạn tập được cộng bù theo thời gian bảo lưu thực tế.`,
            data: {
              subscriptionId: freeze.subscriptionId,
              freezeId: freeze.id,
              type: NotificationEventType.FREEZE_AUTO_RESTORED,
              href: '/dashboard/member/billing',
            },
          });
        }

        restored += 1;
      } catch (err: unknown) {
        const error = err as Error;
        this.logger.error(
          `Failed to auto-restore freeze ${freeze.id}: ${error.message}`,
          error.stack,
        );
      }
    }

    return { restored };
  }
}
