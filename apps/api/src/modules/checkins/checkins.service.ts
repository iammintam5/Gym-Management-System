import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@gym/database';
import {
  CheckinDetail,
  CheckinStatus,
  CheckinVerificationSource,
  PaginatedCheckinsResponse,
  PaymentStatus,
  ServiceTypeCode,
  SubscriptionStatus,
  TodayCheckinStats,
} from '@gym/contracts';
import { DatabaseService } from '../database/database.module';
import { CreateCheckinDto } from './dto/create-checkin.dto';
import { QueryCheckinsDto } from './dto/query-checkins.dto';
import {
  assertServerVerifiedFaceCheckinContext,
  unwrapScopedScanCheckinRequestId,
  type ServerVerifiedFaceCheckinContext,
} from './verified-checkin-context';

interface RawCheckinWithRelations {
  id: string;
  memberId: string;
  subscriptionId: string | null;
  quotaId: string | null;
  status: string;
  rejectionReason: string | null;
  checkedInAt: Date;
  recordedBy: string | null;
  requestId?: string | null;
  gateIdentifier?: string | null;
  verificationSource?: string | null;
  verifiedEnrollmentId?: string | null;
  verifiedEnrollmentRevision?: number | null;
  verifiedModelVersion?: string | null;
  member?: {
    id: string;
    fullName: string;
    gender?: string | null;
    idPhotoUrl?: string | null;
  } | null;
  subscription?: {
    id: string;
    plan?: {
      name: string;
    } | null;
  } | null;
  recorder?: {
    email: string;
    employeeProfile?: {
      fullName: string;
    } | null;
  } | null;
}

interface GymAccessSubscriptionSnapshot {
  id: string;
  status: SubscriptionStatus;
  paymentStatus: PaymentStatus;
  startDate: Date;
  endDate: Date;
  gymQuotaId: string | null;
  hasActiveFreeze: boolean;
}
interface CameraMemberAccessSnapshot {
  id: string;
  facePhotoVersion: string | null;
  user: { isActive: boolean };
}
interface CameraCheckinContext extends CameraMemberAccessSnapshot {
  previous: {
    id: string;
    memberId: string;
    recordedBy: string | null;
    gateIdentifier: string | null;
    verificationSource: string;
  } | null;
  recent: {
    id: string;
    subscriptionId: string | null;
    quotaId: string | null;
  } | null;
  candidate: { id: string } | null;
  suspended: { id: string } | null;
}

const CHECKIN_DETAIL_INCLUDE = {
  member: true,
  subscription: { include: { plan: true } },
  recorder: { include: { employeeProfile: true } },
} as const;

@Injectable()
export class CheckinsService {
  private readonly logger = new Logger(CheckinsService.name);

  constructor(private readonly db: DatabaseService) {}

