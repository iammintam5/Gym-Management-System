import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  AuditAction,
  AuditEntityType,
  GymClassDetail,
  DeleteGymClassResponse,
  PaginatedClassesResponse,
} from '@gym/contracts';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { DatabaseService } from '../database/database.module';
import { CreateGymClassDto } from './dto/create-gym-class.dto';
import { UpdateGymClassDto } from './dto/update-gym-class.dto';
import { UpdateGymClassStatusDto } from './dto/update-gym-class-status.dto';
import { QueryGymClassesDto } from './dto/query-gym-classes.dto';

@Injectable()
export class ClassesService {
  private readonly logger = new Logger(ClassesService.name);
  private readonly auditLogs: AuditLogsService;

  constructor(
    private readonly db: DatabaseService,
    @Optional() auditLogsService?: AuditLogsService,
  ) {
    this.auditLogs = auditLogsService ?? new AuditLogsService(this.db);
  }

  async create(
    dto: CreateGymClassDto,
    actorId?: string,
  ): Promise<GymClassDetail> {
    const trimmedName = dto.name.trim();

    const created = await this.db.client.$transaction(async (tx) => {
      const existing = await tx.gymClass.findFirst({
        where: {
          name: { equals: trimmedName, mode: 'insensitive' },
        },
      });

      if (existing) {
        throw new ConflictException(
          `Class with name "${trimmedName}" already exists`,
        );
      }

      const record = await tx.gymClass.create({
        data: {
          name: trimmedName,
          description: dto.description?.trim() || null,
          isActive: true,
        },
      });

      await this.auditLogs.recordInTx(tx, {
        actorId: actorId ?? null,
        action: AuditAction.CREATE_GYM_CLASS,
        entityType: AuditEntityType.GYM_CLASS,
        entityId: record.id,
        metadata: {
          name: record.name,
          isActive: record.isActive,
        },
      });

      return record;
    });

    this.logger.log(`Created new gym class: ${created.name} (${created.id})`);
    return this.mapGymClassDetail(created);
  }

  async findAll(query: QueryGymClassesDto): Promise<PaginatedClassesResponse> {
    const skip = (query.page - 1) * query.limit;

    const where: {
      isActive?: boolean;
      OR?: Array<{
        name?: { contains: string; mode: 'insensitive' };
        description?: { contains: string; mode: 'insensitive' };
      }>;
    } = {};

    if (query.isActive !== undefined) {
      where.isActive = query.isActive;
    }

    if (query.search) {
      const search = query.search.trim();
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { description: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [total, items] = await Promise.all([
      this.db.client.gymClass.count({ where }),
      this.db.client.gymClass.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: { [query.sortBy]: query.sortOrder },
      }),
    ]);

    return {
      data: items.map((item) => this.mapGymClassDetail(item)),
      meta: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit) || 1,
      },
    };
  }

  async findById(id: string): Promise<GymClassDetail> {
    const gymClass = await this.db.client.gymClass.findUnique({
      where: { id },
    });

    if (!gymClass) {
      throw new NotFoundException(`Gym class with ID "${id}" not found`);
    }

    return this.mapGymClassDetail(gymClass);
  }

  async update(
    id: string,
    dto: UpdateGymClassDto,
    actorId?: string,
  ): Promise<GymClassDetail> {
    const updated = await this.db.client.$transaction(async (tx) => {
      const existing = await tx.gymClass.findUnique({ where: { id } });
      if (!existing) {
        throw new NotFoundException(`Gym class with ID "${id}" not found`);
      }

      if (dto.name) {
        const trimmedName = dto.name.trim();
        if (trimmedName.toLowerCase() !== existing.name.toLowerCase()) {
          const duplicate = await tx.gymClass.findFirst({
            where: {
              name: { equals: trimmedName, mode: 'insensitive' },
              id: { not: id },
            },
          });
          if (duplicate) {
            throw new ConflictException(
              `Class with name "${trimmedName}" already exists`,
            );
          }
        }
      }

      const record = await tx.gymClass.update({
        where: { id },
        data: {
          name: dto.name !== undefined ? dto.name.trim() : undefined,
          description:
            dto.description !== undefined
              ? dto.description.trim() || null
              : undefined,
        },
      });

      await this.auditLogs.recordInTx(tx, {
        actorId: actorId ?? null,
        action: AuditAction.UPDATE_GYM_CLASS,
        entityType: AuditEntityType.GYM_CLASS,
        entityId: record.id,
        metadata: {
          previousName: existing.name,
          name: record.name,
        },
      });

      return record;
    });

    this.logger.log(`Updated gym class: ${updated.name} (${updated.id})`);
    return this.mapGymClassDetail(updated);
  }

  async updateStatus(
    id: string,
    dto: UpdateGymClassStatusDto,
    actorId?: string,
  ): Promise<GymClassDetail> {
    const updated = await this.db.client.$transaction(async (tx) => {
      const existing = await tx.gymClass.findUnique({ where: { id } });
      if (!existing) {
        throw new NotFoundException(`Gym class with ID "${id}" not found`);
      }

      const record = await tx.gymClass.update({
        where: { id },
        data: { isActive: dto.isActive },
      });

      await this.auditLogs.recordInTx(tx, {
        actorId: actorId ?? null,
        action: record.isActive
          ? AuditAction.ACTIVATE_GYM_CLASS
          : AuditAction.DEACTIVATE_GYM_CLASS,
        entityType: AuditEntityType.GYM_CLASS,
        entityId: record.id,
        metadata: {
          name: record.name,
          previousIsActive: existing.isActive,
          isActive: record.isActive,
        },
      });

      return record;
    });

    this.logger.log(
      `Updated gym class status: ${updated.name} (${updated.id}) -> isActive: ${updated.isActive}`,
    );
    return this.mapGymClassDetail(updated);
  }

  async remove(id: string, actorId: string): Promise<DeleteGymClassResponse> {
    try {
      return await this.db.client.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<
          Array<{ id: string }>
        >`SELECT id FROM classes WHERE id = ${id}::uuid FOR UPDATE`;
        if (!rows.length) throw new NotFoundException('Không tìm thấy bộ môn.');
        const existing = await tx.gymClass.findUniqueOrThrow({ where: { id } });
        const [schedules, qualifications] = await Promise.all([
          tx.classSchedule.count({ where: { classId: id } }),
          tx.employeeClassQualification.count({ where: { classId: id } }),
        ]);
        if (schedules || qualifications)
          throw new ConflictException(
            'Bộ môn đã có lịch học hoặc HLV phụ trách. Hãy tạm ngưng để giữ nguyên dữ liệu liên quan.',
          );
        await tx.gymClass.delete({ where: { id } });
        await this.auditLogs.recordInTx(tx, {
          actorId,
          action: AuditAction.DELETE_GYM_CLASS,
          entityType: AuditEntityType.GYM_CLASS,
          entityId: id,
          metadata: { name: existing.name },
        });
        return { id, deleted: true as const };
      });
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'P2003'
      ) {
        throw new ConflictException(
          'Bộ môn vừa được sử dụng. Hãy làm mới danh mục và tạm ngưng thay vì xóa.',
        );
      }
      throw error;
    }
  }

  private mapGymClassDetail(item: {
    id: string;
    name: string;
    description: string | null;
    isActive: boolean;
  }): GymClassDetail {
    return {
      id: item.id,
      name: item.name,
      description: item.description,
      isActive: item.isActive,
    };
  }
}
