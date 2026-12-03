'use client';

import { formatVnd, formatDateVi } from '@/lib/formatters';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  DollarSign,
  Users,
  Dumbbell,
  Activity,
  ArrowRight,
} from 'lucide-react';
import {
  SubscriptionStatus,
  UserRole,
  type DashboardSummaryReport,
  type MemberDirectorySummaryResponse,
  type MemberDirectorySubscriptionSummary,
  type PaginatedEmployeesResponse,
  type RevenueReportResponse,
  type TrainerPerformanceReport,
} from '@gym/contracts';
import { useAuthStore } from '@/stores/auth-store';
import { apiClient } from '@/services/api-client';
import { cn } from '@/lib/utils';
import { MemberAvatar } from '@/components/shared/member-avatar';
import { DataState } from '@/components/shared/data-state';

interface KpiCardItem {
  label: string;
  value: string;
  sublabel: string;
  trend: string;
  icon: typeof DollarSign;
}

const INITIAL_KPI_CARDS: ReadonlyArray<KpiCardItem> = [
  {
    label: 'Doanh thu',
    value: '0đ',
    sublabel: 'Kỳ hiện tại',
    trend: '0,0%',
    icon: DollarSign,
  },
  {
    label: 'Hội viên',
    value: '0',
    sublabel: 'Đang hoạt động',
    trend: '0,0%',
    icon: Users,
  },
  {
    label: 'Huấn luyện viên',
    value: '0',
    sublabel: 'Coach đang dạy',
    trend: '0,0%',
    icon: Dumbbell,
  },
  {
    label: 'Lượt Check-in hôm nay',
    value: '0',
    sublabel: 'Check-in qua cổng',
    trend: '0,0%',
    icon: Activity,
  },
];

interface MonthlyRevenuePoint {
  month: string;
  digitalPct: number;
  cashPct: number;
  digitalFormatted: string;
  cashFormatted: string;
  totalFormatted: string;
}

interface DashboardTrainerSummary {
  code: string;
  name: string;
  specialty: string;
  sessionsCount: string;
  hoursCount: string;
}

interface MemberRow {
  id: string;
  code: string;
  name: string;
  joinedDate: string;
  planName: string;
  status:
    | 'Đang tập'
    | 'Sắp kích hoạt'
    | 'Bảo lưu'
    | 'Hết hạn'
    | 'Đã hủy'
    | 'Chưa có gói'
    | 'Tạm khóa';
  tel: string;
}

function formatPhoneDisplay(raw?: string | null): string {
  if (!raw) return '—';
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) {
    return `${digits.slice(0, 4)} ${digits.slice(4, 7)} ${digits.slice(7)}`;
  }
  return raw;
}

function mapEffectiveStatusLabel(
  status: SubscriptionStatus,
): MemberRow['status'] {
  switch (status) {
    case SubscriptionStatus.ACTIVE:
      return 'Đang tập';
    case SubscriptionStatus.UPCOMING:
      return 'Sắp kích hoạt';
    case SubscriptionStatus.SUSPENDED:
      return 'Bảo lưu';
    case SubscriptionStatus.CANCELLED:
      return 'Đã hủy';
    default:
      return 'Hết hạn';
  }
}