  async recordCheckin(
    dto: CreateCheckinDto,
    actorId: string,
  ): Promise<CheckinDetail> {
    if (!dto.memberId && !dto.memberCode) {
      throw new BadRequestException(
        'Either memberId or memberCode must be provided',
      );
    }

    return this.db.client.$transaction(
      async (tx) => {
        let memberId = dto.memberId;
        if (!memberId && dto.memberCode) {
          const code = dto.memberCode.trim().toUpperCase();
          const members = await tx.memberProfile.findMany({
            select: { id: true },
          });
          memberId = members.find(
            (member) =>
              `MEM-${member.id.replace(/-/g, '').slice(0, 8).toUpperCase()}` ===
                code || member.id.toUpperCase() === code,
          )?.id;
        }
        if (!memberId) throw new NotFoundException('Không tìm thấy hội viên.');
        // Serialize retries before locking the member, including calls from different devices.
        if (dto.idempotencyKey) {
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`checkin:${dto.idempotencyKey}`}, 0))::text`;
        }
        return this.executeCheckinAccessDecisionInTx(tx, {
          memberId,
          actorId,
          requestId: dto.idempotencyKey ?? null,
          gateIdentifier: dto.gateIdentifier ?? null,
          photoVersion: dto.photoVersion,
          verificationSource: CheckinVerificationSource.MANUAL,
          verifiedEnrollmentId: null,
          verifiedEnrollmentRevision: null,
          verifiedModelVersion: null,
          now: new Date(),
        });
      },
      { maxWait: 10000, timeout: 20000 },
    );
  }

  /**
   * Executes the shared check-in business engine inside a caller-owned PostgreSQL transaction
   * using an unforgeable server-verified biometric context (impossible to supply via public DTOs).
   */
  async recordServerVerifiedFaceCheckinInTx(
    tx: Prisma.TransactionClient,
    verifiedContext: ServerVerifiedFaceCheckinContext,
  ): Promise<CheckinDetail> {
    assertServerVerifiedFaceCheckinContext(verifiedContext);
    return this.executeCheckinAccessDecisionInTx(tx, {
      memberId: verifiedContext.memberId,
      actorId: verifiedContext.actorId,
      requestId: verifiedContext.scopedCheckinRequestId,
      gateIdentifier: verifiedContext.stationId,
      verificationSource: CheckinVerificationSource.FACE_SERVER_VERIFIED,
      verifiedEnrollmentId: verifiedContext.provenance.verifiedEnrollmentId,
      verifiedEnrollmentRevision:
        verifiedContext.provenance.verifiedEnrollmentRevision,
      verifiedModelVersion: verifiedContext.provenance.verifiedModelVersion,
      now: verifiedContext.now,
    });
  }

  async findCheckinDetailInTx(
    tx: Prisma.TransactionClient,
    checkinId: string,
  ): Promise<CheckinDetail> {
    // One parameterized statement replaces the nested relation-loading round trips.
    const rows = await tx.$queryRaw<
      RawCheckinWithRelations[]
    >`/* checkin-detail-projection-v1 */
      SELECT c."id", c."member_id" AS "memberId", c."subscription_id" AS "subscriptionId",
        c."quota_id" AS "quotaId", c."status"::text AS "status", c."rejection_reason" AS "rejectionReason",
        c."checked_in_at" AS "checkedInAt", c."recorded_by" AS "recordedBy",
        c."request_id" AS "requestId", c."gate_identifier" AS "gateIdentifier",
        c."verification_source"::text AS "verificationSource",
        c."verified_enrollment_id" AS "verifiedEnrollmentId",
        c."verified_enrollment_revision" AS "verifiedEnrollmentRevision",
        c."verified_model_version" AS "verifiedModelVersion",
        CASE WHEN m."id" IS NULL THEN NULL ELSE jsonb_build_object(
          'id', m."id", 'fullName', m."full_name", 'gender', m."gender", 'idPhotoUrl', m."id_photo_url"
        ) END AS "member",
        CASE WHEN s."id" IS NULL THEN NULL ELSE jsonb_build_object(
          'id', s."id", 'plan', CASE WHEN p."id" IS NULL THEN NULL ELSE jsonb_build_object('name', p."name") END
        ) END AS "subscription",
        CASE WHEN u."id" IS NULL THEN NULL ELSE jsonb_build_object(
          'email', u."email", 'employeeProfile', CASE WHEN e."id" IS NULL THEN NULL ELSE jsonb_build_object('fullName', e."full_name") END
        ) END AS "recorder"
      FROM "checkins" c
      LEFT JOIN "member_profiles" m ON m."id" = c."member_id"
      LEFT JOIN "subscriptions" s ON s."id" = c."subscription_id" AND s."member_id" = c."member_id"
      LEFT JOIN "membership_plans" p ON p."id" = s."plan_id"
      LEFT JOIN "users" u ON u."id" = c."recorded_by"
      LEFT JOIN "employee_profiles" e ON e."user_id" = u."id"
      WHERE c."id" = ${checkinId}::uuid
    `;
    if (rows[0]) return this.mapCheckinDetail(rows[0]);
    // Retain the existing Prisma not-found error semantics on the exceptional miss path.
    const missing = await tx.checkin.findUniqueOrThrow({
      where: { id: checkinId },
      include: CHECKIN_DETAIL_INCLUDE,
    });
    return this.mapCheckinDetail(missing as unknown as RawCheckinWithRelations);
  }

  private async readGymAccessSubscriptionInTx(
    tx: Prisma.TransactionClient,
    subscriptionId: string,
    now: Date,
  ): Promise<GymAccessSubscriptionSnapshot | null> {
    // Caller must lock this subscription first, then read a fresh eligibility snapshot.
    // LEFT JOIN preserves a valid subscription even when it has no Gym entitlement.
    const rows = await tx.$queryRaw<
      GymAccessSubscriptionSnapshot[]
    >`/* gym-access-snapshot-v1 */
      SELECT s."id", s."status"::text AS "status", s."payment_status"::text AS "paymentStatus",
        s."start_date" AS "startDate", s."end_date" AS "endDate", gym."id" AS "gymQuotaId",
        EXISTS (
          SELECT 1 FROM "subscription_freezes" sf
          WHERE sf."subscription_id" = s."id" AND sf."status" = 'APPROVED'
            AND sf."restored_at" IS NULL
            AND sf."starts_at" <= ${now}::timestamptz
            AND sf."ends_at" > ${now}::timestamptz
        ) AS "hasActiveFreeze"
      FROM "subscriptions" s
      LEFT JOIN LATERAL (
        SELECT q."id" FROM "subscription_quotas" q
        JOIN "service_types" service ON service."id" = q."service_type_id"
        WHERE q."subscription_id" = s."id" AND service."code" = ${ServiceTypeCode.GYM_ACCESS}
        LIMIT 1
      ) gym ON TRUE
      WHERE s."id" = ${subscriptionId}::uuid
    `;
    return rows[0] ?? null;
  }

  private async readCameraCheckinContextInTx(
    tx: Prisma.TransactionClient,
    memberId: string,
    requestId: string | null,
    now: Date,
  ): Promise<CameraCheckinContext | null> {
    // Read only AFTER the separate member lock has completed, using a fresh snapshot.
    // Camera caller also holds the canonical shared user lock. Subscription data here
    // only selects a candidate: eligibility is still re-read after its own row lock.
    const rows = await tx.$queryRaw<
      CameraCheckinContext[]
    >`/* camera-checkin-context-v1 */
      SELECT m."id", m."face_photo_version" AS "facePhotoVersion",
        jsonb_build_object('isActive', u."is_active") AS "user",
        CASE WHEN previous."id" IS NULL THEN NULL ELSE jsonb_build_object(
          'id', previous."id", 'memberId', previous."member_id", 'recordedBy', previous."recorded_by",
          'gateIdentifier', previous."gate_identifier", 'verificationSource', previous."verification_source"
        ) END AS "previous",
        CASE WHEN recent."id" IS NULL THEN NULL ELSE jsonb_build_object(
          'id', recent."id", 'subscriptionId', recent."subscription_id", 'quotaId', recent."quota_id"
        ) END AS "recent",
        CASE WHEN COALESCE(active."id", upcoming."id") IS NULL THEN NULL
          ELSE jsonb_build_object('id', COALESCE(active."id", upcoming."id")) END AS "candidate",
        CASE WHEN suspended."id" IS NULL THEN NULL ELSE jsonb_build_object('id', suspended."id") END AS "suspended"
      FROM "member_profiles" m JOIN "users" u ON u."id" = m."user_id"
      LEFT JOIN LATERAL (
        SELECT c."id", c."member_id", c."recorded_by", c."gate_identifier", c."verification_source"
        FROM "checkins" c WHERE c."request_id" = ${requestId} LIMIT 1
      ) previous ON TRUE
      LEFT JOIN LATERAL (
        SELECT c."id", c."subscription_id", c."quota_id" FROM "checkins" c
        WHERE c."member_id" = m."id" AND c."status" = 'ACCEPTED'
          AND c."checked_in_at" >= ${new Date(now.getTime() - 60000)}::timestamptz
        ORDER BY c."checked_in_at" DESC LIMIT 1
      ) recent ON TRUE
      LEFT JOIN LATERAL (
        SELECT s."id" FROM "subscriptions" s WHERE s."member_id" = m."id" AND s."status" = 'ACTIVE'
          AND s."start_date" <= ${now}::timestamptz AND s."end_date" >= ${now}::timestamptz
        ORDER BY s."start_date" DESC LIMIT 1
      ) active ON TRUE
      LEFT JOIN LATERAL (
        SELECT s."id" FROM "subscriptions" s WHERE s."member_id" = m."id" AND s."status" = 'UPCOMING'
          AND s."payment_status" = 'PAID' AND s."start_date" <= ${now}::timestamptz AND s."end_date" >= ${now}::timestamptz
        ORDER BY s."start_date" ASC LIMIT 1
      ) upcoming ON TRUE
      LEFT JOIN LATERAL (
        SELECT s."id" FROM "subscriptions" s WHERE s."member_id" = m."id" AND s."status" = 'SUSPENDED'
          AND s."start_date" <= ${now}::timestamptz AND s."end_date" >= ${now}::timestamptz LIMIT 1
      ) suspended ON TRUE
      WHERE m."id" = ${memberId}::uuid
    `;
    return rows[0] ?? null;
  }

  private async executeCheckinAccessDecisionInTx(
    tx: Prisma.TransactionClient,
    params: {
      memberId: string;
      actorId: string;
      requestId: string | null;
      gateIdentifier: string | null;
      photoVersion?: string;
      verificationSource:
        | CheckinVerificationSource.MANUAL
        | CheckinVerificationSource.FACE_SERVER_VERIFIED;
      verifiedEnrollmentId: string | null;
      verifiedEnrollmentRevision: number | null;
      verifiedModelVersion: string | null;
      now: Date;
    },
  ): Promise<CheckinDetail> {
    await tx.$queryRaw`SELECT id FROM member_profiles WHERE id = ${params.memberId}::uuid FOR UPDATE`;
    const isCamera =
      params.verificationSource ===
      CheckinVerificationSource.FACE_SERVER_VERIFIED;
    const cameraContext = isCamera
      ? await this.readCameraCheckinContextInTx(
          tx,
          params.memberId,
          params.requestId,
          params.now,
        )
      : null;
    const member = isCamera
      ? cameraContext
      : await tx.memberProfile.findUnique({
          where: { id: params.memberId },
          include: { user: true },
        });
    if (!member) throw new NotFoundException('Không tìm thấy hội viên.');
    if (params.requestId) {
      const previous = cameraContext
        ? cameraContext.previous
        : await tx.checkin.findUnique({
            where: { requestId: params.requestId },
          });
      if (previous) {
        if (
          previous.memberId !== member.id ||
          previous.recordedBy !== params.actorId ||
          previous.gateIdentifier !== params.gateIdentifier ||
          previous.verificationSource !== params.verificationSource
        )
          throw new ConflictException(
            'Mã yêu cầu đã được dùng cho một lượt khác.',
          );
        return this.findCheckinDetailInTx(tx, previous.id);
      }
    }
    if (params.photoVersion && member.facePhotoVersion !== params.photoVersion)
      throw new ConflictException(
        'Ảnh hồ sơ đã thay đổi. Vui lòng cập nhật nhận diện.',
      );
    const now = params.now;
    const save = async (
      status: CheckinStatus,
      reason: string | null,
      subscriptionId: string | null = null,
      quotaId: string | null = null,
    ) => {
      const record = await tx.checkin.create({
        data: {
          requestId: params.requestId,
          gateIdentifier: params.gateIdentifier,
          memberId: member.id,
          subscriptionId,
          quotaId,
          status,
          rejectionReason: reason,
          checkedInAt: now,
          recordedBy: params.actorId,
          verificationSource: params.verificationSource,
          verifiedEnrollmentId: params.verifiedEnrollmentId,
          verifiedEnrollmentRevision: params.verifiedEnrollmentRevision,
          verifiedModelVersion: params.verifiedModelVersion,
        },
        select: { id: true },
      });
      return this.findCheckinDetailInTx(tx, record.id);
    };
    // 1. Validate the member account inside the transaction.
    if (!member.user.isActive)
      return save(
        CheckinStatus.REJECTED,
        'Tài khoản hội viên đã bị vô hiệu hoá.',
      );
    // 2. Coalesce nearby camera scans into one visit; manual anti-passback stays unchanged.
    // The member row lock serializes concurrent scans and prevents a second quota debit.
    const recent = cameraContext
      ? cameraContext.recent
      : await tx.checkin.findFirst({
          where: {
            memberId: member.id,
            status: CheckinStatus.ACCEPTED,
            checkedInAt: { gte: new Date(now.getTime() - 60000) },
          },
          orderBy: { checkedInAt: 'desc' },
        });
    if (
      recent &&
      params.verificationSource === CheckinVerificationSource.MANUAL
    )
      return save(
        CheckinStatus.REJECTED,
        'Hội viên vừa được ghi nhận trong vòng một phút.',
        recent.subscriptionId,
        recent.quotaId,
      );
    // 3. Find ACTIVE membership or JIT-promote a PAID UPCOMING membership.
    let candidate = cameraContext
      ? cameraContext.candidate
      : await tx.subscription.findFirst({
          where: {
            memberId: member.id,
            status: SubscriptionStatus.ACTIVE,
            startDate: { lte: now },
            endDate: { gte: now },
          },
          orderBy: { startDate: 'desc' },
          select: { id: true },
        });
    if (!candidate && !cameraContext)
      candidate = await tx.subscription.findFirst({
        where: {
          memberId: member.id,
          status: SubscriptionStatus.UPCOMING,
          paymentStatus: PaymentStatus.PAID,
          startDate: { lte: now },
          endDate: { gte: now },
        },
        orderBy: { startDate: 'asc' },
        select: { id: true },
      });
    if (!candidate) {
      const suspended = cameraContext
        ? cameraContext.suspended
        : await tx.subscription.findFirst({
            where: {
              memberId: member.id,
              status: SubscriptionStatus.SUSPENDED,
              startDate: { lte: now },
              endDate: { gte: now },
            },
          });
      return save(
        CheckinStatus.REJECTED,
        suspended ? 'Gói tập đang bảo lưu.' : 'Không có gói tập còn hiệu lực.',
        suspended?.id ?? null,
      );
    }
    // Refunds and changes to this subscription serialize with this access decision.
    await tx.$queryRaw`SELECT id FROM subscriptions WHERE id = ${candidate.id}::uuid FOR UPDATE`;
    let sub = await this.readGymAccessSubscriptionInTx(tx, candidate.id, now);
    if (
      !sub ||
      sub.paymentStatus !== PaymentStatus.PAID ||
      sub.startDate > now ||
      sub.endDate < now ||
      (sub.status !== SubscriptionStatus.ACTIVE &&
        sub.status !== SubscriptionStatus.UPCOMING)
    )
      return save(
        CheckinStatus.REJECTED,
        'Gói tập chưa thanh toán đầy đủ hoặc không còn hiệu lực.',
        sub?.id ?? null,
      );
    // Eligibility and freeze status share the fresh snapshot AFTER the separate
    // subscription row lock; concurrent freeze approval still serializes there.
    if (sub.hasActiveFreeze)
      return save(CheckinStatus.REJECTED, 'Gói tập đang bảo lưu.', sub.id);
    if (sub.status === SubscriptionStatus.UPCOMING) {
      await tx.subscription.update({
        where: { id: sub.id },
        data: { status: SubscriptionStatus.ACTIVE, activatedAt: now },
        select: { id: true },
      });
      sub = await this.readGymAccessSubscriptionInTx(tx, sub.id, now);
      if (!sub) throw new NotFoundException('Không tìm thấy gói tập.');
    }
    // 4. Validate the purchased Gym entitlement; Gym admission never debits session quota.
    const quotaId = sub.gymQuotaId;
    if (!quotaId)
      return save(
        CheckinStatus.REJECTED,
        'Gói tập không có quyền vào phòng Gym.',
        sub.id,
      );
    // A fresh verified camera scan is a successful acknowledgement of the recent visit.
    // Re-check account, paid membership, freezes, and Gym entitlement above first; never
    // create a new check-in or consume quota again, even if that visit used the final session.
    if (
      recent &&
      params.verificationSource ===
        CheckinVerificationSource.FACE_SERVER_VERIFIED &&
      recent.subscriptionId === sub.id &&
      recent.quotaId === quotaId
    ) {
      return this.findCheckinDetailInTx(tx, recent.id);
    }
    // Gym admission records a visit only; it never consumes session quota.
    const checkin = await save(CheckinStatus.ACCEPTED, null, sub.id, quotaId);
    return checkin;
  }

  async findAll(query: QueryCheckinsDto): Promise<PaginatedCheckinsResponse> {
    const where: {
      memberId?: string;
      status?: CheckinStatus;
      checkedInAt?: { gte?: Date; lte?: Date };
    } = {};

    if (query.memberId) {
      where.memberId = query.memberId;
    }

    if (query.status) {
      where.status = query.status;
    }

    if (query.from || query.to) {
      where.checkedInAt = {};
      if (query.from) {
        where.checkedInAt.gte = new Date(query.from);
      }
      if (query.to) {
        where.checkedInAt.lte = new Date(query.to);
      }
    }

    const skip = (query.page - 1) * query.limit;
    const [total, items] = await Promise.all([
      this.db.client.checkin.count({ where }),
      this.db.client.checkin.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: { checkedInAt: query.sortOrder },
        include: {
          member: {
            select: {
              id: true,
              fullName: true,
              gender: true,
            },
          },
          subscription: {
            select: {
              id: true,
              plan: { select: { name: true } },
            },
          },
          recorder: {
            select: {
              email: true,
              employeeProfile: { select: { fullName: true } },
            },
          },
        },
      }),
    ]);

    return {
      data: items.map((item) =>
        this.mapCheckinDetail(item as unknown as RawCheckinWithRelations),
      ),
      meta: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit) || 1,
      },
    };
  }

  async findSelfHistory(userId: string): Promise<CheckinDetail[]> {
    const profile = await this.db.client.memberProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!profile) {
      throw new NotFoundException(
        'Member profile not found for the current user',
      );
    }

    const items = await this.db.client.checkin.findMany({
      where: { memberId: profile.id },
      orderBy: { checkedInAt: 'desc' },
      take: 50,
      include: {
        member: {
          select: {
            id: true,
            fullName: true,
            gender: true,
          },
        },
        subscription: {
          select: {
            id: true,
            plan: { select: { name: true } },
          },
        },
        recorder: {
          select: {
            email: true,
            employeeProfile: { select: { fullName: true } },
          },
        },
      },
    });

    return items.map((item) =>
      this.mapCheckinDetail(item as unknown as RawCheckinWithRelations),
    );
  }

  async getTodayStats(): Promise<TodayCheckinStats> {
    const now = new Date();
    const startOfDay = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      0,
      0,
      0,
      0,
    );
    const endOfDay = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      23,
      59,
      59,
      999,
    );

    const grouped = await this.db.client.checkin.groupBy({
      by: ['status'],
      where: { checkedInAt: { gte: startOfDay, lte: endOfDay } },
      _count: { _all: true },
    });

    let accepted = 0;
    let rejected = 0;
    for (const row of grouped) {
      if (row.status === CheckinStatus.ACCEPTED) {
        accepted += row._count._all;
      } else if (row.status === CheckinStatus.REJECTED) {
        rejected += row._count._all;
      }
    }

    return { total: accepted + rejected, accepted, rejected };
  }

  private mapCheckinDetail(checkin: RawCheckinWithRelations): CheckinDetail {
    return {
      id: checkin.id,
      requestId: unwrapScopedScanCheckinRequestId(checkin.requestId),
      stationId: checkin.gateIdentifier ?? null,
      memberId: checkin.memberId,
      memberCode: checkin.member
        ? `MEM-${checkin.member.id.replace(/-/g, '').slice(0, 8).toUpperCase()}`
        : '',
      memberFullName: checkin.member?.fullName ?? '',
      memberIdPhotoUrl: checkin.member?.idPhotoUrl ?? null,
      memberGender: checkin.member?.gender ?? null,
      subscriptionId: checkin.subscriptionId,
      planName: checkin.subscription?.plan?.name ?? null,
      quotaId: checkin.quotaId,
      status: checkin.status as CheckinStatus,
      rejectionReason: checkin.rejectionReason,
      checkedInAt: checkin.checkedInAt.toISOString(),
      recordedBy: checkin.recordedBy,
      recordedByName:
        checkin.recorder?.employeeProfile?.fullName ??
        checkin.recorder?.email ??
        null,
      verificationSource:
        (checkin.verificationSource as CheckinVerificationSource | undefined) ??
        CheckinVerificationSource.LEGACY_UNKNOWN,
      verifiedEnrollmentId: checkin.verifiedEnrollmentId ?? null,
      verifiedEnrollmentRevision: checkin.verifiedEnrollmentRevision ?? null,
      verifiedModelVersion: checkin.verifiedModelVersion ?? null,
    };
  }
}
