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
  BookingStatus,
  NotificationEventType,
  PaymentStatus,
  QuotaTransactionType,
  ServiceTypeCode,
  resolveServiceAllocation,
  SubscriptionStatus,
  type PaginatedSubscriptionsResponse,
  type SubscriptionDetail,
  type SubscriptionMemberSummary,
  type SubscriptionPaymentSummary,
  type SubscriptionPlanSummary,
  type SubscriptionQuotaSummary,
} from '@gym/contracts';
import {
  ClassBookingEventType as DbClassBookingEventType,
  ClassBookingSource as DbClassBookingSource,
  ClassCancellationSource as DbClassCancellationSource,
  ClassQuotaEffect as DbClassQuotaEffect,
  PtPurchaseOrigin as DbPtPurchaseOrigin,
} from '@gym/database';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { memberCodeRange } from '../common/member-code';
import {
  previousStaffRequest,
  saveStaffRequest,
} from '../common/staff-request';
import { DatabaseService } from '../database/database.module';
import { NotificationsService } from '../notifications/notifications.service';
import { PtCreditService } from '../pt-packages/pt-credit.service';
import { resolveEffectiveStatus } from './helpers/subscription-status.helper';
import {
  calculateEndDate,
  normalizeDate,
} from './helpers/subscription-date.helper';
import type { CreateSubscriptionDto } from './dto/create-subscription.dto';
import type { CancelSubscriptionDto } from './dto/cancel-subscription.dto';
import type { QuerySubscriptionsDto } from './dto/query-subscriptions.dto';
import type { RenewSubscriptionDto } from './dto/renew-subscription.dto';

interface RawSubscriptionWithRelations {
  assignedTrainer?: { id: string; fullName: string } | null;
  ptAssignmentVersion?: number;
  _count?: { freezes: number };
  id: string;
  memberId: string;
  planId: string;
  previousSubscriptionId: string | null;
  startDate: Date;
  endDate: Date;
  status: SubscriptionStatus | string;
  paymentStatus: PaymentStatus | string;
  agreedPrice: unknown;
  activatedAt: Date | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
  member: {
    id: string;
    fullName: string;
    phone: string | null;
    idPhotoUrl?: string | null;
    dateOfBirth?: Date | null;
    user?: {
      email: string;
      isActive: boolean;
    };
  };
  plan: {
    id: string;
    name: string;
    durationDays: number;
    price: unknown;
  };
  quotas?: Array<{
    id: string;
    allocated: number | null;
    reserved: number;
    used: number;
    serviceType: {
      id: string;
      code: string;
      name: string;
    };
  }>;
  payments?: Array<{
    id: string;
    amount: unknown;
    currency: string;
    status: PaymentStatus | string;
    method: string | null;
    confirmedAt: Date | null;
  }>;
  ptPackagePurchases?: Array<{
    legacyQuotaId: string | null;
    allocated: number | null;
    reserved: number;
    used: number;
  }>;
}

@Injectable()
export class SubscriptionsService {
  private readonly logger = new Logger(SubscriptionsService.name);
  private readonly ptCredits: PtCreditService;
  private readonly auditLogs: AuditLogsService;
  private readonly notifications: NotificationsService;

  constructor(
    private readonly db: DatabaseService,
    @Optional() ptCreditService?: PtCreditService,
    @Optional() auditLogsService?: AuditLogsService,
    @Optional() notificationsService?: NotificationsService,
  ) {
    this.ptCredits = ptCreditService ?? new PtCreditService(this.db);
    this.auditLogs = auditLogsService ?? new AuditLogsService(this.db);
    this.notifications =
      notificationsService ?? new NotificationsService(this.db);
  }

  private readonly subscriptionInclude = {
    assignedTrainer: { select: { id: true, fullName: true } },
    member: { include: { user: true } },
    plan: true,
    quotas: { include: { serviceType: true } },
    payments: true,
    ptPackagePurchases: {
      where: { origin: DbPtPurchaseOrigin.LEGACY_BUNDLED },
      select: {
        legacyQuotaId: true,
        allocated: true,
        reserved: true,
        used: true,
      },
    },
  } as const;

  private async replayRequest(
    key: string | undefined,
    operation: string,
    payload: Record<string, unknown>,
  ): Promise<SubscriptionDetail | undefined> {
    if (!key) return undefined;
    const sub = await this.db.client.$transaction(async (tx) => {
      const id = await previousStaffRequest(tx, key, operation, payload);
      return id
        ? tx.subscription.findUniqueOrThrow({
            where: { id },
            include: this.subscriptionInclude,
          })
        : undefined;
    });
    return sub
      ? this.mapSubscriptionDetail(
          sub as unknown as RawSubscriptionWithRelations,
        )
      : undefined;
  }