export default function DashboardOverviewPage() {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const router = useRouter();
  const { user } = useAuthStore();
  const isAdminViewer = user?.roles?.includes(UserRole.ADMIN) ?? false;
  const [kpiCards, setKpiCards] =
    useState<ReadonlyArray<KpiCardItem>>(INITIAL_KPI_CARDS);
  const [revenueAnalytics, setRevenueAnalytics] = useState<
    ReadonlyArray<MonthlyRevenuePoint>
  >([]);
  const [maxMonthlyRevenue, setMaxMonthlyRevenue] = useState(160_000_000);
  const [trainers, setTrainers] = useState<
    ReadonlyArray<DashboardTrainerSummary>
  >([]);
  const [members, setMembers] = useState<ReadonlyArray<MemberRow>>([]);

  useEffect(() => {
    if (!user?.roles) return;
    if (user.roles.includes(UserRole.ADMIN)) return;
    if (user.roles.includes(UserRole.STAFF)) {
      router.replace('/dashboard/staff');
    } else if (user.roles.includes(UserRole.TRAINER)) {
      router.replace('/dashboard/schedule');
    } else if (user.roles.includes(UserRole.MEMBER)) {
      router.replace('/dashboard/member');
    }
  }, [user, router]);

  useEffect(() => {
    if (!isAdminViewer) return;
    let active = true;

    async function loadOverviewData() {
      setLoading(true);
      const [summaryRes, revenueRes, trainerPerfRes, employeesRes, membersRes] =
        await Promise.allSettled([
          apiClient<DashboardSummaryReport>('/reports/dashboard-summary'),
          apiClient<RevenueReportResponse>(
            '/reports/revenue?groupBy=MONTH&from=' +
              new Date(
                Date.UTC(
                  new Date().getUTCFullYear(),
                  new Date().getUTCMonth() - 5,
                  1,
                ),
              )
                .toISOString()
                .slice(0, 10),
          ),
          apiClient<TrainerPerformanceReport>('/reports/trainer-performance'),
          apiClient<PaginatedEmployeesResponse>(
            '/employees?limit=4&role=TRAINER&isActive=true',
          ),
          apiClient<MemberDirectorySummaryResponse>(
            '/members/directory?summary=true&limit=5&sortBy=createdAt&sortOrder=desc&includePhoto=false',
          ),
        ]);

      if (!active) return;
      setLoading(false);
      if (
        [summaryRes, revenueRes, trainerPerfRes, employeesRes, membersRes].some(
          (result) => result.status === 'rejected',
        )
      ) {
        setLoadError('Không thể tải đầy đủ tổng quan. Vui lòng thử lại.');
        return;
      }
      setLoadError('');

      const activePtList =
        employeesRes.status === 'fulfilled'
          ? employeesRes.value.data.filter(
              (e) => e.roles.includes(UserRole.TRAINER) && e.isActive,
            )
          : [];

      if (summaryRes.status === 'fulfilled') {
        const s = summaryRes.value;
        const trainerCount =
          employeesRes.status === 'fulfilled'
            ? (employeesRes.value.meta?.total ?? activePtList.length)
            : 0;

        const digitalRev =
          s.financials.transferAmount + s.financials.cardAmount;
        const digitalSharePct =
          s.financials.totalRevenue > 0
            ? Math.round((digitalRev / s.financials.totalRevenue) * 100)
            : 0;

        const totalPtHours =
          trainerPerfRes.status === 'fulfilled'
            ? Math.round(
                trainerPerfRes.value.items.reduce(
                  (acc, item) => acc + item.totalTrainingHours,
                  0,
                ),
              )
            : 0;

        setKpiCards([
          {
            label: 'Doanh thu',
            value: formatVnd(s.financials.totalRevenue),
            sublabel: `Tiền mặt: ${formatVnd(s.financials.cashAmount)}`,
            trend: `CK/Thẻ ${digitalSharePct}%`,
            icon: DollarSign,
          },
          {
            label: 'Hội viên hoạt động',
            value: s.members.totalActiveMembers.toLocaleString('vi-VN'),
            sublabel: `${s.members.expiringWithin7DaysCount} gói sắp hết hạn`,
            trend: `+${s.members.newMembersCount} mới`,
            icon: Users,
          },
          {
            label: 'Huấn luyện viên',
            value: trainerCount.toLocaleString('vi-VN'),
            sublabel: `${s.operations.classesConductedCount} ca lớp trong tháng`,
            trend: `${totalPtHours}h dạy`,
            icon: Dumbbell,
          },
          {
            label: 'Lượt Check-in hôm nay',
            value: s.operations.totalCheckinsToday.toLocaleString('vi-VN'),
            sublabel: 'Lượt được phép vào phòng tập',
            trend: 'Hôm nay',
            icon: Activity,
          },
        ]);
      }

      if (revenueRes.status === 'fulfilled') {
        const items = revenueRes.value.items.slice(-8);
        const maxRev = Math.max(...items.map((i) => i.revenue), 1);
        setMaxMonthlyRevenue(maxRev);
        setRevenueAnalytics(
          items.map((item) => {
            const digital =
              (item.byMethod.TRANSFER ?? 0) + (item.byMethod.CARD ?? 0);
            const cash = item.byMethod.CASH ?? 0;
            return {
              month: item.timeBucket,
              digitalPct: (digital / maxRev) * 100,
              cashPct: (cash / maxRev) * 100,
              digitalFormatted: formatVnd(digital),
              cashFormatted: formatVnd(cash),
              totalFormatted: formatVnd(item.revenue),
            };
          }),
        );
      }

      if (trainerPerfRes.status === 'fulfilled') {
        const perfMap = new Map(
          trainerPerfRes.value.items.map((t) => [t.trainerId, t]),
        );
        const sourceList = activePtList.slice(0, 4).map((emp) => {
          const perf = perfMap.get(emp.id);
          return {
            code: emp.employeeCode,
            name: emp.fullName,
            specialty: emp.specialties.length
              ? emp.specialties.join(', ')
              : emp.specialization || 'Chưa cập nhật chuyên môn',
            sessionsCount: String(perf?.completedSessionsCount ?? 0),
            hoursCount: String(perf?.totalTrainingHours ?? 0) + ' giờ',
          };
        });

        setTrainers(sourceList);
      }

      if (membersRes.status === 'fulfilled') {
        const priority: Record<SubscriptionStatus, number> = {
          ACTIVE: 0,
          SUSPENDED: 1,
          UPCOMING: 2,
          EXPIRED: 3,
          CANCELLED: 4,
        };
        const currentPlan = new Map<
          string,
          MemberDirectorySubscriptionSummary
        >();
        for (const sub of membersRes.value.subscriptions) {
          const existing = currentPlan.get(sub.memberId);
          if (
            !existing ||
            priority[sub.effectiveStatus] <
              priority[existing.effectiveStatus] ||
            (priority[sub.effectiveStatus] ===
              priority[existing.effectiveStatus] &&
              new Date(sub.endDate).getTime() >
                new Date(existing.endDate).getTime())
          ) {
            currentPlan.set(sub.memberId, sub);
          }
        }
        setMembers(
          membersRes.value.data.slice(0, 5).map((member) => {
            const sub = currentPlan.get(member.id);
            return {
              id: member.id,
              code: member.memberCode,
              name: member.fullName,
              joinedDate: formatDateVi(member.createdAt),
              planName: sub?.plan.name ?? 'Chưa đăng ký',
              status: !member.isActive
                ? 'Tạm khóa'
                : sub
                  ? mapEffectiveStatusLabel(sub.effectiveStatus)
                  : 'Chưa có gói',
              tel: formatPhoneDisplay(member.phone),
            };
          }),
        );
      }
    }

    void loadOverviewData();

    return () => {
      active = false;
    };
  }, [reloadKey, isAdminViewer]);

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-foreground sm:text-[28px]">
          Tổng quan vận hành Aura Gym
        </h1>
      </div>

      <DataState
        loading={loading}
        error={loadError}
        onRetry={() => setReloadKey((key) => key + 1)}
      />
      {!loading && !loadError && (
        <>
          {/* Row 1: 4 KPI Cards (IronGym Screen 1) */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {kpiCards.map((card) => {
              const Icon = card.icon;
              return (
                <div
                  key={card.label}
                  className="rounded-2xl border border-line-tint/[0.06] bg-surface p-5"
                >
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-8 w-8 items-center justify-center rounded-full bg-foreground/[0.05] text-secondary-foreground">
                      <Icon className="h-4 w-4" />
                    </div>
                    <span className="text-sm font-medium text-muted-foreground">
                      {card.label}
                    </span>
                  </div>

                  <div className="mt-4 font-display text-3xl font-bold tracking-tight tabular-nums text-foreground">
                    {card.value}
                  </div>

                  <div className="mt-3 flex items-center justify-between">
                    <span className="text-[13px] text-subtle-foreground">
                      {card.sublabel}
                    </span>
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[13px] font-semibold tabular-nums',
                        'bg-foreground/5 text-secondary-foreground',
                      )}
                    >
                      {card.trend}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Row 2: Revenue Analytics (8 cols) + Class & Gate Utilization Dot Matrix (4 cols) */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            {/* Revenue Analytics by Payment Channel (Matches RevenueReportResponse.byMethod) */}
            <div className="rounded-2xl border border-line-tint/[0.06] bg-surface p-6 lg:col-span-12">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <h2 className="text-base font-semibold text-foreground">
                    Biểu đồ doanh thu theo kênh thanh toán
                  </h2>
                  <p className="mt-0.5 text-[13px] text-subtle-foreground">
                    Tiền đã thu theo ngày xác nhận, trước khấu trừ hoàn tiền
                  </p>
                </div>
                <div className="flex items-center gap-5 text-[13px] text-muted-foreground">
                  <span className="flex items-center gap-2">
                    <span className="h-2.5 w-2.5 rounded-full bg-chart-1" />
                    Chuyển khoản &amp; Thẻ
                  </span>
                  <span className="flex items-center gap-2">
                    <span className="h-2.5 w-2.5 rounded-full bg-subtle-foreground" />
                    Tiền mặt tại quầy
                  </span>
                </div>
              </div>

              {/* Bar Chart Grid */}
              <div className="mt-6 flex h-56 gap-3">
                {/* Y-Axis Labels (Dynamic from maxMonthlyRevenue) */}
                <div className="flex flex-col justify-between pb-6 text-[13px] tabular-nums text-subtle-foreground">
                  <span>{formatVnd(maxMonthlyRevenue)}</span>
                  <span>{formatVnd(maxMonthlyRevenue * 0.75)}</span>
                  <span>{formatVnd(maxMonthlyRevenue * 0.5)}</span>
                  <span>{formatVnd(maxMonthlyRevenue * 0.25)}</span>
                  <span>0đ</span>
                </div>

                {/* Bars */}
                <div
                  style={{
                    gridTemplateColumns: `repeat(${Math.max(revenueAnalytics.length, 1)}, minmax(0, 1fr))`,
                  }}
                  className="grid flex-1 items-end gap-2 border-b border-line-tint/[0.06] pb-2 sm:gap-4"
                >
                  {revenueAnalytics.length === 0 && (
                    <p className="self-center text-sm text-muted-foreground">
                      Chưa có doanh thu trong kỳ này.
                    </p>
                  )}
                  {revenueAnalytics.map((item) => (
                    <div
                      key={item.month}
                      className="flex h-full flex-col items-center justify-end gap-2"
                    >
                      <div className="flex h-44 w-full items-end justify-center gap-1.5">
                        <div
                          className="w-2.5 rounded-t-md bg-chart-1 transition-all sm:w-3.5"
                          style={{ height: `${item.digitalPct}%` }}
                          title={`Chuyển khoản & Thẻ: ${item.digitalFormatted} / Tổng: ${item.totalFormatted}`}
                        />
                        <div
                          className="w-2.5 rounded-t-md bg-subtle-foreground/80 transition-all sm:w-3.5"
                          style={{ height: `${item.cashPct}%` }}
                          title={`Tiền mặt tại quầy: ${item.cashFormatted} / Tổng: ${item.totalFormatted}`}
                        />
                      </div>
                      <span className="text-[13px] tabular-nums text-subtle-foreground">
                        {item.month}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>

          <section aria-label="Đội ngũ huấn luyện viên">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-lg font-semibold">Đội ngũ huấn luyện viên</h2>
              <Link
                href="/dashboard/trainer"
                className="text-sm text-muted-foreground"
              >
                Xem tất cả
              </Link>
            </div>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              {trainers.map((trainer) => (
                <article
                  key={trainer.code}
                  className="min-w-0 rounded-2xl border border-line-tint/10 bg-surface p-5"
                >
                  <h3 className="font-semibold leading-6">{trainer.name}</h3>
                  <p className="mt-1 line-clamp-2 text-xs leading-5 text-muted-foreground">
                    {trainer.specialty}
                  </p>
                  <div className="mt-4 flex gap-4 border-t border-line-tint/5 pt-3 text-xs text-muted-foreground">
                    <span>{trainer.sessionsCount} ca dạy</span>
                    <span>{trainer.hoursCount}</span>
                  </div>
                </article>
              ))}
            </div>
          </section>
          <section
            className="rounded-2xl border border-line-tint/[0.06] bg-surface p-5 sm:p-6"
            aria-labelledby="recent-members-heading"
          >
            <div className="mb-5 flex items-center justify-between gap-4">
              <h2
                id="recent-members-heading"
                className="text-base font-semibold text-foreground"
              >
                Hội viên mới
              </h2>
              <Link
                href="/dashboard/staff/members"
                className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                Xem tất cả
                <ArrowRight aria-hidden="true" className="size-3.5" />
              </Link>
            </div>
            <div className="overflow-x-auto">
              <table
                aria-label="Hội viên mới"
                className="w-full min-w-[640px] border-collapse text-left text-[13px] [&_th]:pb-3 [&_th]:pr-5 [&_td]:py-3.5 [&_td]:pr-5 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0"
              >
                <thead>
                  <tr className="border-b border-line-tint/[0.06] text-xs font-medium text-subtle-foreground">
                    <th>Hội viên</th>
                    <th>Ngày tham gia</th>
                    <th>Gói tập</th>
                    <th>Trạng thái</th>
                    <th className="text-right">Số điện thoại</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-tint/[0.04]">
                  {members.length === 0 && (
                    <tr>
                      <td
                        colSpan={5}
                        className="text-center text-subtle-foreground"
                      >
                        Chưa có hội viên.
                      </td>
                    </tr>
                  )}
                  {members.map((member) => (
                    <tr key={member.id}>
                      <td>
                        <div className="flex items-center gap-3">
                          <MemberAvatar fullName={member.name} size="sm" />
                          <div>
                            <p className="font-medium text-foreground">
                              {member.name}
                            </p>
                            <p className="mt-0.5 font-mono text-xs text-subtle-foreground">
                              {member.code}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap tabular-nums text-muted-foreground">
                        {member.joinedDate}
                      </td>
                      <td className="text-secondary-foreground">
                        {member.planName}
                      </td>
                      <td>
                        <span
                          className={cn(
                            'whitespace-nowrap text-xs',
                            member.status === 'Đang tập'
                              ? 'text-status-success'
                              : member.status === 'Bảo lưu'
                                ? 'text-status-warning'
                                : member.status === 'Hết hạn' ||
                                    member.status === 'Đã hủy' ||
                                    member.status === 'Tạm khóa'
                                  ? 'text-subtle-foreground'
                                  : 'text-muted-foreground',
                          )}
                        >
                          {member.status}
                        </span>
                      </td>
                      <td className="whitespace-nowrap text-right tabular-nums text-muted-foreground">
                        {member.tel}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
