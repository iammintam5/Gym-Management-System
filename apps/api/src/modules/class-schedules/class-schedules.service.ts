import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  AttendanceStatus,
  AuditAction,
  AuditEntityType,
  type AuthUser,
  BookingStatus,
  ClassQuotaEffect,
  ClassScheduleBookingSummary,
  ClassScheduleDetail,
  NotificationEventType,
  PaginatedClassSchedulesResponse,
  QuotaTransactionType,
  SYSTEM_ACTOR_ID,
  ScheduleStatus,
  UserRole,
  describeClassQuotaEffectVi,
} from '@gym/contracts';
import {
  ClassBookingEventType as DbClassBookingEventType,
  ClassBookingSource as DbClassBookingSource,
  ClassCancellationSource as DbClassCancellationSource,
  ClassQuotaEffect as DbClassQuotaEffect,
  type Prisma,
  UserRole as DbUserRole,
} from '@gym/database';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { lockScheduleWrites } from '../common/booking-access';
import { DatabaseService } from '../database/database.module';
import {
  NotificationsService,
  type TransactionalNotificationInput,
} from '../notifications/notifications.service';
import { CreateClassScheduleDto } from './dto/create-class-schedule.dto';
import { UpdateClassScheduleDto } from './dto/update-class-schedule.dto';
import { CancelClassScheduleDto } from './dto/cancel-class-schedule.dto';
import { QueryClassSchedulesDto } from './dto/query-class-schedules.dto';

const viDateFmt = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});
const viTimeFmt = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatVietnamSessionWindow(startsAt: Date, endsAt?: Date): string {
  const day = viDateFmt.format(startsAt);
  const startHm = viTimeFmt.format(startsAt);
  if (!endsAt) return `ngày ${day} lúc ${startHm}`;
  return `ngày ${day} (${startHm} – ${viTimeFmt.format(endsAt)})`;
}

function resolveActorIdentity(actorOrId: string | AuthUser): {
  actorId: string | null;
  actorRole: DbUserRole | null;
} {
  if (typeof actorOrId === 'string') {
    const trimmed = actorOrId.trim();
    return {
      actorId: !trimmed || trimmed === SYSTEM_ACTOR_ID ? null : trimmed,
      actorRole: null,
    };
  }
  const trimmed = actorOrId.id?.trim() || '';
  const actorId = !trimmed || trimmed === SYSTEM_ACTOR_ID ? null : trimmed;
  let actorRole: DbUserRole | null = null;
  if (actorOrId.roles?.includes(UserRole.ADMIN)) {
    actorRole = DbUserRole.ADMIN;
  } else if (actorOrId.roles?.includes(UserRole.STAFF)) {
    actorRole = DbUserRole.STAFF;
  } else if (actorOrId.roles?.includes(UserRole.TRAINER)) {
    actorRole = DbUserRole.TRAINER;
  } else if (actorOrId.roles?.includes(UserRole.MEMBER)) {
    actorRole = DbUserRole.MEMBER;
  }
  return { actorId, actorRole };
}

interface RawScheduleWithRelations {
  id: string;
  classId: string;
  trainerId: string;
  startsAt: Date;
  endsAt: Date;
  capacity: number;
  status: string;
  cancelledAt?: Date | null;
  cancelledById?: string | null;
  cancelReason?: string | null;
  cancelledBy?: {
    email: string;
    employeeProfile?: { fullName: string } | null;
    memberProfile?: { fullName: string } | null;
  } | null;
  gymClass: {
    id: string;
    name: string;
    description: string | null;
  };
  trainer: {
    id: string;
    userId?: string;
    fullName: string;
    phone: string | null;
    user?: { isActive: boolean } | null;
  };
  _count?: {
    bookings: number;
  };
  bookings?: Array<{
    id: string;
    memberId: string;
    status: string;
    attendance: string;
    bookingSource?: string | null;
    attendedAt?: Date | null;
    cancelledAt?: Date | null;
    cancelReason?: string | null;
    createdAt: Date;
    member: {
      id: string;
      fullName: string;
    };
  }>;
}

@Injectable()
export class ClassSchedulesService {
  private readonly logger = new Logger(ClassSchedulesService.name);
  private readonly auditLogs: AuditLogsService;
  private readonly notifications: NotificationsService;

  constructor(
    private readonly db: DatabaseService,
    @Optional() auditLogsService?: AuditLogsService,
    @Optional() notificationsService?: NotificationsService,
  ) {
    this.auditLogs = auditLogsService ?? new AuditLogsService(this.db);
    this.notifications =
      notificationsService ?? new NotificationsService(this.db);
  }

  private readonly activeOccupancyCountSelect = {
    select: {
      bookings: {
        where: {
          status: {
            in: [
              BookingStatus.BOOKED,
              BookingStatus.COMPLETED,
              BookingStatus.NO_SHOW,
            ],
          },
        },
      },
    },
  } satisfies Prisma.ClassScheduleCountOutputTypeDefaultArgs;

