import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AttendanceStatus,
  AuditAction,
  AuditEntityType,
  AuthUser,
  BookingStatus,
  CLASS_WALK_IN_POLICY,
  ClassBookingDetail,
  ClassBookingView,
  ClassBookingEventDetail,
  ClassBookingEventType,
  ClassBookingSource,
  ClassCancellationSource,
  ClassQuotaEffect,
  NotificationEventType,
  PaginatedClassBookingsResponse,
  QuotaTransactionType,
  ScheduleStatus,
  ServiceTypeCode,
  SubscriptionStatus,
  UserRole,
  describeClassQuotaEffectVi,
  evaluateClassWalkInWindow,
} from '@gym/contracts';
import {
  ClassBookingEventType as DbClassBookingEventType,
  ClassBookingSource as DbClassBookingSource,
  ClassCancellationSource as DbClassCancellationSource,
  ClassQuotaEffect as DbClassQuotaEffect,
  Prisma,
  UserRole as DbUserRole,
} from '@gym/database';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import {
  assertAttendanceTime,
  assertBookingAccess,
  lockScheduleWrites,
} from '../common/booking-access';
import { DatabaseService } from '../database/database.module';
import { NotificationsService } from '../notifications/notifications.service';
import { CancelClassBookingDto } from './dto/cancel-class-booking.dto';
import { CreateClassBookingDto } from './dto/create-class-booking.dto';
import { CreateWalkInAttendanceDto } from './dto/create-walk-in-attendance.dto';
import { MarkClassAttendanceDto } from './dto/mark-attendance.dto';
import { QueryClassBookingsDto } from './dto/query-class-bookings.dto';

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

function formatVietnamSessionWindow(startsAt: Date, endsAt: Date): string {
  return `ngày ${viDateFmt.format(startsAt)} (${viTimeFmt.format(startsAt)} – ${viTimeFmt.format(endsAt)})`;
}

function resolvePrimaryDbRole(roles: ReadonlyArray<UserRole>): DbUserRole {
  if (roles.includes(UserRole.ADMIN)) return DbUserRole.ADMIN;
  if (roles.includes(UserRole.STAFF)) return DbUserRole.STAFF;
  if (roles.includes(UserRole.TRAINER)) return DbUserRole.TRAINER;
  return DbUserRole.MEMBER;
}

interface RawBookingEventWithRelations {
  id: string;
  bookingId: string;
  scheduleId: string;
  eventType: string;
  bookingSource: string | null;
  cancellationSource: string | null;
  quotaEffect: string;
  reservedDelta: number;
  usedDelta: number;
  unlimitedQuota: boolean;
  reason: string | null;
  actorId: string | null;
  actorRole: string | null;
  occurredAt: Date;
  actor?: {
    email: string;
    employeeProfile?: { fullName: string } | null;
    memberProfile?: { fullName: string } | null;
  } | null;
}

interface RawBookingWithRelations {
  id: string;
  scheduleId: string;
  memberId: string;
  subscriptionId: string;
  quotaId: string;
  status: string;
  attendance: string;
  bookingSource?: string | null;
  cancellationSource?: string | null;
  cancelReason?: string | null;
  cancelledById?: string | null;
  lastQuotaEffect?: string | null;
  cancelledAt: Date | null;
  attendedAt: Date | null;
  createdAt: Date;
  quota?: {
    allocated: number | null;
  } | null;
  cancelledBy?: {
    email: string;
    employeeProfile?: { fullName: string } | null;
    memberProfile?: { fullName: string } | null;
  } | null;
  schedule: {
    id: string;
    startsAt: Date;
    endsAt: Date;
    gymClass: {
      name: string;
      description: string | null;
    };
    trainer: {
      fullName: string;
      phone: string | null;
    };
  };
  member: {
    id: string;
    fullName: string;
    idPhotoUrl?: string | null;
  };
  events?: RawBookingEventWithRelations[];
}

@Injectable()
export class ClassBookingsService {
  private readonly logger = new Logger(ClassBookingsService.name);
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

