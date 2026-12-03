'use client';
import { useToast } from '@/components/ui/toast';
import { DateField } from '@/components/shared/date-field';
import { MemberCombobox } from '@/components/shared/member-combobox';
import type { MemberLookupItem } from '@gym/contracts';

import { staffDate } from '@/lib/staff-date';

import { formatDurationVi, formatDateVi } from '@/lib/formatters';

import { DataState, assertDataLoaded } from '@/components/shared/data-state';

import { ModalFrame } from '@/components/ui/modal-frame';

import { useState, useEffect, useCallback, useRef } from 'react';
import {
  Plus,
  Search,
  ChevronDown,
  Snowflake,
  RotateCcw,
  Check,
  X,
  Clock,
  CheckCircle2,
} from 'lucide-react';
import {
  FreezeStatus,
  SubscriptionStatus,
  type PaginatedFreezesResponse,
  type PaginatedSubscriptionsResponse,
  type SubscriptionDetail,
  type SubscriptionFreezeDetail,
} from '@gym/contracts';
import { cn } from '@/lib/utils';
import { apiClient, ApiClientError } from '@/services/api-client';
import { TablePagination } from '@/components/shared/table-pagination';

const PAGE_SIZE = 10;

interface FreezeRequestRecord {
  id: string;
  memberCode: string;
  memberName: string;
  plan: string;
  durationDays: number;
  dateRange: string;
  reason: string;
  status:
    | 'Pending Review'
    | 'Currently Frozen'
    | 'Restored Early'
    | 'Scheduled'
    | 'Rejected';
}

interface ActiveSubOption {
  subscriptionId: string;
  memberName: string;
  memberCode: string;
  planName: string;
  freezesUsed: number;
}

function formatShortDate(iso: string): string {
  return formatDateVi(iso);
}