  async createSchedule(
    dto: CreateClassScheduleDto,
    actorOrId: string | AuthUser,
  ): Promise<ClassScheduleDetail> {
    const { actorId } = resolveActorIdentity(actorOrId);

    return this.db.client.$transaction(async (tx) => {
      await lockScheduleWrites(tx);
      const start = new Date(dto.startsAt);
      const end = new Date(dto.endsAt);

      this.validateTiming(start, end);

      // 1. Validate Gym Class existence and active status
      const gymClass = await tx.gymClass.findUnique({
        where: { id: dto.classId },
      });
      if (!gymClass) {
        throw new NotFoundException(
          `Gym class with ID "${dto.classId}" not found`,
        );
      }
      if (!gymClass.isActive) {
        throw new ConflictException(
          'Không thể lên lịch cho bộ môn đang tạm dừng hoạt động (Cannot schedule for inactive class)',
        );
      }

      // 2. Validate Trainer existence, TRAINER role, and class teaching capability (B1 preserved)
      const trainerProfile = await this.validateTrainer(
        dto.trainerId,
        dto.classId,
        tx,
      );

      // 3. Trainer Conflict Prevention
      await this.assertNoTrainerConflicts(
        dto.trainerId,
        start,
        end,
        undefined,
        tx,
      );

      // 4. Create ClassSchedule
      const created = await tx.classSchedule.create({
        data: {
          classId: dto.classId,
          trainerId: dto.trainerId,
          startsAt: start,
          endsAt: end,
          capacity: dto.capacity,
          status: ScheduleStatus.SCHEDULED,
        },
        include: {
          gymClass: true,
          trainer: true,
          _count: this.activeOccupancyCountSelect,
        },
      });

      await this.auditLogs.recordInTx(tx, {
        actorId,
        action: AuditAction.CREATE_CLASS_SCHEDULE,
        entityType: AuditEntityType.CLASS_SCHEDULE,
        entityId: created.id,
        operationKey: `create-class-schedule:${created.id}`,
        metadata: {
          classId: created.classId,
          className: gymClass.name,
          trainerId: created.trainerId,
          trainerName: created.trainer.fullName,
          startsAt: start.toISOString(),
          endsAt: end.toISOString(),
          capacity: created.capacity,
        },
      });

      if (trainerProfile.user.isActive) {
        const sessionLabel = formatVietnamSessionWindow(start, end);
        await this.notifications.notifyUsersInTx(tx, [
          {
            userId: trainerProfile.userId,
            eventKey: `class-schedule-created:${created.id}:trainer:${trainerProfile.id}`,
            title: `Phân công lớp ${gymClass.name}`,
            body: `Bạn được phân công phụ trách lớp ${gymClass.name} vào ${sessionLabel}.`,
            data: {
              type: NotificationEventType.CLASS_SCHEDULE_CREATED_ASSIGNED,
              scheduleId: created.id,
              className: gymClass.name,
              startsAt: start.toISOString(),
              endsAt: end.toISOString(),
              href: '/dashboard/schedule',
            },
          },
        ]);
      }

      this.logger.log(
        `Created class schedule: Class ${gymClass.name} with Trainer ${created.trainer.fullName} at ${start.toISOString()} by actor ${actorId ?? 'system'}`,
      );

      return this.mapScheduleDetail(
        created as unknown as RawScheduleWithRelations,
      );
    });
  }