  mapSubscriptionDetail(
    sub: RawSubscriptionWithRelations,
    now = new Date(),
  ): SubscriptionDetail {
    const agreedPriceNum =
      typeof sub.agreedPrice === 'number'
        ? sub.agreedPrice
        : Number(sub.agreedPrice?.toString() ?? 0);

    const planPriceNum =
      typeof sub.plan.price === 'number'
        ? sub.plan.price
        : Number(sub.plan.price?.toString() ?? 0);

    const effective = resolveEffectiveStatus(
      {
        status: sub.status as SubscriptionStatus,
        startDate: sub.startDate,
        endDate: sub.endDate,
      },
      now,
    );

    const memberSummary: SubscriptionMemberSummary = {
      id: sub.member.id,
      memberCode: `MEM-${sub.member.id.replace(/-/g, '').slice(0, 8).toUpperCase()}`,
      fullName: sub.member.fullName,
      email: sub.member.user?.email,
      phone: sub.member.phone ?? null,
      idPhotoUrl: sub.member.idPhotoUrl ?? null,
      dateOfBirth: sub.member.dateOfBirth
        ? sub.member.dateOfBirth.toISOString().slice(0, 10)
        : null,
    };

    const planSummary: SubscriptionPlanSummary = {
      id: sub.plan.id,
      name: sub.plan.name,
      durationDays: sub.plan.durationDays,
      price: planPriceNum,
    };

    const mappedPtByQuotaId = new Map(
      (sub.ptPackagePurchases ?? [])
        .filter((p) => p.legacyQuotaId !== null)
        .map((p) => [p.legacyQuotaId as string, p]),
    );

    const quotas: SubscriptionQuotaSummary[] = (sub.quotas || []).map((q) => {
      const mappedPt =
        q.serviceType.code === ServiceTypeCode.PT
          ? mappedPtByQuotaId.get(q.id)
          : undefined;
      return {
        id: q.id,
        service: q.serviceType.code,
        serviceName: q.serviceType.name,
        allocated: resolveServiceAllocation(
          q.serviceType.code,
          mappedPt ? mappedPt.allocated : q.allocated,
        ),
        reserved: mappedPt ? mappedPt.reserved : q.reserved,
        used: mappedPt ? mappedPt.used : q.used,
      };
    });

    const payments: SubscriptionPaymentSummary[] = (sub.payments || []).map(
      (p) => ({
        id: p.id,
        amount:
          typeof p.amount === 'number'
            ? p.amount
            : Number(p.amount?.toString() ?? 0),
        currency: p.currency,
        status: p.status as PaymentStatus,
        method: p.method ?? null,
        confirmedAt: p.confirmedAt ? p.confirmedAt.toISOString() : null,
      }),
    );

    return {
      freezeCount: sub._count?.freezes,
      id: sub.id,
      memberId: sub.memberId,
      planId: sub.planId,
      previousSubscriptionId: sub.previousSubscriptionId ?? null,
      assignedTrainer: sub.assignedTrainer ?? null,
      ptAssignmentVersion: sub.ptAssignmentVersion ?? 0,
      startDate: sub.startDate.toISOString(),
      endDate: sub.endDate.toISOString(),
      storedStatus: sub.status as SubscriptionStatus,
      effectiveStatus: effective,
      paymentStatus: sub.paymentStatus as PaymentStatus,
      agreedPrice: agreedPriceNum,
      activatedAt: sub.activatedAt ? sub.activatedAt.toISOString() : null,
      cancelledAt: sub.cancelledAt ? sub.cancelledAt.toISOString() : null,
      cancelReason: sub.cancelReason ?? null,
      createdBy: sub.createdBy ?? null,
      createdAt: sub.createdAt.toISOString(),
      updatedAt: sub.updatedAt.toISOString(),
      member: memberSummary,
      plan: planSummary,
      quotas,
      payments,
    };
  }