  /** Remote PostgreSQL needs room for atomic quota, booking, event and audit writes.
   * Keep a finite deadline: slow/failed transactions roll back before returning a retryable error.
   */
  private async runBookingTransaction<T>(
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.db.client.$transaction(work, {
        maxWait: 10_000,
        timeout: 30_000,
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === 'P2028' || error.code === 'P2024')
      ) {
        this.logger.warn(
          'Class booking transaction could not finish within its database deadline.',
        );
        throw new ServiceUnavailableException(
          'Kết nối dữ liệu đang chậm, chưa thể hoàn tất thao tác lớp học. Vui lòng thử lại.',
        );
      }
      throw error;
    }
  }

  private readonly detailInclude = {
    schedule: {
      include: {
        gymClass: true,
        trainer: true,
      },
    },
    member: true,
    quota: { select: { allocated: true } },
    cancelledBy: {
      include: {
        employeeProfile: true,
        memberProfile: true,
      },
    },
    events: {
      orderBy: [{ occurredAt: 'desc' as const }, { id: 'desc' as const }],
      include: {
        actor: {
          include: {
            employeeProfile: true,
            memberProfile: true,
          },
        },
      },
    },
  } satisfies Prisma.ClassBookingInclude;

  async createBooking(
    dto: CreateClassBookingDto,
    user: AuthUser,
  ): Promise<ClassBookingDetail> {
    const isStaffOrAdmin =
      user.roles.includes(UserRole.ADMIN) ||
      user.roles.includes(UserRole.STAFF);

    // 1. Resolve target member
    let targetMember: {
      id: string;
      fullName: string;
      userId: string;
      user: { isActive: boolean };
    } | null = null;

    if (user.roles.includes(UserRole.MEMBER) && !dto.memberId) {
      targetMember = await this.db.client.memberProfile.findUnique({
        where: { userId: user.id },
        include: { user: true },
      });
      if (!targetMember) {
        throw new NotFoundException(
          'Member profile not found for current user',
        );
      }
    } else {
      if (!dto.memberId) {
        throw new BadRequestException(
          'memberId is required when booking on behalf of member',
        );
      }
      targetMember = await this.db.client.memberProfile.findUnique({
        where: { id: dto.memberId },
        include: { user: true },
      });
      if (!targetMember) {
        throw new NotFoundException(
          `Member with ID "${dto.memberId}" not found`,
        );
      }
    }

    if (
      user.roles.includes(UserRole.MEMBER) &&
      !isStaffOrAdmin &&
      targetMember.userId !== user.id
    ) {
      throw new ForbiddenException(
        'Hội viên chỉ được đặt lịch cho chính mình.',
      );
    }
    if (!targetMember.user.isActive) {
      throw new ConflictException(
        'Tài khoản hội viên đã bị khoá hoặc ngưng hoạt động',
      );
    }

    const bookingSource =
      !isStaffOrAdmin || targetMember.userId === user.id
        ? DbClassBookingSource.MEMBER_SELF
        : DbClassBookingSource.STAFF_ON_BEHALF;
    const actorRole = resolvePrimaryDbRole(user.roles);

    const booking = await this.runBookingTransaction(async (tx) => {
      await lockScheduleWrites(tx);
      await tx.$queryRaw`SELECT id FROM member_profiles WHERE id = ${targetMember.id}::uuid FOR UPDATE`;

      // 2. Validate schedule
      const schedule = await tx.classSchedule.findUnique({
        where: { id: dto.scheduleId },
        include: {
          gymClass: true,
          trainer: true,
        },
      });

      if (!schedule) {
        throw new NotFoundException(
          `Class schedule with ID "${dto.scheduleId}" not found`,
        );
      }

      if (schedule.status !== ScheduleStatus.SCHEDULED) {
        throw new ConflictException(
          `Không thể đặt chỗ cho ca dạy có trạng thái ${schedule.status}`,
        );
      }

      const now = new Date();
      if (schedule.startsAt.getTime() <= now.getTime()) {
        throw new BadRequestException(
          'Không thể đặt chỗ cho ca dạy đã diễn ra hoặc đã kết thúc',
        );
      }

      // Check capacity across all non-cancelled seats
      const occupiedCount = await tx.classBooking.count({
        where: {
          scheduleId: dto.scheduleId,
          status: {
            in: [
              BookingStatus.BOOKED,
              BookingStatus.COMPLETED,
              BookingStatus.NO_SHOW,
            ],
          },
        },
      });

      if (occupiedCount >= schedule.capacity) {
        throw new ConflictException(
          'Lớp học đã đủ sĩ số (Class schedule is fully booked)',
        );
      }

      // Check if member already booked
      const existing = await tx.classBooking.findUnique({
        where: {
          scheduleId_memberId: {
            scheduleId: dto.scheduleId,
            memberId: targetMember.id,
          },
        },
      });

      if (existing && existing.status !== BookingStatus.CANCELLED) {
        throw new ConflictException(
          'Hội viên đã đặt chỗ cho ca dạy này (Member already has an active booking for this schedule)',
        );
      }

      const overlappingClass = await tx.classBooking.findFirst({
        where: {
          memberId: targetMember.id,
          status: { in: [BookingStatus.BOOKED, BookingStatus.COMPLETED] },
          schedule: {
            status: { not: ScheduleStatus.CANCELLED },
            startsAt: { lt: schedule.endsAt },
            endsAt: { gt: schedule.startsAt },
          },
        },
      });
      // PT 1–1 is retired; retained PT appointments do not occupy the active class calendar.
      if (overlappingClass) {
        throw new ConflictException('Hội viên đã có lịch lớp trùng thời gian.');
      }

      // Check active subscription covering class date
      const activeSub = await tx.subscription.findFirst({
        where: {
          memberId: targetMember.id,
          status: SubscriptionStatus.ACTIVE,
          startDate: { lte: schedule.startsAt },
          endDate: { gte: schedule.startsAt },
        },
        include: {
          quotas: {
            include: { serviceType: true },
          },
        },
        orderBy: { endDate: 'desc' },
      });

      if (!activeSub) {
        throw new BadRequestException(
          'Hội viên không có gói tập đang hoạt động bao trùm ngày diễn ra lớp học (No active subscription covering class date)',
        );
      }

      await assertBookingAccess(
        tx,
        activeSub.id,
        schedule.startsAt,
        schedule.endsAt,
      );

      // Check CLASS quota entitlement
      const classQuota = activeSub.quotas.find(
        (q) => q.serviceType.code === ServiceTypeCode.CLASS,
      );

      if (!classQuota) {
        throw new BadRequestException(
          'Gói tập của hội viên không bao gồm quyền tham gia lớp học (CLASS entitlement required)',
        );
      }

      const unlimitedQuota = classQuota.allocated === null;
      const dbQuotaEffect = unlimitedQuota
        ? DbClassQuotaEffect.UNLIMITED_NO_DEDUCTION
        : DbClassQuotaEffect.RESERVED_ONE;
      const opToken = randomUUID();

      // Check remaining quota
      if (!unlimitedQuota) {
        const remaining =
          classQuota.allocated! - classQuota.reserved - classQuota.used;
        if (remaining <= 0) {
          throw new ConflictException(
            'Gói tập đã hết số lượt tham gia lớp học (CLASS quota exhausted)',
          );
        }

        const reserved =
          await tx.$executeRaw`UPDATE subscription_quotas SET reserved = reserved + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ${classQuota.id}::uuid AND used + reserved < allocated`;
        if (reserved !== 1) {
          throw new ConflictException('Gói tập đã hết lượt khả dụng.');
        }

        await tx.quotaTransaction.create({
          data: {
            quotaId: classQuota.id,
            subscriptionId: activeSub.id,
            type: QuotaTransactionType.RESERVE,
            reservedDelta: 1,
            idempotencyKey: `book-schedule-${dto.scheduleId}-member-${targetMember.id}-${opToken}`,
            referenceType: 'CLASS_BOOKING',
            referenceId: dto.scheduleId,
            reason: `Đặt chỗ lớp học ${schedule.gymClass.name}`,
            createdBy: user.id,
          },
        });
      } else {
        await tx.quotaTransaction.create({
          data: {
            quotaId: classQuota.id,
            subscriptionId: activeSub.id,
            type: QuotaTransactionType.RESERVE,
            reservedDelta: 0,
            idempotencyKey: `book-schedule-${dto.scheduleId}-member-${targetMember.id}-${opToken}`,
            referenceType: 'CLASS_BOOKING',
            referenceId: dto.scheduleId,
            reason: `Đặt chỗ lớp học (Gói không giới hạn) ${schedule.gymClass.name}`,
            createdBy: user.id,
          },
        });
      }

      const isRebooking = Boolean(existing);

      // Upsert booking while keeping prior ClassBookingEvent records intact
      const savedBooking = await tx.classBooking.upsert({
        where: {
          scheduleId_memberId: {
            scheduleId: dto.scheduleId,
            memberId: targetMember.id,
          },
        },
        create: {
          scheduleId: dto.scheduleId,
          memberId: targetMember.id,
          subscriptionId: activeSub.id,
          quotaId: classQuota.id,
          status: BookingStatus.BOOKED,
          attendance: AttendanceStatus.PENDING,
          bookingSource,
          createdById: user.id,
          lastQuotaEffect: dbQuotaEffect,
        },
        update: {
          subscriptionId: activeSub.id,
          quotaId: classQuota.id,
          status: BookingStatus.BOOKED,
          attendance: AttendanceStatus.PENDING,
          bookingSource,
          createdById: user.id,
          cancelledAt: null,
          cancelledById: null,
          cancellationSource: null,
          cancelReason: null,
          attendedAt: null,
          attendedById: null,
          lastQuotaEffect: dbQuotaEffect,
        },
      });

      await tx.classBookingEvent.create({
        data: {
          bookingId: savedBooking.id,
          scheduleId: dto.scheduleId,
          memberId: targetMember.id,
          subscriptionId: activeSub.id,
          quotaId: classQuota.id,
          eventType: isRebooking
            ? DbClassBookingEventType.REBOOKED
            : DbClassBookingEventType.BOOKED,
          bookingSource,
          quotaEffect: dbQuotaEffect,
          reservedDelta: unlimitedQuota ? 0 : 1,
          usedDelta: 0,
          unlimitedQuota,
          actorId: user.id,
          actorRole,
          occurredAt: now,
        },
      });

      await this.auditLogs.recordInTx(tx, {
        actorId: user.id,
        action: AuditAction.CREATE_CLASS_BOOKING,
        entityType: AuditEntityType.CLASS_BOOKING,
        entityId: savedBooking.id,
        operationKey: `class-booking:${savedBooking.id}:${opToken}`,
        metadata: {
          scheduleId: dto.scheduleId,
          className: schedule.gymClass.name,
          memberId: targetMember.id,
          subscriptionId: activeSub.id,
          bookingSource,
          isRebooking,
          unlimitedQuota,
        },
      });

      if (
        bookingSource === DbClassBookingSource.STAFF_ON_BEHALF &&
        targetMember.userId !== user.id &&
        targetMember.user.isActive
      ) {
        const sessionLabel = formatVietnamSessionWindow(
          schedule.startsAt,
          schedule.endsAt,
        );
        await this.notifications.notifyUsersInTx(tx, [
          {
            userId: targetMember.userId,
            eventKey: `class-booking-staff:${savedBooking.id}:${opToken}`,
            title: `Đăng ký lớp ${schedule.gymClass.name}`,
            body: `Quầy lễ tân đã đặt chỗ lớp ${schedule.gymClass.name} (${sessionLabel}) cho bạn.`,
            data: {
              type: NotificationEventType.CLASS_BOOKING_CREATED_BY_STAFF,
              scheduleId: dto.scheduleId,
              bookingId: savedBooking.id,
              className: schedule.gymClass.name,
              startsAt: schedule.startsAt.toISOString(),
              href: '/dashboard/member/schedule',
            },
          },
        ]);
      }

      return tx.classBooking.findUniqueOrThrow({
        where: { id: savedBooking.id },
        include: this.detailInclude,
      });
    });

    this.logger.log(
      `Class booking created: Booking ${booking.id} for member ${targetMember.fullName} (${targetMember.id}) in schedule ${booking.schedule.id} (${booking.schedule.gymClass.name})`,
    );

    return this.mapBookingDetail(booking as unknown as RawBookingWithRelations);
  }

  /**
   * Staff/Admin desk walk-in attendance for unbooked members within [startsAt, startsAt + 10 min] and before endsAt.
   */
  async deskWalkIn(
    dto: CreateWalkInAttendanceDto,
    user: AuthUser,
    options?: {
      serverNowOverride?: Date;
      beforeCommitHook?: (tx: Prisma.TransactionClient) => Promise<void>;
    },
  ): Promise<ClassBookingDetail> {
    const canWalkIn = user.roles.some((role) =>
      (CLASS_WALK_IN_POLICY.allowedRoles as readonly string[]).includes(role),
    );
    if (!canWalkIn) {
      throw new ForbiddenException(
        'Chỉ Quản trị viên hoặc Lễ tân mới được nhận khách đến trực tiếp tại quầy.',
      );
    }

    const opKey = dto.operationKey?.trim() || null;
    const durableOpKey = opKey ? `walk-in:${user.id}:${opKey}` : null;
    const actorRole = resolvePrimaryDbRole(user.roles);

    const outcome = await this.runBookingTransaction(async (tx) => {
      await lockScheduleWrites(tx);

      // 1. Idempotent replay check before mutating state
      if (durableOpKey) {
        const existingEvent = await tx.classBookingEvent.findUnique({
          where: { operationKey: durableOpKey },
        });
        if (existingEvent) {
          if (
            existingEvent.scheduleId !== dto.scheduleId ||
            existingEvent.memberId !== dto.memberId
          ) {
            throw new ConflictException(
              'Khóa thao tác khách trực tiếp đã được dùng cho ca học hoặc hội viên khác.',
            );
          }
          const replayed = await tx.classBooking.findUniqueOrThrow({
            where: { id: existingEvent.bookingId },
            include: this.detailInclude,
          });
          return { booking: replayed, replayed: true };
        }
      }

      // 2. Lock member profile in established order (lockScheduleWrites -> member_profiles -> subscriptions)
      const targetMember = await tx.memberProfile.findUnique({
        where: { id: dto.memberId },
        include: { user: true },
      });
      if (!targetMember) {
        throw new NotFoundException(
          `Member with ID "${dto.memberId}" not found`,
        );
      }
      await tx.$queryRaw`SELECT id FROM member_profiles WHERE id = ${targetMember.id}::uuid FOR UPDATE`;

      if (!targetMember.user.isActive) {
        throw new ConflictException(
          'Tài khoản hội viên đã bị khoá hoặc ngưng hoạt động',
        );
      }

      // 3. Validate schedule & walk-in timing window
      const schedule = await tx.classSchedule.findUnique({
        where: { id: dto.scheduleId },
        include: {
          gymClass: true,
          trainer: true,
        },
      });
      if (!schedule) {
        throw new NotFoundException(
          `Class schedule with ID "${dto.scheduleId}" not found`,
        );
      }
      if (schedule.status !== ScheduleStatus.SCHEDULED) {
        throw new ConflictException(
          'Ca học đã bị huỷ hoặc đã hoàn thành, không thể nhận khách trực tiếp.',
        );
      }

      const now = options?.serverNowOverride
        ? new Date(options.serverNowOverride)
        : new Date();
      const windowCheck = evaluateClassWalkInWindow(
        schedule.startsAt,
        schedule.endsAt,
        now,
      );
      if (!windowCheck.allowed) {
        if (windowCheck.reason === 'BEFORE_START') {
          throw new BadRequestException(
            'Ca học chưa bắt đầu. Vui lòng sử dụng luồng đặt chỗ trước giờ học.',
          );
        }
        if (windowCheck.reason === 'AT_OR_AFTER_END') {
          throw new BadRequestException(
            'Ca học đã kết thúc, không thể nhận khách đến trực tiếp.',
          );
        }
        if (windowCheck.reason === 'AFTER_GRACE_WINDOW') {
          throw new BadRequestException(
            `Đã quá ${CLASS_WALK_IN_POLICY.graceMinutesAfterStart} phút sau giờ bắt đầu lớp, không thể nhận khách trực tiếp.`,
          );
        }
        throw new BadRequestException('Thời gian ca học không hợp lệ.');
      }

      // 4. Existing booking check: pre-booked members must use attendance, never a duplicate walk-in
      const existingBooking = await tx.classBooking.findUnique({
        where: {
          scheduleId_memberId: {
            scheduleId: dto.scheduleId,
            memberId: targetMember.id,
          },
        },
      });
      if (existingBooking) {
        if (existingBooking.status === BookingStatus.BOOKED) {
          throw new ConflictException(
            'Hội viên đã có đặt chỗ trong ca học này. Vui lòng dùng thao tác điểm danh trên danh sách lớp.',
          );
        }
        if (
          existingBooking.status === BookingStatus.COMPLETED ||
          existingBooking.attendance === AttendanceStatus.PRESENT
        ) {
          throw new ConflictException(
            'Hội viên đã được điểm danh có mặt trong ca học này.',
          );
        }
        if (existingBooking.status === BookingStatus.NO_SHOW) {
          throw new ConflictException(
            'Hội viên đã được ghi nhận trạng thái trong ca học này.',
          );
        }
      }

      // 5. Capacity check across all non-cancelled seats (serializes last-seat competition)
      const occupiedCount = await tx.classBooking.count({
        where: {
          scheduleId: dto.scheduleId,
          status: {
            in: [
              BookingStatus.BOOKED,
              BookingStatus.COMPLETED,
              BookingStatus.NO_SHOW,
            ],
          },
        },
      });
      if (occupiedCount >= schedule.capacity) {
        throw new ConflictException(
          'Lớp học đã đủ sĩ số (Class schedule is fully booked)',
        );
      }

      // 6. Overlapping class check
      const overlappingClass = await tx.classBooking.findFirst({
        where: {
          memberId: targetMember.id,
          scheduleId: { not: dto.scheduleId },
          status: { in: [BookingStatus.BOOKED, BookingStatus.COMPLETED] },
          schedule: {
            status: { not: ScheduleStatus.CANCELLED },
            startsAt: { lt: schedule.endsAt },
            endsAt: { gt: schedule.startsAt },
          },
        },
      });
      if (overlappingClass) {
        throw new ConflictException('Hội viên đã có lịch lớp trùng thời gian.');
      }

      // 7. Paid eligible CLASS subscription & freeze check (allows subscriptions activated up to walk-in moment `now`)
      const activeSub = await tx.subscription.findFirst({
        where: {
          memberId: targetMember.id,
          status: SubscriptionStatus.ACTIVE,
          startDate: { lte: schedule.startsAt },
          endDate: { gte: schedule.endsAt },
        },
        include: {
          quotas: {
            include: { serviceType: true },
          },
        },
        orderBy: { endDate: 'desc' },
      });
      if (!activeSub) {
        throw new BadRequestException(
          'Hội viên không có gói tập hợp lệ đang hoạt động trong khung giờ ca học.',
        );
      }

      await tx.$queryRaw`SELECT id FROM subscriptions WHERE id = ${activeSub.id}::uuid FOR UPDATE`;
      const lockedSub = await tx.subscription.findUniqueOrThrow({
        where: { id: activeSub.id },
        include: { member: { include: { user: true } } },
      });
      if (
        lockedSub.status !== 'ACTIVE' ||
        lockedSub.paymentStatus !== 'PAID' ||
        !lockedSub.member.user.isActive ||
        lockedSub.startDate > schedule.startsAt ||
        lockedSub.endDate < schedule.endsAt
      ) {
        throw new BadRequestException(
          'Gói tập chưa thanh toán đủ hoặc không còn quyền tham gia buổi tập.',
        );
      }
      const overlappingFreeze = await tx.subscriptionFreeze.findFirst({
        where: {
          subscriptionId: activeSub.id,
          status: 'APPROVED',
          restoredAt: null,
          startsAt: { lt: schedule.endsAt },
          endsAt: { gt: schedule.startsAt },
        },
      });
      if (overlappingFreeze) {
        throw new ConflictException(
          'Buổi tập nằm trong thời gian bảo lưu đã duyệt.',
        );
      }

      const classQuota = activeSub.quotas.find(
        (q) => q.serviceType.code === ServiceTypeCode.CLASS,
      );
      if (!classQuota) {
        throw new BadRequestException(
          'Gói tập của hội viên không bao gồm quyền tham gia lớp học (CLASS entitlement required)',
        );
      }

      const unlimitedQuota = classQuota.allocated === null;
      const ledgerToken = opKey ?? randomUUID();

      // 8. Two-phase quota: reserve then consume atomically
      if (!unlimitedQuota) {
        const reservedRows =
          await tx.$executeRaw`UPDATE subscription_quotas SET reserved = reserved + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ${classQuota.id}::uuid AND used + reserved < allocated`;
        if (reservedRows !== 1) {
          throw new ConflictException(
            'Gói tập đã hết số lượt tham gia lớp học (CLASS quota exhausted)',
          );
        }

        await tx.quotaTransaction.create({
          data: {
            quotaId: classQuota.id,
            subscriptionId: activeSub.id,
            type: QuotaTransactionType.RESERVE,
            reservedDelta: 1,
            usedDelta: 0,
            idempotencyKey: `walkin-reserve-${dto.scheduleId}-${targetMember.id}-${ledgerToken}`,
            referenceType: 'CLASS_BOOKING',
            referenceId: dto.scheduleId,
            reason: `Giữ lượt khách trực tiếp tại quầy lớp ${schedule.gymClass.name}`,
            createdBy: user.id,
          },
        });

        const consumedRows =
          await tx.$executeRaw`UPDATE subscription_quotas SET reserved = reserved - 1, used = used + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ${classQuota.id}::uuid AND reserved >= 1`;
        if (consumedRows !== 1) {
          throw new ConflictException(
            'Không thể xác nhận tiêu dùng lượt lớp học cho khách trực tiếp.',
          );
        }

        await tx.quotaTransaction.create({
          data: {
            quotaId: classQuota.id,
            subscriptionId: activeSub.id,
            type: QuotaTransactionType.USE,
            reservedDelta: -1,
            usedDelta: 1,
            idempotencyKey: `walkin-consume-${dto.scheduleId}-${targetMember.id}-${ledgerToken}`,
            referenceType: 'CLASS_BOOKING',
            referenceId: dto.scheduleId,
            reason: `Điểm danh khách trực tiếp tại quầy lớp ${schedule.gymClass.name}`,
            createdBy: user.id,
          },
        });
      } else {
        await tx.quotaTransaction.create({
          data: {
            quotaId: classQuota.id,
            subscriptionId: activeSub.id,
            type: QuotaTransactionType.RESERVE,
            reservedDelta: 0,
            usedDelta: 0,
            idempotencyKey: `walkin-reserve-${dto.scheduleId}-${targetMember.id}-${ledgerToken}`,
            referenceType: 'CLASS_BOOKING',
            referenceId: dto.scheduleId,
            reason: `Giữ chỗ khách trực tiếp (Gói không giới hạn) lớp ${schedule.gymClass.name}`,
            createdBy: user.id,
          },
        });
        await tx.quotaTransaction.create({
          data: {
            quotaId: classQuota.id,
            subscriptionId: activeSub.id,
            type: QuotaTransactionType.USE,
            reservedDelta: 0,
            usedDelta: 0,
            idempotencyKey: `walkin-consume-${dto.scheduleId}-${targetMember.id}-${ledgerToken}`,
            referenceType: 'CLASS_BOOKING',
            referenceId: dto.scheduleId,
            reason: `Điểm danh khách trực tiếp (Gói không giới hạn) lớp ${schedule.gymClass.name}`,
            createdBy: user.id,
          },
        });
      }

      const dbQuotaEffect = unlimitedQuota
        ? DbClassQuotaEffect.UNLIMITED_NO_DEDUCTION
        : DbClassQuotaEffect.RESERVED_AND_CONSUMED_ONE;

      // 9. Create or transition cancelled booking with real attendance timestamp & DESK_WALK_IN source
      const savedBooking = await tx.classBooking.upsert({
        where: {
          scheduleId_memberId: {
            scheduleId: dto.scheduleId,
            memberId: targetMember.id,
          },
        },
        create: {
          scheduleId: dto.scheduleId,
          memberId: targetMember.id,
          subscriptionId: activeSub.id,
          quotaId: classQuota.id,
          status: BookingStatus.COMPLETED,
          attendance: AttendanceStatus.PRESENT,
          bookingSource: DbClassBookingSource.DESK_WALK_IN,
          createdById: user.id,
          attendedById: user.id,
          attendedAt: now,
          lastQuotaEffect: dbQuotaEffect,
        },
        update: {
          subscriptionId: activeSub.id,
          quotaId: classQuota.id,
          status: BookingStatus.COMPLETED,
          attendance: AttendanceStatus.PRESENT,
          bookingSource: DbClassBookingSource.DESK_WALK_IN,
          createdById: user.id,
          attendedById: user.id,
          attendedAt: now,
          cancelledAt: null,
          cancelledById: null,
          cancellationSource: null,
          cancelReason: null,
          lastQuotaEffect: dbQuotaEffect,
        },
      });

      await tx.classBookingEvent.create({
        data: {
          bookingId: savedBooking.id,
          scheduleId: dto.scheduleId,
          memberId: targetMember.id,
          subscriptionId: activeSub.id,
          quotaId: classQuota.id,
          eventType: DbClassBookingEventType.WALK_IN_ATTENDED,
          bookingSource: DbClassBookingSource.DESK_WALK_IN,
          quotaEffect: dbQuotaEffect,
          reservedDelta: 0,
          usedDelta: unlimitedQuota ? 0 : 1,
          unlimitedQuota,
          actorId: user.id,
          actorRole,
          operationKey: durableOpKey,
          occurredAt: now,
        },
      });

      await this.auditLogs.recordInTx(tx, {
        actorId: user.id,
        action: AuditAction.DESK_WALK_IN_ATTENDANCE,
        entityType: AuditEntityType.CLASS_BOOKING,
        entityId: savedBooking.id,
        operationKey: durableOpKey ?? `walk-in-booking:${savedBooking.id}`,
        metadata: {
          scheduleId: dto.scheduleId,
          className: schedule.gymClass.name,
          memberId: targetMember.id,
          subscriptionId: activeSub.id,
          bookingSource: ClassBookingSource.DESK_WALK_IN,
          attendedAt: now.toISOString(),
          unlimitedQuota,
        },
      });

      if (options?.beforeCommitHook) {
        await options.beforeCommitHook(tx);
      }

      const hydrated = await tx.classBooking.findUniqueOrThrow({
        where: { id: savedBooking.id },
        include: this.detailInclude,
      });
      return { booking: hydrated, replayed: false };
    });

    if (!outcome.replayed) {
      this.logger.log(
        `Desk walk-in attendance recorded: Booking ${outcome.booking.id} in schedule ${dto.scheduleId} by actor ${user.id}`,
      );
    }

    return this.mapBookingDetail(
      outcome.booking as unknown as RawBookingWithRelations,
    );
  }

  async cancelBooking(
    bookingId: string,
    user: AuthUser,
    dto?: CancelClassBookingDto,
  ): Promise<ClassBookingDetail> {
    const isStaffOrAdmin =
      user.roles.includes(UserRole.ADMIN) ||
      user.roles.includes(UserRole.STAFF);

    const booking = await this.db.client.classBooking.findUnique({
      where: { id: bookingId },
      include: {
        schedule: {
          include: {
            gymClass: true,
            trainer: true,
          },
        },
        member: { include: { user: true } },
      },
    });

    if (!booking) {
      throw new NotFoundException(`Booking with ID "${bookingId}" not found`);
    }

    // Check Member ownership before acquiring locks
    if (!isStaffOrAdmin) {
      if (booking.member.userId !== user.id) {
        throw new ForbiddenException(
          'Hội viên không có quyền huỷ đặt chỗ của người khác',
        );
      }
    }

    const opKey = dto?.operationKey?.trim() || null;
    const durableCancelKey = opKey ? `cancel-booking:${opKey}` : null;
    const trimmedReason = dto?.reason?.trim() || null;
    const actorRole = resolvePrimaryDbRole(user.roles);

    // Atomic transaction for cancellation, quota refund, append-only event, audit & notification
    const cancelled = await this.runBookingTransaction(async (tx) => {
      await lockScheduleWrites(tx);
      await tx.$queryRaw`SELECT id FROM member_profiles WHERE id = ${booking.memberId}::uuid FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM subscriptions WHERE id = ${booking.subscriptionId}::uuid FOR UPDATE`;

      if (durableCancelKey) {
        const existingCancelEvent = await tx.classBookingEvent.findUnique({
          where: { operationKey: durableCancelKey },
        });
        if (existingCancelEvent) {
          if (existingCancelEvent.bookingId !== bookingId) {
            throw new ConflictException(
              'Khóa thao tác hủy đặt chỗ đã được dùng cho đặt chỗ khác.',
            );
          }
          return tx.classBooking.findUniqueOrThrow({
            where: { id: bookingId },
            include: this.detailInclude,
          });
        }
      }

      const current = await tx.classBooking.findUniqueOrThrow({
        where: { id: bookingId },
        include: { schedule: { include: { gymClass: true } } },
      });

      if (current.status === BookingStatus.CANCELLED) {
        throw new ConflictException(
          'Đặt chỗ này đã được huỷ trước đó (Booking already cancelled)',
        );
      }

      if (
        current.status === BookingStatus.COMPLETED ||
        current.attendance === AttendanceStatus.PRESENT
      ) {
        throw new ConflictException(
          'Không thể huỷ đặt chỗ cho buổi học đã tham gia (Cannot cancel an attended booking)',
        );
      }

      if (
        current.status !== BookingStatus.BOOKED ||
        current.attendance !== AttendanceStatus.PENDING
      ) {
        throw new ConflictException('Đặt chỗ đã được xử lý. Vui lòng tải lại.');
      }

      const now = new Date();
      if (!isStaffOrAdmin) {
        const cutoff = new Date(
          current.schedule.startsAt.getTime() - 2 * 60 * 60 * 1000,
        );
        if (now.getTime() > cutoff.getTime()) {
          throw new BadRequestException(
            'Hội viên chỉ được huỷ đặt chỗ trước giờ học ít nhất 2 tiếng (Cancellation allowed up to 2 hours before class start)',
          );
        }
      }

      const quota = await tx.subscriptionQuota.findUnique({
        where: { id: current.quotaId },
      });

      const unlimitedQuota = Boolean(quota && quota.allocated === null);
      const canReleaseOne = Boolean(
        quota && quota.allocated !== null && quota.reserved >= 1,
      );

      let quotaEffect: ClassQuotaEffect;
      let dbQuotaEffect: DbClassQuotaEffect;
      let reservedDelta = 0;

      if (unlimitedQuota) {
        quotaEffect = ClassQuotaEffect.UNLIMITED_NO_DEDUCTION;
        dbQuotaEffect = DbClassQuotaEffect.UNLIMITED_NO_DEDUCTION;
      } else if (canReleaseOne) {
        quotaEffect = ClassQuotaEffect.RELEASED_ONE;
        dbQuotaEffect = DbClassQuotaEffect.RELEASED_ONE;
        reservedDelta = -1;
      } else {
        quotaEffect = ClassQuotaEffect.NONE;
        dbQuotaEffect = DbClassQuotaEffect.NONE;
      }

      const isMemberSelf = !isStaffOrAdmin || booking.member.userId === user.id;
      const cancellationSource = isMemberSelf
        ? DbClassCancellationSource.MEMBER_SELF
        : DbClassCancellationSource.STAFF_DESK;
      const eventType = isMemberSelf
        ? DbClassBookingEventType.CANCELLED_BY_MEMBER
        : DbClassBookingEventType.CANCELLED_BY_STAFF;

      if (canReleaseOne) {
        await tx.$executeRaw`
          UPDATE "subscription_quotas"
          SET "reserved" = GREATEST(0, "reserved" - 1),
              "updated_at" = CURRENT_TIMESTAMP
          WHERE "id" = ${current.quotaId}::uuid
        `;
      }

      const ledgerToken = opKey ?? randomUUID();
      if (quota) {
        await tx.quotaTransaction.create({
          data: {
            quotaId: current.quotaId,
            subscriptionId: current.subscriptionId,
            type: QuotaTransactionType.REFUND,
            reservedDelta,
            usedDelta: 0,
            idempotencyKey: `cancel-booking-${bookingId}-${ledgerToken}`,
            referenceType: 'CLASS_BOOKING',
            referenceId: bookingId,
            reason:
              trimmedReason ??
              (isMemberSelf
                ? 'Hội viên huỷ đặt chỗ trước giờ học (Member cancelled class slot)'
                : 'Quầy lễ tân huỷ đặt chỗ lớp học'),
            createdBy: user.id,
          },
        });
      }

      await tx.classBooking.update({
        where: { id: bookingId },
        data: {
          status: BookingStatus.CANCELLED,
          cancelledAt: now,
          cancelledById: user.id,
          cancellationSource,
          cancelReason: trimmedReason,
          lastQuotaEffect: dbQuotaEffect,
        },
      });

      await tx.classBookingEvent.create({
        data: {
          bookingId,
          scheduleId: current.scheduleId,
          memberId: current.memberId,
          subscriptionId: current.subscriptionId,
          quotaId: current.quotaId,
          eventType,
          bookingSource:
            (current.bookingSource as DbClassBookingSource | null) ?? null,
          cancellationSource,
          quotaEffect: dbQuotaEffect,
          reservedDelta,
          usedDelta: 0,
          unlimitedQuota,
          reason: trimmedReason,
          actorId: user.id,
          actorRole,
          operationKey: durableCancelKey,
          occurredAt: now,
        },
      });

      await this.auditLogs.recordInTx(tx, {
        actorId: user.id,
        action: AuditAction.CANCEL_CLASS_BOOKING,
        entityType: AuditEntityType.CLASS_BOOKING,
        entityId: bookingId,
        operationKey:
          durableCancelKey ?? `cancel-booking:${bookingId}:${ledgerToken}`,
        metadata: {
          scheduleId: current.scheduleId,
          className: current.schedule.gymClass.name,
          memberId: current.memberId,
          cancellationSource,
          reason: trimmedReason,
          quotaEffect,
          unlimitedQuota,
        },
      });

      if (!isMemberSelf && booking.member.user?.isActive) {
        const sessionLabel = formatVietnamSessionWindow(
          current.schedule.startsAt,
          current.schedule.endsAt,
        );
        const quotaText = describeClassQuotaEffectVi(
          quotaEffect,
          unlimitedQuota,
        );
        await this.notifications.notifyUsersInTx(tx, [
          {
            userId: booking.member.userId,
            eventKey: `class-booking-cancelled-staff:${bookingId}:${ledgerToken}`,
            title: `Hủy chỗ lớp ${current.schedule.gymClass.name}`,
            body: `Quầy lễ tân đã hủy chỗ lớp ${current.schedule.gymClass.name} (${sessionLabel})${trimmedReason ? ` — ${trimmedReason}` : ''}${quotaText ? ` — ${quotaText}` : ''}.`,
            data: {
              type: NotificationEventType.CLASS_BOOKING_CANCELLED_BY_STAFF,
              scheduleId: current.scheduleId,
              bookingId,
              className: current.schedule.gymClass.name,
              reason: trimmedReason,
              quotaEffect,
              unlimitedQuota,
              href: '/dashboard/member/schedule',
            },
          },
        ]);
      }

      return tx.classBooking.findUniqueOrThrow({
        where: { id: bookingId },
        include: this.detailInclude,
      });
    });

    this.logger.log(
      `Class booking ${bookingId} cancelled by actor ${user.id} (${booking.member.fullName})`,
    );

    return this.mapBookingDetail(
      cancelled as unknown as RawBookingWithRelations,
    );
  }

  async markAttendance(
    bookingId: string,
    dto: MarkClassAttendanceDto,
    user: AuthUser,
  ): Promise<ClassBookingDetail> {
    const booking = await this.db.client.classBooking.findUnique({
      where: { id: bookingId },
      include: {
        schedule: {
          include: {
            gymClass: true,
            trainer: { include: { user: true } },
          },
        },
        member: true,
      },
    });

    if (!booking) {
      throw new NotFoundException(`Booking with ID "${bookingId}" not found`);
    }

    // Check authority: Admin, Staff, or the assigned Trainer
    const isTrainer = booking.schedule.trainer.userId === user.id;
    const isStaffOrAdmin =
      user.roles.includes(UserRole.ADMIN) ||
      user.roles.includes(UserRole.STAFF);

    if (!isTrainer && !isStaffOrAdmin) {
      throw new ForbiddenException(
        'Chỉ Huấn luyện viên phụ trách ca dạy hoặc Nhân viên/Quản trị viên mới có quyền điểm danh',
      );
    }

    if (booking.status === BookingStatus.CANCELLED) {
      throw new ConflictException(
        'Không thể điểm danh cho đặt chỗ đã bị huỷ (Cannot mark attendance for cancelled booking)',
      );
    }

    if (booking.attendance !== AttendanceStatus.PENDING) {
      throw new ConflictException(
        `Học viên này đã được điểm danh trước đó (${booking.attendance})`,
      );
    }

    const now = new Date();
    const actorRole = resolvePrimaryDbRole(user.roles);

    const updated = await this.runBookingTransaction(async (tx) => {
      await lockScheduleWrites(tx);
      await tx.$queryRaw`SELECT id FROM member_profiles WHERE id = ${booking.memberId}::uuid FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM subscriptions WHERE id = ${booking.subscriptionId}::uuid FOR UPDATE`;

      const current = await tx.classBooking.findUniqueOrThrow({
        where: { id: bookingId },
        include: {
          schedule: {
            include: {
              gymClass: true,
              trainer: true,
            },
          },
        },
      });

      // Re-verify trainer assignment inside lock in case trainer was reassigned concurrently
      if (!isStaffOrAdmin && current.schedule.trainer.userId !== user.id) {
        throw new ForbiddenException(
          'Huấn luyện viên không còn phụ trách ca dạy này.',
        );
      }

      if (
        current.status !== BookingStatus.BOOKED ||
        current.attendance !== AttendanceStatus.PENDING
      ) {
        throw new ConflictException('Đặt chỗ đã được xử lý. Vui lòng tải lại.');
      }

      assertAttendanceTime(
        current.schedule.startsAt,
        current.schedule.endsAt,
        dto.attendance === AttendanceStatus.ABSENT,
      );
      if (current.schedule.status !== ScheduleStatus.SCHEDULED) {
        throw new ConflictException('Ca học không còn mở để điểm danh.');
      }
      await assertBookingAccess(
        tx,
        current.subscriptionId,
        current.schedule.startsAt,
        current.schedule.endsAt,
      );

      const isPresent = dto.attendance === 'PRESENT';
      const quota = await tx.subscriptionQuota.findUnique({
        where: { id: current.quotaId },
      });

      const unlimitedQuota = Boolean(quota && quota.allocated === null);
      const dbQuotaEffect = unlimitedQuota
        ? DbClassQuotaEffect.UNLIMITED_NO_DEDUCTION
        : isPresent
          ? DbClassQuotaEffect.CONSUMED_ONE
          : DbClassQuotaEffect.FORFEITED_NO_SHOW_ONE;

      if (quota && !unlimitedQuota) {
        await tx.subscriptionQuota.update({
          where: { id: current.quotaId },
          data: {
            reserved: { decrement: 1 },
            used: { increment: 1 },
          },
        });
      }

      const ledgerToken = randomUUID();
      if (quota) {
        await tx.quotaTransaction.create({
          data: {
            quotaId: current.quotaId,
            subscriptionId: current.subscriptionId,
            type: QuotaTransactionType.USE,
            reservedDelta: unlimitedQuota ? 0 : -1,
            usedDelta: unlimitedQuota ? 0 : 1,
            idempotencyKey: `attendance-${dto.attendance.toLowerCase()}-${bookingId}-${ledgerToken}`,
            referenceType: 'CLASS_BOOKING',
            referenceId: bookingId,
            reason: isPresent
              ? `Điểm danh có mặt lớp ${current.schedule.gymClass.name}`
              : `Vắng mặt không báo trước (No-show quota forfeiture) lớp ${current.schedule.gymClass.name}`,
            createdBy: user.id,
          },
        });
      }

      await tx.classBooking.update({
        where: { id: bookingId },
        data: {
          attendance: isPresent
            ? AttendanceStatus.PRESENT
            : AttendanceStatus.ABSENT,
          status: isPresent ? BookingStatus.COMPLETED : BookingStatus.NO_SHOW,
          attendedAt: isPresent ? now : null,
          attendedById: user.id,
          lastQuotaEffect: dbQuotaEffect,
        },
      });

      await tx.classBookingEvent.create({
        data: {
          bookingId,
          scheduleId: current.scheduleId,
          memberId: current.memberId,
          subscriptionId: current.subscriptionId,
          quotaId: current.quotaId,
          eventType: isPresent
            ? DbClassBookingEventType.ATTENDED
            : DbClassBookingEventType.NO_SHOW,
          bookingSource:
            (current.bookingSource as DbClassBookingSource | null) ?? null,
          quotaEffect: dbQuotaEffect,
          reservedDelta: unlimitedQuota ? 0 : -1,
          usedDelta: unlimitedQuota ? 0 : 1,
          unlimitedQuota,
          actorId: user.id,
          actorRole,
          operationKey: `attendance:${bookingId}:${ledgerToken}`,
          occurredAt: now,
        },
      });

      await this.auditLogs.recordInTx(tx, {
        actorId: user.id,
        action: isPresent
          ? AuditAction.MARK_CLASS_ATTENDANCE
          : AuditAction.MARK_CLASS_NO_SHOW,
        entityType: AuditEntityType.CLASS_BOOKING,
        entityId: bookingId,
        operationKey: `attendance:${bookingId}:${ledgerToken}`,
        metadata: {
          scheduleId: current.scheduleId,
          className: current.schedule.gymClass.name,
          memberId: current.memberId,
          attendance: isPresent
            ? AttendanceStatus.PRESENT
            : AttendanceStatus.ABSENT,
          unlimitedQuota,
        },
      });

      return tx.classBooking.findUniqueOrThrow({
        where: { id: bookingId },
        include: this.detailInclude,
      });
    });

    this.logger.log(
      `Attendance marked for booking ${bookingId}: ${dto.attendance} by ${user.id}`,
    );

    return this.mapBookingDetail(updated as unknown as RawBookingWithRelations);
  }

  async findMyBookings(
    user: AuthUser,
    query: QueryClassBookingsDto,
  ): Promise<PaginatedClassBookingsResponse> {
    const profile = await this.db.client.memberProfile.findUnique({
      where: { userId: user.id },
    });

    if (!profile) {
      throw new NotFoundException('Member profile not found for current user');
    }

    const skip = (query.page - 1) * query.limit;

    const where: Prisma.ClassBookingWhereInput = {
      memberId: profile.id,
    };

    if (query.scheduleId) where.scheduleId = query.scheduleId;
    if (query.bookingId) where.id = query.bookingId;
    if (query.status) where.status = query.status;
    if (query.attendance) where.attendance = query.attendance;

    if (query.view === ClassBookingView.PAST) {
      where.OR = [
        { status: { not: BookingStatus.BOOKED } },
        { schedule: { endsAt: { lte: new Date() } } },
        {
          events: {
            some: { eventType: { not: ClassBookingEventType.BOOKED } },
          },
        },
      ];
    }
    const upcoming = query.view === ClassBookingView.UPCOMING;
    if (upcoming) {
      // A cancelled/completed booking must never be advertised as the next class.
      if (
        (query.status && query.status !== BookingStatus.BOOKED) ||
        (query.attendance && query.attendance !== AttendanceStatus.PENDING)
      ) {
        throw new BadRequestException(
          'Upcoming view only supports pending booked classes',
        );
      }
      where.status = BookingStatus.BOOKED;
      where.attendance = AttendanceStatus.PENDING;
      where.schedule = {
        status: { not: ScheduleStatus.CANCELLED },
        endsAt: { gt: new Date() },
      };
    }

    const [total, items] = await Promise.all([
      this.db.client.classBooking.count({ where }),
      this.db.client.classBooking.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: [
          { schedule: { startsAt: upcoming ? 'asc' : 'desc' } },
          { id: 'asc' },
        ],
        include: this.detailInclude,
      }),
    ]);

    return {
      data: items.map((item) =>
        this.mapBookingDetail(item as unknown as RawBookingWithRelations),
      ),
      meta: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit) || 1,
      },
    };
  }

  async findBySchedule(
    scheduleId: string,
    user: AuthUser,
  ): Promise<ClassBookingDetail[]> {
    const schedule = await this.db.client.classSchedule.findUnique({
      where: { id: scheduleId },
      include: { trainer: true },
    });

    if (!schedule) {
      throw new NotFoundException(
        `Class schedule with ID "${scheduleId}" not found`,
      );
    }

    // Role check
    const isStaffOrAdmin =
      user.roles.includes(UserRole.ADMIN) ||
      user.roles.includes(UserRole.STAFF);
    const isTrainer = schedule.trainer.userId === user.id;

    if (!isStaffOrAdmin && !isTrainer) {
      throw new ForbiddenException(
        'Chỉ Huấn luyện viên phụ trách ca dạy hoặc Nhân viên/Quản trị viên mới có thể xem danh sách học viên',
      );
    }

    const bookings = await this.db.client.classBooking.findMany({
      where: { scheduleId },
      orderBy: { createdAt: 'asc' },
      include: this.detailInclude,
    });

    return bookings.map((item) =>
      this.mapBookingDetail(item as unknown as RawBookingWithRelations),
    );
  }

  private mapBookingDetail(item: RawBookingWithRelations): ClassBookingDetail {
    const memberCode = `MEM-${item.member.id.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
    const unlimitedQuota =
      item.quota !== undefined && item.quota !== null
        ? item.quota.allocated === null
        : undefined;
    const cancelledByName =
      item.cancelledBy?.employeeProfile?.fullName ??
      item.cancelledBy?.memberProfile?.fullName ??
      item.cancelledBy?.email ??
      null;

    const events: ClassBookingEventDetail[] | undefined = item.events
      ? item.events.map((ev) => ({
          id: ev.id,
          bookingId: ev.bookingId,
          scheduleId: ev.scheduleId,
          className: item.schedule.gymClass.name,
          startsAt: item.schedule.startsAt.toISOString(),
          endsAt: item.schedule.endsAt.toISOString(),
          eventType: ev.eventType as ClassBookingEventType,
          bookingSource:
            (ev.bookingSource as ClassBookingSource | null) ?? null,
          cancellationSource:
            (ev.cancellationSource as ClassCancellationSource | null) ?? null,
          quotaEffect: ev.quotaEffect as ClassQuotaEffect,
          reservedDelta: ev.reservedDelta,
          usedDelta: ev.usedDelta,
          unlimitedQuota: ev.unlimitedQuota,
          reason: ev.reason ?? null,
          actorId: ev.actorId ?? null,
          actorRole: ev.actorRole ?? null,
          actorName:
            ev.actor?.employeeProfile?.fullName ??
            ev.actor?.memberProfile?.fullName ??
            ev.actor?.email ??
            null,
          occurredAt: ev.occurredAt.toISOString(),
        }))
      : undefined;

    return {
      id: item.id,
      scheduleId: item.scheduleId,
      className: item.schedule.gymClass.name,
      classDescription: item.schedule.gymClass.description,
      trainerName: item.schedule.trainer.fullName,
      trainerPhone: item.schedule.trainer.phone,
      startsAt: item.schedule.startsAt.toISOString(),
      endsAt: item.schedule.endsAt.toISOString(),
      memberId: item.memberId,
      memberCode,
      memberFullName: item.member.fullName,
      memberIdPhotoUrl: item.member.idPhotoUrl ?? null,
      subscriptionId: item.subscriptionId,
      quotaId: item.quotaId,
      status: item.status as BookingStatus,
      attendance: item.attendance as AttendanceStatus,
      bookingSource: (item.bookingSource as ClassBookingSource | null) ?? null,
      cancellationSource:
        (item.cancellationSource as ClassCancellationSource | null) ?? null,
      cancelReason: item.cancelReason ?? null,
      cancelledById: item.cancelledById ?? null,
      cancelledByName,
      quotaEffect: (item.lastQuotaEffect as ClassQuotaEffect | null) ?? null,
      unlimitedQuota,
      cancelledAt: item.cancelledAt ? item.cancelledAt.toISOString() : null,
      attendedAt: item.attendedAt ? item.attendedAt.toISOString() : null,
      createdAt: item.createdAt.toISOString(),
      events,
    };
  }
}
