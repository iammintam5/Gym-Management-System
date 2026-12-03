import { Prisma } from '@gym/database';
import { CatalogReadCache } from './catalog-read-cache';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  AuditAction,
  AuditEntityType,
  ServiceTypeCode,
  resolveServiceAllocation,
  type MembershipPlanDetail,
  type PaginatedMembershipPlansResponse,
  type PlanEntitlementItem,
  type ServiceTypeItem,
} from '@gym/contracts';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { DatabaseService } from '../database/database.module';
import { PtCreditService } from '../pt-packages/pt-credit.service';
import type { CreateMembershipPlanDto } from './dto/create-membership-plan.dto';
import type { UpdateMembershipPlanDto } from './dto/update-membership-plan.dto';
import type { UpdateMembershipPlanStatusDto } from './dto/update-membership-plan-status.dto';
import type { UpsertPlanEntitlementsDto } from './dto/upsert-plan-entitlements.dto';
import type { QueryMembershipPlansDto } from './dto/query-membership-plans.dto';
import type { PlanEntitlementInputDto } from './dto/plan-entitlement-input.dto';

interface RawPlanWithEntitlements {
  id: string;
  name: string;
  description: string | null;
  durationDays: number;
  price: unknown;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  entitlements: Array<{
    id: string;
    allocated: number | null;
    serviceType: {
      id: string;
      code: string;
      name: string;
    };
  }>;
}

@Injectable()
export class MembershipPlansService {
  private readonly logger = new Logger(MembershipPlansService.name);
  private readonly ptCredits: PtCreditService;
  private readonly auditLogs: AuditLogsService;
  private readonly catalogCache = new CatalogReadCache();

  constructor(
    private readonly db: DatabaseService,
    @Optional() ptCreditService?: PtCreditService,
    @Optional() auditLogsService?: AuditLogsService,
  ) {
    this.ptCredits = ptCreditService ?? new PtCreditService(this.db);
    this.auditLogs = auditLogsService ?? new AuditLogsService(this.db);
  }

  private async withPopularity(
    plans: MembershipPlanDetail[],
  ): Promise<MembershipPlanDetail[]> {
    const rows = await this.db.client.$queryRaw<
      Array<{ planId: string; count: bigint }>
    >(Prisma.sql`
      WITH receipts AS (
        SELECT s.id, s.plan_id, s.agreed_price, p.confirmed_at,
          SUM(p.amount) OVER (PARTITION BY s.id ORDER BY p.confirmed_at, p.id ROWS UNBOUNDED PRECEDING) AS received
        FROM subscriptions s JOIN member_profiles m ON m.id = s.member_id
        JOIN payment_records p ON p.subscription_id = s.id
        WHERE s.status <> 'CANCELLED' AND s.payment_status = 'PAID' AND s.agreed_price > 0
          AND NOT m.is_test_data AND p.status = 'PAID' AND p.confirmed_at IS NOT NULL
      ), paid AS (
        SELECT id, plan_id, MIN(confirmed_at) AS paid_at FROM receipts WHERE received >= agreed_price GROUP BY id, plan_id
      ) SELECT plan_id AS "planId", COUNT(*)::bigint AS count FROM paid
        WHERE paid_at >= NOW() - INTERVAL '90 days' AND paid_at <= NOW() GROUP BY plan_id
    `);
    const counts = new Map(rows.map((row) => [row.planId, Number(row.count)]));
    const active = await this.db.client.membershipPlan.findMany({
      where: { isActive: true },
      select: { id: true },
    });
    const ranked = active
      .map((plan) => ({ id: plan.id, count: counts.get(plan.id) ?? 0 }))
      .sort((a, b) => b.count - a.count);
    const leader =
      ranked[0] && ranked[0].count > 0 && ranked[0].count !== ranked[1]?.count
        ? ranked[0].id
        : null;
    return plans.map((plan) => ({
      ...plan,
      paidRegistrations90Days: counts.get(plan.id) ?? 0,
      isPopular: plan.id === leader,
    }));
  }