  async create(
    dto: CreateSubscriptionDto,
    creatorUserId?: string,
  ): Promise<SubscriptionDetail> {
    const request = { ...dto, creatorUserId: creatorUserId ?? null };
    const replay = await this.replayRequest(
      dto.idempotencyKey,
      'CREATE_SUBSCRIPTION',
      request,
    );
    if (replay) return replay;
    if (
      dto.paymentStatus &&
      ![PaymentStatus.PAID, PaymentStatus.PENDING].includes(dto.paymentStatus)
    ) {
      throw new BadRequestException(
        'Chỉ có thể tạo gói với thanh toán PENDING hoặc PAID.',
      );
    }
    if (
      dto.paymentMethod &&
      !['CASH', 'TRANSFER'].includes(dto.paymentMethod.trim().toUpperCase())
    ) {
      throw new BadRequestException(
        'Phương thức thanh toán mới chỉ hỗ trợ CASH hoặc TRANSFER.',
      );
    }
    // 1. Validate member existence and active account
    const member = await this.db.client.memberProfile.findUnique({
      where: { id: dto.memberId },
      include: { user: true },
    });
    if (!member) {
      throw new NotFoundException(`Member with ID "${dto.memberId}" not found`);
    }
    if (!member.user.isActive) {
      throw new ConflictException(
        'Cannot create subscription for an inactive or disabled member account',
      );
    }

    // 2. Validate membership plan existence and active status
    const plan = await this.db.client.membershipPlan.findUnique({
      where: { id: dto.planId },
      include: {
        entitlements: {
          include: {
            serviceType: true,
          },
        },
      },
    });
    if (!plan) {
      throw new NotFoundException(
        `Membership plan with ID "${dto.planId}" not found`,
      );
    }
    if (!plan.isActive) {
      throw new ConflictException(
        'Cannot purchase an inactive or discontinued membership plan',
      );
    }

    const now = new Date();
    const paymentStatus = dto.paymentStatus ?? PaymentStatus.PAID;

    // 3. Concurrency-safe atomic transaction
    const createdSub = await this.db.client.$transaction(async (tx) => {
      const previousId = await previousStaffRequest(
        tx,
        dto.idempotencyKey,
        'CREATE_SUBSCRIPTION',
        request,
      );
      if (previousId)
        return tx.subscription.findUniqueOrThrow({
          where: { id: previousId },
          include: this.subscriptionInclude,
        });
      await tx.$queryRaw`SELECT id FROM member_profiles WHERE id = ${dto.memberId}::uuid FOR UPDATE`;

      // Find all active or upcoming non-cancelled subscriptions for this member
      const activeOrUpcomingSubs = await tx.subscription.findMany({
        where: {
          memberId: dto.memberId,
          status: {
            in: [
              SubscriptionStatus.ACTIVE,
              SubscriptionStatus.UPCOMING,
              SubscriptionStatus.SUSPENDED,
            ],
          },
        },
        orderBy: { endDate: 'desc' },
      });

      // Filter out any active records whose end date has already passed
      const currentChainedSubs = activeOrUpcomingSubs.filter(
        (s) => resolveEffectiveStatus(s, now) !== SubscriptionStatus.EXPIRED,
      );

      if (
        currentChainedSubs.some(
          (sub) => sub.status === SubscriptionStatus.SUSPENDED,
        )
      ) {
        throw new ConflictException(
          'Vui lòng kết thúc bảo lưu trước khi đăng ký gói nối tiếp.',
        );
      }

      let startDate: Date;
      let endDate: Date;
      let initialStatus: SubscriptionStatus;
      let activatedAt: Date | null = null;
      let previousSubscriptionId: string | null = null;

      if (currentChainedSubs.length === 0) {
        // Case A: Member currently has no active or queued subscription
        startDate = dto.startDate ? normalizeDate(dto.startDate) : now;
        endDate = calculateEndDate(startDate, plan.durationDays);

        if (paymentStatus === PaymentStatus.PAID && now >= startDate) {
          initialStatus = SubscriptionStatus.ACTIVE;
          activatedAt = now;
        } else {
          initialStatus = SubscriptionStatus.UPCOMING;
          activatedAt = null;
        }
      } else {
        // Case B: Member already has an active/queued subscription -> Queue as UPCOMING
        const latestSub = currentChainedSubs[0]!;
        startDate = new Date(latestSub.endDate);
        endDate = calculateEndDate(startDate, plan.durationDays);
        initialStatus = SubscriptionStatus.UPCOMING;
        activatedAt = null;
        previousSubscriptionId = latestSub.id;
      }

      // Create Subscription
      const sub = await tx.subscription.create({
        data: {
          memberId: dto.memberId,
          planId: dto.planId,
          previousSubscriptionId,
          startDate,
          endDate,
          status: initialStatus,
          paymentStatus,
          agreedPrice: plan.price,
          activatedAt,
          createdBy: creatorUserId ?? null,
        },
      });

      // Create snapshot quotas for entitlements (after PT cutover, Gym plans no longer mint bundled PT quotas)
      const entitlementsToCreate = (plan.entitlements ?? []).filter(
        (e) => e.serviceType.code !== ServiceTypeCode.PT,
      );
      if (entitlementsToCreate.length > 0) {
        await tx.subscriptionQuota.createMany({
          data: entitlementsToCreate.map((e) => ({
            subscriptionId: sub.id,
            serviceTypeId: e.serviceTypeId,
            allocated: resolveServiceAllocation(
              e.serviceType.code,
              e.allocated,
            ),
            reserved: 0,
            used: 0,
          })),
        });
      }

      // Create initial payment record
      const initialPayment = await tx.paymentRecord.create({
        data: {
          subscriptionId: sub.id,
          amount: plan.price,
          currency: 'VND',
          status: paymentStatus,
          method:
            dto.paymentMethod?.trim() ||
            (paymentStatus === PaymentStatus.PAID ? 'CASH' : null),
          note: dto.note?.trim() || null,
          confirmedBy: creatorUserId ?? null,
          confirmedAt: paymentStatus === PaymentStatus.PAID ? now : null,
        },
      });

      await this.auditLogs.recordInTx(tx, {
        actorId: creatorUserId ?? null,
        action: AuditAction.CREATE_SUBSCRIPTION,
        entityType: AuditEntityType.SUBSCRIPTION,
        entityId: sub.id,
        operationKey: dto.idempotencyKey
          ? `create-sub:${dto.idempotencyKey}`
          : `create-sub:${sub.id}`,
        metadata: {
          memberId: sub.memberId,
          planId: sub.planId,
          planName: plan.name,
          status: initialStatus,
          paymentStatus,
          agreedPrice: Number(plan.price),
          startDate: startDate.toISOString(),
          endDate: endDate.toISOString(),
        },
      });

      await this.auditLogs.recordInTx(tx, {
        actorId: creatorUserId ?? null,
        action: AuditAction.CREATE_PAYMENT,
        entityType: AuditEntityType.PAYMENT_RECORD,
        entityId: initialPayment.id,
        operationKey: dto.idempotencyKey
          ? `create-sub-payment:${dto.idempotencyKey}`
          : `create-sub-payment:${initialPayment.id}`,
        metadata: {
          subscriptionId: sub.id,
          amount: Number(plan.price),
          status: paymentStatus,
          method: initialPayment.method,
        },
      });

      if (member.user.isActive) {
        await this.notifications.notifyUsersInTx(tx, [
          {
            userId: member.userId,
            eventKey: `subscription-created:${sub.id}`,
            title: `Đăng ký gói ${plan.name}`,
            body:
              initialStatus === SubscriptionStatus.ACTIVE
                ? `Gói tập ${plan.name} của bạn đã được đăng ký và kích hoạt.`
                : `Gói tập ${plan.name} của bạn đã được đăng ký (chờ kích hoạt theo lịch hoặc xác nhận thanh toán).`,
            data: {
              type: NotificationEventType.SUBSCRIPTION_CREATED,
              subscriptionId: sub.id,
              planName: plan.name,
              status: initialStatus,
              href: '/dashboard/member/billing',
            },
          },
        ]);
      }

      await saveStaffRequest(
        tx,
        dto.idempotencyKey,
        'CREATE_SUBSCRIPTION',
        request,
        sub.id,
      );
      return tx.subscription.findUniqueOrThrow({
        where: { id: sub.id },
        include: this.subscriptionInclude,
      });
    });

    this.logger.log(
      `Created subscription ${createdSub.id} for member ${createdSub.memberId} (Status: ${createdSub.status})`,
    );
    return this.mapSubscriptionDetail(
      createdSub as unknown as RawSubscriptionWithRelations,
      now,
    );
  }

