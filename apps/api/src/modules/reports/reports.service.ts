import { reportPeriod, vietnamDate, VIETNAM_OFFSET_MS } from './report-period';
import { Workbook } from 'exceljs';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../database/database.module';
import {
  AttendancePeakHoursReport,
  ClassUtilizationReport,
  DashboardSummaryReport,
  PaymentStatus,
  RevenueReportItem,
  RevenueReportResponse,
  SubscriptionStatus,
  TrainerPerformanceReport,
} from '@gym/contracts';
import { Prisma } from '@gym/database';
import { QueryRevenueReportDto } from './dto/query-revenue-report.dto';

interface RawPaymentRecord {
  id: string;
  amount: Prisma.Decimal | number;
  method: string | null;
  confirmedAt: Date | null;
  subscription?: {
    planId: string;
    plan?: {
      name: string;
    } | null;
  } | null;
  ptPurchase?: {
    id: string;
    ptPlanId: string | null;
    packageCodeSnapshot: string | null;
    packageNameSnapshot: string;
    ptPlan?: {
      name: string;
    } | null;
  } | null;
}

interface RawScheduleWithBookings {
  id: string;
  capacity: number;
  startsAt: Date;
  gymClass: { name: string };
  trainer: { fullName: string };
  bookings: Array<{ id: string; status: string }>;
}

interface RawGroupClassSession {
  id: string;
  trainerId: string;
  startsAt: Date;
  endsAt: Date;
  trainer: {
    fullName: string;
    specialization: string | null;
  };
}

@Injectable()
export class ReportsService {
  private readonly logger = new Logger(ReportsService.name);

  constructor(private readonly db: DatabaseService) {}

  async getDashboardSummary(): Promise<DashboardSummaryReport> {
    const now = new Date();
    const today = vietnamDate(now);
    const startOfMonth = new Date(today.slice(0, 7) + '-01T00:00:00+07:00');
    const startOfToday = new Date(today + 'T00:00:00+07:00');
    const endOfToday = new Date(startOfToday.getTime() + 86400000);
    const in7Days = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const [
      payments,
      totalActiveMembers,
      newMembersCount,
      expiringWithin7DaysCount,
      totalCheckinsToday,
      classesConductedCount,
      classesToday,
    ] = await Promise.all([
      this.db.client.paymentRecord.findMany({
        where: {
          status: { in: [PaymentStatus.PAID, PaymentStatus.REFUNDED] },
          confirmedAt: { gte: startOfMonth },
        },
        select: {
          amount: true,
          method: true,
        },
      }),
      this.db.client.subscription
        .groupBy({
          by: ['memberId'],
          where: {
            status: SubscriptionStatus.ACTIVE,
            paymentStatus: PaymentStatus.PAID,
            member: { user: { isActive: true } },
            freezes: {
              none: {
                status: 'APPROVED',
                startsAt: { lte: now },
                endsAt: { gt: now },
              },
            },
            quotas: { some: { serviceType: { code: 'GYM_ACCESS' } } },
            startDate: { lte: now },
            endDate: { gte: now },
          },
        })
        .then((res) => res.length),
      this.db.client.memberProfile.count({
        where: { createdAt: { gte: startOfMonth } },
      }),
      this.db.client.subscription.count({
        where: {
          status: SubscriptionStatus.ACTIVE,
          endDate: { gte: now, lte: in7Days },
        },
      }),
      this.db.client.checkin.count({
        where: {
          checkedInAt: { gte: startOfToday, lt: endOfToday },
          status: 'ACCEPTED',
        },
      }),
      this.db.client.classSchedule.count({
        where: {
          startsAt: { gte: startOfMonth },
          endsAt: { lte: now },
          status: { not: 'CANCELLED' },
        },
      }),
      this.db.client.classSchedule.count({
        where: {
          startsAt: { gte: startOfToday, lt: endOfToday },
          status: { not: 'CANCELLED' },
        },
      }),
    ]);

    let totalRevenue = 0;
    let cashAmount = 0;
    let transferAmount = 0;
    let cardAmount = 0;

    for (const p of payments) {
      const amt = Number(p.amount);
      totalRevenue = new Prisma.Decimal(totalRevenue)
        .plus(p.amount.toString())
        .toNumber();
      const m = p.method?.toUpperCase();
      if (m === 'CASH') {
        cashAmount += amt;
      } else if (m === 'TRANSFER') {
        transferAmount += amt;
      } else if (m === 'CARD') {
        cardAmount += amt;
      }
    }

    return {
      period: {
        from: startOfMonth.toISOString(),
        to: now.toISOString(),
      },
      financials: {
        totalRevenue,
        cashAmount,
        transferAmount,
        cardAmount,
      },
      members: {
        totalActiveMembers,
        newMembersCount,
        expiringWithin7DaysCount,
      },
      operations: {
        totalCheckinsToday,
        classesConductedCount,
        classesToday,
        ptSessionsCompletedCount: 0,
      },
    };
  }

