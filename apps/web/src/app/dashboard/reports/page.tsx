'use client';

import { DataState, assertDataLoaded } from '@/components/shared/data-state';

import { useCallback, useEffect, useMemo, useState, useRef } from 'react';
import Link from 'next/link';
import {
  Clock,
  Calendar,
  RefreshCw,
  ArrowUpRight,
  Award,
  ShieldCheck,
} from 'lucide-react';
import type {
  AttendancePeakHoursReport,
  ClassUtilizationReport,
  RevenueReportResponse,
  TrainerPerformanceReport,
} from '@gym/contracts';
import { apiClient } from '@/services/api-client';
import { DateField } from '@/components/shared/date-field';
import { useToast } from '@/components/ui/toast';
import { UserRole } from '@gym/contracts';
import { useAuthStore } from '@/stores/auth-store';
import {
  formatDateTimeVi,
  formatDateVi,
  formatVnd,
  getInitials,
} from '@/lib/formatters';
import { cn } from '@/lib/utils';

type PeriodPreset = '30d' | '90d' | '180d' | 'ytd' | 'custom';

function toInputDateString(date: Date): string {
  return new Date(date.getTime() + 7 * 3600000).toISOString().slice(0, 10);
}

function getPresetDates(preset: Exclude<PeriodPreset, 'custom'>): {
  from: string;
  to: string;
  defaultGroupBy: 'DAY' | 'MONTH';
} {
  const now = new Date();
  const to = toInputDateString(now);

  if (preset === '30d') {
    const start = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    return { from: toInputDateString(start), to, defaultGroupBy: 'DAY' };
  }
  if (preset === '90d') {
    const start = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
    return { from: toInputDateString(start), to, defaultGroupBy: 'MONTH' };
  }
  if (preset === '180d') {
    const start = new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000);
    return { from: toInputDateString(start), to, defaultGroupBy: 'MONTH' };
  }
  // ytd
  const startOfYear = new Date(now.getFullYear(), 0, 1);
  return { from: toInputDateString(startOfYear), to, defaultGroupBy: 'MONTH' };
}

function formatCompactVnd(amount: number): string {
  return (
    new Intl.NumberFormat('vi-VN', {
      notation: 'compact',
      maximumFractionDigits: 1,
    }).format(amount) + ' ₫'
  );
}

function formatTimeBucketLabel(
  bucket: string,
  groupBy: 'DAY' | 'MONTH',
): string {
  if (groupBy === 'MONTH') {
    const parts = bucket.split('-');
    if (parts.length >= 2) {
      return `T${Number(parts[1])}/${parts[0]?.slice(2)}`;
    }
    return bucket;
  }
  // YYYY-MM-DD -> DD/MM
  const parts = bucket.split('-');
  if (parts.length === 3) {
    return `${parts[2]}/${parts[1]}`;
  }
  return bucket;
}

