import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  NOTIFICATION_POLICY,
  NotificationDetail,
  SYSTEM_ACTOR_ID,
  UserNotificationsResponse,
} from '@gym/contracts';
import { Prisma } from '@gym/database';
import { DatabaseService } from '../database/database.module';

interface RawNotification {
  id: string;
  userId: string;
  eventKey?: string | null;
  title: string;
  body: string;
  data: Prisma.JsonValue | null;
  readAt: Date | null;
  createdAt: Date;
}

export interface CreateNotificationOptions {
  tx?: Prisma.TransactionClient;
  eventKey?: string | null;
}

export interface TransactionalNotificationInput {
  userId: string;
  eventKey: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

export interface GetMyNotificationsOptions {
  unreadOnly?: boolean;
  page?: number;
  limit?: number;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(private readonly db: DatabaseService) {}

  async createNotification(
    userId: string,
    title: string,
    body: string,
    data?: Record<string, unknown>,
    options?: CreateNotificationOptions,
  ): Promise<NotificationDetail> {
    const client = options?.tx ?? this.db.client;
    const eventKey = options?.eventKey?.trim() || null;
    const jsonData = data ? (data as Prisma.InputJsonValue) : Prisma.DbNull;

    let record: RawNotification;
    if (eventKey) {
      await client.notification.createMany({
        data: [
          {
            userId,
            eventKey,
            title,
            body,
            data: jsonData,
          },
        ],
        skipDuplicates: true,
      });
      record = (await client.notification.findUniqueOrThrow({
        where: {
          userId_eventKey: {
            userId,
            eventKey,
          },
        },
      })) as unknown as RawNotification;
    } else {
      record = (await client.notification.create({
        data: {
          userId,
          title,
          body,
          data: jsonData,
        },
      })) as unknown as RawNotification;
    }

    this.logger.log(`Created notification ${record.id} for user ${userId}`);
    return this.mapNotification(record);
  }

  async notifySingleWithDedupe(params: {
    tx?: Prisma.TransactionClient;
    userId: string;
    eventKey: string;
    title: string;
    body: string;
    data?: Record<string, unknown>;
  }): Promise<{ created: boolean }> {
    const userId = params.userId?.trim();
    const eventKey = params.eventKey?.trim();
    if (!userId || userId === SYSTEM_ACTOR_ID || !eventKey) {
      return { created: false };
    }
    const client = params.tx ?? this.db.client;
    const result = await client.notification.createMany({
      data: [
        {
          userId,
          eventKey,
          title: params.title,
          body: params.body,
          data: params.data
            ? (params.data as Prisma.InputJsonValue)
            : Prisma.DbNull,
        },
      ],
      skipDuplicates: true,
    });
    return { created: result.count > 0 };
  }

  /**
   * Batch-inserts deduplicated in-app notifications inside the caller's transaction
   * in a single SQL round-trip (ON CONFLICT (user_id, event_key) DO NOTHING).
   */
  async notifyUsersInTx(
    tx: Prisma.TransactionClient,
    items: ReadonlyArray<TransactionalNotificationInput>,
  ): Promise<{ createdCount: number }> {
    const seen = new Set<string>();
    const rows: Prisma.NotificationCreateManyInput[] = [];

    for (const item of items) {
      const userId = item.userId?.trim();
      const eventKey = item.eventKey?.trim();
      if (!userId || userId === SYSTEM_ACTOR_ID || !eventKey) continue;
      const dedupeKey = `${userId}::${eventKey}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      rows.push({
        userId,
        eventKey,
        title: item.title,
        body: item.body,
        data: item.data ? (item.data as Prisma.InputJsonValue) : Prisma.DbNull,
      });
    }

    if (rows.length === 0) {
      return { createdCount: 0 };
    }

    const result = await tx.notification.createMany({
      data: rows,
      skipDuplicates: true,
    });
    return { createdCount: result.count };
  }

  async getMyNotifications(
    userId: string,
    unreadOnlyOrOptions: boolean | GetMyNotificationsOptions = false,
  ): Promise<UserNotificationsResponse> {
    const opts: GetMyNotificationsOptions =
      typeof unreadOnlyOrOptions === 'boolean'
        ? { unreadOnly: unreadOnlyOrOptions }
        : unreadOnlyOrOptions;

    const unreadOnly = Boolean(opts.unreadOnly);
    const page = Math.max(1, Math.trunc(opts.page ?? 1));
    const limit = Math.min(
      NOTIFICATION_POLICY.maxLimit,
      Math.max(
        NOTIFICATION_POLICY.minLimit,
        Math.trunc(opts.limit ?? NOTIFICATION_POLICY.defaultLimit),
      ),
    );
    const skip = (page - 1) * limit;

    const where: Prisma.NotificationWhereInput = { userId };
    if (unreadOnly) {
      where.readAt = null;
    }

    const [unreadCount, totalCount, records] = await Promise.all([
      this.db.client.notification.count({
        where: { userId, readAt: null },
      }),
      this.db.client.notification.count({
        where: { userId },
      }),
      this.db.client.notification.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    ]);

    const filteredTotal = unreadOnly ? unreadCount : totalCount;
    const totalPages = Math.max(1, Math.ceil(filteredTotal / limit));

    return {
      unreadCount,
      totalCount,
      data: (records as RawNotification[]).map((r) => this.mapNotification(r)),
      meta: {
        page,
        limit,
        total: filteredTotal,
        totalPages,
        hasMore: page < totalPages,
      },
    };
  }

  async markAsRead(id: string, userId: string): Promise<NotificationDetail> {
    const notification = await this.db.client.notification.findUnique({
      where: { id },
    });

    if (!notification) {
      throw new NotFoundException(`Notification ${id} not found`);
    }

    if (notification.userId !== userId) {
      throw new ForbiddenException(
        'Bạn không có quyền thao tác trên thông báo này',
      );
    }

    if (notification.readAt) {
      return this.mapNotification(notification);
    }

    const updated = await this.db.client.notification.update({
      where: { id },
      data: { readAt: new Date() },
    });

    return this.mapNotification(updated);
  }

  async markAllAsRead(userId: string): Promise<{ updatedCount: number }> {
    const result = await this.db.client.notification.updateMany({
      where: {
        userId,
        readAt: null,
      },
      data: {
        readAt: new Date(),
      },
    });

    return { updatedCount: result.count };
  }

  private mapNotification(raw: RawNotification): NotificationDetail {
    return {
      id: raw.id,
      userId: raw.userId,
      eventKey: raw.eventKey ?? null,
      title: raw.title,
      body: raw.body,
      data: raw.data as Record<string, unknown> | null,
      readAt: raw.readAt ? raw.readAt.toISOString() : null,
      isRead: raw.readAt !== null,
      createdAt: raw.createdAt.toISOString(),
    };
  }
}