  private mapPlanDetail(
    plan: RawPlanWithEntitlements,
    _cutoverActive = false,
  ): MembershipPlanDetail {
    const priceNum =
      typeof plan.price === 'number'
        ? plan.price
        : Number(plan.price?.toString() ?? 0);

    const entitlements: PlanEntitlementItem[] = (plan.entitlements || [])
      .filter((e) => e.serviceType.code !== ServiceTypeCode.PT)
      .map((e) => ({
        id: e.id,
        service: e.serviceType.code,
        serviceName: e.serviceType.name,
        limitType:
          resolveServiceAllocation(e.serviceType.code, e.allocated) === null
            ? 'UNLIMITED'
            : 'COUNT',
        limitValue: resolveServiceAllocation(e.serviceType.code, e.allocated),
      }));

    return {
      id: plan.id,
      name: plan.name,
      description: plan.description ?? null,
      durationDays: plan.durationDays,
      price: priceNum,
      isActive: plan.isActive,
      createdAt: plan.createdAt.toISOString(),
      updatedAt: plan.updatedAt.toISOString(),
      entitlements,
    };
  }

  private validateEntitlementItem(item: PlanEntitlementInputDto) {
    if (
      !item.service ||
      typeof item.service !== 'string' ||
      !item.service.trim()
    ) {
      throw new BadRequestException('Service code is required');
    }

    if (item.limitType === 'COUNT') {
      if (
        item.limitValue === null ||
        item.limitValue === undefined ||
        typeof item.limitValue !== 'number' ||
        item.limitValue <= 0 ||
        !Number.isInteger(item.limitValue)
      ) {
        throw new BadRequestException(
          `COUNT limit type requires limitValue to be an integer > 0 for service "${item.service}"`,
        );
      }
    } else if (item.limitType === 'UNLIMITED') {
      if (item.limitValue !== null && item.limitValue !== undefined) {
        throw new BadRequestException(
          `UNLIMITED limit type cannot have a limitValue for service "${item.service}"`,
        );
      }
    } else if (item.limitType === 'NONE') {
      if (item.limitValue !== null && item.limitValue !== undefined) {
        throw new BadRequestException(
          `NONE limit type cannot have a limitValue for service "${item.service}"`,
        );
      }
    } else {
      throw new BadRequestException(`Invalid limitType "${item.limitType}"`);
    }
  }

  private async validateAndResolveEntitlements(
    entitlements: PlanEntitlementInputDto[],
    cutoverActive = false,
  ): Promise<
    Array<{ code: string; serviceTypeId: string; allocated: number | null }>
  > {
    const seenServices = new Set<string>();

    for (const item of entitlements) {
      const normalizedCode = item.service.trim().toUpperCase();
      if (seenServices.has(normalizedCode)) {
        throw new BadRequestException(
          `Duplicate service entitlement found for "${normalizedCode}"`,
        );
      }
      seenServices.add(normalizedCode);
      this.validateEntitlementItem(item);
      if (
        cutoverActive &&
        normalizedCode === ServiceTypeCode.PT &&
        item.limitType !== 'NONE'
      ) {
        throw new BadRequestException(
          'Gói tập Gym không còn đính kèm buổi PT 1-1 sau khi tách gói PT bán rời.',
        );
      }
    }

    // Fetch all available service types in database
    const serviceCodes = Array.from(seenServices);
    const existingServices = await this.db.client.serviceType.findMany({
      where: {
        code: { in: serviceCodes },
      },
    });

    const serviceMap = new Map(existingServices.map((s) => [s.code, s.id]));

    for (const code of serviceCodes) {
      if (!serviceMap.has(code)) {
        throw new BadRequestException(`Unknown service type: "${code}"`);
      }
    }

    // Prepare records for database insertion (excluding NONE)
    const result: Array<{
      code: string;
      serviceTypeId: string;
      allocated: number | null;
    }> = [];
    for (const item of entitlements) {
      const code = item.service.trim().toUpperCase();
      const serviceTypeId = serviceMap.get(code)!;
      if (item.limitType === 'NONE') {
        // NONE = do not store entitlement in plan_entitlements
        continue;
      }
      result.push({
        code,
        serviceTypeId,
        allocated: resolveServiceAllocation(
          code,
          item.limitType === 'UNLIMITED' ? null : item.limitValue!,
        ),
      });
    }

    return result;
  }