  async findAll(
    query: QuerySubscriptionsDto,
  ): Promise<PaginatedSubscriptionsResponse> {
    const {
      page = 1,
      limit = 20,
      search,
      memberId,
      planId,
      status,
      paymentStatus,
      startDateFrom,
      startDateTo,
      endDateFrom,
      endDateTo,
      sortBy = 'createdAt',
      sortOrder = 'desc',
    } = query;

    const skip = (page - 1) * limit;
    const where: Record<string, unknown> = {};
    const now = new Date();

    if (memberId) {
      where.memberId = memberId;
    }

    if (planId) {
      where.planId = planId;
    }

    if (paymentStatus) {
      where.paymentStatus = paymentStatus;
    }

    if (status) {
      if (status === SubscriptionStatus.EXPIRED) {
        where.status = SubscriptionStatus.ACTIVE;
        where.endDate = { lt: now };
      } else if (status === SubscriptionStatus.ACTIVE) {
        where.status = SubscriptionStatus.ACTIVE;
        where.endDate = { gte: now };
      } else {
        where.status = status;
      }
    }

    if (startDateFrom || startDateTo) {
      const dateFilter: Record<string, unknown> = {};
      if (startDateFrom) dateFilter.gte = new Date(startDateFrom);
      if (startDateTo) dateFilter.lte = new Date(startDateTo);
      where.startDate = dateFilter;
    }

    if (endDateFrom || endDateTo) {
      const dateFilter: Record<string, unknown> = {};
      if (endDateFrom) dateFilter.gte = new Date(endDateFrom);
      if (endDateTo) dateFilter.lte = new Date(endDateTo);
      where.endDate = dateFilter;
    }

    if (search && search.trim()) {
      const trimmed = search.trim();
      where.OR = [
        ...(memberCodeRange(trimmed)
          ? [{ memberId: memberCodeRange(trimmed) }]
          : []),
        {
          member: {
            fullName: { contains: trimmed, mode: 'insensitive' },
          },
        },
        {
          member: {
            user: { email: { contains: trimmed, mode: 'insensitive' } },
          },
        },
        {
          plan: {
            name: { contains: trimmed, mode: 'insensitive' },
          },
        },
      ];
    }

    const [total, subs] = await Promise.all([
      this.db.client.subscription.count({ where }),
      this.db.client.subscription.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sortBy]: sortOrder },
        include: {
          _count: {
            select: {
              freezes: {
                where: {
                  status: { in: ['REQUESTED', 'APPROVED', 'COMPLETED'] },
                },
              },
            },
          },
          member: {
            select: {
              id: true,
              fullName: true,
              phone: true,
              dateOfBirth: true,
              user: {
                select: {
                  email: true,
                  isActive: true,
                },
              },
            },
          },
          plan: true,
          quotas: { include: { serviceType: true } },
          payments: true,
          ptPackagePurchases: {
            where: { origin: DbPtPurchaseOrigin.LEGACY_BUNDLED },
            select: {
              legacyQuotaId: true,
              allocated: true,
              reserved: true,
              used: true,
            },
          },
        },
      }),
    ]);

    return {
      data: (subs as unknown as RawSubscriptionWithRelations[]).map((s) =>
        this.mapSubscriptionDetail(s, now),
      ),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 0,
      },
    };
  }

  async findById(id: string): Promise<SubscriptionDetail> {
    const sub = await this.db.client.subscription.findUnique({
      where: { id },
      include: this.subscriptionInclude,
    });

    if (!sub) {
      throw new NotFoundException(`Subscription with ID "${id}" not found`);
    }

    return this.mapSubscriptionDetail(
      sub as unknown as RawSubscriptionWithRelations,
    );
  }

  async findMemberHistory(memberId: string): Promise<SubscriptionDetail[]> {
    const member = await this.db.client.memberProfile.findUnique({
      where: { id: memberId },
      select: { id: true },
    });
    if (!member) {
      throw new NotFoundException(`Member with ID "${memberId}" not found`);
    }

    const subs = await this.db.client.subscription.findMany({
      where: { memberId },
      orderBy: { createdAt: 'desc' },
      include: {
        member: {
          select: {
            id: true,
            fullName: true,
            phone: true,
            dateOfBirth: true,
            user: {
              select: {
                email: true,
                isActive: true,
              },
            },
          },
        },
        plan: true,
        quotas: { include: { serviceType: true } },
        payments: true,
        ptPackagePurchases: {
          where: { origin: DbPtPurchaseOrigin.LEGACY_BUNDLED },
          select: {
            legacyQuotaId: true,
            allocated: true,
            reserved: true,
            used: true,
          },
        },
      },
    });

    const now = new Date();
    return (subs as unknown as RawSubscriptionWithRelations[]).map((s) =>
      this.mapSubscriptionDetail(s, now),
    );
  }

  async findCurrentForMember(memberId: string): Promise<SubscriptionDetail> {
    const member = await this.db.client.memberProfile.findUnique({
      where: { id: memberId },
    });
    if (!member) {
      throw new NotFoundException(`Member with ID "${memberId}" not found`);
    }

    const now = new Date();
    let currentSub = await this.db.client.subscription.findFirst({
      where: {
        memberId,
        status: SubscriptionStatus.ACTIVE,
        startDate: { lte: now },
        endDate: { gte: now },
      },
      orderBy: { startDate: 'desc' },
      include: this.subscriptionInclude,
    });

    if (!currentSub) {
      // JIT Promotion: Find eligible UPCOMING subscription that has reached its startDate and is PAID
      const eligibleUpcoming = await this.db.client.subscription.findFirst({
        where: {
          memberId,
          status: SubscriptionStatus.UPCOMING,
          paymentStatus: PaymentStatus.PAID,
          startDate: { lte: now },
          endDate: { gte: now },
        },
        orderBy: { startDate: 'asc' },
      });

      if (eligibleUpcoming) {
        currentSub = await this.db.client.subscription.update({
          where: { id: eligibleUpcoming.id },
          data: {
            status: SubscriptionStatus.ACTIVE,
            activatedAt: now,
          },
          include: this.subscriptionInclude,
        });

        this.logger.log(
          `JIT Activation: Promoted UPCOMING subscription ${currentSub.id} to ACTIVE for member ${memberId}`,
        );
      }
    }

    if (!currentSub) {
      throw new NotFoundException(
        `No active current subscription found for member "${memberId}"`,
      );
    }

    return this.mapSubscriptionDetail(
      currentSub as unknown as RawSubscriptionWithRelations,
      now,
    );
  }

  async findSelfHistory(userId: string): Promise<SubscriptionDetail[]> {
    const profile = await this.db.client.memberProfile.findUnique({
      where: { userId },
    });
    if (!profile) {
      throw new NotFoundException(
        'Member profile not found for the current authenticated user',
      );
    }

    return this.findMemberHistory(profile.id);
  }

  async findSelfCurrent(userId: string): Promise<SubscriptionDetail> {
    const profile = await this.db.client.memberProfile.findUnique({
      where: { userId },
    });
    if (!profile) {
      throw new NotFoundException(
        'Member profile not found for the current authenticated user',
      );
    }

    return this.findCurrentForMember(profile.id);
  }

  async activateNow(id: string, actorId?: string): Promise<SubscriptionDetail> {
    const sub = await this.db.client.subscription.findUnique({
      where: { id },
      include: {
        member: { include: { user: true } },
        plan: true,
        quotas: { include: { serviceType: true } },
        payments: true,
      },
    });

    if (!sub) {
      throw new NotFoundException(`Subscription with ID "${id}" not found`);
    }

    if (sub.status !== SubscriptionStatus.UPCOMING) {
      if (sub.status === SubscriptionStatus.ACTIVE) {
        throw new ConflictException('Subscription is already active');
      }
      if (sub.status === SubscriptionStatus.CANCELLED) {
        throw new ConflictException('Cannot activate a cancelled subscription');
      }
      if (sub.status === SubscriptionStatus.SUSPENDED) {
        throw new ConflictException('Cannot activate a suspended subscription');
      }
      throw new ConflictException(
        `Cannot activate subscription in status "${sub.status}"`,
      );
    }

    if (sub.paymentStatus !== PaymentStatus.PAID) {
      throw new ConflictException(
        'Cannot activate subscription before payment is completed (paymentStatus must be PAID)',
      );
    }

    const now = new Date();

    const updated = await this.db.client.$transaction(async (tx) => {
      // Check if member already has an active subscription covering now
      const currentActive = await tx.subscription.findFirst({
        where: {
          memberId: sub.memberId,
          id: { not: id },
          status: SubscriptionStatus.ACTIVE,
          startDate: { lte: now },
          endDate: { gte: now },
        },
      });

      if (currentActive) {
        throw new ConflictException(
          `Member already has an active subscription (${currentActive.id}) ending on ${currentActive.endDate.toISOString().split('T')[0]}. Cannot activate another subscription simultaneously.`,
        );
      }

      const newStartDate = now;
      const newEndDate = calculateEndDate(newStartDate, sub.plan.durationDays);

      const activatedSub = await tx.subscription.update({
        where: { id },
        data: {
          startDate: newStartDate,
          endDate: newEndDate,
          status: SubscriptionStatus.ACTIVE,
          activatedAt: now,
        },
        include: {
          member: { include: { user: true } },
          plan: true,
          quotas: { include: { serviceType: true } },
          payments: true,
        },
      });

      // Shift forward any queued renewal subscriptions directly chained to this subscription
      let currentParentEndDate = newEndDate;
      let chainedChild = await tx.subscription.findFirst({
        where: {
          previousSubscriptionId: id,
          status: SubscriptionStatus.UPCOMING,
        },
        include: { plan: true },
      });

      while (chainedChild) {
        const childStart = new Date(currentParentEndDate);
        const childEnd = calculateEndDate(
          childStart,
          chainedChild.plan.durationDays,
        );
        await tx.subscription.update({
          where: { id: chainedChild.id },
          data: { startDate: childStart, endDate: childEnd },
        });
        currentParentEndDate = childEnd;
        chainedChild = await tx.subscription.findFirst({
          where: {
            previousSubscriptionId: chainedChild.id,
            status: SubscriptionStatus.UPCOMING,
          },
          include: { plan: true },
        });
      }

      await this.auditLogs.recordInTx(tx, {
        actorId: actorId ?? null,
        action: AuditAction.ACTIVATE_SUBSCRIPTION,
        entityType: AuditEntityType.SUBSCRIPTION,
        entityId: id,
        operationKey: `activate-sub:${id}`,
        metadata: {
          memberId: sub.memberId,
          planName: sub.plan.name,
          startDate: newStartDate.toISOString(),
          endDate: newEndDate.toISOString(),
        },
      });

      if (sub.member.user?.isActive) {
        await this.notifications.notifyUsersInTx(tx, [
          {
            userId: sub.member.userId,
            eventKey: `subscription-activated:${id}`,
            title: `Kích hoạt gói ${sub.plan.name}`,
            body: `Gói tập ${sub.plan.name} của bạn đã được kích hoạt từ hôm nay.`,
            data: {
              type: NotificationEventType.SUBSCRIPTION_ACTIVATED,
              subscriptionId: id,
              planName: sub.plan.name,
              href: '/dashboard/member/billing',
            },
          },
        ]);
      }

      return activatedSub;
    });

    this.logger.log(
      `Early Activation: Activated subscription ${id} immediately for member ${sub.memberId} by actor ${actorId ?? 'system'}`,
    );

    return this.mapSubscriptionDetail(
      updated as unknown as RawSubscriptionWithRelations,
      now,
    );
  }

  async cancel(
    id: string,
    dto: CancelSubscriptionDto,
    actorId?: string,
  ): Promise<SubscriptionDetail> {
    const sub = await this.db.client.subscription.findUnique({
      where: { id },
      include: this.subscriptionInclude,
    });

    if (!sub) {
      throw new NotFoundException(`Subscription with ID "${id}" not found`);
    }

    if (sub.status === SubscriptionStatus.CANCELLED) {
      throw new ConflictException('Subscription is already cancelled');
    }

    const now = new Date();
    const effective = resolveEffectiveStatus(
      {
        status: sub.status as SubscriptionStatus,
        startDate: sub.startDate,
        endDate: sub.endDate,
      },
      now,
    );

    if (effective === SubscriptionStatus.EXPIRED) {
      throw new ConflictException(
        'Cannot cancel an expired subscription period',
      );
    }

    const updated = await this.db.client.$transaction(async (tx) => {
      await this.ptCredits.lockMemberPtDomain(tx, sub.memberId);
      const current = await tx.subscription.findUniqueOrThrow({
        where: { id },
      });
      if (current.status === SubscriptionStatus.CANCELLED)
        throw new ConflictException('Subscription is already cancelled');
      await tx.subscriptionFreeze.updateMany({
        where: {
          subscriptionId: id,
          status: { in: ['REQUESTED', 'APPROVED'] },
          restoredAt: null,
        },
        data: { status: 'REJECTED', reason: 'Gói tập đã hủy' },
      });
      // 1. Cancel future Class Bookings and refund quota reserved
      const futureClassBookings = await tx.classBooking.findMany({
        where: {
          subscriptionId: id,
          status: BookingStatus.BOOKED,
          attendance: AttendanceStatus.PENDING,
          schedule: {
            startsAt: { gte: now },
          },
        },
      });

      for (const booking of futureClassBookings) {
        const quota = await tx.subscriptionQuota.findUniqueOrThrow({
          where: { id: booking.quotaId },
        });
        const unlimitedQuota = quota.allocated === null;
        const canReleaseOne = !unlimitedQuota && quota.reserved >= 1;
        const dbQuotaEffect = unlimitedQuota
          ? DbClassQuotaEffect.UNLIMITED_NO_DEDUCTION
          : canReleaseOne
            ? DbClassQuotaEffect.RELEASED_ONE
            : DbClassQuotaEffect.NONE;

        await tx.classBooking.update({
          where: { id: booking.id },
          data: {
            status: BookingStatus.CANCELLED,
            cancelledAt: now,
            cancelledById: actorId ?? null,
            cancellationSource:
              DbClassCancellationSource.SUBSCRIPTION_CANCELLED,
            cancelReason: dto.reason,
            lastQuotaEffect: dbQuotaEffect,
          },
        });

        if (canReleaseOne) {
          await tx.subscriptionQuota.update({
            where: { id: booking.quotaId },
            data: { reserved: { decrement: 1 } },
          });
        }

        await tx.quotaTransaction.create({
          data: {
            quotaId: booking.quotaId,
            subscriptionId: id,
            type: QuotaTransactionType.REFUND,
            reservedDelta: canReleaseOne ? -1 : 0,
            idempotencyKey: `cancel-sub-${id}-class-${booking.id}`,
            referenceType: 'CLASS_BOOKING',
            referenceId: booking.id,
            reason: 'Subscription cancelled: Auto-refund future class booking',
            createdBy: actorId ?? null,
          },
        });

        await tx.classBookingEvent.create({
          data: {
            bookingId: booking.id,
            scheduleId: booking.scheduleId,
            memberId: booking.memberId,
            subscriptionId: id,
            quotaId: booking.quotaId,
            eventType: DbClassBookingEventType.CANCELLED_BY_SUBSCRIPTION,
            bookingSource:
              (booking.bookingSource as DbClassBookingSource | null) ?? null,
            cancellationSource:
              DbClassCancellationSource.SUBSCRIPTION_CANCELLED,
            quotaEffect: dbQuotaEffect,
            reservedDelta: canReleaseOne ? -1 : 0,
            usedDelta: 0,
            unlimitedQuota,
            reason: dto.reason,
            actorId: actorId ?? null,
            operationKey: `cancel-sub-event:${id}:${booking.id}`,
            occurredAt: now,
          },
        });
      }

      // 2. Mark subscription cancelled before re-evaluating PT coverage & legacy source validity
      await tx.subscription.update({
        where: { id },
        data: {
          status: SubscriptionStatus.CANCELLED,
          cancelledAt: now,
          cancelReason: dto.reason,
        },
      });

      // 3. Handle affected PT bookings & legacy PT purchase status (preserving standalone and other carried finite balances)
      await this.ptCredits.handleSubscriptionCancelledInTx(tx, {
        cancelledSubscriptionId: id,
        memberId: sub.memberId,
        now,
        actorId: actorId ?? null,
        reason: dto.reason,
      });

      await this.auditLogs.recordInTx(tx, {
        actorId: actorId ?? null,
        action: AuditAction.CANCEL_SUBSCRIPTION,
        entityType: AuditEntityType.SUBSCRIPTION,
        entityId: id,
        operationKey: `cancel-sub:${id}`,
        metadata: {
          memberId: sub.memberId,
          planName: sub.plan.name,
          reason: dto.reason,
          cancelledClassBookingCount: futureClassBookings.length,
        },
      });

      const subMemberUser = sub.member as {
        userId?: string;
        user?: { isActive: boolean };
      };
      if (subMemberUser.userId && subMemberUser.user?.isActive) {
        await this.notifications.notifyUsersInTx(tx, [
          {
            userId: subMemberUser.userId,
            eventKey: `subscription-cancelled:${id}`,
            title: `Hủy gói ${sub.plan.name}`,
            body: `Gói tập ${sub.plan.name} đã bị hủy — Lý do: ${dto.reason}.`,
            data: {
              type: NotificationEventType.SUBSCRIPTION_CANCELLED,
              subscriptionId: id,
              planName: sub.plan.name,
              reason: dto.reason,
              href: '/dashboard/member/billing',
            },
          },
        ]);
      }

      return tx.subscription.findUniqueOrThrow({
        where: { id },
        include: this.subscriptionInclude,
      });
    });

    this.logger.log(`Subscription ${id} cancelled. Reason: ${dto.reason}`);
    return this.mapSubscriptionDetail(
      updated as unknown as RawSubscriptionWithRelations,
      now,
    );
  }

  async renew(
    sourceSubscriptionId: string,
    dto: RenewSubscriptionDto,
    creatorUserId?: string,
  ): Promise<SubscriptionDetail> {
    const request = {
      ...dto,
      sourceSubscriptionId,
      creatorUserId: creatorUserId ?? null,
    };
    const replay = await this.replayRequest(
      dto.idempotencyKey,
      'RENEW_SUBSCRIPTION',
      request,
    );
    if (replay) return replay;
    if (
      dto.paymentStatus &&
      ![PaymentStatus.PAID, PaymentStatus.PENDING].includes(dto.paymentStatus)
    ) {
      throw new BadRequestException(
        'Chỉ có thể gia hạn với thanh toán PENDING hoặc PAID.',
      );
    }
    if (
      dto.paymentMethod &&
      !['CASH', 'TRANSFER'].includes(dto.paymentMethod.trim().toUpperCase())
    ) {
      throw new BadRequestException(
        'Phương thức thanh toán mới chỉ hỗ trợ CASH hoặc TRANSFER.',
      );
    }
    // 1. Validate source subscription existence and active user account
    const sourceSub = await this.db.client.subscription.findUnique({
      where: { id: sourceSubscriptionId },
      include: {
        member: { include: { user: true } },
        plan: true,
        nextSubscription: true,
      },
    });

    if (!sourceSub) {
      throw new NotFoundException(
        `Subscription with ID "${sourceSubscriptionId}" not found`,
      );
    }

    if (!sourceSub.member.user?.isActive) {
      throw new ConflictException(
        'Cannot renew subscription for an inactive or disabled member account',
      );
    }

    if (sourceSub.status === SubscriptionStatus.CANCELLED) {
      throw new ConflictException('Cannot renew a cancelled subscription');
    }

    if (sourceSub.status === SubscriptionStatus.SUSPENDED) {
      throw new ConflictException('Cannot renew a suspended subscription');
    }

    if (sourceSub.status === SubscriptionStatus.UPCOMING) {
      throw new ConflictException('Cannot renew an upcoming subscription');
    }

    // 2. Resolve target plan (if planId omitted, reuse sourceSub.planId)
    const targetPlanId = dto.planId ?? sourceSub.planId;
    const targetPlan = await this.db.client.membershipPlan.findUnique({
      where: { id: targetPlanId },
      include: {
        entitlements: {
          include: {
            serviceType: true,
          },
        },
      },
    });

    if (!targetPlan) {
      throw new NotFoundException(
        `Membership plan with ID "${targetPlanId}" not found`,
      );
    }

    if (!targetPlan.isActive) {
      throw new ConflictException(
        'Cannot renew into an inactive or discontinued membership plan',
      );
    }

    const now = new Date();
    const paymentStatus = dto.paymentStatus ?? PaymentStatus.PAID;

    // 3. Concurrency-safe atomic transaction
    try {
      const renewedSub = await this.db.client.$transaction(async (tx) => {
        const previousId = await previousStaffRequest(
          tx,
          dto.idempotencyKey,
          'RENEW_SUBSCRIPTION',
          request,
        );
        if (previousId)
          return tx.subscription.findUniqueOrThrow({
            where: { id: previousId },
            include: this.subscriptionInclude,
          });
        await tx.$queryRaw`SELECT id FROM member_profiles WHERE id = ${sourceSub.memberId}::uuid FOR UPDATE`;
        const current = await tx.subscription.findUniqueOrThrow({
          where: { id: sourceSubscriptionId },
          include: { nextSubscription: true },
        });
        if (
          current.status === SubscriptionStatus.CANCELLED ||
          current.status === SubscriptionStatus.SUSPENDED ||
          current.status === SubscriptionStatus.UPCOMING
        ) {
          throw new ConflictException(
            'Trạng thái gói đã thay đổi. Vui lòng tải lại hồ sơ.',
          );
        }
        if (
          current.nextSubscription &&
          current.nextSubscription.status !== SubscriptionStatus.CANCELLED
        ) {
          throw new ConflictException(
            'Subscription has already been renewed or superseded in the chain',
          );
        }

        // If previous renewal was cancelled, unlink its previousSubscriptionId so unique constraint passes
        if (
          sourceSub.nextSubscription &&
          sourceSub.nextSubscription.status === SubscriptionStatus.CANCELLED
        ) {
          await tx.subscription.update({
            where: { id: sourceSub.nextSubscription.id },
            data: { previousSubscriptionId: null },
          });
        }

        // Find all active or upcoming non-cancelled subscriptions for this member
        const activeOrUpcomingSubs = await tx.subscription.findMany({
          where: {
            memberId: sourceSub.memberId,
            status: {
              in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.UPCOMING],
            },
          },
          orderBy: { endDate: 'desc' },
        });

        // Check if there is already an UPCOMING subscription queued for this member
        const hasUpcoming = activeOrUpcomingSubs.some(
          (s) => s.status === SubscriptionStatus.UPCOMING,
        );
        if (hasUpcoming) {
          throw new ConflictException(
            'Member already has an upcoming subscription renewal queued',
          );
        }

        // Check if the source subscription is indeed the latest non-cancelled subscription for this member
        if (
          activeOrUpcomingSubs.length > 0 &&
          activeOrUpcomingSubs[0]!.id !== sourceSub.id
        ) {
          throw new ConflictException(
            'Can only renew from the latest subscription in the member chain',
          );
        }

        // Determine startDate, endDate, and initial status
        const effective = resolveEffectiveStatus(
          {
            status: sourceSub.status as SubscriptionStatus,
            startDate: sourceSub.startDate,
            endDate: sourceSub.endDate,
          },
          now,
        );

        let startDate: Date;
        let endDate: Date;
        let initialStatus: SubscriptionStatus;
        let activatedAt: Date | null = null;

        if (effective === SubscriptionStatus.EXPIRED) {
          // Source is expired: renewal starts today
          startDate = now;
          endDate = calculateEndDate(startDate, targetPlan.durationDays);
          if (paymentStatus === PaymentStatus.PAID) {
            initialStatus = SubscriptionStatus.ACTIVE;
            activatedAt = now;
          } else {
            initialStatus = SubscriptionStatus.UPCOMING;
            activatedAt = null;
          }
        } else {
          // Source is still ACTIVE: renewal starts immediately after current period ends
          startDate = new Date(sourceSub.endDate);
          endDate = calculateEndDate(startDate, targetPlan.durationDays);
          initialStatus = SubscriptionStatus.UPCOMING;
          activatedAt = null;
        }

        // Create new renewal subscription row
        const newSub = await tx.subscription.create({
          data: {
            memberId: sourceSub.memberId,
            planId: targetPlan.id,
            previousSubscriptionId: sourceSub.id,
            startDate,
            endDate,
            status: initialStatus,
            paymentStatus,
            agreedPrice: targetPlan.price,
            activatedAt,
            createdBy: creatorUserId ?? null,
          },
        });

        // Create fresh quota snapshot from targetPlan entitlements (after PT cutover, Gym renewals do not mint bundled PT quotas)
        const renewalEntitlements = (targetPlan.entitlements ?? []).filter(
          (e) => e.serviceType.code !== ServiceTypeCode.PT,
        );
        if (renewalEntitlements.length > 0) {
          await tx.subscriptionQuota.createMany({
            data: renewalEntitlements.map((e) => ({
              subscriptionId: newSub.id,
              serviceTypeId: e.serviceTypeId,
              allocated: resolveServiceAllocation(
                e.serviceType.code,
                e.allocated,
              ),
              reserved: 0,
              used: 0,
            })),
          });
        }

        // Create new payment record
        const renewalPayment = await tx.paymentRecord.create({
          data: {
            subscriptionId: newSub.id,
            amount: targetPlan.price,
            currency: 'VND',
            status: paymentStatus,
            method:
              dto.paymentMethod?.trim() ||
              (paymentStatus === PaymentStatus.PAID ? 'CASH' : null),
            note: dto.note?.trim() || 'Subscription renewal',
            confirmedBy: creatorUserId ?? null,
            confirmedAt: paymentStatus === PaymentStatus.PAID ? now : null,
          },
        });

        await this.auditLogs.recordInTx(tx, {
          actorId: creatorUserId ?? null,
          action: AuditAction.RENEW_SUBSCRIPTION,
          entityType: AuditEntityType.SUBSCRIPTION,
          entityId: newSub.id,
          operationKey: dto.idempotencyKey
            ? `renew-sub:${dto.idempotencyKey}`
            : `renew-sub:${newSub.id}`,
          metadata: {
            memberId: newSub.memberId,
            previousSubscriptionId: sourceSub.id,
            planId: targetPlan.id,
            planName: targetPlan.name,
            status: initialStatus,
            paymentStatus,
            agreedPrice: Number(targetPlan.price),
            startDate: startDate.toISOString(),
            endDate: endDate.toISOString(),
          },
        });

        await this.auditLogs.recordInTx(tx, {
          actorId: creatorUserId ?? null,
          action: AuditAction.CREATE_PAYMENT,
          entityType: AuditEntityType.PAYMENT_RECORD,
          entityId: renewalPayment.id,
          operationKey: dto.idempotencyKey
            ? `renew-sub-payment:${dto.idempotencyKey}`
            : `renew-sub-payment:${renewalPayment.id}`,
          metadata: {
            subscriptionId: newSub.id,
            amount: Number(targetPlan.price),
            status: paymentStatus,
            method: renewalPayment.method,
          },
        });

        if (sourceSub.member.user?.isActive) {
          await this.notifications.notifyUsersInTx(tx, [
            {
              userId: sourceSub.member.userId,
              eventKey: `subscription-renewed:${newSub.id}`,
              title: `Gia hạn gói ${targetPlan.name}`,
              body: `Gói tập ${targetPlan.name} của bạn đã được gia hạn thành công.`,
              data: {
                type: NotificationEventType.SUBSCRIPTION_RENEWED,
                subscriptionId: newSub.id,
                previousSubscriptionId: sourceSub.id,
                planName: targetPlan.name,
                href: '/dashboard/member/billing',
              },
            },
          ]);
        }

        await saveStaffRequest(
          tx,
          dto.idempotencyKey,
          'RENEW_SUBSCRIPTION',
          request,
          newSub.id,
        );
        return tx.subscription.findUniqueOrThrow({
          where: { id: newSub.id },
          include: this.subscriptionInclude,
        });
      });

      this.logger.log(
        `Renewed subscription ${sourceSubscriptionId} -> New subscription ${renewedSub.id} for member ${renewedSub.memberId} (Status: ${renewedSub.status})`,
      );
      return this.mapSubscriptionDetail(
        renewedSub as unknown as RawSubscriptionWithRelations,
        now,
      );
    } catch (error: unknown) {
      if (
        error instanceof ConflictException ||
        error instanceof NotFoundException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      const prismaErr = error as { code?: string };
      if (prismaErr?.code === 'P2002' || prismaErr?.code === 'P2034') {
        throw new ConflictException(
          'Member already has a pending subscription renewal queued or concurrent renewal conflict occurred',
        );
      }
      throw error;
    }
  }
}