export default function DashboardReportsPage() {
  const user = useAuthStore((state) => state.user);
  const isAdmin = user?.roles.includes(UserRole.ADMIN) === true;
  const { showToast } = useToast();
  const [exporting, setExporting] = useState(false);
  const activeRequest = useRef<AbortController | null>(null);
  const requestSequence = useRef(0);
  const initialRange = useMemo(() => getPresetDates('180d'), []);
  const [loadError, setLoadError] = useState('');
  const [preset, setPreset] = useState<PeriodPreset>('180d');
  const [fromDate, setFromDate] = useState<string>(initialRange.from);
  const [toDate, setToDate] = useState<string>(initialRange.to);
  const [groupBy, setGroupBy] = useState<'DAY' | 'MONTH'>(
    initialRange.defaultGroupBy,
  );
  const [peakDate, setPeakDate] = useState<string>(() =>
    toInputDateString(new Date()),
  );
  const [loading, setLoading] = useState<boolean>(true);
  const [loadedKey, setLoadedKey] = useState('');
  const reportKey = [fromDate, toDate, groupBy, peakDate].join('|');
  const hasCurrentData = loadedKey === reportKey;

  const [revenueReport, setRevenueReport] =
    useState<RevenueReportResponse | null>(null);
  const [peakReport, setPeakReport] =
    useState<AttendancePeakHoursReport | null>(null);
  const [classReport, setClassReport] = useState<ClassUtilizationReport | null>(
    null,
  );
  const [trainerReport, setTrainerReport] =
    useState<TrainerPerformanceReport | null>(null);

  const handleSelectPreset = (nextPreset: Exclude<PeriodPreset, 'custom'>) => {
    setPreset(nextPreset);
    const range = getPresetDates(nextPreset);
    setFromDate(range.from);
    setToDate(range.to);
    setGroupBy(range.defaultGroupBy);
  };

  const valid = Boolean(
    fromDate &&
    toDate &&
    fromDate <= toDate &&
    (Date.parse(toDate) - Date.parse(fromDate)) / 86400000 < 366,
  );
  const fetchAnalytics = useCallback(async () => {
    if (!isAdmin || !valid) return;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    const seq = ++requestSequence.current;
    setLoading(true);
    setLoadError('');
    try {
      setLoading(true);

      const fromIso = fromDate;
      const toIso = toDate;

      const revParams = new URLSearchParams();
      if (fromIso) revParams.set('from', fromIso);
      if (toIso) revParams.set('to', toIso);
      revParams.set('groupBy', groupBy);

      const rangeParams = new URLSearchParams();
      if (fromIso) rangeParams.set('from', fromIso);
      if (toIso) rangeParams.set('to', toIso);

      const peakParams = new URLSearchParams();
      if (peakDate) peakParams.set('date', peakDate);

      const [revRes, peakRes, classRes, trainerRes] = await Promise.allSettled([
        apiClient.get<RevenueReportResponse>(
          `/reports/revenue?${revParams.toString()}`,
          { signal: controller.signal },
        ),
        apiClient.get<AttendancePeakHoursReport>(
          `/reports/attendance-peak-hours?${peakParams.toString()}`,
          { signal: controller.signal },
        ),
        apiClient.get<ClassUtilizationReport>(
          `/reports/class-utilization?${rangeParams.toString()}`,
          { signal: controller.signal },
        ),
        apiClient.get<TrainerPerformanceReport>(
          `/reports/trainer-performance?${rangeParams.toString()}`,
          { signal: controller.signal },
        ),
      ]);
      if (controller.signal.aborted || seq !== requestSequence.current) return;
      assertDataLoaded([trainerRes], false);
      assertDataLoaded([classRes], false);
      assertDataLoaded([peakRes], false);
      assertDataLoaded([revRes], false);

      if (revRes.status === 'fulfilled') setRevenueReport(revRes.value);
      if (peakRes.status === 'fulfilled') setPeakReport(peakRes.value);
      if (classRes.status === 'fulfilled') setClassReport(classRes.value);
      if (trainerRes.status === 'fulfilled') setTrainerReport(trainerRes.value);
      setLoadedKey([fromDate, toDate, groupBy, peakDate].join('|'));
    } catch {
      if (!controller.signal.aborted)
        setLoadError('Không thể tải đầy đủ dữ liệu. Vui lòng thử lại.');
    } finally {
      if (!controller.signal.aborted && seq === requestSequence.current)
        setLoading(false);
    }
  }, [fromDate, toDate, groupBy, peakDate, isAdmin, valid]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fetchAnalytics();
    }, 250);
    return () => {
      window.clearTimeout(timer);
      activeRequest.current?.abort();
    };
  }, [fetchAnalytics]);

  // Derived Revenue Analytics
  const revenueItems = useMemo(
    () => revenueReport?.items ?? [],
    [revenueReport],
  );
  const periodTotalRevenue = revenueReport?.totalRevenue ?? 0;
  const periodTotalPayments = revenueReport?.totalPayments ?? 0;

  const maxRevenueBucket = useMemo(() => {
    const rawMax = Math.max(...revenueItems.map((i) => i.revenue), 0);
    if (rawMax <= 0) return 10_000_000;
    // Round up to clean scale
    const magnitude = Math.pow(10, Math.floor(Math.log10(rawMax)));
    return Math.ceil(rawMax / magnitude) * magnitude;
  }, [revenueItems]);

  const revenueYAxisTicks = useMemo(
    () => [
      formatCompactVnd(maxRevenueBucket),
      formatCompactVnd(maxRevenueBucket * 0.75),
      formatCompactVnd(maxRevenueBucket * 0.5),
      formatCompactVnd(maxRevenueBucket * 0.25),
      '0đ',
    ],
    [maxRevenueBucket],
  );

  // Derived Peak Hours Analytics (06:00 -> 21:00)
  const hourlySlots = useMemo(() => {
    const dist = peakReport?.hourlyDistribution ?? [];
    const filtered = dist;
    if (filtered.length > 0) return filtered;
    return Array.from({ length: 24 }, (_, idx) => ({
      hour: idx,
      count: 0,
      percentage: 0,
    }));
  }, [peakReport]);

  const maxHourlyCount = useMemo(() => {
    const rawMax = Math.max(...hourlySlots.map((h) => h.count), 0);
    return Math.max(4, Math.ceil(rawMax / 4) * 4);
  }, [hourlySlots]);

  const peakYAxisTicks = useMemo(
    () => [
      maxHourlyCount,
      Math.round(maxHourlyCount * 0.75),
      Math.round(maxHourlyCount * 0.5),
      Math.round(maxHourlyCount * 0.25),
      0,
    ],
    [maxHourlyCount],
  );

  // Derived Trainer & Class Totals
  const trainerItems = useMemo(
    () => trainerReport?.items ?? [],
    [trainerReport],
  );
  const totalPtHoursInPeriod = useMemo(
    () =>
      Math.round(
        trainerItems.reduce((sum, t) => sum + t.totalTrainingHours, 0) * 10,
      ) / 10,
    [trainerItems],
  );

  const classItems = useMemo(() => classReport?.items ?? [], [classReport]);

  async function download() {
    if (!valid || loading || exporting) return;
    setExporting(true);
    try {
      const blob = await apiClient<Blob>(
        '/reports/export?' +
          new URLSearchParams({ from: fromDate, to: toDate }),
        { responseType: 'blob', skipCache: true },
      );
      const url = URL.createObjectURL(blob),
        link = document.createElement('a');
      link.href = url;
      link.download = 'aura-gym-' + fromDate + '_' + toDate + '.xlsx';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('Đã xuất báo cáo Excel.');
    } catch (error) {
      showToast(
        error instanceof Error ? error.message : 'Không thể xuất báo cáo.',
        'error',
      );
    } finally {
      setExporting(false);
    }
  }
  if (!isAdmin)
    return (
      <DataState
        loading={!user}
        error={user ? 'Bạn không có quyền xem báo cáo.' : ''}
      />
    );
  return (
    <div className="space-y-6 pb-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Báo cáo vận hành</h1>
        <button
          type="button"
          onClick={() => void download()}
          disabled={!valid || loading || exporting}
          className="rounded-xl border border-line-tint/10 px-4 py-2.5 text-sm disabled:opacity-40"
        >
          {exporting ? 'Đang xuất…' : 'Xuất Excel'}
        </button>
      </div>
      {/* 1. FILTER TOOLBAR */}
      <section className="flex flex-wrap items-center justify-between gap-4 rounded-[20px] border border-border bg-surface p-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-[12px] border border-border bg-input-surface p-1">
            {(
              [
                { id: '30d', label: '30 ngày qua' },
                { id: '90d', label: '3 tháng qua' },
                { id: '180d', label: '6 tháng qua' },
                { id: 'ytd', label: 'Năm nay' },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => handleSelectPreset(item.id)}
                className={cn(
                  'rounded-[8px] px-3 py-1.5 text-[12px] font-medium transition-colors',
                  preset === item.id
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2 rounded-[12px] border border-border bg-input-surface px-3 py-1.5">
            <Calendar className="h-3.5 w-3.5 text-muted-foreground" />
            <DateField
              value={fromDate}
              onChange={(e) => {
                setFromDate(e.target.value);
                setPreset('custom');
              }}
              aria-label="Từ ngày"
              className="bg-transparent text-[12px] text-foreground focus:outline-none"
            />
            <span className="text-[12px] text-subtle-foreground">→</span>
            <DateField
              value={toDate}
              onChange={(e) => {
                setToDate(e.target.value);
                setPreset('custom');
              }}
              aria-label="Đến ngày"
              className="bg-transparent text-[12px] text-foreground focus:outline-none"
            />
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          <Link
            href="/dashboard/audit-logs"
            className="inline-flex items-center gap-1.5 rounded-[12px] border border-border bg-input-surface px-3.5 py-2 text-[12px] font-medium text-secondary-foreground transition-colors hover:border-primary/50 hover:text-foreground"
          >
            <ShieldCheck className="h-3.5 w-3.5 text-primary" />
            <span>Nhật ký hoạt động</span>
            <ArrowUpRight className="h-3.5 w-3.5 text-muted-foreground" />
          </Link>

          <button
            type="button"
            onClick={() => void fetchAnalytics()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-[12px] border border-border bg-input-surface px-3.5 py-2 text-[12px] font-medium text-secondary-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw
              className={cn('h-3.5 w-3.5', loading && 'animate-spin')}
            />
            <span>Làm mới</span>
          </button>
        </div>
      </section>

      {!valid && (
        <p role="alert" className="text-sm text-status-warning">
          Chọn khoảng ngày hợp lệ, tối đa 366 ngày.
        </p>
      )}
      <DataState
        loading={valid && loading}
        hasData={hasCurrentData}
        error={loadError}
        onRetry={() => void fetchAnalytics()}
      />
      {valid && (!loading || hasCurrentData) && !loadError && (
        <>
          <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {[
              ['Tổng thu trong kỳ', formatVnd(periodTotalRevenue)],
              [
                'Đã hoàn trong kỳ',
                formatVnd(revenueReport?.refundedAmount ?? 0),
              ],
              [
                'Thực thu ròng',
                formatVnd(revenueReport?.netRevenue ?? periodTotalRevenue),
              ],
              ['Biên lai đã thu', periodTotalPayments.toLocaleString('vi-VN')],
            ].map(([label, value]) => (
              <div
                key={label}
                className="rounded-[22px] border border-border bg-surface p-5"
              >
                <p className="text-xs text-muted-foreground">{label}</p>
                <p className="mt-3 break-words text-2xl font-semibold tabular-nums">
                  {value}
                </p>
              </div>
            ))}
          </section>
          {(revenueReport?.unresolvedRefunds ?? 0) > 0 && (
            <p className="text-sm text-status-warning">
              Có {revenueReport?.unresolvedRefunds} khoản hoàn cũ chưa đủ thông
              tin thời điểm hoàn.
            </p>
          )}
          {/* 3. REVENUE ANALYTICS + REVENUE BY PLAN */}
          <section className="grid grid-cols-1 gap-6 xl:grid-cols-12">
            {/* Left (8 cols): Revenue Bar Chart with Real VND Y-Axis */}
            <div className="rounded-[24px] border border-border bg-surface p-6 xl:col-span-8">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h2 className="text-[17px] font-bold tracking-tight text-foreground">
                    Biểu đồ doanh thu theo phương thức thanh toán
                  </h2>
                  <p className="mt-0.5 text-[12px] text-muted-foreground">
                    Kỳ dữ liệu: {formatDateVi(fromDate)} –{' '}
                    {formatDateVi(toDate)}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-4">
                  <div className="flex items-center gap-4 text-[12px] text-muted-foreground">
                    <span className="inline-flex items-center gap-2">
                      <span className="h-2.5 w-2.5 rounded-full bg-chart-1" />
                      CK & Thẻ
                    </span>
                    <span className="inline-flex items-center gap-2">
                      <span className="h-2.5 w-2.5 rounded-full bg-foreground" />
                      Tiền mặt
                    </span>
                  </div>

                  <div className="inline-flex rounded-[10px] border border-border bg-input-surface p-0.5">
                    <button
                      type="button"
                      onClick={() => setGroupBy('MONTH')}
                      className={cn(
                        'rounded-[8px] px-2.5 py-1 text-[13px] font-medium transition-colors',
                        groupBy === 'MONTH'
                          ? 'selection-active'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      Theo Tháng
                    </button>
                    <button
                      type="button"
                      onClick={() => setGroupBy('DAY')}
                      className={cn(
                        'rounded-[8px] px-2.5 py-1 text-[13px] font-medium transition-colors',
                        groupBy === 'DAY'
                          ? 'selection-active'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      Theo Ngày
                    </button>
                  </div>
                </div>
              </div>

              {revenueItems.length === 0 ? (
                <div className="mt-6 flex h-[280px] items-center justify-center rounded-[18px] border border-dashed border-border text-[13px] text-subtle-foreground">
                  Chưa có giao dịch thanh toán nào trong khoảng thời gian đã
                  chọn.
                </div>
              ) : (
                <div className="mt-7 flex h-[280px] gap-3">
                  {/* Real VND Y-Axis */}
                  <div className="flex flex-col justify-between pb-7 text-right font-mono text-[13px] text-subtle-foreground">
                    {revenueYAxisTicks.map((tick, idx) => (
                      <span key={idx}>{tick}</span>
                    ))}
                  </div>

                  {/* Plot Area */}
                  <div className="relative flex flex-1 items-end justify-around gap-2 border-b border-l border-border px-3 pb-7">
                    {[0.25, 0.5, 0.75, 1].map((line) => (
                      <div
                        key={line}
                        style={{ bottom: `calc(${line * 100}% - 1.75rem)` }}
                        className="pointer-events-none absolute right-0 left-0 border-t border-dashed border-border"
                      />
                    ))}

                    {revenueItems.slice(-12).map((item) => {
                      const digitalAmt =
                        item.byMethod.TRANSFER + item.byMethod.CARD;
                      const cashAmt = item.byMethod.CASH;
                      const digitalPct = Math.round(
                        (digitalAmt / maxRevenueBucket) * 100,
                      );
                      const cashPct = Math.round(
                        (cashAmt / maxRevenueBucket) * 100,
                      );
                      const label = formatTimeBucketLabel(
                        item.timeBucket,
                        groupBy,
                      );

                      return (
                        <div
                          key={item.timeBucket}
                          className="group relative z-10 flex h-full flex-1 flex-col items-center justify-end"
                        >
                          {/* Hover Tooltip */}
                          <div className="pointer-events-none invisible absolute -top-2 z-20 w-44 -translate-y-full rounded-[12px] border border-border bg-input-surface p-2.5 text-[13px] shadow-xl group-hover:visible">
                            <p className="font-bold text-foreground">
                              Kỳ {item.timeBucket} ({item.paymentCount} GD)
                            </p>
                            <p className="mt-1 font-mono font-semibold text-primary">
                              Tổng: {formatVnd(item.revenue)}
                            </p>
                            <p className="mt-0.5 text-muted-foreground">
                              CK & Thẻ: {formatVnd(digitalAmt)}
                            </p>
                            <p className="text-muted-foreground">
                              Tiền mặt: {formatVnd(cashAmt)}
                            </p>
                          </div>

                          {/* Value label above bar */}
                          <span className="mb-1.5 font-mono text-[13px] font-medium text-muted-foreground">
                            {formatCompactVnd(item.revenue)}
                          </span>

                          <div className="flex h-[82%] w-full max-w-[30px] flex-col justify-end overflow-hidden rounded-t-[8px] bg-muted/50">
                            {cashPct > 0 && (
                              <div
                                style={{ height: `${Math.max(4, cashPct)}%` }}
                                className="w-full bg-foreground transition-all duration-300"
                              />
                            )}
                            {digitalPct > 0 && (
                              <div
                                style={{
                                  height: `${Math.max(4, digitalPct)}%`,
                                }}
                                className="w-full bg-chart-1 transition-all duration-300"
                              />
                            )}
                          </div>

                          <span className="absolute -bottom-6 font-mono text-[13px] font-medium text-muted-foreground">
                            {label}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Right (4 cols): Revenue Breakdown by Membership Plan */}
            <div className="flex flex-col justify-between rounded-[24px] border border-border bg-surface p-6 xl:col-span-4">
              <div>
                <div className="flex items-center justify-between">
                  <h2 className="text-[17px] font-bold tracking-tight text-foreground">
                    Cơ cấu doanh thu theo gói tập
                  </h2>
                  <Award className="h-4 w-4 text-primary" />
                </div>
                <p className="mt-0.5 text-[12px] text-muted-foreground">
                  Tỷ trọng đóng góp của từng gói dịch vụ trong kỳ
                </p>

                <div className="mt-5 space-y-4">
                  {!revenueReport?.byPlan ||
                  revenueReport.byPlan.length === 0 ? (
                    <div className="rounded-[16px] border border-dashed border-border py-12 text-center text-[12px] text-subtle-foreground">
                      Chưa có dữ liệu doanh thu theo gói tập trong kỳ này.
                    </div>
                  ) : (
                    revenueReport.byPlan.map((plan) => {
                      const sharePct =
                        periodTotalRevenue > 0
                          ? Math.round(
                              (plan.revenue / periodTotalRevenue) * 1000,
                            ) / 10
                          : 0;
                      return (
                        <div
                          key={plan.planId}
                          className="rounded-[16px] border border-border bg-input-surface p-3.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-[13px] font-bold text-foreground">
                              {plan.planName}
                            </span>
                            <span className="shrink-0 font-mono text-[12px] font-bold text-primary">
                              {formatVnd(plan.revenue)}
                            </span>
                          </div>
                          <div className="mt-1.5 flex items-center justify-between text-[13px] text-muted-foreground">
                            <span>{plan.count} biên lai đã thu</span>
                            <span className="font-mono">{sharePct}%</span>
                          </div>
                          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                            <div
                              style={{ width: `${Math.min(100, sharePct)}%` }}
                              className="h-full rounded-full bg-chart-1"
                            />
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          </section>

          {/* 4. PEAK CHECK-IN HOURS DISTRIBUTION (00:00 - 23:00) */}
          <section className="rounded-[24px] border border-border bg-surface p-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/15 text-primary">
                  <Clock className="h-4 w-4" />
                </div>
                <div>
                  <h2 className="text-[17px] font-bold tracking-tight text-foreground">
                    Phân bổ lưu lượng vào cổng theo khung giờ (00:00 – 23:00)
                  </h2>
                  <p className="text-[12px] text-muted-foreground">
                    Thống kê số lượt quẹt thẻ hợp lệ theo từng khung giờ trong
                    ngày
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-2 rounded-[12px] border border-border bg-input-surface px-3 py-1.5 text-[12px]">
                  <span className="text-muted-foreground">
                    Tổng lượt vào cổng:
                  </span>
                  <strong className="font-mono text-foreground">
                    {peakReport?.totalCheckins ?? 0} lượt
                  </strong>
                </div>

                <div className="flex items-center gap-2 rounded-[12px] border border-border bg-input-surface px-3 py-1.5 text-[12px]">
                  <span className="text-muted-foreground">Khung giờ đỉnh:</span>
                  <strong className="font-mono text-primary">
                    {peakReport?.peakHour !== null &&
                    peakReport?.peakHour !== undefined
                      ? `${String(peakReport.peakHour).padStart(2, '0')}:00`
                      : 'Chưa có'}
                  </strong>
                </div>

                <div className="flex items-center gap-2 rounded-[12px] border border-border bg-input-surface px-3 py-1.5">
                  <span className="text-[13px] text-muted-foreground">
                    Ngày khảo sát:
                  </span>
                  <DateField
                    value={peakDate}
                    onChange={(e) => setPeakDate(e.target.value)}
                    aria-label="Ngày khảo sát giờ cao điểm"
                    className="bg-transparent text-[12px] text-foreground focus:outline-none"
                  />
                </div>
              </div>
            </div>

            <div className="mt-7 flex h-[230px] gap-3">
              {/* Dynamic Check-in Count Y-Axis */}
              <div className="flex flex-col justify-between pb-6 text-right font-mono text-[13px] text-subtle-foreground">
                {peakYAxisTicks.map((tick, idx) => (
                  <span key={idx}>{tick}</span>
                ))}
              </div>

              <div className="relative flex flex-1 items-end justify-between gap-2 border-b border-l border-border px-3 pb-6">
                {[0.25, 0.5, 0.75, 1].map((line) => (
                  <div
                    key={line}
                    style={{ bottom: `calc(${line * 100}% - 1.5rem)` }}
                    className="pointer-events-none absolute right-0 left-0 border-t border-dashed border-border"
                  />
                ))}

                {hourlySlots.map((slot) => {
                  const heightPct = Math.round(
                    (slot.count / maxHourlyCount) * 100,
                  );
                  const isPeak =
                    peakReport?.peakHour !== null &&
                    slot.hour === peakReport?.peakHour &&
                    slot.count > 0;

                  return (
                    <div
                      key={slot.hour}
                      className="group relative z-10 flex h-full flex-1 flex-col items-center justify-end"
                    >
                      {slot.count > 0 && (
                        <span
                          className={cn(
                            'mb-1 font-mono text-[13px] font-bold',
                            isPeak ? 'text-primary' : 'text-muted-foreground',
                          )}
                        >
                          {slot.count}
                        </span>
                      )}

                      <div className="flex h-[85%] w-full max-w-[26px] items-end rounded-t-[6px] bg-muted/50">
                        <div
                          style={{
                            height:
                              slot.count > 0
                                ? `${Math.max(6, heightPct)}%`
                                : '0%',
                          }}
                          className={cn(
                            'w-full rounded-t-[6px] transition-all duration-300',
                            isPeak
                              ? 'bg-chart-1 dark:shadow-[0_0_14px_rgba(255,85,0,0.4)]'
                              : 'bg-surface-hover group-hover:bg-chart-1/75',
                          )}
                        />
                      </div>

                      <span className="absolute -bottom-5 font-mono text-[13px] text-subtle-foreground">
                        {String(slot.hour).padStart(2, '0')}h
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>

          {/* 5. DETAILED ANALYTICS TABLES: TRAINER PERFORMANCE & CLASS UTILIZATION */}
          <section className="grid grid-cols-1 gap-6 xl:grid-cols-12">
            {/* Left (6 cols): Trainer Performance Table */}
            <div className="rounded-[24px] border border-border bg-surface p-6 xl:col-span-6">
              <div className="mb-4 flex items-center justify-between">
                <div>
                  <h2 className="text-[17px] font-bold tracking-tight text-foreground">
                    Bảng hiệu suất HLV lớp nhóm
                  </h2>
                  <p className="text-[12px] text-muted-foreground">
                    Số buổi dạy hoàn thành và tổng giờ huấn luyện thực tế trong
                    kỳ
                  </p>
                </div>
                <Link
                  href="/dashboard/trainer"
                  className="text-[12px] font-medium text-primary hover:underline"
                >
                  Xem đội ngũ HLV
                </Link>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full min-w-[480px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-border">
                      <th className="pb-3 text-[13px] font-medium text-subtle-foreground">
                        Huấn luyện viên
                      </th>
                      <th className="pb-3 text-[13px] font-medium text-subtle-foreground">
                        Chuyên môn
                      </th>
                      <th className="pb-3 text-right text-[13px] font-medium text-subtle-foreground">
                        Ca hoàn thành
                      </th>
                      <th className="pb-3 text-right text-[13px] font-medium text-subtle-foreground">
                        Giờ huấn luyện
                      </th>
                      <th className="pb-3 text-right text-[13px] font-medium text-subtle-foreground">
                        Tỷ trọng
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {trainerItems.length === 0 ? (
                      <tr>
                        <td
                          colSpan={5}
                          className="py-12 text-center text-[13px] text-subtle-foreground"
                        >
                          Chưa có ca lớp nhóm hoàn thành trong kỳ báo cáo.
                        </td>
                      </tr>
                    ) : (
                      trainerItems.map((tr) => {
                        const sharePct =
                          totalPtHoursInPeriod > 0
                            ? Math.round(
                                (tr.totalTrainingHours / totalPtHoursInPeriod) *
                                  100,
                              )
                            : 0;
                        return (
                          <tr
                            key={tr.trainerId}
                            className="transition-colors hover:bg-muted/60"
                          >
                            <td className="py-3.5">
                              <div className="flex items-center gap-2.5">
                                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/15 font-mono text-[13px] font-bold text-primary">
                                  {getInitials(tr.trainerName)}
                                </span>
                                <span className="text-[13px] font-semibold text-foreground">
                                  {tr.trainerName}
                                </span>
                              </div>
                            </td>
                            <td className="py-3.5 text-[12px] text-muted-foreground">
                              {tr.specialization ?? 'Strength & Conditioning'}
                            </td>
                            <td className="py-3.5 text-right font-mono text-[12px] font-semibold text-foreground">
                              {tr.completedSessionsCount} buổi
                            </td>
                            <td className="py-3.5 text-right font-mono text-[12px] font-semibold text-status-success">
                              {tr.totalTrainingHours} giờ
                            </td>
                            <td className="py-3.5 text-right font-mono text-[12px] text-muted-foreground">
                              {sharePct}%
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Right (6 cols): Group Class Utilization Table */}
            <div className="rounded-[24px] border border-border bg-surface p-6 xl:col-span-6">
              <div className="mb-4 flex items-center justify-between">
                <div>
                  <h2 className="text-[17px] font-bold tracking-tight text-foreground">
                    Tỷ lệ lấp đầy các ca lớp học nhóm
                  </h2>
                  <p className="text-[12px] text-muted-foreground">
                    Đối chiếu số chỗ đặt thực tế so với sức chứa phòng tập
                  </p>
                </div>
                <Link
                  href="/dashboard/schedule"
                  className="text-[12px] font-medium text-primary hover:underline"
                >
                  Xem lịch lớp học
                </Link>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full min-w-[480px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-border">
                      <th className="pb-3 text-[13px] font-medium text-subtle-foreground">
                        Lớp học & HLV
                      </th>
                      <th className="pb-3 text-[13px] font-medium text-subtle-foreground">
                        Thời gian ca học
                      </th>
                      <th className="pb-3 text-right text-[13px] font-medium text-subtle-foreground">
                        Sĩ số
                      </th>
                      <th className="pb-3 text-right text-[13px] font-medium text-subtle-foreground">
                        Mức lấp đầy
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {classItems.length === 0 ? (
                      <tr>
                        <td
                          colSpan={4}
                          className="py-12 text-center text-[13px] text-subtle-foreground"
                        >
                          Chưa có ca học nhóm nào diễn ra trong khoảng thời gian
                          đã chọn.
                        </td>
                      </tr>
                    ) : (
                      classItems.slice(0, 10).map((item) => (
                        <tr
                          key={item.scheduleId}
                          className="transition-colors hover:bg-muted/60"
                        >
                          <td className="py-3.5">
                            <p className="text-[13px] font-semibold text-foreground">
                              {item.className}
                            </p>
                            <p className="text-[13px] text-muted-foreground">
                              HLV: {item.instructorName}
                            </p>
                          </td>
                          <td className="py-3.5 font-mono text-[12px] text-muted-foreground">
                            {formatDateTimeVi(item.startTime)}
                          </td>
                          <td className="py-3.5 text-right font-mono text-[12px] font-semibold text-foreground">
                            {item.bookedCount}/{item.capacity} chỗ
                          </td>
                          <td className="py-3.5 text-right">
                            <div className="inline-flex items-center gap-2">
                              <div className="h-1.5 w-16 overflow-hidden rounded-full bg-surface-hover">
                                <div
                                  style={{
                                    width: `${Math.min(100, item.utilizationRate)}%`,
                                  }}
                                  className={cn(
                                    'h-full rounded-full',
                                    item.utilizationRate >= 80
                                      ? 'bg-chart-1'
                                      : item.utilizationRate >= 50
                                        ? 'bg-emerald-400'
                                        : 'bg-amber-400',
                                  )}
                                />
                              </div>
                              <span className="w-11 font-mono text-[12px] font-bold text-foreground">
                                {item.utilizationRate}%
                              </span>
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