  async findAll(
    query: QueryClassSchedulesDto,
  ): Promise<PaginatedClassSchedulesResponse> {
    const skip = (query.page - 1) * query.limit;

    const where: {
      classId?: string;
      trainerId?: string;
      status?: ScheduleStatus;
      startsAt?: { gte?: Date; lte?: Date };
    } = {};

    if (query.classId) where.classId = query.classId;
    if (query.trainerId) where.trainerId = query.trainerId;
    if (query.status) where.status = query.status;

    if (query.from || query.to) {
      where.startsAt = {};
      if (query.from) where.startsAt.gte = new Date(query.from);
      if (query.to) where.startsAt.lte = new Date(query.to);
    }

    const [total, items] = await Promise.all([
      this.db.client.classSchedule.count({ where }),
      this.db.client.classSchedule.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: { startsAt: query.sortOrder },
        include: {
          gymClass: true,
          trainer: true,
          cancelledBy: {
            include: { employeeProfile: true, memberProfile: true },
          },
          _count: this.activeOccupancyCountSelect,
        },
      }),
    ]);

    return {
      data: items.map((item) =>
        this.mapScheduleDetail(item as unknown as RawScheduleWithRelations),
      ),
      meta: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit) || 1,
      },
    };
  }

  async findById(
    id: string,
    actor?: { id: string; roles: UserRole[] },
  ): Promise<ClassScheduleDetail> {
    const schedule = await this.db.client.classSchedule.findUnique({
      where: { id },
      include: {
        gymClass: true,
        trainer: {
          include: { user: true },
        },
        cancelledBy: {
          include: { employeeProfile: true, memberProfile: true },
        },
        _count: this.activeOccupancyCountSelect,
        bookings: {
          orderBy: { createdAt: 'asc' },
          include: {
            member: true,
          },
        },
      },
    });

    if (!schedule) {
      throw new NotFoundException(`Class schedule with ID "${id}" not found`);
    }

    const canViewBookings =
      actor &&
      (actor.roles.includes(UserRole.ADMIN) ||
        actor.roles.includes(UserRole.STAFF) ||
        schedule.trainer.userId === actor.id);

    return this.mapScheduleDetail(
      schedule as unknown as RawScheduleWithRelations,
      canViewBookings,
    );
  }

  async updateSchedule(
    id: string,
    dto: UpdateClassScheduleDto,
    actorOrId: string | AuthUser,
  ): Promise<ClassScheduleDetail> {
    const { actorId } = resolveActorIdentity(actorOrId);

    return this.db.client.$transaction(async (tx) => {
      await lockScheduleWrites(tx);
      const existing = await tx.classSchedule.findUnique({
        where: { id },
        include: {
          gymClass: true,
          trainer: { include: { user: true } },
          _count: this.activeOccupancyCountSelect,
        },
      });

      if (!existing) {
        throw new NotFoundException(`Class schedule with ID "${id}" not found`);
      }

      if (
        existing.status === ScheduleStatus.CANCELLED ||
        existing.status === ScheduleStatus.COMPLETED
      ) {
        throw new ConflictException(
          `Cannot update a ${existing.status.toLowerCase()} class schedule`,
        );
      }

      // Capacity validation
      if (dto.capacity !== undefined) {
        const currentBooked = existing._count.bookings;
        if (dto.capacity < currentBooked) {
          throw new ConflictException(
            `Không thể giảm sức chứa xuống ${dto.capacity} vì đã có ${currentBooked} học viên đặt chỗ`,
          );
        }
      }

      const newStart = dto.startsAt
        ? new Date(dto.startsAt)
        : existing.startsAt;
      const newEnd = dto.endsAt ? new Date(dto.endsAt) : existing.endsAt;
      const newTrainerId = dto.trainerId ?? existing.trainerId;

      if (dto.startsAt || dto.endsAt) {
        this.validateTiming(newStart, newEnd);
      }

      const trainerChanged = newTrainerId !== existing.trainerId;
      const timeChanged =
        newStart.getTime() !== existing.startsAt.getTime() ||
        newEnd.getTime() !== existing.endsAt.getTime();

      let nextTrainerProfile: {
        id: string;
        userId: string;
        fullName: string;
        user: { isActive: boolean };
      } | null = null;
      if (trainerChanged || timeChanged) {
        nextTrainerProfile = await this.validateTrainer(
          newTrainerId,
          existing.classId,
          tx,
        );
      }

      if (dto.startsAt || dto.endsAt || dto.trainerId) {
        await this.assertNoTrainerConflicts(
          newTrainerId,
          newStart,
          newEnd,
          id,
          tx,
        );
      }

      const activeBookedRows =
        timeChanged || trainerChanged
          ? await tx.classBooking.findMany({
              where: { scheduleId: id, status: BookingStatus.BOOKED },
              include: {
                subscription: true,
                member: { include: { user: true } },
              },
            })
          : [];

      if (timeChanged && activeBookedRows.length > 0) {
        const memberIds = activeBookedRows.map((booking) => booking.memberId);
        const subscriptionIds = activeBookedRows.map(
          (booking) => booking.subscriptionId,
        );
        const [classConflict, freeze] = await Promise.all([
          tx.classBooking.findFirst({
            where: {
              memberId: { in: memberIds },
              scheduleId: { not: id },
              status: BookingStatus.BOOKED,
              schedule: { startsAt: { lt: newEnd }, endsAt: { gt: newStart } },
            },
          }),
          tx.subscriptionFreeze.findFirst({
            where: {
              subscriptionId: { in: subscriptionIds },
              status: 'APPROVED',
              restoredAt: null,
              startsAt: { lt: newEnd },
              endsAt: { gt: newStart },
            },
          }),
        ]);
        if (
          classConflict ||
          freeze ||
          activeBookedRows.some(
            (booking) =>
              booking.subscription.startDate > newStart ||
              booking.subscription.endDate < newEnd,
          )
        ) {
          throw new ConflictException(
            'Lịch mới xung đột hoặc nằm ngoài quyền tham gia của học viên đã đặt chỗ.',
          );
        }
      }

      const updated = await tx.classSchedule.update({
        where: { id },
        data: {
          trainerId: dto.trainerId,
          startsAt: dto.startsAt ? newStart : undefined,
          endsAt: dto.endsAt ? newEnd : undefined,
          capacity: dto.capacity,
        },
        include: {
          gymClass: true,
          trainer: true,
          cancelledBy: {
            include: { employeeProfile: true, memberProfile: true },
          },
          _count: this.activeOccupancyCountSelect,
        },
      });

      await this.auditLogs.recordInTx(tx, {
        actorId,
        action: AuditAction.UPDATE_CLASS_SCHEDULE,
        entityType: AuditEntityType.CLASS_SCHEDULE,
        entityId: id,
        metadata: {
          className: existing.gymClass.name,
          previousStartsAt: existing.startsAt.toISOString(),
          startsAt: newStart.toISOString(),
          previousEndsAt: existing.endsAt.toISOString(),
          endsAt: newEnd.toISOString(),
          previousCapacity: existing.capacity,
          capacity: updated.capacity,
          trainerChanged,
          timeChanged,
        },
      });

      if (trainerChanged) {
        await this.auditLogs.recordInTx(tx, {
          actorId,
          action: AuditAction.REASSIGN_CLASS_SCHEDULE_TRAINER,
          entityType: AuditEntityType.CLASS_SCHEDULE,
          entityId: id,
          metadata: {
            className: existing.gymClass.name,
            previousTrainerId: existing.trainerId,
            previousTrainerName: existing.trainer.fullName,
            newTrainerId: updated.trainerId,
            newTrainerName: updated.trainer.fullName,
            startsAt: newStart.toISOString(),
            endsAt: newEnd.toISOString(),
          },
        });
      }

      const notifItems: TransactionalNotificationInput[] = [];
      const newWindowLabel = formatVietnamSessionWindow(newStart, newEnd);
      const oldWindowLabel = formatVietnamSessionWindow(
        existing.startsAt,
        existing.endsAt,
      );
      const changeVersion = `${newTrainerId}:${newStart.toISOString()}:${newEnd.toISOString()}`;

      if (trainerChanged) {
        if (existing.trainer.user?.isActive) {
          notifItems.push({
            userId: existing.trainer.userId,
            eventKey: `class-schedule-unassigned:${id}:${existing.trainerId}:${changeVersion}`,
            title: `Thay đổi phân công lớp ${existing.gymClass.name}`,
            body: `Ca dạy lớp ${existing.gymClass.name} (${oldWindowLabel}) đã được chuyển sang huấn luyện viên ${updated.trainer.fullName}.`,
            data: {
              type: NotificationEventType.CLASS_SCHEDULE_TRAINER_UNASSIGNED,
              scheduleId: id,
              className: existing.gymClass.name,
              href: '/dashboard/schedule',
            },
          });
        }
        if (nextTrainerProfile?.user.isActive) {
          notifItems.push({
            userId: nextTrainerProfile.userId,
            eventKey: `class-schedule-assigned:${id}:${nextTrainerProfile.id}:${changeVersion}`,
            title: `Phân công lớp ${existing.gymClass.name}`,
            body: `Bạn được phân công phụ trách lớp ${existing.gymClass.name} vào ${newWindowLabel}.`,
            data: {
              type: NotificationEventType.CLASS_SCHEDULE_TRAINER_ASSIGNED,
              scheduleId: id,
              className: existing.gymClass.name,
              startsAt: newStart.toISOString(),
              endsAt: newEnd.toISOString(),
              href: '/dashboard/schedule',
            },
          });
        }
      } else if (timeChanged && existing.trainer.user?.isActive) {
        notifItems.push({
          userId: existing.trainer.userId,
          eventKey: `class-schedule-rescheduled:${id}:trainer:${existing.trainerId}:${changeVersion}`,
          title: `Đổi giờ dạy lớp ${existing.gymClass.name}`,
          body: `Ca dạy lớp ${existing.gymClass.name} đã chuyển từ ${oldWindowLabel} sang ${newWindowLabel}.`,
          data: {
            type: NotificationEventType.CLASS_SCHEDULE_RESCHEDULED,
            scheduleId: id,
            className: existing.gymClass.name,
            startsAt: newStart.toISOString(),
            endsAt: newEnd.toISOString(),
            href: '/dashboard/schedule',
          },
        });
      }

      if (timeChanged) {
        for (const booking of activeBookedRows) {
          if (!booking.member.user?.isActive) continue;
          notifItems.push({
            userId: booking.member.userId,
            eventKey: `class-schedule-rescheduled:${id}:member:${booking.memberId}:${changeVersion}`,
            title: `Thay đổi lịch lớp ${existing.gymClass.name}`,
            body: `Lớp ${existing.gymClass.name} bạn đã đăng ký được dời từ ${oldWindowLabel} sang ${newWindowLabel}.`,
            data: {
              type: NotificationEventType.CLASS_SCHEDULE_RESCHEDULED,
              scheduleId: id,
              bookingId: booking.id,
              className: existing.gymClass.name,
              startsAt: newStart.toISOString(),
              endsAt: newEnd.toISOString(),
              href: '/dashboard/member/schedule',
            },
          });
        }
      }

      if (notifItems.length > 0) {
        await this.notifications.notifyUsersInTx(tx, notifItems);
      }

      this.logger.log(
        `Updated class schedule ${id} by actor ${actorId ?? 'system'}: Trainer=${newTrainerId}, Start=${newStart.toISOString()}, End=${newEnd.toISOString()}, Capacity=${updated.capacity}`,
      );

      return this.mapScheduleDetail(
        updated as unknown as RawScheduleWithRelations,
      );
    });
  }

  async cancelSchedule(
    id: string,
    dto: CancelClassScheduleDto,
    actorOrId: string | AuthUser,
    options?: {
      beforeCommitHook?: (tx: Prisma.TransactionClient) => Promise<void>;
    },
  ): Promise<ClassScheduleDetail> {
    const { actorId, actorRole: resolvedRole } =
      resolveActorIdentity(actorOrId);
    const trimmedReason = dto?.reason?.trim() || null;
    const operationKey = dto?.operationKey?.trim() || null;
    const now = new Date();

    const cancelled = await this.db.client.$transaction(
      async (tx) => {
        await lockScheduleWrites(tx);

        const current = await tx.classSchedule.findUnique({
          where: { id },
          include: {
            gymClass: true,
            trainer: { include: { user: true } },
            cancelledBy: {
              include: { employeeProfile: true, memberProfile: true },
            },
            _count: this.activeOccupancyCountSelect,
          },
        });

        if (!current) {
          throw new NotFoundException(
            `Class schedule with ID "${id}" not found`,
          );
        }

        if (current.status === ScheduleStatus.CANCELLED) {
          if (operationKey && current.cancelOperationKey === operationKey) {
            return current;
          }
          throw new ConflictException(
            'Ca dạy này đã được huỷ trước đó (Schedule already cancelled)',
          );
        }

        if (current.status === ScheduleStatus.COMPLETED) {
          throw new ConflictException(
            'Không thể huỷ ca dạy đã hoàn thành (Cannot cancel completed schedule)',
          );
        }

        let actorRole = resolvedRole;
        if (!actorRole && actorId) {
          const assignment = await tx.userRoleAssignment.findFirst({
            where: { userId: actorId },
            include: { role: true },
          });
          actorRole = assignment?.role.code ?? null;
        }

        // Discover active reservable bookings and lock member/subscription rows in ascending UUID order
        const candidateRefs = await tx.classBooking.findMany({
          where: {
            scheduleId: id,
            status: BookingStatus.BOOKED,
            attendance: AttendanceStatus.PENDING,
          },
          select: {
            memberId: true,
            subscriptionId: true,
          },
        });

        const sortedMemberIds = Array.from(
          new Set(candidateRefs.map((b) => b.memberId)),
        ).sort();
        const sortedSubscriptionIds = Array.from(
          new Set(candidateRefs.map((b) => b.subscriptionId)),
        ).sort();

        if (sortedMemberIds.length > 0) {
          await tx.$queryRaw`
            SELECT id FROM member_profiles
            WHERE id = ANY(${sortedMemberIds}::uuid[])
            ORDER BY id ASC
            FOR UPDATE
          `;
        }
        if (sortedSubscriptionIds.length > 0) {
          await tx.$queryRaw`
            SELECT id FROM subscriptions
            WHERE id = ANY(${sortedSubscriptionIds}::uuid[])
            ORDER BY id ASC
            FOR UPDATE
          `;
        }

        const activeBookings = await tx.classBooking.findMany({
          where: {
            scheduleId: id,
            status: BookingStatus.BOOKED,
            attendance: AttendanceStatus.PENDING,
          },
          include: {
            member: { include: { user: true } },
            quota: true,
          },
        });

        const releasedBookingIds: string[] = [];
        const unlimitedBookingIds: string[] = [];
        const noChangeBookingIds: string[] = [];
        const quotaDecrements = new Map<string, number>();
        const quotaTransactions: Prisma.QuotaTransactionCreateManyInput[] = [];
        const bookingEvents: Prisma.ClassBookingEventCreateManyInput[] = [];
        const notifications: TransactionalNotificationInput[] = [];
        const sessionLabel = formatVietnamSessionWindow(
          current.startsAt,
          current.endsAt,
        );

        for (const booking of activeBookings) {
          const unlimitedQuota = booking.quota.allocated === null;
          const alreadyQueuedForQuota =
            quotaDecrements.get(booking.quotaId) ?? 0;
          const canReleaseOne =
            !unlimitedQuota &&
            booking.quota.reserved - alreadyQueuedForQuota >= 1;

          let quotaEffect: ClassQuotaEffect;
          let dbQuotaEffect: DbClassQuotaEffect;
          let reservedDelta = 0;

          if (unlimitedQuota) {
            quotaEffect = ClassQuotaEffect.UNLIMITED_NO_DEDUCTION;
            dbQuotaEffect = DbClassQuotaEffect.UNLIMITED_NO_DEDUCTION;
            unlimitedBookingIds.push(booking.id);
          } else if (canReleaseOne) {
            quotaEffect = ClassQuotaEffect.RELEASED_ONE;
            dbQuotaEffect = DbClassQuotaEffect.RELEASED_ONE;
            reservedDelta = -1;
            releasedBookingIds.push(booking.id);
            quotaDecrements.set(booking.quotaId, alreadyQueuedForQuota + 1);
          } else {
            quotaEffect = ClassQuotaEffect.NONE;
            dbQuotaEffect = DbClassQuotaEffect.NONE;
            noChangeBookingIds.push(booking.id);
          }

          quotaTransactions.push({
            quotaId: booking.quotaId,
            subscriptionId: booking.subscriptionId,
            type: QuotaTransactionType.REFUND,
            allocatedDelta: 0,
            reservedDelta,
            usedDelta: 0,
            idempotencyKey: `cancel-schedule-${id}-booking-${booking.id}`,
            referenceType: 'CLASS_BOOKING',
            referenceId: booking.id,
            reason:
              trimmedReason ??
              'Ca học bị huỷ bởi phòng tập (Class schedule cancelled by gym)',
            createdBy: actorId,
          });

          bookingEvents.push({
            bookingId: booking.id,
            scheduleId: id,
            memberId: booking.memberId,
            subscriptionId: booking.subscriptionId,
            quotaId: booking.quotaId,
            eventType: DbClassBookingEventType.CANCELLED_BY_GYM,
            bookingSource:
              (booking.bookingSource as DbClassBookingSource | null) ?? null,
            cancellationSource:
              DbClassCancellationSource.GYM_SCHEDULE_CANCELLED,
            quotaEffect: dbQuotaEffect,
            reservedDelta,
            usedDelta: 0,
            unlimitedQuota,
            reason: trimmedReason,
            actorId,
            actorRole,
            operationKey: `cancel-schedule-event:${id}:${booking.id}`,
            occurredAt: now,
          });

          if (booking.member.user?.isActive) {
            const quotaLabel = describeClassQuotaEffectVi(
              quotaEffect,
              unlimitedQuota,
            );
            const reasonClause = trimmedReason ? ` — ${trimmedReason}` : '';
            const quotaClause = quotaLabel ? ` — ${quotaLabel}` : '';
            notifications.push({
              userId: booking.member.userId,
              eventKey: `class-schedule-cancelled:${id}:member:${booking.memberId}`,
              title: `Hủy lớp ${current.gymClass.name}`,
              body: `Phòng tập hủy lớp ${current.gymClass.name} ${sessionLabel}${reasonClause}${quotaClause}.`,
              data: {
                type: NotificationEventType.CLASS_SCHEDULE_CANCELLED,
                scheduleId: id,
                bookingId: booking.id,
                className: current.gymClass.name,
                startsAt: current.startsAt.toISOString(),
                endsAt: current.endsAt.toISOString(),
                reason: trimmedReason,
                quotaEffect,
                unlimitedQuota,
                href: '/dashboard/member/schedule',
              },
            });
          }
        }

        // Batch quota updates: single ANY() statement when all finite releases are 1-per-quota
        const singleReleaseQuotaIds = Array.from(quotaDecrements.entries())
          .filter(([, dec]) => dec === 1)
          .map(([qId]) => qId);
        if (singleReleaseQuotaIds.length > 0) {
          await tx.$executeRaw`
            UPDATE "subscription_quotas"
            SET "reserved" = GREATEST(0, "reserved" - 1),
                "updated_at" = CURRENT_TIMESTAMP
            WHERE "id" = ANY(${singleReleaseQuotaIds}::uuid[])
          `;
        }
        for (const [quotaId, dec] of quotaDecrements.entries()) {
          if (dec > 1) {
            await tx.$executeRaw`
              UPDATE "subscription_quotas"
              SET "reserved" = GREATEST(0, "reserved" - ${dec}),
                  "updated_at" = CURRENT_TIMESTAMP
              WHERE "id" = ${quotaId}::uuid
            `;
          }
        }

        if (releasedBookingIds.length > 0) {
          await tx.classBooking.updateMany({
            where: { id: { in: releasedBookingIds } },
            data: {
              status: BookingStatus.CANCELLED,
              cancelledAt: now,
              cancelledById: actorId,
              cancellationSource:
                DbClassCancellationSource.GYM_SCHEDULE_CANCELLED,
              cancelReason: trimmedReason,
              lastQuotaEffect: DbClassQuotaEffect.RELEASED_ONE,
            },
          });
        }
        if (unlimitedBookingIds.length > 0) {
          await tx.classBooking.updateMany({
            where: { id: { in: unlimitedBookingIds } },
            data: {
              status: BookingStatus.CANCELLED,
              cancelledAt: now,
              cancelledById: actorId,
              cancellationSource:
                DbClassCancellationSource.GYM_SCHEDULE_CANCELLED,
              cancelReason: trimmedReason,
              lastQuotaEffect: DbClassQuotaEffect.UNLIMITED_NO_DEDUCTION,
            },
          });
        }
        if (noChangeBookingIds.length > 0) {
          await tx.classBooking.updateMany({
            where: { id: { in: noChangeBookingIds } },
            data: {
              status: BookingStatus.CANCELLED,
              cancelledAt: now,
              cancelledById: actorId,
              cancellationSource:
                DbClassCancellationSource.GYM_SCHEDULE_CANCELLED,
              cancelReason: trimmedReason,
              lastQuotaEffect: DbClassQuotaEffect.NONE,
            },
          });
        }

        if (quotaTransactions.length > 0) {
          await tx.quotaTransaction.createMany({
            data: quotaTransactions,
            skipDuplicates: true,
          });
        }
        if (bookingEvents.length > 0) {
          await tx.classBookingEvent.createMany({
            data: bookingEvents,
            skipDuplicates: true,
          });
        }

        const schedule = await tx.classSchedule.update({
          where: { id },
          data: {
            status: ScheduleStatus.CANCELLED,
            cancelledAt: now,
            cancelledById: actorId,
            cancelReason: trimmedReason,
            cancelOperationKey: operationKey,
          },
          include: {
            gymClass: true,
            trainer: { include: { user: true } },
            cancelledBy: {
              include: { employeeProfile: true, memberProfile: true },
            },
            _count: this.activeOccupancyCountSelect,
          },
        });

        await this.auditLogs.recordInTx(tx, {
          actorId,
          action: AuditAction.CANCEL_CLASS_SCHEDULE,
          entityType: AuditEntityType.CLASS_SCHEDULE,
          entityId: id,
          operationKey: operationKey ?? `cancel-schedule:${id}`,
          metadata: {
            classId: schedule.classId,
            className: schedule.gymClass.name,
            trainerId: schedule.trainerId,
            trainerName: schedule.trainer.fullName,
            startsAt: schedule.startsAt.toISOString(),
            endsAt: schedule.endsAt.toISOString(),
            reason: trimmedReason,
            affectedBookingCount: activeBookings.length,
            releasedFiniteQuotaCount: releasedBookingIds.length,
            unlimitedAffectedCount: unlimitedBookingIds.length,
          },
        });

        if (current.trainer.user?.isActive) {
          notifications.push({
            userId: current.trainer.userId,
            eventKey: `class-schedule-cancelled:${id}:trainer:${current.trainerId}`,
            title: `Hủy ca dạy lớp ${current.gymClass.name}`,
            body: `Ca dạy lớp ${current.gymClass.name} ${sessionLabel} đã bị hủy${trimmedReason ? ` — Lý do: ${trimmedReason}` : ''}.`,
            data: {
              type: NotificationEventType.CLASS_SCHEDULE_CANCELLED,
              scheduleId: id,
              className: current.gymClass.name,
              startsAt: current.startsAt.toISOString(),
              endsAt: current.endsAt.toISOString(),
              reason: trimmedReason,
              href: '/dashboard/schedule',
            },
          });
        }

        if (notifications.length > 0) {
          await this.notifications.notifyUsersInTx(tx, notifications);
        }

        if (options?.beforeCommitHook) {
          await options.beforeCommitHook(tx);
        }

        return schedule;
      },
      { maxWait: 10000, timeout: 15000 },
    );

    this.logger.warn(
      `Cancelled class schedule ${id} (${cancelled.gymClass.name}) by actor ${actorId ?? 'system'}. Reason: ${trimmedReason || 'None provided'}`,
    );

    return this.mapScheduleDetail(
      cancelled as unknown as RawScheduleWithRelations,
    );
  }

  // --- Helpers ---

  private validateTiming(start: Date, end: Date): void {
    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      throw new BadRequestException(
        'Invalid date format for startsAt or endsAt',
      );
    }

    if (start.getTime() >= end.getTime()) {
      throw new BadRequestException(
        'startsAt must be strictly earlier than endsAt',
      );
    }

    const diffMinutes = (end.getTime() - start.getTime()) / (1000 * 60);
    if (diffMinutes < 30 || diffMinutes > 180) {
      throw new BadRequestException(
        `Class schedule duration must be between 30 and 180 minutes (got ${Math.round(diffMinutes)} minutes)`,
      );
    }
  }

  private async validateTrainer(
    trainerId: string,
    classId: string,
    client: Prisma.TransactionClient = this.db.client,
  ): Promise<{
    id: string;
    userId: string;
    fullName: string;
    user: { isActive: boolean };
  }> {
    const employee = await client.employeeProfile.findUnique({
      where: { id: trainerId },
      include: {
        user: {
          include: {
            roles: {
              include: { role: true },
            },
          },
        },
      },
    });

    if (!employee) {
      throw new NotFoundException(`Trainer with ID "${trainerId}" not found`);
    }

    if (!employee.user.isActive) {
      throw new BadRequestException(
        'Trainer user account is inactive or disabled',
      );
    }

    const hasPtRole = employee.user.roles.some(
      (r) => r.role.code === UserRole.TRAINER,
    );
    if (!hasPtRole) {
      throw new BadRequestException(
        `Nhân viên "${employee.fullName}" không có chuyên môn/vai trò Huấn luyện viên (TRAINER role required)`,
      );
    }

    const qualification = await client.employeeClassQualification.findUnique({
      where: { employeeId_classId: { employeeId: trainerId, classId } },
      include: { gymClass: true },
    });
    if (!qualification || !qualification.gymClass.isActive) {
      throw new BadRequestException(
        'HLV chưa được phân công bộ môn này hoặc bộ môn đã ngừng hoạt động.',
      );
    }

    if (!employee.canTeachClasses) {
      throw new BadRequestException(
        `Huấn luyện viên "${employee.fullName}" hiện không nhận lịch dạy lớp nhóm mới`,
      );
    }

    return {
      id: employee.id,
      userId: employee.userId,
      fullName: employee.fullName,
      user: { isActive: employee.user.isActive },
    };
  }

  private async assertNoTrainerConflicts(
    trainerId: string,
    start: Date,
    end: Date,
    excludeScheduleId?: string,
    client: Prisma.TransactionClient = this.db.client,
  ): Promise<void> {
    // 1. Check overlapping active ClassSchedule
    const classConflict = await client.classSchedule.findFirst({
      where: {
        trainerId,
        status: ScheduleStatus.SCHEDULED,
        id: excludeScheduleId ? { not: excludeScheduleId } : undefined,
        startsAt: { lt: end },
        endsAt: { gt: start },
      },
      include: { gymClass: true },
    });

    if (classConflict) {
      throw new ConflictException(
        `Huấn luyện viên đã có lịch dạy lớp "${classConflict.gymClass.name}" vào khung giờ này (Trainer conflict with existing class schedule)`,
      );
    }

    // Retired PT records remain historical and do not block group classes.
  }

  private mapScheduleDetail(
    item: RawScheduleWithRelations,
    includeBookings: boolean = false,
  ): ClassScheduleDetail {
    const bookedCount = item._count?.bookings ?? 0;
    const remainingSlots = Math.max(0, item.capacity - bookedCount);

    let bookings: ClassScheduleBookingSummary[] | undefined = undefined;
    if (includeBookings && item.bookings) {
      bookings = item.bookings.map((b) => ({
        id: b.id,
        memberId: b.memberId,
        memberCode: `MEM-${b.member.id.replace(/-/g, '').slice(0, 8).toUpperCase()}`,
        memberFullName: b.member.fullName,
        status: b.status,
        attendance: b.attendance,
        bookingSource: b.bookingSource ?? null,
        attendedAt: b.attendedAt ? b.attendedAt.toISOString() : null,
        cancelledAt: b.cancelledAt ? b.cancelledAt.toISOString() : null,
        cancelReason: b.cancelReason ?? null,
        createdAt: b.createdAt.toISOString(),
      }));
    }

    const cancelledByName =
      item.cancelledBy?.employeeProfile?.fullName ??
      item.cancelledBy?.memberProfile?.fullName ??
      item.cancelledBy?.email ??
      null;

    return {
      id: item.id,
      classId: item.classId,
      className: item.gymClass?.name ?? '',
      classDescription: item.gymClass?.description ?? null,
      trainerId: item.trainerId,
      trainerName: item.trainer?.fullName ?? '',
      trainerPhone: item.trainer?.phone ?? null,
      startsAt: item.startsAt.toISOString(),
      endsAt: item.endsAt.toISOString(),
      capacity: item.capacity,
      bookedCount,
      remainingSlots,
      status: item.status as ScheduleStatus,
      cancelledAt: item.cancelledAt ? item.cancelledAt.toISOString() : null,
      cancelledById: item.cancelledById ?? null,
      cancelledByName,
      cancelReason: item.cancelReason ?? null,
      bookings,
    };
  }
}