  async getRevenueReport(
    query: QueryRevenueReportDto,
  ): Promise<RevenueReportResponse> {
    const now = new Date();
    const { from, to } = reportPeriod(query.from, query.to, now);
    const groupBy = query.groupBy ?? 'DAY';
    const payments = await this.db.client.paymentRecord.findMany({
      where: {
        status: { in: [PaymentStatus.PAID, PaymentStatus.REFUNDED] },
        confirmedAt: { gte: from, lt: to },
      },
      include: {
        subscription: { include: { plan: true } },
        ptPurchase: { include: { ptPlan: true } },
      },
      orderBy: { confirmedAt: 'asc' },
      take: 20001,
    });

    if (payments.length > 20000)
      throw new BadRequestException(
        'Báo cáo vượt 20.000 biên lai. Vui lòng thu hẹp kỳ báo cáo.',
      );
    const itemsMap = new Map<string, RevenueReportItem>();
    const planMap = new Map<
      string,
      { planId: string; planName: string; revenue: number; count: number }
    >();

    let totalRevenue = 0;

    for (const raw of payments as unknown as RawPaymentRecord[]) {
      const amt = Number(raw.amount);
      totalRevenue += amt;
      const date = raw.confirmedAt ?? now;

      // Group key: YYYY-MM-DD or YYYY-MM
      const bucket =
        groupBy === 'MONTH' ? vietnamDate(date).slice(0, 7) : vietnamDate(date);

      let item = itemsMap.get(bucket);
      if (!item) {
        item = {
          timeBucket: bucket,
          revenue: 0,
          paymentCount: 0,
          byMethod: { CASH: 0, TRANSFER: 0, CARD: 0 },
        };
        itemsMap.set(bucket, item);
      }

      item.revenue = new Prisma.Decimal(item.revenue)
        .plus(raw.amount.toString())
        .toNumber();
      item.paymentCount += 1;

      const m = raw.method?.toUpperCase();
      if (m === 'CASH') {
        item.byMethod.CASH += amt;
      } else if (m === 'TRANSFER') {
        item.byMethod.TRANSFER += amt;
      } else if (m === 'CARD') {
        item.byMethod.CARD += amt;
      }

      // Group by Plan / PT Package
      if (raw.subscription) {
        const pId = raw.subscription.planId;
        const pName = raw.subscription.plan?.name ?? 'Unknown Plan';
        let planEntry = planMap.get(pId);
        if (!planEntry) {
          planEntry = { planId: pId, planName: pName, revenue: 0, count: 0 };
          planMap.set(pId, planEntry);
        }
        planEntry.revenue += amt;
        planEntry.count += 1;
      } else if (raw.ptPurchase) {
        const pId =
          raw.ptPurchase.ptPlanId ??
          raw.ptPurchase.packageCodeSnapshot ??
          raw.ptPurchase.id;
        const pName =
          raw.ptPurchase.ptPlan?.name ?? raw.ptPurchase.packageNameSnapshot;
        let planEntry = planMap.get(pId);
        if (!planEntry) {
          planEntry = { planId: pId, planName: pName, revenue: 0, count: 0 };
          planMap.set(pId, planEntry);
        }
        planEntry.revenue += amt;
        planEntry.count += 1;
      }
    }

    // Refunds use the verified audit timestamp, never the original receipt date.
    // Legacy rows with missing evidence are exposed as unresolved, not silently dated.
    const refundedRecords = await this.db.client.paymentRecord.findMany({
      where: { status: PaymentStatus.REFUNDED },
      take: 20001,
      select: { id: true, amount: true },
    });
    if (refundedRecords.length > 20000)
      throw new BadRequestException(
        'Cần đối soát kho hoàn tiền trước khi xuất báo cáo lớn.',
      );
    const auditRows = refundedRecords.length
      ? await this.db.client.auditLog.findMany({
          where: {
            action: 'REFUND_PAYMENT',
            entityType: 'PAYMENT_RECORD',
            entityId: { in: refundedRecords.map((row) => row.id) },
          },
          select: { entityId: true, metadata: true },
          orderBy: { createdAt: 'desc' },
          take: 40001,
        })
      : [];
    if (auditRows.length > 40000)
      throw new BadRequestException('Dữ liệu đối soát vượt giới hạn báo cáo.');
    const auditByReceipt = new Map<string, (typeof auditRows)[number]>();
    for (const audit of auditRows)
      if (audit.entityId && !auditByReceipt.has(audit.entityId))
        auditByReceipt.set(audit.entityId, audit);
    let refunded = new Prisma.Decimal(0);
    let unresolvedRefunds = 0;
    for (const record of refundedRecords) {
      const audit = auditByReceipt.get(record.id);
      const metadata = audit?.metadata;
      const timestamp =
        metadata &&
        typeof metadata === 'object' &&
        !Array.isArray(metadata) &&
        typeof metadata.refundedAt === 'string'
          ? new Date(metadata.refundedAt)
          : null;
      if (!timestamp || !Number.isFinite(timestamp.getTime())) {
        unresolvedRefunds++;
        continue;
      }
      if (timestamp < from || timestamp >= to) continue;
      refunded = refunded.plus(record.amount);
      const bucket =
        groupBy === 'MONTH'
          ? vietnamDate(timestamp).slice(0, 7)
          : vietnamDate(timestamp);
      const item = itemsMap.get(bucket) ?? {
        timeBucket: bucket,
        revenue: 0,
        paymentCount: 0,
        byMethod: { CASH: 0, TRANSFER: 0, CARD: 0 },
      };
      item.refundedAmount = new Prisma.Decimal(item.refundedAmount ?? 0)
        .plus(record.amount)
        .toNumber();
      itemsMap.set(bucket, item);
    }
    for (const item of itemsMap.values())
      item.netRevenue = new Prisma.Decimal(item.revenue)
        .minus(item.refundedAmount ?? 0)
        .toNumber();

    const items = Array.from(itemsMap.values()).sort((a, b) =>
      a.timeBucket.localeCompare(b.timeBucket),
    );
    const byPlan = Array.from(planMap.values()).sort(
      (a, b) => b.revenue - a.revenue,
    );

    return {
      from: from.toISOString(),
      to: to.toISOString(),
      groupBy,
      totalRevenue,
      totalPayments: payments.length,
      refundedAmount: refunded.toNumber(),
      netRevenue: new Prisma.Decimal(totalRevenue).minus(refunded).toNumber(),
      unresolvedRefunds,
      timezone: 'Asia/Ho_Chi_Minh',
      items,
      byPlan,
    };
  }

