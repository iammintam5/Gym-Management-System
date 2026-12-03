import { resolveEffectiveStatus } from '../subscriptions/helpers/subscription-status.helper';
import {
  BadRequestException,
  ForbiddenException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { Prisma } from '@gym/database';
import {
  normalizeMemberSearch,
  normalizeMemberPhone,
  type MemberLookupResponse,
  AuditAction,
  AuditEntityType,
  CameraStationErrorCode,
  Gender,
  UserRole,
  type AuthUser,
  type MemberDetail,
  type MemberDirectoryResponse,
  type MemberDirectorySummaryResponse,
  type PaginatedMembersResponse,
} from '@gym/contracts';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { memberCodeRange } from '../common/member-code';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { FaceEnrollmentService } from '../face-recognition/face-enrollment.service';
import { FaceEnrollmentV2Service } from '../face-recognition/v2/face-enrollment-v2.service';
import { FACE_ENROLLMENT_TRANSACTION_OPTIONS } from '../face-recognition/v2/face-enrollment-transaction.options';
import { DatabaseService } from '../database/database.module';
import type { CreateMemberDto } from './dto/create-member.dto';
import type { UpdateMemberDto } from './dto/update-member.dto';
import type { UpdateMemberSelfDto } from './dto/update-member-self.dto';
import type { QueryMembersDto } from './dto/query-members.dto';

const DEFAULT_INITIAL_MEMBER_PASSWORD = 'Member@123456';
const DESK_CREATE_MEMBER_OPERATION = 'DESK_CREATE_MEMBER';
const LEGACY_DESK_CREATE_MEMBER_OPERATIONS = [
  'DESK_CREATE_MEMBER_WITH_FACE',
  'DESK_CREATE_MEMBER_NO_FACE',
] as const;

interface NormalizedMemberRegistrationInput {
  email: string;
  fullName: string;
  phone: string | null;
  gender: Gender | null;
  dateOfBirthIsoDate: string | null;
  dateOfBirthForDb: Date | null;
  effectivePassword: string;
  faceEnrollmentDraftRef: string | null;
  idempotencyKey: string | null;
}

@Injectable()
export class MembersService {
  private readonly logger = new Logger(MembersService.name);
  private readonly auditLogs: AuditLogsService;

  constructor(
    private readonly db: DatabaseService,
    private readonly faces: FaceEnrollmentService,
    private readonly subscriptions: SubscriptionsService,
    @Optional()
    private readonly faceEnrollmentV2?: FaceEnrollmentV2Service,
    @Optional()
    auditLogsService?: AuditLogsService,
  ) {
    this.auditLogs = auditLogsService ?? new AuditLogsService(this.db);
  }

  private mapMemberDetail(profile: {
    id: string;
    userId: string;
    fullName: string;
    phone: string | null;
    gender?: string | null;
    dateOfBirth: Date | null;
    idPhotoUrl?: string | null;
    createdAt: Date;
    updatedAt: Date;
    user: {
      email: string;
      isActive: boolean;
      roles: Array<{ role: { code: string } }>;
    };
  }): MemberDetail {
    return {
      id: profile.id,
      userId: profile.userId,
      memberCode: `MEM-${profile.id.replace(/-/g, '').slice(0, 8).toUpperCase()}`,
      fullName: profile.fullName,
      phone: profile.phone ?? null,
      gender: profile.gender ? (profile.gender as Gender) : null,
      dateOfBirth: profile.dateOfBirth
        ? profile.dateOfBirth.toISOString().split('T')[0]
        : null,
      idPhotoUrl: profile.idPhotoUrl ?? null,
      email: profile.user.email,
      isActive: profile.user.isActive,
      roles: profile.user.roles.map((r) => r.role.code as UserRole),
      createdAt: profile.createdAt.toISOString(),
      updatedAt: profile.updatedAt.toISOString(),
    };
  }

  private async auditFaceRejection(
    error: unknown,
    actorId?: string,
    memberId?: string,
  ): Promise<void> {
    if (!(error instanceof ConflictException)) return;
    const response = error.getResponse();
    if (
      typeof response !== 'object' ||
      !('code' in response) ||
      response.code !== 'DUPLICATE_MEMBER_FACE'
    )
      return;
    const conflicts =
      'conflicts' in response && Array.isArray(response.conflicts)
        ? (response.conflicts as Array<{ memberId: string }>)
        : [];
    try {
      await this.db.client.auditLog.create({
        data: {
          actorId: actorId ?? null,
          action: 'MEMBER_PHOTO_REJECTED',
          entityType: 'MEMBER_PHOTO',
          entityId: memberId ?? null,
          metadata: {
            reason: 'DUPLICATE_MEMBER_FACE',
            modelVersion: this.faces.recognizer.modelVersion,
            conflictingMemberIds: conflicts.map((item) => item.memberId),
          },
        },
      });
    } catch {
      this.logger.error('Could not record rejected member photo attempt');
    }
  }

  private handlePrismaError(error: unknown): never {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      const code = (error as { code: string }).code;
      if (
        code === 'P2021' ||
        (code === 'P2010' &&
          'meta' in error &&
          (error as { meta?: { code?: string } }).meta?.code === '42P01')
      ) {
        throw new ServiceUnavailableException(
          'Dữ liệu nhận diện chưa sẵn sàng. Nhờ quản trị viên kiểm tra cập nhật hệ thống.',
        );
      }
      if (code === 'P2002') {
        const meta = (error as { meta?: { target?: string[] } }).meta;
        const target = meta?.target?.join(', ') ?? '';
        if (target.includes('email')) {
          throw new ConflictException('Email already in use');
        }
        if (target.includes('phone')) {
          throw new ConflictException('Phone number already in use');
        }
        if (target.includes('user_id')) {
          throw new ConflictException(
            'Member profile already exists for this user',
          );
        }
        throw new ConflictException('A unique constraint was violated');
      }
    }
    throw error;
  }

  private normalizeRegistrationInput(
    dto: CreateMemberDto,
  ): NormalizedMemberRegistrationInput {
    const email = dto.email.trim().toLowerCase();
    const fullName = dto.fullName.trim();
    const phone = dto.phone?.trim() || null;
    const gender = dto.gender ? (dto.gender as Gender) : null;

    let dateOfBirthIsoDate: string | null = null;
    let dateOfBirthForDb: Date | null = null;
    if (dto.dateOfBirth !== undefined && dto.dateOfBirth !== null) {
      const trimmedDob = dto.dateOfBirth.trim();
      if (trimmedDob.length > 0) {
        const parsed = new Date(trimmedDob);
        if (Number.isNaN(parsed.getTime())) {
          throw new BadRequestException(
            'Date of birth must be a valid ISO date string',
          );
        }
        dateOfBirthIsoDate = parsed.toISOString().split('T')[0]!;
        dateOfBirthForDb = new Date(`${dateOfBirthIsoDate}T00:00:00.000Z`);
      }
    }

    // Documented default & normalization semantics: trimmed password when non-empty,
    // otherwise falls back to DEFAULT_INITIAL_MEMBER_PASSWORD ('Member@123456').
    const effectivePassword =
      dto.password?.trim() || DEFAULT_INITIAL_MEMBER_PASSWORD;
    const faceEnrollmentDraftRef = dto.faceEnrollmentDraftRef?.trim() || null;
    const idempotencyKey = dto.idempotencyKey?.trim() || null;

    return {
      email,
      fullName,
      phone,
      gender,
      dateOfBirthIsoDate,
      dateOfBirthForDb,
      effectivePassword,
      faceEnrollmentDraftRef,
      idempotencyKey,
    };
  }

  async create(
    dto: CreateMemberDto,
    actorId?: string,
    callerUser?: AuthUser,
    options?: {
      beforeCommitHook?: (tx: Prisma.TransactionClient) => Promise<void>;
    },
  ): Promise<MemberDetail> {
    if (dto.idPhotoUrl && dto.faceEnrollmentDraftRef) {
      throw new BadRequestException(
        'Cannot combine legacy idPhotoUrl and faceEnrollmentDraftRef in the same member registration.',
      );
    }

    const normalized = this.normalizeRegistrationInput(dto);
    const { email } = normalized;

    if (normalized.faceEnrollmentDraftRef) {
      if (!this.faceEnrollmentV2) {
        throw new ServiceUnavailableException(
          'Dịch vụ đăng ký khuôn mặt thế hệ mới chưa sẵn sàng.',
        );
      }
      if (!callerUser) {
        throw new HttpException(
          {
            statusCode: HttpStatus.UNAUTHORIZED,
            code: CameraStationErrorCode.AUTH_SESSION_REQUIRED,
            message: 'Yêu cầu phiên đăng nhập xác thực tại quầy lễ tân.',
          },
          HttpStatus.UNAUTHORIZED,
        );
      }

      const payloadDigest = normalized.idempotencyKey
        ? this.faceEnrollmentV2.computeMemberRegistrationDigest({
            operation: DESK_CREATE_MEMBER_OPERATION,
            actorId: callerUser.id,
            requestId: normalized.idempotencyKey,
            email: normalized.email,
            fullName: normalized.fullName,
            phone: normalized.phone,
            gender: normalized.gender,
            dateOfBirth: normalized.dateOfBirthIsoDate,
            registrationMode: 'FACE_V2_DRAFT',
            faceEnrollmentDraftRef: normalized.faceEnrollmentDraftRef,
            legacyPhotoVersion: null,
            effectivePassword: normalized.effectivePassword,
          })
        : null;

      const passwordHash = await bcrypt.hash(normalized.effectivePassword, 10);
      const memberRole = await this.db.client.role.findUnique({
        where: { code: UserRole.MEMBER },
      });
      if (!memberRole) {
        throw new BadRequestException(
          'MEMBER role is not initialized in database',
        );
      }

      try {
        const now = new Date();
        const txResult = await this.db.client.$transaction(async (tx) => {
          await this.faceEnrollmentV2!.assertActiveStaffCallerInTx(
            tx,
            callerUser,
            now,
          );

          if (normalized.idempotencyKey && payloadDigest) {
            const replayed =
              await this.faceEnrollmentV2!.checkDurableOperationInTx<MemberDetail>(
                tx,
                {
                  operation: DESK_CREATE_MEMBER_OPERATION,
                  requestId: normalized.idempotencyKey,
                  actorId: callerUser.id,
                  payloadDigest,
                  legacyOperations: LEGACY_DESK_CREATE_MEMBER_OPERATIONS,
                },
              );
            if (replayed) {
              return {
                memberDetail: replayed,
                publishAfterCommit: null as (() => void) | null,
                replayed: true,
              };
            }
          }

          const prepared =
            await this.faceEnrollmentV2!.prepareOnboardingDraftActivationInTx(
              tx,
              {
                draftReference: normalized.faceEnrollmentDraftRef!,
                callerUser,
                now,
              },
            );

          const existingUser = await tx.user.findUnique({
            where: { email },
          });
          if (existingUser) {
            throw new ConflictException('Email already in use');
          }

          const user = await tx.user.create({
            data: {
              email,
              passwordHash,
              isActive: true,
            },
          });

          await tx.userRoleAssignment.create({
            data: {
              userId: user.id,
              roleId: memberRole.id,
            },
          });

          const profile = await tx.memberProfile.create({
            data: {
              userId: user.id,
              fullName: normalized.fullName,
              phone: normalized.phone,
              gender: normalized.gender,
              dateOfBirth: normalized.dateOfBirthForDb,
              idPhotoUrl: null,
              facePhotoVersion: null,
            },
            include: {
              user: {
                include: {
                  roles: {
                    include: {
                      role: true,
                    },
                  },
                },
              },
            },
          });

          await this.auditLogs.recordInTx(tx, {
            actorId: callerUser.id,
            action: AuditAction.CREATE_MEMBER,
            entityType: AuditEntityType.MEMBER_PROFILE,
            entityId: profile.id,
            operationKey: normalized.idempotencyKey
              ? `create-member:${callerUser.id}:${normalized.idempotencyKey}`
              : `create-member:${profile.id}`,
            metadata: {
              fullName: profile.fullName,
              email,
              hasPhone: Boolean(profile.phone),
              gender: profile.gender,
              registrationMode: 'FACE_V2_DRAFT',
            },
          });

          const activated = await prepared.activateForCreatedMember(
            profile.id,
            options?.beforeCommitHook,
          );
          const memberDetail = this.mapMemberDetail(profile);

          if (normalized.idempotencyKey && payloadDigest) {
            await this.faceEnrollmentV2!.saveDurableOperationInTx(tx, {
              operation: DESK_CREATE_MEMBER_OPERATION,
              requestId: normalized.idempotencyKey,
              actorId: callerUser.id,
              payloadDigest,
              memberId: profile.id,
              enrollmentId: activated.enrollment.id,
              draftId: prepared.draftId,
              responseStatus: HttpStatus.CREATED,
              responseBody: memberDetail,
              now,
            });
          }

          return {
            memberDetail,
            publishAfterCommit: activated.publishAfterCommit,
            replayed: false,
          };
        }, FACE_ENROLLMENT_TRANSACTION_OPTIONS);

        if (!txResult.replayed && txResult.publishAfterCommit) {
          txResult.publishAfterCommit();
          this.logger.log(
            `Created new member with v2 face enrollment: ${txResult.memberDetail.fullName} (${email})`,
          );
        }
        return txResult.memberDetail;
      } catch (error) {
        await this.faceEnrollmentV2.markDraftFailedAndCompensateAfterRollback({
          draftReference: normalized.faceEnrollmentDraftRef,
          error,
        });
        this.handlePrismaError(error);
      }
    }

    const face = dto.idPhotoUrl
      ? await this.faces.recognizer.prepare(dto.idPhotoUrl)
      : null;
    const normalizedPhoto = face?.photo ?? null;

    const effectiveActorId = callerUser?.id ?? actorId;
    if (normalized.idempotencyKey && !this.faceEnrollmentV2) {
      throw new ServiceUnavailableException(
        'Dịch vụ đối chiếu khóa chống gửi trùng chưa sẵn sàng.',
      );
    }
    if (normalized.idempotencyKey && !effectiveActorId) {
      throw new HttpException(
        {
          statusCode: HttpStatus.UNAUTHORIZED,
          code: CameraStationErrorCode.AUTH_SESSION_REQUIRED,
          message: 'Yêu cầu phiên đăng nhập xác thực tại quầy lễ tân.',
        },
        HttpStatus.UNAUTHORIZED,
      );
    }

    const nonDraftPayloadDigest =
      normalized.idempotencyKey && this.faceEnrollmentV2 && effectiveActorId
        ? this.faceEnrollmentV2.computeMemberRegistrationDigest({
            operation: DESK_CREATE_MEMBER_OPERATION,
            actorId: effectiveActorId,
            requestId: normalized.idempotencyKey,
            email: normalized.email,
            fullName: normalized.fullName,
            phone: normalized.phone,
            gender: normalized.gender,
            dateOfBirth: normalized.dateOfBirthIsoDate,
            registrationMode: face ? 'LEGACY_ID_PHOTO' : 'NO_PHOTO',
            faceEnrollmentDraftRef: null,
            legacyPhotoVersion: face?.photoVersion ?? null,
            effectivePassword: normalized.effectivePassword,
          })
        : null;

    const passwordHash = await bcrypt.hash(normalized.effectivePassword, 10);

    const memberRole = await this.db.client.role.findUnique({
      where: { code: UserRole.MEMBER },
    });
    if (!memberRole) {
      throw new BadRequestException(
        'MEMBER role is not initialized in database',
      );
    }

    if (!nonDraftPayloadDigest) {
      // Check existing user email upfront on non-idempotent path
      const existingUser = await this.db.client.user.findUnique({
        where: { email },
      });
      if (existingUser) {
        throw new ConflictException('Email already in use');
      }
    }

    try {
      const txOutcome = await this.db.client.$transaction(async (tx) => {
        if (
          nonDraftPayloadDigest &&
          normalized.idempotencyKey &&
          effectiveActorId
        ) {
          const replayed =
            await this.faceEnrollmentV2!.checkDurableOperationInTx<MemberDetail>(
              tx,
              {
                operation: DESK_CREATE_MEMBER_OPERATION,
                requestId: normalized.idempotencyKey,
                actorId: effectiveActorId,
                payloadDigest: nonDraftPayloadDigest,
                legacyOperations: LEGACY_DESK_CREATE_MEMBER_OPERATIONS,
              },
            );
          if (replayed) {
            return { detail: replayed, replayed: true };
          }
          const existingUser = await tx.user.findUnique({ where: { email } });
          if (existingUser) {
            throw new ConflictException('Email already in use');
          }
        }

        if (face) {
          await this.faces.lock(tx);
          await this.faces.assertUnique(tx, face);
        }
        // 1. Create User
        const user = await tx.user.create({
          data: {
            email,
            passwordHash,
            isActive: true,
          },
        });

        // 2. Assign MEMBER role
        await tx.userRoleAssignment.create({
          data: {
            userId: user.id,
            roleId: memberRole.id,
          },
        });

        // 3. Create MemberProfile
        const profile = await tx.memberProfile.create({
          data: {
            userId: user.id,
            fullName: normalized.fullName,
            phone: normalized.phone,
            gender: normalized.gender,
            dateOfBirth: normalized.dateOfBirthForDb,
            idPhotoUrl: normalizedPhoto,
            facePhotoVersion: face?.photoVersion ?? null,
          },
          include: {
            user: {
              include: {
                roles: {
                  include: {
                    role: true,
                  },
                },
              },
            },
          },
        });

        if (face) {
          await this.faces.save(tx, profile.id, face);
          await this.faces.audit(
            tx,
            'MEMBER_PHOTO_ENROLLED',
            profile.id,
            effectiveActorId,
            face.photoVersion,
          );
        }

        await this.auditLogs.recordInTx(tx, {
          actorId: effectiveActorId ?? null,
          action: AuditAction.CREATE_MEMBER,
          entityType: AuditEntityType.MEMBER_PROFILE,
          entityId: profile.id,
          operationKey:
            normalized.idempotencyKey && effectiveActorId
              ? `create-member:${effectiveActorId}:${normalized.idempotencyKey}`
              : `create-member:${profile.id}`,
          metadata: {
            fullName: profile.fullName,
            email,
            hasPhone: Boolean(profile.phone),
            gender: profile.gender,
            registrationMode: face ? 'LEGACY_ID_PHOTO' : 'NO_PHOTO',
            photoVersion: face?.photoVersion ?? null,
          },
        });

        if (options?.beforeCommitHook) {
          await options.beforeCommitHook(tx);
        }

        const mapped = this.mapMemberDetail(profile);
        if (
          nonDraftPayloadDigest &&
          normalized.idempotencyKey &&
          effectiveActorId
        ) {
          await this.faceEnrollmentV2!.saveDurableOperationInTx(tx, {
            operation: DESK_CREATE_MEMBER_OPERATION,
            requestId: normalized.idempotencyKey,
            actorId: effectiveActorId,
            payloadDigest: nonDraftPayloadDigest,
            memberId: profile.id,
            responseStatus: HttpStatus.CREATED,
            responseBody: mapped,
            now: new Date(),
          });
        }
        return { detail: mapped, replayed: false };
      }, FACE_ENROLLMENT_TRANSACTION_OPTIONS);

      if (!txOutcome.replayed) {
        if (face) {
          this.faceEnrollmentV2?.notifyLegacyMemberPhotoMutated();
        }
        this.logger.log(
          `Created new member: ${txOutcome.detail.fullName} (${email})`,
        );
      }
      return txOutcome.detail;
    } catch (error) {
      await this.auditFaceRejection(error, effectiveActorId);
      this.handlePrismaError(error);
    }
  }

  async findAll(query: QueryMembersDto): Promise<PaginatedMembersResponse> {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 20));
    const skip = (page - 1) * limit;

    const where: Record<string, unknown> = {};

    if (query.search?.trim()) {
      const search = query.search.trim();
      where.OR = [
        ...(memberCodeRange(search) ? [{ id: memberCodeRange(search) }] : []),
        {
          AND: normalizeMemberSearch(search)
            .split(' ')
            .filter(Boolean)
            .map((token) => ({ searchName: { contains: token } })),
        },
        ...(normalizeMemberPhone(search)
          ? [{ searchPhone: { startsWith: normalizeMemberPhone(search) } }]
          : []),
        { user: { email: { contains: search, mode: 'insensitive' } } },
      ];
    }

    if (query.isActive !== undefined) {
      where.user = {
        ...((where.user as Record<string, unknown>) || {}),
        isActive: query.isActive,
      };
    }

    const orderBy: Record<string, 'asc' | 'desc'> = {
      [query.sortBy || 'createdAt']: query.sortOrder || 'desc',
    };

    const [members, total] = await Promise.all([
      this.db.client.memberProfile.findMany({
        where,
        omit: { idPhotoUrl: query.includePhoto === false },
        skip,
        take: limit,
        orderBy,
        include: {
          user: {
            include: {
              roles: {
                include: {
                  role: true,
                },
              },
            },
          },
        },
      }),
      this.db.client.memberProfile.count({ where }),
    ]);

    const totalPages = Math.ceil(total / limit);

    return {
      data: members.map((m) => this.mapMemberDetail(m)),
      meta: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }

  async directory(
    query: QueryMembersDto,
  ): Promise<MemberDirectoryResponse | MemberDirectorySummaryResponse> {
    const now = new Date();
    const search = query.search?.trim() ?? '';
    const where: Prisma.MemberProfileWhereInput = {};
    if (search)
      where.OR = [
        {
          AND: normalizeMemberSearch(search)
            .split(' ')
            .filter(Boolean)
            .map((token) => ({ searchName: { contains: token } })),
        },
        ...(normalizeMemberPhone(search)
          ? [{ searchPhone: { startsWith: normalizeMemberPhone(search) } }]
          : []),
        ...(memberCodeRange(search) ? [{ id: memberCodeRange(search) }] : []),
      ];
    const live: Prisma.SubscriptionWhereInput = {
      OR: [
        { status: 'ACTIVE', endDate: { gte: now } },
        { status: 'UPCOMING', endDate: { gte: now } },
        { status: 'SUSPENDED' },
      ],
    };
    if (query.isActive !== undefined) where.user = { isActive: query.isActive };
    const status = query.directoryStatus;
    if (status === 'Active')
      where.subscriptions = {
        some: { status: 'ACTIVE', endDate: { gte: now } },
      };
    if (status === 'Frozen')
      where.subscriptions = { some: { status: 'SUSPENDED' } };
    if (status === 'Upcoming')
      where.subscriptions = {
        some: { status: 'UPCOMING', endDate: { gte: now } },
        none: {
          status: { in: ['ACTIVE', 'SUSPENDED'] },
          endDate: { gte: now },
        },
      };
    if (status === 'None') where.subscriptions = { none: {} };
    if (status === 'Expired') where.subscriptions = { some: {}, none: live };
    const page = query.page || 1;
    const limit = Math.min(100, query.limit || 10);
    if (query.summary) {
      const [total, profiles] = await Promise.all([
        this.db.client.memberProfile.count({ where }),
        this.db.client.memberProfile.findMany({
          where,
          orderBy: { [query.sortBy || 'createdAt']: query.sortOrder || 'desc' },
          omit: { idPhotoUrl: query.includePhoto === false },
          skip: (page - 1) * limit,
          take: limit,
          include: {
            user: { include: { roles: { include: { role: true } } } },
            subscriptions: {
              orderBy: { createdAt: 'desc' },
              include: {
                plan: {
                  select: {
                    id: true,
                    name: true,
                    durationDays: true,
                    price: true,
                  },
                },
                quotas: {
                  where: { serviceType: { code: { not: 'PT' } } },
                  include: { serviceType: true },
                },
              },
            },
          },
        }),
      ]);
      return {
        data: profiles.map((profile) => this.mapMemberDetail(profile)),
        subscriptions: profiles.flatMap((profile) =>
          profile.subscriptions.map((sub) => ({
            id: sub.id,
            memberId: sub.memberId,
            planId: sub.planId,
            startDate: sub.startDate.toISOString(),
            endDate: sub.endDate.toISOString(),
            effectiveStatus: resolveEffectiveStatus(sub, now),
            plan: { ...sub.plan, price: Number(sub.plan.price) },
            quotas: sub.quotas.map((q) => ({
              id: q.id,
              service: q.serviceType.code,
              serviceName: q.serviceType.name,
              allocated: q.allocated,
              used: q.used,
              reserved: q.reserved,
            })),
          })),
        ),
        meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
      };
    }
    const [total, profiles] = await Promise.all([
      this.db.client.memberProfile.count({ where }),
      this.db.client.memberProfile.findMany({
        where,
        orderBy: { [query.sortBy || 'createdAt']: query.sortOrder || 'desc' },
        omit: { idPhotoUrl: query.includePhoto === false },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          user: { include: { roles: { include: { role: true } } } },
          subscriptions: {
            orderBy: { createdAt: 'desc' },
            include: {
              member: {
                select: {
                  id: true,
                  fullName: true,
                  phone: true,
                  dateOfBirth: true,
                  user: { select: { email: true, isActive: true } },
                },
              },
              plan: true,
              payments: true,
              quotas: { include: { serviceType: true } },
            },
          },
        },
      }),
    ]);
    return {
      data: profiles.map((profile) => this.mapMemberDetail(profile)),
      subscriptions: profiles.flatMap((profile) =>
        profile.subscriptions.map((sub) =>
          this.subscriptions.mapSubscriptionDetail(sub, now),
        ),
      ),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async findById(id: string): Promise<MemberDetail> {
    const profile = await this.db.client.memberProfile.findFirst({
      where: {
        OR: [{ id }, { userId: id }],
      },
      include: {
        user: {
          include: {
            roles: {
              include: {
                role: true,
              },
            },
          },
        },
      },
    });

    if (!profile) {
      throw new NotFoundException(`Member not found with id: ${id}`);
    }

    return this.mapMemberDetail(profile);
  }

  async findByMemberCode(code: string): Promise<MemberDetail> {
    const cleanCode = code.trim().toUpperCase();
    const rawIdPart = cleanCode.startsWith('MEM-')
      ? cleanCode.substring(4).toLowerCase()
      : cleanCode.toLowerCase();

    const candidates = await this.db.client.memberProfile.findMany({
      select: { id: true },
    });

    const matchedCandidate = candidates.find((p) => {
      const formatted = `MEM-${p.id.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
      return (
        formatted === cleanCode || p.id.toLowerCase().startsWith(rawIdPart)
      );
    });

    if (!matchedCandidate) {
      throw new NotFoundException(`Member not found with code: ${code}`);
    }

    const matched = await this.db.client.memberProfile.findUnique({
      where: { id: matchedCandidate.id },
      include: {
        user: {
          include: {
            roles: {
              include: {
                role: true,
              },
            },
          },
        },
      },
    });

    if (!matched) {
      throw new NotFoundException(`Member not found with code: ${code}`);
    }

    return this.mapMemberDetail(matched);
  }

  async findSelf(userId: string): Promise<MemberDetail> {
    const profile = await this.db.client.memberProfile.findUnique({
      where: { userId },
      include: {
        user: {
          include: {
            roles: {
              include: {
                role: true,
              },
            },
          },
        },
      },
    });

    if (!profile) {
      throw new NotFoundException('Member profile not found for current user');
    }

    return this.mapMemberDetail(profile);
  }

  async lookupById(id: string) {
    const member = await this.db.client.memberProfile.findUnique({
      where: { id },
      select: { id: true, fullName: true, phone: true },
    });
    if (!member) throw new NotFoundException('Không tìm thấy hội viên.');
    return member;
  }

  async lookup(search: string): Promise<MemberLookupResponse> {
    const q = normalizeMemberSearch(search).slice(0, 100);
    const phone = normalizeMemberPhone(search);
    const escape = (text: string) =>
      text.replace(/[\\%_]/g, (character) => '\\' + character);
    const tokens = q.split(' ').filter(Boolean).slice(0, 6);
    const nameMatch =
      tokens.length === 0
        ? Prisma.sql`TRUE`
        : q.length === 1
          ? Prisma.sql`search_name LIKE ${escape(q) + '%'}`
          : Prisma.join(
              tokens.map(
                (token) =>
                  Prisma.sql`search_name LIKE ${'%' + escape(token) + '%'}`,
              ),
              ' AND ',
            );
    const phoneMatch = phone
      ? Prisma.sql`search_phone LIKE ${phone + '%'}`
      : Prisma.sql`FALSE`;
    const data = await this.db.client.$queryRaw<
      Array<{ id: string; fullName: string; phone: string | null }>
    >(Prisma.sql`
      SELECT id, full_name AS "fullName", phone FROM member_profiles
      WHERE (${nameMatch}) OR (${phoneMatch})
      ORDER BY CASE WHEN ${phone} <> '' AND search_phone = ${phone} THEN 0
                    WHEN search_name LIKE ${escape(q) + '%'} THEN 1 ELSE 2 END,
               search_name ASC, id ASC LIMIT 15
    `);
    return { data };
  }

  async updateSelf(
    userId: string,
    dto: UpdateMemberSelfDto,
  ): Promise<MemberDetail> {
    if (Object.keys(dto).some((key) => !['phone', 'gender'].includes(key))) {
      throw new ForbiddenException(
        'Vui lòng liên hệ lễ tân để sửa thông tin định danh.',
      );
    }
    const existing = await this.db.client.memberProfile.findUnique({
      where: { userId },
    });

    if (!existing) {
      throw new NotFoundException('Member profile not found for current user');
    }

    try {
      const updated = await this.db.client.$transaction(async (tx) => {
        const profile = await tx.memberProfile.update({
          where: { userId },
          data: {
            phone:
              dto.phone !== undefined
                ? dto.phone
                  ? dto.phone.trim()
                  : null
                : undefined,
            gender:
              dto.gender !== undefined
                ? dto.gender
                  ? (dto.gender as Gender)
                  : null
                : undefined,
          },
          include: {
            user: {
              include: {
                roles: {
                  include: {
                    role: true,
                  },
                },
              },
            },
          },
        });

        await this.auditLogs.recordInTx(tx, {
          actorId: userId,
          action: AuditAction.UPDATE_MEMBER_SELF_PROFILE,
          entityType: AuditEntityType.MEMBER_PROFILE,
          entityId: profile.id,
          metadata: {
            updatedFields: Object.keys(dto).filter(
              (k) => (dto as Record<string, unknown>)[k] !== undefined,
            ),
          },
        });

        return profile;
      });

      this.logger.log(
        `Member self-updated profile: ${updated.fullName} (${userId})`,
      );
      return this.mapMemberDetail(updated);
    } catch (error) {
      this.handlePrismaError(error);
    }
  }

  async update(
    id: string,
    dto: UpdateMemberDto,
    actorId?: string,
  ): Promise<MemberDetail> {
    const face = dto.idPhotoUrl
      ? await this.faces.recognizer.prepare(dto.idPhotoUrl)
      : null;
    const normalizedPhoto =
      dto.idPhotoUrl === undefined ? undefined : (face?.photo ?? null);
    const existing = await this.db.client.memberProfile.findFirst({
      where: {
        OR: [{ id }, { userId: id }],
      },
      include: {
        user: true,
      },
    });

    if (!existing) {
      throw new NotFoundException(`Member not found with id: ${id}`);
    }

    try {
      const updated = await this.db.client.$transaction(async (tx) => {
        if (normalizedPhoto !== undefined) {
          await this.faces.lock(tx);
          if (face) await this.faces.assertUnique(tx, face, existing.id);
        }
        // If email changed, check conflict and update User
        if (
          dto.email &&
          dto.email.trim().toLowerCase() !== existing.user.email
        ) {
          const newEmail = dto.email.trim().toLowerCase();
          const emailUser = await tx.user.findUnique({
            where: { email: newEmail },
          });
          if (emailUser && emailUser.id !== existing.userId) {
            throw new ConflictException('Email already in use');
          }
          await tx.user.update({
            where: { id: existing.userId },
            data: { email: newEmail },
          });
        }

        // Update MemberProfile
        const profile = await tx.memberProfile.update({
          where: { id: existing.id },
          data: {
            fullName:
              dto.fullName !== undefined ? dto.fullName.trim() : undefined,
            phone:
              dto.phone !== undefined
                ? dto.phone
                  ? dto.phone.trim()
                  : null
                : undefined,
            gender:
              dto.gender !== undefined
                ? dto.gender
                  ? (dto.gender as Gender)
                  : null
                : undefined,
            dateOfBirth:
              dto.dateOfBirth !== undefined
                ? dto.dateOfBirth
                  ? new Date(dto.dateOfBirth)
                  : null
                : undefined,
            idPhotoUrl: normalizedPhoto,
            facePhotoVersion:
              normalizedPhoto === undefined
                ? undefined
                : (face?.photoVersion ?? null),
          },
          include: {
            user: {
              include: {
                roles: {
                  include: {
                    role: true,
                  },
                },
              },
            },
          },
        });

        if (normalizedPhoto !== undefined) {
          if (face) await this.faces.save(tx, profile.id, face);
          else await this.faces.remove(tx, profile.id);
          await this.faces.audit(
            tx,
            face ? 'MEMBER_PHOTO_REPLACED' : 'MEMBER_PHOTO_DELETED',
            profile.id,
            actorId,
            face?.photoVersion,
          );
        }

        await this.auditLogs.recordInTx(tx, {
          actorId: actorId ?? null,
          action: AuditAction.UPDATE_MEMBER_PROFILE,
          entityType: AuditEntityType.MEMBER_PROFILE,
          entityId: profile.id,
          metadata: {
            fullName: profile.fullName,
            updatedFields: Object.keys(dto).filter(
              (k) =>
                k !== 'idPhotoUrl' &&
                (dto as Record<string, unknown>)[k] !== undefined,
            ),
            photoChanged: normalizedPhoto !== undefined,
          },
        });
        return profile;
      });

      if (normalizedPhoto !== undefined) {
        this.faceEnrollmentV2?.notifyLegacyMemberPhotoMutated();
      }
      this.logger.log(`Updated member profile: ${updated.fullName} (${id})`);
      return this.mapMemberDetail(updated);
    } catch (error) {
      await this.auditFaceRejection(error, actorId, existing.id);
      this.handlePrismaError(error);
    }
  }
}