  async getServiceTypes(): Promise<ServiceTypeItem[]> {
    return this.catalogCache.get('services', () => this.loadServiceTypes());
  }

  private async loadServiceTypes(): Promise<ServiceTypeItem[]> {
    const services = await this.db.client.serviceType.findMany({
      orderBy: { code: 'asc' },
    });
    return services
      .filter((s) => s.code !== ServiceTypeCode.PT)
      .map((s) => ({
        id: s.id,
        code: s.code,
        name: s.name,
      }));
  }

  async create(
    dto: CreateMembershipPlanDto,
    actorId?: string,
  ): Promise<MembershipPlanDetail> {
    const name = dto.name.trim();
    if (!name) {
      throw new BadRequestException('Plan name cannot be empty');
    }
    if (dto.durationDays <= 0) {
      throw new BadRequestException('Duration must be greater than 0');
    }
    if (dto.price < 0) {
      throw new BadRequestException('Price must be greater than or equal to 0');
    }

    const cutoverBeforeTx = await this.ptCredits.hasCutoverOccurred();
    let resolvedEntitlements: Array<{
      code: string;
      serviceTypeId: string;
      allocated: number | null;
    }> = [];

    if (dto.entitlements && dto.entitlements.length > 0) {
      resolvedEntitlements = await this.validateAndResolveEntitlements(
        dto.entitlements,
        cutoverBeforeTx,
      );
    }

    // Atomic transaction to create plan + entitlements
    const { createdPlan, cutoverActive } = await this.db.client.$transaction(
      async (tx) => {
        const cutoverInTx = await this.ptCredits.hasCutoverOccurredInTx(tx);
        if (
          cutoverInTx &&
          resolvedEntitlements.some((e) => e.code === ServiceTypeCode.PT)
        ) {
          throw new BadRequestException(
            'Gói tập Gym không còn đính kèm buổi PT 1-1 sau khi tách gói PT bán rời.',
          );
        }

        const plan = await tx.membershipPlan.create({
          data: {
            name,
            description: dto.description?.trim() || null,
            durationDays: dto.durationDays,
            price: dto.price,
            isActive: dto.isActive ?? true,
          },
        });

        if (resolvedEntitlements.length > 0) {
          await tx.planEntitlement.createMany({
            data: resolvedEntitlements.map((e) => ({
              planId: plan.id,
              serviceTypeId: e.serviceTypeId,
              allocated: e.allocated,
            })),
          });
        }

        await this.auditLogs.recordInTx(tx, {
          actorId: actorId ?? null,
          action: AuditAction.CREATE_MEMBERSHIP_PLAN,
          entityType: AuditEntityType.MEMBERSHIP_PLAN,
          entityId: plan.id,
          metadata: {
            name: plan.name,
            durationDays: plan.durationDays,
            price: Number(plan.price),
            isActive: plan.isActive,
          },
        });

        const loaded = await tx.membershipPlan.findUniqueOrThrow({
          where: { id: plan.id },
          include: {
            entitlements: {
              include: {
                serviceType: true,
              },
            },
          },
        });
        return { createdPlan: loaded, cutoverActive: cutoverInTx };
      },
    );

    this.catalogCache.invalidate();
    this.logger.log(
      `Created membership plan "${createdPlan.name}" (${createdPlan.id})`,
    );
    return this.mapPlanDetail(
      createdPlan as unknown as RawPlanWithEntitlements,
      cutoverActive,
    );
  }

  async findAll(
    query: QueryMembershipPlansDto,
  ): Promise<PaginatedMembershipPlansResponse> {
    const key = JSON.stringify([
      'list',
      query.page ?? 1,
      query.limit ?? 20,
      query.search ?? '',
      query.isActive ?? null,
      query.service ?? '',
      query.sortBy ?? 'createdAt',
      query.sortOrder ?? 'desc',
    ]);
    const result = await this.catalogCache.get(key, () => this.loadAll(query));
    return { ...result, data: await this.withPopularity(result.data) };
  }

