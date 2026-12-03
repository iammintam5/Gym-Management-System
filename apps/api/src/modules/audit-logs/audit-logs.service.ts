import { Injectable, Logger } from '@nestjs/common';
import {
  AUDIT_ACTION_LABELS,
  AUDIT_ENTITY_ALIASES,
  AUDIT_ENTITY_LABELS,
  AuditLogDetail,
  PaginatedAuditLogsResponse,
  SYSTEM_ACTOR_ID,
  sanitizeAuditMetadata,
} from '@gym/contracts';
import { Prisma } from '@gym/database';
import { DatabaseService } from '../database/database.module';
import { QueryAuditLogsDto } from './dto/query-audit-logs.dto';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_ENTITY_CODE_REGEX = /^(?:#|MEM-|EMP-|REC-\d{8}-)?([0-9a-f]{8})$/i;
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

interface RawAuditLog {
  id: string;
  actorId: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  operationKey?: string | null;
  metadata: Prisma.JsonValue | null;
  createdAt: Date;
  actor?: {
    email: string;
    employeeProfile?: { fullName: string } | null;
    memberProfile?: { fullName: string } | null;
  } | null;
}

export interface WriteAuditLogParams {
  tx?: Prisma.TransactionClient;
  actorId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  operationKey?: string | null;
  metadata?: Record<string, unknown> | null;
}

function normalizeAuditActorId(actorId?: string | null): string | null {
  if (!actorId) return null;
  const trimmed = actorId.trim();
  if (!trimmed || trimmed === SYSTEM_ACTOR_ID) return null;
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

function parseVietnamBoundaryDate(
  input: string,
  boundary: 'start' | 'end',
): Date {
  const trimmed = input.trim();
  if (DATE_ONLY_REGEX.test(trimmed)) {
    return new Date(
      boundary === 'start'
        ? `${trimmed}T00:00:00.000+07:00`
        : `${trimmed}T23:59:59.999+07:00`,
    );
  }
  return new Date(trimmed);
}

@Injectable()
export class AuditLogsService {
  private readonly logger = new Logger(AuditLogsService.name);

  constructor(private readonly db: DatabaseService) {}

  private readonly actorInclude = {
    actor: {
      include: {
        employeeProfile: true,
        memberProfile: true,
      },
    },
  } as const;

  private prepareAuditPayload(params: Omit<WriteAuditLogParams, 'tx'>): {
    actorId: string | null;
    action: string;
    entityType: string;
    entityId: string | null;
    operationKey: string | null;
    metadata: Prisma.InputJsonValue | typeof Prisma.DbNull;
  } {
    const actorId = normalizeAuditActorId(params.actorId);
    const rawEntityId = params.entityId?.trim() || null;
    const entityId =
      rawEntityId && UUID_REGEX.test(rawEntityId) ? rawEntityId : null;
    const operationKey = params.operationKey?.trim() || null;

    const baseMetadata: Record<string, unknown> = {
      ...(params.metadata ?? {}),
    };
    if (
      params.actorId === SYSTEM_ACTOR_ID &&
      baseMetadata.actorType === undefined
    ) {
      baseMetadata.actorType = 'SYSTEM';
    }
    if (rawEntityId && !entityId && baseMetadata.entityRef === undefined) {
      baseMetadata.entityRef = rawEntityId;
    }

    const sanitized = sanitizeAuditMetadata(baseMetadata);

    return {
      actorId,
      action: params.action,
      entityType: params.entityType,
      entityId,
      operationKey,
      metadata: sanitized
        ? (sanitized as Prisma.InputJsonValue)
        : Prisma.DbNull,
    };
  }

  /**
   * Transaction-safe business audit writer.
   * Uses INSERT ... ON CONFLICT DO NOTHING when operationKey is present so
   * retries never abort the caller's PostgreSQL transaction or duplicate rows.
   */
  async recordInTx(
    tx: Prisma.TransactionClient,
    params: Omit<WriteAuditLogParams, 'tx'>,
  ): Promise<{ created: boolean }> {
    const payload = this.prepareAuditPayload(params);

    if (payload.operationKey) {
      const result = await tx.auditLog.createMany({
        data: [payload],
        skipDuplicates: true,
      });
      return { created: result.count > 0 };
    }

    await tx.auditLog.create({
      data: payload,
    });
    return { created: true };
  }

  async logAction(params: WriteAuditLogParams): Promise<AuditLogDetail> {
    const client = params.tx ?? this.db.client;
    const payload = this.prepareAuditPayload(params);

    let record: RawAuditLog;
    if (payload.operationKey) {
      await client.auditLog.createMany({
        data: [payload],
        skipDuplicates: true,
      });
      record = (await client.auditLog.findUniqueOrThrow({
        where: {
          action_entityType_operationKey: {
            action: payload.action,
            entityType: payload.entityType,
            operationKey: payload.operationKey,
          },
        },
        include: this.actorInclude,
      })) as unknown as RawAuditLog;
    } else {
      record = (await client.auditLog.create({
        data: payload,
        include: this.actorInclude,
      })) as unknown as RawAuditLog;
    }

    this.logger.log(
      `[AuditLog] ${payload.action} on ${payload.entityType}:${payload.entityId ?? 'none'} by ${payload.actorId ?? 'system'}`,
    );

    return this.mapAuditLog(record);
  }

  async findAll(query: QueryAuditLogsDto): Promise<PaginatedAuditLogsResponse> {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const skip = (page - 1) * limit;

    const andConditions: Prisma.AuditLogWhereInput[] = [];

    if (query.actorId) {
      andConditions.push({ actorId: query.actorId });
    }

    if (query.action) {
      andConditions.push({ action: query.action });
    }

    if (query.entityType) {
      const aliases = AUDIT_ENTITY_ALIASES[query.entityType];
      andConditions.push({
        entityType: aliases ? { in: [...aliases] } : query.entityType,
      });
    }

    if (query.entityId) {
      andConditions.push({ entityId: query.entityId });
    }

    if (query.from || query.to) {
      const createdAt: Prisma.DateTimeFilter = {};
      if (query.from) {
        createdAt.gte = parseVietnamBoundaryDate(query.from, 'start');
      }
      if (query.to) {
        createdAt.lte = parseVietnamBoundaryDate(query.to, 'end');
      }
      andConditions.push({ createdAt });
    }

    const search = query.search?.trim() ?? '';
    if (search) {
      const qLower = search.toLowerCase();
      const matchedActions = Object.entries(AUDIT_ACTION_LABELS)
        .filter(([, meta]) => meta.label.toLowerCase().includes(qLower))
        .map(([code]) => code);
      const matchedEntities = Object.entries(AUDIT_ENTITY_LABELS)
        .filter(([, label]) => label.toLowerCase().includes(qLower))
        .map(([code]) => code);

      const escapedLike = search.replace(/[\\%_]/g, '\\$&');
      const likePattern = `%${escapedLike}%`;
      const metadataRows = await this.db.client.$queryRaw<
        Array<{ id: string }>
      >`
        SELECT "id"
        FROM "audit_logs"
        WHERE "metadata" IS NOT NULL
          AND "metadata"::text ILIKE ${likePattern} ESCAPE '\'
        ORDER BY "created_at" DESC
        LIMIT 2000
      `;

      const orBranches: Prisma.AuditLogWhereInput[] = [
        { action: { contains: search, mode: 'insensitive' } },
        { entityType: { contains: search, mode: 'insensitive' } },
        { operationKey: { contains: search, mode: 'insensitive' } },
        { actor: { email: { contains: search, mode: 'insensitive' } } },
        {
          actor: {
            employeeProfile: {
              fullName: { contains: search, mode: 'insensitive' },
            },
          },
        },
        {
          actor: {
            memberProfile: {
              fullName: { contains: search, mode: 'insensitive' },
            },
          },
        },
      ];

      if (matchedActions.length > 0) {
        orBranches.push({ action: { in: matchedActions } });
      }
      if (matchedEntities.length > 0) {
        orBranches.push({ entityType: { in: matchedEntities } });
      }
      if (UUID_REGEX.test(search)) {
        orBranches.push({ entityId: search }, { actorId: search });
      } else {
        const codeMatch = SHORT_ENTITY_CODE_REGEX.exec(search);
        if (codeMatch) {
          const prefix = codeMatch[1]!.toLowerCase();
          orBranches.push({
            entityId: {
              gte: `${prefix}-0000-0000-0000-000000000000`,
              lte: `${prefix}-ffff-ffff-ffff-ffffffffffff`,
            },
          });
        }
      }
      if (metadataRows.length > 0) {
        orBranches.push({ id: { in: metadataRows.map((row) => row.id) } });
      }

      andConditions.push({ OR: orBranches });
    }

    const where: Prisma.AuditLogWhereInput =
      andConditions.length > 0 ? { AND: andConditions } : {};

    const [total, records] = await Promise.all([
      this.db.client.auditLog.count({ where }),
      this.db.client.auditLog.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: this.actorInclude,
      }),
    ]);

    return {
      data: (records as RawAuditLog[]).map((r) => this.mapAuditLog(r)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  private mapAuditLog(raw: RawAuditLog): AuditLogDetail {
    const actorName =
      raw.actor?.employeeProfile?.fullName ??
      raw.actor?.memberProfile?.fullName ??
      raw.actor?.email ??
      null;

    return {
      id: raw.id,
      actorId: raw.actorId,
      actorType: raw.actorId ? 'USER' : 'SYSTEM',
      actorName,
      actorEmail: raw.actor?.email ?? null,
      action: raw.action,
      entityType: raw.entityType,
      entityId: raw.entityId,
      operationKey: raw.operationKey ?? null,
      metadata: sanitizeAuditMetadata(
        raw.metadata as Record<string, unknown> | null,
      ),
      createdAt: raw.createdAt.toISOString(),
    };
  }
}