  async getAttendancePeakHours(
    dateStr?: string,
  ): Promise<AttendancePeakHoursReport> {
    const day = dateStr ?? vietnamDate();
    const { from: startOfDay, to: endOfDay } = reportPeriod(day, day);

    const checkins = await this.db.client.checkin.findMany({
      where: {
        status: 'ACCEPTED',
        checkedInAt: { gte: startOfDay, lt: endOfDay },
      },
    });

    const totalCheckins = checkins.length;
    const hourCounts: Record<number, number> = {};
    for (let h = 0; h <= 23; h++) {
      hourCounts[h] = 0;
    }

    for (const c of checkins) {
      const h = new Date(
        c.checkedInAt.getTime() + VIETNAM_OFFSET_MS,
      ).getUTCHours();
      hourCounts[h] = (hourCounts[h] ?? 0) + 1;
    }

    let peakHour: number | null = null;
    let maxCount = -1;

    const hourlyDistribution: AttendancePeakHoursReport['hourlyDistribution'] =
      [];

    for (let h = 0; h <= 23; h++) {
      const count = hourCounts[h] ?? 0;
      if (count > maxCount && count > 0) {
        maxCount = count;
        peakHour = h;
      }
      const percentage =
        totalCheckins > 0 ? Math.round((count / totalCheckins) * 1000) / 10 : 0;
      hourlyDistribution.push({
        hour: h,
        count,
        percentage,
      });
    }

    return {
      date: day,
      totalCheckins,
      peakHour,
      hourlyDistribution,
    };
  }