export default function StaffFreezesPage() {
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<
    | 'ALL'
    | 'Pending Review'
    | 'Currently Frozen'
    | 'Restored Early'
    | 'Scheduled'
    | 'Rejected'
  >('ALL');
  const [currentPage, setCurrentPage] = useState(1);
  const [freezeTotal, setFreezeTotal] = useState(0);
  const [freezeStats, setFreezeStats] = useState({
    pending: 0,
    frozen: 0,
    restored: 0,
  });
  const freezeLoadSeq = useRef(0);

  const [freezeRequests, setFreezeRequests] = useState<
    ReadonlyArray<FreezeRequestRecord>
  >([]);
  const [activeSubOptions, setActiveSubOptions] = useState<
    ReadonlyArray<ActiveSubOption>
  >([]);
  const { showToast } = useToast();
  const setFeedbackBanner = useCallback(
    (message: string | null) => {
      if (message)
        showToast(
          message,
          /^Đã|thành công/i.test(message) ? 'success' : 'error',
        );
    },
    [showToast],
  );
  const [confirmRejectId, setConfirmRejectId] = useState<string | null>(null);

  // Create Freeze Modal
  const [createFreezeOpen, setCreateFreezeOpen] = useState(false);
  const [freezeMember, setFreezeMember] = useState<MemberLookupItem | null>(
    null,
  );
  const [selectedSubId, setSelectedSubId] = useState('');
  const [freezeStart, setFreezeStart] = useState(() => staffDate());
  const [freezeDays, setFreezeDays] = useState(14);
  const [freezeReason, setFreezeReason] = useState(
    'Đi công tác xa / Nghỉ dưỡng phục hồi sức khỏe',
  );
  const [isSubmitting, setIsSubmitting] = useState(false);
  const hasLoadedRef = useRef(false);
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    if (query.get('action') !== 'create' || !query.get('subscriptionId'))
      return;
    const timer = window.setTimeout(() => {
      void apiClient<SubscriptionDetail>(
        `/subscriptions/${query.get('subscriptionId')}`,
      )
        .then((sub) =>
          apiClient<MemberLookupItem>(`/members/lookup/${sub.memberId}`),
        )
        .then(setFreezeMember)
        .catch(() =>
          setFeedbackBanner('Không thể tải hội viên. Vui lòng chọn lại.'),
        );
      setSelectedSubId(query.get('subscriptionId') ?? '');
      setCreateFreezeOpen(true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [setFeedbackBanner]);

  const loadFreezes = useCallback(async () => {
    const loadSeq = ++freezeLoadSeq.current;
    if (!hasLoadedRef.current) {
      setLoading(true);
    }
    setLoadError('');
    try {
      const [subsRes, freezesRes, statsRes] = await Promise.allSettled([
        freezeMember
          ? apiClient.get<PaginatedSubscriptionsResponse>(
              `/subscriptions?limit=100&status=ACTIVE&paymentStatus=PAID&memberId=${encodeURIComponent(freezeMember?.id ?? '')}`,
            )
          : Promise.resolve({
              data: [],
              meta: { total: 0, totalPages: 0, page: 1, limit: 100 },
            }),
        apiClient.get<PaginatedFreezesResponse>(
          `/freezes?limit=${PAGE_SIZE}&page=${currentPage}&search=${encodeURIComponent(searchQuery)}${statusFilter === 'ALL' ? '' : `&phase=${encodeURIComponent(statusFilter)}`}`,
        ),
        apiClient.get<{ pending: number; frozen: number; restored: number }>(
          '/freezes/statistics',
        ),
      ]);
      if (loadSeq !== freezeLoadSeq.current) return;
      assertDataLoaded([statsRes], false);
      if (statsRes.status === 'fulfilled') setFreezeStats(statsRes.value);
      if (freezesRes.status === 'fulfilled')
        setFreezeTotal(freezesRes.value.meta.total);
      if (freezesRes.status === 'fulfilled')
        setCurrentPage((previous) =>
          Math.min(previous, Math.max(1, freezesRes.value.meta.totalPages)),
        );
      assertDataLoaded([freezesRes], false);
      assertDataLoaded([subsRes], false);

      const rawSubs: SubscriptionDetail[] =
        subsRes.status === 'fulfilled' ? subsRes.value.data : [];
      const rawFreezes: SubscriptionFreezeDetail[] =
        freezesRes.status === 'fulfilled' ? freezesRes.value.data : [];

      const freezeCountBySub = new Map<string, number>();
      for (const frz of rawFreezes) {
        if (
          frz.status === FreezeStatus.APPROVED ||
          frz.status === FreezeStatus.COMPLETED
        ) {
          freezeCountBySub.set(
            frz.subscriptionId,
            (freezeCountBySub.get(frz.subscriptionId) || 0) + 1,
          );
        }
      }

      const activeSubs = rawSubs
        .filter((s) => s.effectiveStatus === SubscriptionStatus.ACTIVE)
        .map((s) => ({
          subscriptionId: s.id,
          memberName: s.member.fullName,
          memberCode: s.member.memberCode,
          planName: `${s.plan.name} (${formatDurationVi(s.plan.durationDays)})`,
          freezesUsed: s.freezeCount ?? freezeCountBySub.get(s.id) ?? 0,
        }));

      setActiveSubOptions(activeSubs);
      const firstEligible =
        activeSubs.find((s) => s.freezesUsed < 2) ?? activeSubs[0];
      setSelectedSubId((previous) =>
        activeSubs.some((sub) => sub.subscriptionId === previous)
          ? previous
          : (firstEligible?.subscriptionId ?? ''),
      );

      if (freezesRes.status === 'fulfilled') {
        setFreezeRequests(
          rawFreezes.map((frz) => ({
            id: frz.id,
            memberCode: frz.subscription?.memberCode || 'MEM-00000000',
            memberName: frz.subscription?.memberName || 'Hội viên',
            plan: frz.subscription?.planName || 'Gói hội viên',
            durationDays: frz.freezeDays,
            dateRange: `${formatShortDate(frz.startsAt)} – ${formatShortDate(frz.endsAt)}`,
            reason: frz.reason || 'Yêu cầu bảo lưu gói tập',
            status:
              frz.status === FreezeStatus.REQUESTED
                ? 'Pending Review'
                : frz.status === FreezeStatus.REJECTED
                  ? 'Rejected'
                  : frz.restoredAt || frz.status === FreezeStatus.COMPLETED
                    ? 'Restored Early'
                    : new Date(frz.startsAt).getTime() > Date.now()
                      ? 'Scheduled'
                      : 'Currently Frozen',
          })),
        );
      }
      hasLoadedRef.current = true;
    } catch {
      if (loadSeq !== freezeLoadSeq.current) return;
      setLoadError('Không thể tải đầy đủ dữ liệu. Vui lòng thử lại.');
    } finally {
      if (loadSeq === freezeLoadSeq.current) setLoading(false);
    }
  }, [currentPage, searchQuery, statusFilter, freezeMember]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadFreezes();
    }, 250);
    return () => window.clearTimeout(timer);
  }, [loadFreezes]);

  const handleCreateFreeze = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSubId) return;
    const clampedDays = Math.min(60, Math.max(7, freezeDays));
    const startObj = new Date(`${freezeStart}T00:00:00+07:00`);
    const endObj = new Date(
      startObj.getTime() + clampedDays * 24 * 60 * 60 * 1000,
    );
    const selOpt = activeSubOptions.find(
      (o) => o.subscriptionId === selectedSubId,
    );

    setIsSubmitting(true);
    try {
      await apiClient.post(`/subscriptions/${selectedSubId}/freezes`, {
        startsAt: startObj.toISOString(),
        endsAt: endObj.toISOString(),
        reason: freezeReason.trim(),
        autoApprove: true,
      });
      setFeedbackBanner(
        `Đã bảo lưu gói tập của ${selOpt?.memberName ?? 'hội viên'} (${clampedDays} ngày). Thời gian bảo lưu có hiệu lực theo ngày đã chọn.`,
      );
      setCreateFreezeOpen(false);
      await loadFreezes();
    } catch (err) {
      setFeedbackBanner(
        err instanceof ApiClientError
          ? err.message
          : 'Không thể tạo phiếu bảo lưu cho gói tập này.',
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleUnfreeze = async (freezeId: string, memberName: string) => {
    try {
      await apiClient.post(`/freezes/${freezeId}/unfreeze`);
      setFeedbackBanner(
        `Đã mở lại gói tập cho ${memberName} và cộng bù số ngày đã bảo lưu vào hạn sử dụng.`,
      );
      await loadFreezes();
    } catch (err) {
      setFeedbackBanner(
        err instanceof ApiClientError
          ? err.message
          : `Không thể mở lại gói tập cho ${memberName}.`,
      );
    }
  };

  const handleApproveFreeze = async (freezeId: string, memberName: string) => {
    try {
      await apiClient.post(`/freezes/${freezeId}/approve`);
      setFeedbackBanner(`Đã duyệt yêu cầu bảo lưu của hội viên ${memberName}.`);
      await loadFreezes();
    } catch (err) {
      setFeedbackBanner(
        err instanceof ApiClientError
          ? err.message
          : `Không thể duyệt bảo lưu cho ${memberName}.`,
      );
    }
  };

  const handleRejectFreeze = async (freezeId: string, memberName: string) => {
    try {
      await apiClient.post(`/freezes/${freezeId}/reject`, {
        reason: 'Từ chối yêu cầu bảo lưu sau khi kiểm tra tại quầy lễ tân',
      });
      setConfirmRejectId(null);
      setFeedbackBanner(`Đã từ chối yêu cầu bảo lưu của ${memberName}.`);
      await loadFreezes();
    } catch (err) {
      setConfirmRejectId(null);
      setFeedbackBanner(
        err instanceof ApiClientError
          ? err.message
          : `Không thể từ chối yêu cầu bảo lưu của ${memberName}.`,
      );
    }
  };

  const pendingReviewCount = freezeStats.pending;
  const currentlyFrozenCount = freezeStats.frozen;
  const restoredCount = freezeStats.restored;
  const totalPages = Math.max(1, Math.ceil(freezeTotal / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const paginatedFreezes = freezeRequests;

  if (loading || loadError)
    return (
      <div className="space-y-6">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-foreground sm:text-[28px]">
              Bảo lưu Gói tập
            </h1>
          </div>
          <button
            type="button"
            onClick={() => {
              setFeedbackBanner(null);
              setCreateFreezeOpen(true);
            }}
            className="inline-flex h-10 items-center gap-2 self-start rounded-xl bg-primary px-4 text-[13px] font-semibold text-primary-foreground shadow-[0_8px_20px_rgba(255,85,0,0.25)] transition-colors hover:bg-primary-hover sm:self-auto"
          >
            <Plus className="h-4 w-4" />
            Tạo phiếu bảo lưu
          </button>
        </div>
        <DataState
          loading={loading}
          error={loadError}
          variant="table"
          onRetry={() => void loadFreezes()}
        />
      </div>
    );

  return (
    <div className="space-y-6">
      {/* Header & Single Primary CTA */}
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-foreground sm:text-[28px]">
            Bảo lưu Gói tập
          </h1>
        </div>

        <button
          type="button"
          onClick={() => {
            setFeedbackBanner(null);
            setCreateFreezeOpen(true);
          }}
          className="inline-flex h-10 items-center gap-2 self-start rounded-xl bg-primary px-4 text-[13px] font-semibold text-primary-foreground shadow-[0_8px_20px_rgba(255,85,0,0.25)] transition-colors hover:bg-primary-hover sm:self-auto"
        >
          <Plus className="h-4 w-4" />
          Tạo phiếu bảo lưu
        </button>
      </div>

      {/* Row 1: 3 Dedicated Freeze KPI Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="rounded-2xl border border-line-tint/[0.06] bg-surface p-5">
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-medium text-muted-foreground">
              Đơn chờ xét duyệt
            </span>
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-amber-500/15 text-status-warning">
              <Clock className="h-4 w-4" />
            </span>
          </div>
          <p className="mt-3 font-display text-2xl font-bold tabular-nums text-foreground">
            {pendingReviewCount}
          </p>
          <p className="mt-1 text-[13px] text-subtle-foreground">
            Yêu cầu bảo lưu từ hội viên cần xử lý
          </p>
        </div>

        <div className="rounded-2xl border border-line-tint/[0.06] bg-surface p-5">
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-medium text-muted-foreground">
              Gói đang bảo lưu
            </span>
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary/15 text-primary">
              <Snowflake className="h-4 w-4" />
            </span>
          </div>
          <p className="mt-3 font-display text-2xl font-bold tabular-nums text-primary">
            {currentlyFrozenCount}
          </p>
          <p className="mt-1 text-[13px] text-subtle-foreground">
            Đang tạm khóa cổng Check-in (7–60 ngày)
          </p>
        </div>

        <div className="rounded-2xl border border-line-tint/[0.06] bg-surface p-5">
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-medium text-muted-foreground">
              Đã mở lại &amp; Cộng bù hạn
            </span>
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-500/15 text-status-success">
              <CheckCircle2 className="h-4 w-4" />
            </span>
          </div>
          <p className="mt-3 font-display text-2xl font-bold tabular-nums text-foreground">
            {restoredCount}
          </p>
          <p className="mt-1 text-[13px] text-subtle-foreground">
            Tự động cộng bù số ngày nghỉ vào hạn gói
          </p>
        </div>
      </div>

      {/* Main Card for Subscription Freezes (7-60 Days) */}
      <div className="rounded-2xl border border-line-tint/[0.06] bg-surface p-6">
        <div className="mb-6 flex flex-col justify-between gap-4 lg:flex-row lg:items-center">
          <div className="relative flex-1 max-w-xl">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-subtle-foreground" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setCurrentPage(1);
              }}
              placeholder="Tìm theo họ tên, gói tập hoặc lý do bảo lưu..."
              className="h-10 w-full rounded-xl border border-line-tint/[0.08] bg-muted pl-10 pr-4 text-[13px] text-foreground placeholder-subtle-foreground focus:border-primary focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center gap-3 tabular-nums">
            <div className="relative">
              <select
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(
                    e.target.value as
                      | 'ALL'
                      | 'Pending Review'
                      | 'Currently Frozen'
                      | 'Restored Early',
                  );
                  setCurrentPage(1);
                }}
                aria-label="Lọc trạng thái bảo lưu"
                className="h-10 appearance-none rounded-xl border border-line-tint/[0.08] bg-muted pl-4 pr-9 text-[13px] text-secondary-foreground focus:border-primary focus:outline-none"
              >
                <option value="ALL">Tất cả trạng thái</option>
                <option value="Pending Review">Chờ duyệt</option>
                <option value="Currently Frozen">Đang bảo lưu</option>
                <option value="Scheduled">Đã duyệt, chờ bắt đầu</option>
                <option value="Rejected">Đã từ chối</option>
                <option value="Restored Early">Đã mở lại</option>
              </select>
              <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle-foreground" />
            </div>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-line-tint/[0.06] text-[13px] font-semibold uppercase tracking-wider text-subtle-foreground">
                <th className="pb-3.5">Hội viên</th>
                <th className="pb-3.5">Gói tập</th>
                <th className="pb-3.5">Thời gian bảo lưu</th>
                <th className="pb-3.5">Số ngày</th>
                <th className="pb-3.5">Lý do</th>
                <th className="pb-3.5">Trạng thái</th>
                <th className="pb-3.5 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-tint/[0.05] text-[13px]">
              {paginatedFreezes.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="py-8 text-center text-[13px] text-subtle-foreground"
                  >
                    Không tìm thấy yêu cầu bảo lưu nào khớp bộ lọc.
                  </td>
                </tr>
              ) : (
                paginatedFreezes.map((frz) => (
                  <tr
                    key={frz.id}
                    className="transition-colors hover:bg-foreground/[0.02]"
                  >
                    <td className="py-3.5">
                      <p className="font-semibold text-foreground">
                        {frz.memberName}
                      </p>
                      <p className="font-mono text-[13px] text-subtle-foreground">
                        {frz.memberCode}
                      </p>
                    </td>
                    <td className="py-3.5 text-secondary-foreground">
                      {frz.plan}
                    </td>
                    <td className="py-3.5 tabular-nums text-secondary-foreground">
                      {frz.dateRange}
                    </td>
                    <td className="py-3.5 font-semibold tabular-nums text-foreground">
                      {frz.durationDays} ngày
                    </td>
                    <td className="py-3.5 text-muted-foreground">
                      {frz.reason}
                    </td>
                    <td className="py-3.5">
                      <span
                        className={cn(
                          'inline-flex rounded-full border px-2.5 py-0.5 text-[13px] font-medium',
                          frz.status === 'Pending Review'
                            ? 'border-amber-500/40 bg-amber-500/10 text-status-warning'
                            : frz.status === 'Restored Early'
                              ? 'border-emerald-500/40 bg-emerald-500/10 text-status-success'
                              : 'border-primary/40 bg-primary/10 text-primary',
                        )}
                      >
                        {frz.status === 'Pending Review'
                          ? 'Chờ duyệt'
                          : frz.status === 'Restored Early'
                            ? 'Đã mở lại'
                            : frz.status === 'Rejected'
                              ? 'Đã từ chối'
                              : frz.status === 'Scheduled'
                                ? 'Chờ bắt đầu'
                                : 'Đang bảo lưu'}
                      </span>
                    </td>
                    <td className="py-3.5 text-right">
                      {frz.status === 'Pending Review' ? (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              void handleApproveFreeze(frz.id, frz.memberName)
                            }
                            className="inline-flex h-7 items-center gap-1 rounded-lg bg-emerald-500/15 px-2.5 text-[13px] font-semibold text-status-success hover:bg-emerald-500/25"
                          >
                            <Check className="h-3 w-3" />
                            Duyệt
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (confirmRejectId === frz.id) {
                                void handleRejectFreeze(frz.id, frz.memberName);
                              } else {
                                setConfirmRejectId(frz.id);
                                window.setTimeout(() => {
                                  setConfirmRejectId((prev) =>
                                    prev === frz.id ? null : prev,
                                  );
                                }, 3000);
                              }
                            }}
                            aria-label="Từ chối bảo lưu"
                            className={cn(
                              'inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[13px] font-semibold transition-colors',
                              confirmRejectId === frz.id
                                ? 'border-red-700 bg-red-700 text-white'
                                : 'border-red-500/25 bg-red-500/10 text-status-danger hover:bg-red-500/20',
                            )}
                          >
                            <X className="h-3 w-3" />
                            {confirmRejectId === frz.id
                              ? 'Xác nhận?'
                              : 'Từ chối'}
                          </button>
                        </div>
                      ) : frz.status === 'Currently Frozen' ||
                        frz.status === 'Scheduled' ? (
                        <button
                          type="button"
                          onClick={() =>
                            void handleUnfreeze(frz.id, frz.memberName)
                          }
                          className="inline-flex items-center gap-1 rounded-lg border border-line-tint/[0.08] bg-muted px-2.5 py-1 text-[13px] font-medium text-secondary-foreground hover:border-line-tint/20"
                        >
                          <RotateCcw className="h-3 w-3 text-primary" />
                          Mở lại &amp; Cộng bù hạn
                        </button>
                      ) : (
                        <span className="text-[13px] text-subtle-foreground">
                          {frz.status === 'Rejected'
                            ? 'Đã từ chối'
                            : 'Đã mở lại'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <TablePagination
          totalItems={freezeTotal}
          pageSize={PAGE_SIZE}
          currentPage={safePage}
          onPageChange={setCurrentPage}
          itemLabel="phiếu bảo lưu"
        />
      </div>

      {/* Modal: Create Freeze Plan (7–60 Days) */}
      {createFreezeOpen && (
        <ModalFrame
          onClose={() => setCreateFreezeOpen(false)}
          labelledBy="app-dashboard-staff-freezes-page-heading-0"
          maxWidthClassName="max-w-md"
        >
          <div className="w-full max-w-md rounded-2xl border border-line-tint/10 bg-surface p-6 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3
                className="text-base font-bold text-foreground"
                id="app-dashboard-staff-freezes-page-heading-0"
              >
                Tạo phiếu bảo lưu gói tập (7–60 ngày)
              </h3>
              <button
                type="button"
                onClick={() => setCreateFreezeOpen(false)}
                className="text-muted-foreground hover:text-foreground"
                aria-label="Đóng"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-1 text-[13px] text-muted-foreground">
              Chọn hội viên đang hoạt động để tạm khóa cổng và bảo lưu thời hạn
              gói
            </p>
            <form onSubmit={handleCreateFreeze} className="mt-4 space-y-3.5">
              <MemberCombobox
                value={freezeMember}
                disabled={isSubmitting}
                onChange={(member) => {
                  setFreezeMember(member);
                  setSelectedSubId('');
                  setActiveSubOptions([]);
                }}
              />
              {freezeMember && (
                <div>
                  <label
                    htmlFor="freeze-subscription"
                    className="mb-1 block text-sm text-muted-foreground"
                  >
                    Gói tập
                  </label>
                  <select
                    id="freeze-subscription"
                    value={selectedSubId}
                    onChange={(event) => setSelectedSubId(event.target.value)}
                    className="h-10 w-full rounded-xl border border-line-tint/10 bg-muted px-3 text-sm text-foreground"
                  >
                    <option value="">Chọn gói đủ điều kiện bảo lưu</option>
                    {activeSubOptions.map((option) => (
                      <option
                        key={option.subscriptionId}
                        value={option.subscriptionId}
                        disabled={option.freezesUsed >= 2}
                      >
                        {option.planName} · Đã bảo lưu {option.freezesUsed}/2
                        lần
                      </option>
                    ))}
                  </select>
                  {activeSubOptions.length === 0 && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Không có gói đang tập đủ điều kiện bảo lưu.
                    </p>
                  )}
                </div>
              )}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-[13px] font-medium text-secondary-foreground">
                    Ngày bắt đầu nghỉ
                  </label>
                  <DateField
                    required
                    value={freezeStart}
                    onChange={(e) => setFreezeStart(e.target.value)}
                    aria-label="Ngày bắt đầu nghỉ"
                    className="h-10 w-full rounded-xl border border-line-tint/10 bg-muted px-3 text-[13px] tabular-nums text-foreground focus:border-primary focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[13px] font-medium text-secondary-foreground">
                    Số ngày (7–60 ngày)
                  </label>
                  <input
                    type="number"
                    min={7}
                    max={60}
                    required
                    value={freezeDays}
                    onChange={(e) => setFreezeDays(Number(e.target.value))}
                    aria-label="Số ngày bảo lưu"
                    className="h-10 w-full rounded-xl border border-line-tint/10 bg-muted px-3 text-[13px] tabular-nums text-foreground focus:border-primary focus:outline-none"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-[13px] font-medium text-secondary-foreground">
                  Lý do bảo lưu
                </label>
                <input
                  type="text"
                  required
                  value={freezeReason}
                  onChange={(e) => setFreezeReason(e.target.value)}
                  aria-label="Lý do bảo lưu"
                  className="h-10 w-full rounded-xl border border-line-tint/10 bg-muted px-3 text-[13px] text-foreground focus:border-primary focus:outline-none"
                />
              </div>

              {(() => {
                const clamped = Math.min(60, Math.max(7, freezeDays || 7));
                const sObj = new Date(`${freezeStart}T00:00:00`);
                const eObj = new Date(sObj.getTime() + clamped * 86400000);
                const selOpt = activeSubOptions.find(
                  (o) => o.subscriptionId === selectedSubId,
                );
                return (
                  <div className="rounded-xl border border-line-tint/[0.08] bg-muted p-3 text-[13px]">
                    <div className="flex items-center justify-between text-muted-foreground">
                      <span>Kỳ hạn tạm khóa cổng</span>
                      <span className="font-mono text-[13px] tabular-nums text-secondary-foreground">
                        {formatDateVi(sObj)} – {formatDateVi(eObj)}
                      </span>
                    </div>
                    <div className="mt-2 flex items-center justify-between border-t border-line-tint/[0.06] pt-2">
                      <span className="text-muted-foreground">
                        Cộng bù hạn gói khi mở lại
                      </span>
                      <span className="font-semibold tabular-nums text-primary">
                        +{clamped} ngày
                        {selOpt ? ` • Lần ${selOpt.freezesUsed + 1}/2` : ''}
                      </span>
                    </div>
                  </div>
                );
              })()}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setCreateFreezeOpen(false)}
                  className="h-9 rounded-xl border border-line-tint/10 px-4 text-[13px] font-semibold text-secondary-foreground"
                >
                  Đóng
                </button>
                <button
                  type="submit"
                  disabled={
                    isSubmitting ||
                    !selectedSubId ||
                    (activeSubOptions.find(
                      (o) => o.subscriptionId === selectedSubId,
                    )?.freezesUsed ?? 0) >= 2
                  }
                  className="h-9 rounded-xl bg-primary px-4 text-[13px] font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
                >
                  Xác nhận bảo lưu
                </button>
              </div>
            </form>
          </div>
        </ModalFrame>
      )}
    </div>
  );
}