  private async loadAll(
    query: QueryMembershipPlansDto,
  ): Promise<PaginatedMembershipPlansResponse> {
    const {
      page = 1,
      limit = 20,
      search,
      isActive,
      service,
      sortBy = 'createdAt',
      sortOrder = 'desc',
    } = query;

    if (service && service.trim().toUpperCase() === ServiceTypeCode.PT) {
      return {
        data: [],
        meta: {
          page,
          limit,
          total: 0,
          totalPages: 0,
        },
      };
    }

    const skip = (page - 1) * limit;

    const where: Record<string, unknown> = {};

    if (search && search.trim()) {
      const trimmed = search.trim();
      where.OR = [
        { name: { contains: trimmed, mode: 'insensitive' } },
        { description: { contains: trimmed, mode: 'insensitive' } },
      ];
    }

    if (typeof isActive === 'boolean') {
      where.isActive = isActive;
    }

    if (service && service.trim()) {
      where.entitlements = {
        some: {
          serviceType: {
            code: { equals: service.trim().toUpperCase(), mode: 'insensitive' },
          },
        },
      };
    }

    const [total, plans] = await Promise.all([
      this.db.client.membershipPlan.count({ where }),
      this.db.client.membershipPlan.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sortBy]: sortOrder },
        include: {
          entitlements: {
            include: {
              serviceType: true,
            },
          },
        },
      }),
    ]);

    return {
      data: (plans as unknown as RawPlanWithEntitlements[]).map((p) =>
        this.mapPlanDetail(p),
      ),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 0,
      },
    };
  }

  async findPublic(): Promise<MembershipPlanDetail[]> {
    return this.withPopularity(
      await this.catalogCache.get('public', () => this.loadfindPublic()),
    );
  }

  private async loadfindPublic(): Promise<MembershipPlanDetail[]> {
    const plans = await this.db.client.membershipPlan.findMany({
      where: { isActive: true },
      orderBy: [{ price: 'asc' }, { createdAt: 'desc' }],
      include: {
        entitlements: {
          include: {
            serviceType: true,
          },
        },
      },
    });

    return (plans as unknown as RawPlanWithEntitlements[]).map((p) =>
      this.mapPlanDetail(p),
    );
  }

  async findById(id: string): Promise<MembershipPlanDetail> {
    return this.catalogCache.get('id:' + id, () => this.loadfindById(id));
  }

  private async loadfindById(id: string): Promise<MembershipPlanDetail> {
    const plan = await this.db.client.membershipPlan.findUnique({
      where: { id },
      include: {
        entitlements: {
          include: {
            serviceType: true,
          },
        },
      },
    });

    if (!plan) {
      throw new NotFoundException(`Membership plan with ID "${id}" not found`);
    }

    return this.mapPlanDetail(plan as unknown as RawPlanWithEntitlements);
  }

  async update(
    id: string,
    dto: UpdateMembershipPlanDto,
    actorId?: string,
  ): Promise<MembershipPlanDetail> {
    const existing = await this.db.client.membershipPlan.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException(`Membership plan with ID "${id}" not found`);
    }

    const data: Record<string, unknown> = {};

    if (dto.name !== undefined) {
      const name = dto.name.trim();
      if (!name) {
        throw new BadRequestException('Plan name cannot be empty');
      }
      data.name = name;
    }

    if (dto.description !== undefined) {
      data.description = dto.description?.trim() || null;
    }

    if (dto.durationDays !== undefined) {
      if (dto.durationDays <= 0) {
        throw new BadRequestException('Duration must be greater than 0');
      }
      data.durationDays = dto.durationDays;
    }

    if (dto.price !== undefined) {
      if (dto.price < 0) {
        throw new BadRequestException(
          'Price must be greater than or equal to 0',
        );
      }
      data.price = dto.price;
    }

    const updated = await this.db.client.$transaction(async (tx) => {
      const record = await tx.membershipPlan.update({
        where: { id },
        data,
        include: {
          entitlements: {
            include: {
              serviceType: true,
            },
          },
        },
      });

      await this.auditLogs.recordInTx(tx, {
        actorId: actorId ?? null,
        action: AuditAction.UPDATE_MEMBERSHIP_PLAN,
        entityType: AuditEntityType.MEMBERSHIP_PLAN,
        entityId: id,
        metadata: {
          previousName: existing.name,
          name: record.name,
          durationDays: record.durationDays,
          price: Number(record.price),
        },
      });

      return record;
    });

    this.catalogCache.invalidate();
    this.logger.log(
      `Updated membership plan "${updated.name}" (${updated.id})`,
    );
    return this.mapPlanDetail(updated as unknown as RawPlanWithEntitlements);
  }

  async updateStatus(
    id: string,
    dto: UpdateMembershipPlanStatusDto,
    actorId?: string,
  ): Promise<MembershipPlanDetail> {
    const existing = await this.db.client.membershipPlan.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException(`Membership plan with ID "${id}" not found`);
    }

    const updated = await this.db.client.$transaction(async (tx) => {
      const record = await tx.membershipPlan.update({
        where: { id },
        data: {
          isActive: dto.isActive,
        },
        include: {
          entitlements: {
            include: {
              serviceType: true,
            },
          },
        },
      });

      await this.auditLogs.recordInTx(tx, {
        actorId: actorId ?? null,
        action: record.isActive
          ? AuditAction.ACTIVATE_MEMBERSHIP_PLAN
          : AuditAction.DEACTIVATE_MEMBERSHIP_PLAN,
        entityType: AuditEntityType.MEMBERSHIP_PLAN,
        entityId: id,
        metadata: {
          name: record.name,
          previousIsActive: existing.isActive,
          isActive: record.isActive,
        },
      });

      return record;
    });

    this.catalogCache.invalidate();
    this.logger.log(
      `Updated membership plan status "${updated.name}" (${updated.id}) to isActive=${updated.isActive}`,
    );
    return this.mapPlanDetail(updated as unknown as RawPlanWithEntitlements);
  }

  async updateEntitlements(
    id: string,
    dto: UpsertPlanEntitlementsDto,
    actorId?: string,
  ): Promise<MembershipPlanDetail> {
    const existing = await this.db.client.membershipPlan.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException(`Membership plan with ID "${id}" not found`);
    }

    const cutoverBeforeTx = await this.ptCredits.hasCutoverOccurred();
    const resolvedEntitlements = await this.validateAndResolveEntitlements(
      dto.entitlements,
      cutoverBeforeTx,
    );

    // Atomic replacement of entitlements
    const { updatedPlan, cutoverActive } = await this.db.client.$transaction(
      async (tx) => {
        const cutoverInTx = await this.ptCredits.hasCutoverOccurredInTx(tx);
        if (
          cutoverInTx &&
          resolvedEntitlements.some((e) => e.code === ServiceTypeCode.PT)
        ) {
          throw new BadRequestException(
            'Gói tập Gym không còn đính kèm buổi PT 1-1 sau khi tách gói PT bán rời.',
          );
        }

        // 1. Delete existing entitlements for this plan
        await tx.planEntitlement.deleteMany({
          where: { planId: id },
        });

        // 2. Create new non-NONE entitlements
        if (resolvedEntitlements.length > 0) {
          await tx.planEntitlement.createMany({
            data: resolvedEntitlements.map((e) => ({
              planId: id,
              serviceTypeId: e.serviceTypeId,
              allocated: e.allocated,
            })),
          });
        }

        await this.auditLogs.recordInTx(tx, {
          actorId: actorId ?? null,
          action: AuditAction.UPDATE_PLAN_ENTITLEMENTS,
          entityType: AuditEntityType.MEMBERSHIP_PLAN,
          entityId: id,
          metadata: {
            name: existing.name,
            services: resolvedEntitlements.map((e) => ({
              service: e.code,
              allocated: e.allocated,
            })),
          },
        });

        const loaded = await tx.membershipPlan.findUniqueOrThrow({
          where: { id },
          include: {
            entitlements: {
              include: {
                serviceType: true,
              },
            },
          },
        });
        return { updatedPlan: loaded, cutoverActive: cutoverInTx };
      },
    );

    this.catalogCache.invalidate();
    this.logger.log(
      `Updated entitlements for membership plan "${updatedPlan.name}" (${updatedPlan.id})`,
    );
    return this.mapPlanDetail(
      updatedPlan as unknown as RawPlanWithEntitlements,
      cutoverActive,
    );
  }
}