  async getClassUtilization(
    fromStr?: string,
    toStr?: string,
  ): Promise<ClassUtilizationReport> {
    const now = new Date();
    const { from, to } = reportPeriod(fromStr, toStr, now);

    const schedules = await this.db.client.classSchedule.findMany({
      where: {
        startsAt: { gte: from, lt: to },
        status: { not: 'CANCELLED' },
      },
      include: {
        gymClass: true,
        trainer: true,
        bookings: {
          where: {
            status: { in: ['BOOKED', 'COMPLETED'] },
          },
        },
      },
      orderBy: { startsAt: 'desc' },
      take: 20001,
    });

    if (schedules.length > 20000)
      throw new BadRequestException(
        'Có hơn 20.000 ca học. Vui lòng thu hẹp kỳ.',
      );
    let totalRates = 0;
    const items = (schedules as unknown as RawScheduleWithBookings[]).map(
      (s) => {
        const bookedCount = s.bookings.length;
        const capacity = s.capacity;
        const utilizationRate =
          capacity > 0
            ? Math.min(100, Math.round((bookedCount / capacity) * 1000) / 10)
            : 0;

        totalRates += utilizationRate;

        return {
          scheduleId: s.id,
          className: s.gymClass.name,
          instructorName: s.trainer.fullName,
          startTime: s.startsAt.toISOString(),
          capacity,
          bookedCount,
          utilizationRate,
        };
      },
    );

    const averageUtilizationRate =
      items.length > 0 ? Math.round((totalRates / items.length) * 10) / 10 : 0;

    return {
      averageUtilizationRate,
      totalSchedules: items.length,
      items,
    };
  }

  async getTrainerPerformance(
    fromStr?: string,
    toStr?: string,
  ): Promise<TrainerPerformanceReport> {
    const now = new Date();
    const { from, to } = reportPeriod(fromStr, toStr, now);

    const completedSessions = await this.db.client.classSchedule.findMany({
      where: {
        status: { not: 'CANCELLED' },
        endsAt: { lte: now },
        startsAt: { gte: from, lt: to },
      },
      include: {
        trainer: true,
      },
      take: 20001,
    });

    if (completedSessions.length > 20000)
      throw new BadRequestException(
        'Có hơn 20.000 ca học. Vui lòng thu hẹp kỳ.',
      );
    const trainerMap = new Map<
      string,
      {
        trainerId: string;
        trainerName: string;
        specialization: string | null;
        completedSessionsCount: number;
        totalTrainingMinutes: number;
      }
    >();

    for (const session of completedSessions as unknown as RawGroupClassSession[]) {
      const tId = session.trainerId;
      let entry = trainerMap.get(tId);
      if (!entry) {
        entry = {
          trainerId: tId,
          trainerName: session.trainer.fullName,
          specialization: session.trainer.specialization,
          completedSessionsCount: 0,
          totalTrainingMinutes: 0,
        };
        trainerMap.set(tId, entry);
      }

      entry.completedSessionsCount += 1;
      const durationMin = Math.max(
        30,
        Math.round(
          (session.endsAt.getTime() - session.startsAt.getTime()) / (1000 * 60),
        ),
      );
      entry.totalTrainingMinutes += durationMin;
    }

    const items = Array.from(trainerMap.values()).map((t) => ({
      trainerId: t.trainerId,
      trainerName: t.trainerName,
      specialization: t.specialization,
      completedSessionsCount: t.completedSessionsCount,
      totalTrainingHours: Math.round((t.totalTrainingMinutes / 60) * 10) / 10,
    }));

    return {
      basis: 'ENDED_GROUP_CLASSES',
      from: from.toISOString(),
      to: to.toISOString(),
      items,
    };
  }
  async exportWorkbook(query: QueryRevenueReportDto): Promise<Buffer> {
    const { from, to } = reportPeriod(query.from, query.to);
    const endInclusive = new Date(to.getTime() - 1).toISOString();
    const [revenue, classes, trainers] = await Promise.all([
      this.getRevenueReport(query),
      this.getClassUtilization(from.toISOString(), endInclusive),
      this.getTrainerPerformance(from.toISOString(), endInclusive),
    ]);
    const workbook = new Workbook();
    workbook.creator = 'Aura Gym';
    const sheet = (name: string, headers: string[]) => {
      const target = workbook.addWorksheet(name);
      target.addRow([
        'Kỳ báo cáo',
        vietnamDate(from),
        vietnamDate(new Date(to.getTime() - 1)),
        'Asia/Ho_Chi_Minh',
      ]);
      target.addRow(['Xuất lúc', new Date()]);
      target.getCell('B2').numFmt = 'dd/mm/yyyy hh:mm';
      target.addRow(headers);
      target.getRow(3).font = { bold: true };
      target.views = [{ state: 'frozen', ySplit: 3 }];
      target.columns.forEach((column) => {
        column.width = 25;
      });
      return target;
    };
    const summary = sheet('Tổng hợp', ['Chỉ số', 'Giá trị']);
    summary.addRows([
      ['Tổng thu', revenue.totalRevenue],
      ['Đã hoàn', revenue.refundedAmount ?? 0],
      ['Thực thu ròng', revenue.netRevenue ?? revenue.totalRevenue],
      ['Biên lai thu', revenue.totalPayments],
      ['Khoản hoàn thiếu ngày xác thực', revenue.unresolvedRefunds ?? 0],
    ]);
    const money = sheet('Doanh thu', [
      'Kỳ',
      'Tổng thu',
      'Đã hoàn',
      'Thực thu',
      'Biên lai',
    ]);
    revenue.items.forEach((row) =>
      money.addRow([
        row.timeBucket,
        row.revenue,
        row.refundedAmount ?? 0,
        row.netRevenue ?? row.revenue,
        row.paymentCount,
      ]),
    );
    const schedules = sheet('Lớp học', [
      'Bộ môn',
      'HLV',
      'Ngày',
      'Sức chứa',
      'Đã đặt',
      'Lấp đầy (%)',
    ]);
    classes.items.forEach((row) => {
      const item = schedules.addRow([
        row.className,
        row.instructorName,
        vietnamDate(new Date(row.startTime)).split('-').reverse().join('/'),
        row.capacity,
        row.bookedCount,
        row.utilizationRate,
      ]);
      item.getCell(6).numFmt = '0.0';
    });
    const teaching = sheet('Huấn luyện viên', [
      'HLV',
      'Ca hoàn thành',
      'Giờ dạy',
    ]);
    trainers.items.forEach((row) =>
      teaching.addRow([
        row.trainerName,
        row.completedSessionsCount,
        row.totalTrainingHours,
      ]),
    );
    // ExcelJS writes primitive strings as text cells, including values starting with =,+,-,@.
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }
}
