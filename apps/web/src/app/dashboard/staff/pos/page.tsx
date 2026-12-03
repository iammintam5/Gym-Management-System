'use client';
import { useQuery } from '@tanstack/react-query';
import { LoadingSkeleton } from '@/components/shared/loading-skeleton';
import { DateField } from '@/components/shared/date-field';
import { useToast } from '@/components/ui/toast';
import { MemberCombobox } from '@/components/shared/member-combobox';

import { RefundPaymentModal } from '@/features/payments/refund-payment-modal';
import { MemberQuickView } from '@/features/members/member-quick-view';

import { staffDate } from '@/lib/staff-date';

import {
  stableStaffRequestKey,
  type StaffRequestKey,
} from '@/lib/staff-request-key';

import { PaymentStatusBadge } from '@/components/shared/domain-status-badge';

import {
  formatVnd,
  formatDurationVi,
  formatDateVi,
  formatDateTimeVi,
} from '@/lib/formatters';

import { ModalFrame } from '@/components/ui/modal-frame';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Receipt,
  Check,
  Eye,
  X,
  UserPlus,
  Search,
  ChevronDown,
  Printer,
  RotateCcw,
} from 'lucide-react';
import {
  PaymentStatus,
  SubscriptionStatus,
  UserRole,
  type MembershipPlanDetail,
  type PaginatedMembershipPlansResponse,
  type PaginatedPaymentsResponse,
  type PaymentReceipt,
  type PaymentRecordDetail,
  type SubscriptionDetail,
} from '@gym/contracts';
import { useAuthStore } from '@/stores/auth-store';
import { DataState } from '@/components/shared/data-state';
import { apiClient, ApiClientError } from '@/services/api-client';
import { formatReceiptNumber } from '@/lib/utils';
import { MemberOnboardingModal } from '@/features/members/member-onboarding-modal';
import { TablePagination } from '@/components/shared/table-pagination';

const PAGE_SIZE = 10;

interface ReceiptRow {
  isLegacyPt: boolean;
  id: string;
  memberId: string;
  receiptNo: string;
  memberCode: string;
  memberName: string;
  planName: string;
  methodCode: 'CASH' | 'TRANSFER' | 'CARD';
  methodLabel: string;
  amount: string;
  status: 'Paid' | 'Pending' | 'Refunded';
  createdAt: string;
}

function mapMethodLabel(method: string | null): string {
  if (method === 'TRANSFER') return 'Chuyển khoản';
  if (method === 'CARD') return 'Thẻ POS';
  return 'Tiền mặt';
}

function normalizeMethodCode(
  method: string | null,
): 'CASH' | 'TRANSFER' | 'CARD' {
  if (method === 'TRANSFER') return 'TRANSFER';
  if (method === 'CARD') return 'CARD';
  return 'CASH';
}

export default function StaffPosCashierPage() {
  const { user } = useAuthStore();
  const isAdmin = Boolean(user?.roles?.includes(UserRole.ADMIN));
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [receipts, setReceipts] = useState<ReadonlyArray<ReceiptRow>>([]);
  const { showToast } = useToast();
  const setFeedbackMsg = (message: string) => {
    if (message)
      showToast(message, /^Đã|thành công/i.test(message) ? 'success' : 'error');
  };

  // Toolbar Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [filtersReady, setFiltersReady] = useState(false);
  const [methodFilter, setMethodFilter] = useState<'ALL' | 'CASH' | 'TRANSFER'>(
    'ALL',
  );
  const [statusFilter, setStatusFilter] = useState<
    'ALL' | 'Paid' | 'Pending' | 'Refunded'
  >('ALL');
  const [currentPage, setCurrentPage] = useState(1);
  const [receiptTotal, setReceiptTotal] = useState(0);
  const posLoadSeq = useRef(0);

  // Member & Plan options for New Subscription Receipt Modal (`POST /subscriptions`)
  const [memberOptions, setMemberOptions] = useState<
    ReadonlyArray<{
      id: string;
      code: string;
      name: string;
      phone?: string | null;
    }>
  >([]);
  const [planOptions, setPlanOptions] = useState<
    ReadonlyArray<{
      id: string;
      name: string;
      price: number;
      durationDays: number;
    }>
  >([]);

  // Modal 0: All-in-One Member Onboarding
  const [onboardingModalOpen, setOnboardingModalOpen] = useState(false);
  const [rawActivePlans, setRawActivePlans] = useState<
    ReadonlyArray<MembershipPlanDetail>
  >([]);

  // Modal 1: New Subscription Sale & Receipt (`POST /subscriptions`)
  const posRequestKey = useRef<StaffRequestKey | null>(null);
  const [quickViewMemberId, setQuickViewMemberId] = useState<string | null>(
    null,
  );
  const [posModalOpen, setPosModalOpen] = useState(false);
  const [posMemberId, setPosMemberId] = useState('');
  const [posPlanSelection, setPosPlanSelection] = useState<{
    memberId: string;
    planId: string;
  } | null>(null);
  const posMemberHistory = useQuery({
    queryKey: ['pos-member-plan', posMemberId, posModalOpen],
    enabled: posModalOpen && Boolean(posMemberId),
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => ({
      memberId: posMemberId,
      subscriptions: await apiClient.get<SubscriptionDetail[]>(
        '/members/' + posMemberId + '/subscriptions',
        { signal, skipCache: true },
      ),
    }),
  });
  const previousSubscription =
    posMemberHistory.data?.memberId === posMemberId
      ? posMemberHistory.data.subscriptions
          .filter(
            (subscription) =>
              subscription.effectiveStatus !== SubscriptionStatus.CANCELLED &&
              subscription.paymentStatus !== PaymentStatus.REFUNDED,
          )
          .sort(
            (a, b) =>
              new Date(b.createdAt).getTime() -
                new Date(a.createdAt).getTime() ||
              new Date(b.startDate).getTime() -
                new Date(a.startDate).getTime() ||
              a.id.localeCompare(b.id),
          )[0]
      : undefined;
  const previousPlanAvailable = planOptions.some(
    (plan) => plan.id === previousSubscription?.planId,
  );
  const manuallySelectedPlan = posPlanSelection?.memberId === posMemberId;
  const posPlanId = manuallySelectedPlan
    ? planOptions.some((plan) => plan.id === posPlanSelection.planId)
      ? posPlanSelection.planId
      : ''
    : previousPlanAvailable
      ? previousSubscription!.planId
      : '';
  const posHistoryError = Boolean(posMemberId) && posMemberHistory.isError;
  const posHistoryLoading =
    Boolean(posMemberId) &&
    !posHistoryError &&
    (posMemberHistory.isPending ||
      posMemberHistory.data?.memberId !== posMemberId);
  const [posActivationMode, setPosActivationMode] = useState<
    'TODAY' | 'SCHEDULED'
  >('TODAY');
  const [posStartDate, setPosStartDate] = useState(() => staffDate());
  const [posMethod, setPosMethod] = useState<'CASH' | 'TRANSFER'>('TRANSFER');
  const [posNote, setPosNote] = useState('');
  const [posSubmitting, setPosSubmitting] = useState(false);

  // Modal 2: View Official Receipt (`GET /payments/:id/receipt`)
  const [viewingReceipt, setViewingReceipt] = useState<PaymentReceipt | null>(
    null,
  );

  // Modal 3: Refund Payment (`POST /payments/:id/refund` — Admin only)
  const [refundTarget, setRefundTarget] = useState<ReceiptRow | null>(null);
  const hasLoadedRef = useRef(false);
  const [profileMemberId, setProfileMemberId] = useState('');

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const query = new URLSearchParams(window.location.search);
      setProfileMemberId(query.get('memberId') ?? '');
      setSearchQuery(query.get('search') ?? '');
      setDebouncedSearch(query.get('search') ?? '');
      setFiltersReady(true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const [catalogRetry, setCatalogRetry] = useState(0);

  useEffect(() => {
    if (!(posModalOpen || onboardingModalOpen)) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setCatalogLoading(true);
      setCatalogError('');
      void apiClient
        .get<PaginatedMembershipPlansResponse>('/membership-plans?limit=50', {
          signal: controller.signal,
          skipCache: true,
        })
        .then((result) => {
          if (controller.signal.aborted) return;
          const activePlans = result.data.filter((plan) => plan.isActive);
          setRawActivePlans(activePlans);
          setPlanOptions(
            activePlans.map((plan) => ({
              id: plan.id,
              name:
                plan.name + ' (' + formatDurationVi(plan.durationDays) + ')',
              price: plan.price,
              durationDays: plan.durationDays,
            })),
          );
        })
        .catch(() => {
          if (!controller.signal.aborted)
            setCatalogError('Không thể tải gói tập. Vui lòng thử lại.');
        })
        .finally(() => {
          if (!controller.signal.aborted) setCatalogLoading(false);
        });
    }, 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [posModalOpen, onboardingModalOpen, catalogRetry]);

  useEffect(() => {
    if (!filtersReady || searchQuery === debouncedSearch) return;
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchQuery);
      setCurrentPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchQuery, debouncedSearch, filtersReady]);
  const loadPosData = useCallback(
    async (signal?: AbortSignal) => {
      const loadSeq = ++posLoadSeq.current;
      if (!hasLoadedRef.current) setLoading(true);
      setLoadError('');
      const query = new URLSearchParams({
        limit: String(PAGE_SIZE),
        page: String(currentPage),
        search: debouncedSearch,
      });
      if (profileMemberId) query.set('memberId', profileMemberId);
      if (methodFilter !== 'ALL') query.set('method', methodFilter);
      if (statusFilter !== 'ALL')
        query.set('status', statusFilter.toUpperCase());
      try {
        const result = await apiClient<PaginatedPaymentsResponse>(
          '/payments?' + query,
          { signal, skipCache: true },
        );
        if (signal?.aborted || loadSeq !== posLoadSeq.current) return;
        const data = result.data;
        setReceiptTotal(result.meta.total);
        setCurrentPage((previous) =>
          Math.min(previous, Math.max(1, result.meta.totalPages)),
        );
        setReceipts(
          data.map((p: PaymentRecordDetail) => ({
            id: p.id,
            receiptNo: formatReceiptNumber(p.id, p.confirmedAt ?? p.createdAt),
            memberCode: p.memberCode,
            memberName: p.memberFullName,
            memberId: p.memberId,
            isLegacyPt: Boolean(p.ptPurchase),
            planName:
              p.subscription?.planName ??
              p.ptPurchase?.packageName ??
              'Gói hội viên',
            methodCode: normalizeMethodCode(p.method),
            methodLabel: mapMethodLabel(p.method),
            amount: formatVnd(p.amount),
            status:
              p.status === PaymentStatus.PAID
                ? 'Paid'
                : p.status === PaymentStatus.REFUNDED
                  ? 'Refunded'
                  : 'Pending',
            createdAt: formatDateTimeVi(p.createdAt),
          })),
        );
        hasLoadedRef.current = true;
      } catch {
        if (!signal?.aborted && loadSeq === posLoadSeq.current)
          setLoadError('Không thể tải biên lai. Vui lòng thử lại.');
      } finally {
        if (!signal?.aborted && loadSeq === posLoadSeq.current)
          setLoading(false);
      }
    },
    [currentPage, debouncedSearch, methodFilter, statusFilter, profileMemberId],
  );

  useEffect(() => {
    if (!filtersReady) return;
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => void loadPosData(controller.signal),
      0,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [loadPosData, filtersReady]);

  const handleCreatePosSubscription = async () => {
    if (
      !posMemberId ||
      !posPlanId ||
      posSubmitting ||
      catalogLoading ||
      posHistoryLoading ||
      posHistoryError ||
      catalogError
    )
      return;
    const selMember = memberOptions.find((m) => m.id === posMemberId);
    if (!selMember) {
      setFeedbackMsg('Vui lòng chọn lại hội viên từ kết quả tìm kiếm.');
      return;
    }
    setPosSubmitting(true);

    const payload = {
      memberId: posMemberId,
      planId: posPlanId,
      startDate:
        posActivationMode === 'SCHEDULED' && posStartDate
          ? new Date(`${posStartDate}T00:00:00+07:00`).toISOString()
          : undefined,
      paymentMethod: posMethod,
      paymentStatus: PaymentStatus.PAID,
      note: posNote || 'Đăng ký & thu tiền trực tiếp tại quầy lễ tân',
    };

    try {
      await apiClient<SubscriptionDetail>('/subscriptions', {
        method: 'POST',
        body: JSON.stringify({
          ...payload,
          idempotencyKey: stableStaffRequestKey(posRequestKey, payload),
        }),
      });

      posRequestKey.current = null;
      await loadPosData();
      setPosModalOpen(false);
      setPosNote('');
      setPosActivationMode('TODAY');
      setFeedbackMsg(
        `Đã tạo gói tập và xuất biên lai cho hội viên ${selMember?.name ?? ''}.`,
      );
    } catch (err) {
      setFeedbackMsg(
        err instanceof ApiClientError
          ? err.message
          : 'Không thể tạo gói tập và xuất biên lai.',
      );
    } finally {
      setPosSubmitting(false);
    }
  };

  const handleConfirmPaid = async (rec: ReceiptRow) => {
    try {
      await apiClient(`/payments/${rec.id}/confirm`, {
        method: 'POST',
        body: JSON.stringify({
          method: rec.methodCode === 'CARD' ? 'TRANSFER' : rec.methodCode,
        }),
      });
      await loadPosData();
      setFeedbackMsg(`Đã xác nhận thu tiền cho biên lai ${rec.receiptNo}.`);
    } catch (err) {
      setFeedbackMsg(
        err instanceof ApiClientError
          ? err.message
          : 'Không thể xác nhận thanh toán.',
      );
    }
  };

  const handleOpenReceiptModal = async (rec: ReceiptRow) => {
    try {
      const detail = await apiClient<PaymentReceipt>(
        `/payments/${rec.id}/receipt`,
      );
      setViewingReceipt(detail);
    } catch (err) {
      setFeedbackMsg(
        err instanceof ApiClientError
          ? err.message
          : 'Biên lai chính thức chỉ khả dụng cho các giao dịch đã thu tiền.',
      );
    }
  };

  const totalPages = Math.max(1, Math.ceil(receiptTotal / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const paginatedReceipts = receipts;

  if (loading || loadError)
    return (
      <div className="space-y-6">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-foreground sm:text-[28px]">
              Thu ngân
            </h1>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 self-start sm:self-auto">
            <button
              type="button"
              onClick={() => setOnboardingModalOpen(true)}
              className="inline-flex h-10 items-center gap-2 rounded-xl border border-line-tint/15 bg-muted px-4 text-[13px] font-semibold text-foreground transition-colors hover:border-primary hover:bg-foreground/[0.04]"
            >
              <UserPlus className="h-4 w-4 text-primary" />
              Đăng ký hội viên mới
            </button>
            <button
              type="button"
              onClick={() => {
                setFeedbackMsg('');
                setPosModalOpen(true);
              }}
              className="inline-flex h-10 items-center gap-2 rounded-xl bg-primary px-4 text-[13px] font-semibold text-primary-foreground shadow-[0_8px_20px_rgba(255,85,0,0.25)] transition-colors hover:bg-primary-hover"
            >
              <Receipt className="h-4 w-4" />
              Bán gói / Gia hạn
            </button>
          </div>
        </div>
        <DataState
          loading={loading}
          error={loadError}
          variant="dashboard"
          onRetry={() => void loadPosData()}
        />
      </div>
    );

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-foreground sm:text-[28px]">
            Thu ngân
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 self-start sm:self-auto">
          <button
            type="button"
            onClick={() => setOnboardingModalOpen(true)}
            className="inline-flex h-10 items-center gap-2 rounded-xl border border-line-tint/15 bg-muted px-4 text-[13px] font-semibold text-foreground transition-colors hover:border-primary hover:bg-foreground/[0.04]"
          >
            <UserPlus className="h-4 w-4 text-primary" />
            Đăng ký hội viên mới
          </button>

          <button
            type="button"
            onClick={() => {
              setFeedbackMsg('');
              setPosModalOpen(true);
            }}
            className="inline-flex h-10 items-center gap-2 rounded-xl bg-primary px-4 text-[13px] font-semibold text-primary-foreground shadow-[0_8px_20px_rgba(255,85,0,0.25)] transition-colors hover:bg-primary-hover"
          >
            <Receipt className="h-4 w-4" />
            Bán gói / Gia hạn
          </button>
        </div>
      </div>

      {profileMemberId && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line-tint/10 px-4 py-3 text-sm text-secondary-foreground">
          <button
            type="button"
            onClick={() => setQuickViewMemberId(profileMemberId)}
            className="hover:text-primary"
          >
            Đang lọc thanh toán theo hội viên · Xem hồ sơ
          </button>
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => {
              setProfileMemberId('');
              setSearchQuery('');
              setDebouncedSearch('');
              setCurrentPage(1);
              window.history.replaceState(null, '', '/dashboard/staff/pos');
            }}
          >
            Xóa lọc hội viên
          </button>
        </div>
      )}

      {/* Payment receipts */}
      <div className="rounded-2xl border border-line-tint/[0.06] bg-surface p-6">
        {/* Search & Filters Toolbar */}
        <div className="mb-6 flex flex-col justify-between gap-4 lg:flex-row lg:items-center">
          <div className="relative flex-1 max-w-xl">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-subtle-foreground" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
              }}
              placeholder="Tìm theo mã biên lai REC-..., tên hoặc mã hội viên..."
              className="h-10 w-full rounded-xl border border-line-tint/[0.08] bg-muted pl-10 pr-4 text-[13px] text-foreground placeholder-subtle-foreground focus:border-primary focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="relative">
              <select
                value={methodFilter}
                onChange={(e) => {
                  setMethodFilter(
                    e.target.value as 'ALL' | 'CASH' | 'TRANSFER',
                  );
                  setCurrentPage(1);
                }}
                aria-label="Lọc theo hình thức thanh toán"
                className="h-10 appearance-none rounded-xl border border-line-tint/[0.08] bg-muted pl-4 pr-9 text-[13px] text-secondary-foreground focus:border-primary focus:outline-none"
              >
                <option value="ALL">Tất cả hình thức</option>
                <option value="CASH">Tiền mặt</option>
                <option value="TRANSFER">Chuyển khoản</option>
              </select>
              <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle-foreground" />
            </div>

            <div className="relative">
              <select
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(
                    e.target.value as 'ALL' | 'Paid' | 'Pending' | 'Refunded',
                  );
                  setCurrentPage(1);
                }}
                aria-label="Lọc theo trạng thái thanh toán"
                className="h-10 appearance-none rounded-xl border border-line-tint/[0.08] bg-muted pl-4 pr-9 text-[13px] text-secondary-foreground focus:border-primary focus:outline-none"
              >
                <option value="ALL">Tất cả trạng thái</option>
                <option value="Paid">Đã thu tiền</option>
                <option value="Pending">Chờ xác nhận</option>
                <option value="Refunded">Đã hoàn tiền</option>
              </select>
              <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle-foreground" />
            </div>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-line-tint/[0.06] text-[13px] font-semibold uppercase tracking-wider text-subtle-foreground">
                <th className="pb-3.5">Mã biên lai</th>
                <th className="pb-3.5">Hội viên</th>
                <th className="pb-3.5">Gói đăng ký</th>
                <th className="pb-3.5">Hình thức</th>
                <th className="pb-3.5">Số tiền</th>
                <th className="pb-3.5">Trạng thái</th>
                <th className="pb-3.5">Thời gian tạo</th>
                <th className="pb-3.5 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-tint/[0.05] text-[13px]">
              {paginatedReceipts.length === 0 ? (
                <tr>
                  <td
                    colSpan={8}
                    className="py-8 text-center text-[13px] text-subtle-foreground"
                  >
                    Không tìm thấy biên lai nào khớp bộ lọc.
                  </td>
                </tr>
              ) : (
                paginatedReceipts.map((rec) => (
                  <tr
                    key={rec.id}
                    className="transition-colors hover:bg-foreground/[0.02]"
                  >
                    <td className="py-3.5 font-mono font-semibold text-foreground">
                      {rec.receiptNo}
                    </td>
                    <td className="py-3.5">
                      <p className="font-semibold text-foreground">
                        <button
                          type="button"
                          onClick={() => setQuickViewMemberId(rec.memberId)}
                          aria-label={`Xem nhanh hội viên ${rec.memberName}`}
                          className="text-left hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-primary"
                        >
                          {rec.memberName}
                        </button>
                      </p>
                      <p className="font-mono text-[13px] text-subtle-foreground">
                        {rec.memberCode}
                      </p>
                    </td>
                    <td className="py-3.5 text-secondary-foreground">
                      {rec.planName}
                    </td>
                    <td className="py-3.5">
                      <span className="rounded bg-foreground/[0.06] px-2.5 py-0.5 text-[13px] text-secondary-foreground">
                        {rec.methodLabel}
                      </span>
                    </td>
                    <td className="py-3.5 font-semibold tabular-nums text-primary">
                      {rec.amount}
                    </td>
                    <td className="py-3.5">
                      <PaymentStatusBadge
                        status={
                          rec.status === 'Paid'
                            ? PaymentStatus.PAID
                            : rec.status === 'Refunded'
                              ? PaymentStatus.REFUNDED
                              : PaymentStatus.PENDING
                        }
                      />
                    </td>
                    <td className="py-3.5 tabular-nums text-muted-foreground">
                      {rec.createdAt}
                    </td>
                    <td className="py-3.5 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        {rec.status === 'Pending' && !rec.isLegacyPt && (
                          <button
                            type="button"
                            onClick={() => void handleConfirmPaid(rec)}
                            className="inline-flex h-7 items-center gap-1 rounded-lg bg-emerald-500/15 px-2.5 text-[13px] font-semibold text-status-success hover:bg-emerald-500/25"
                          >
                            <Check className="h-3 w-3" />
                            Xác nhận thu
                          </button>
                        )}
                        {isAdmin &&
                          rec.status === 'Paid' &&
                          !rec.isLegacyPt && (
                            <button
                              type="button"
                              onClick={() => setRefundTarget(rec)}
                              className="inline-flex h-7 items-center gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 text-[13px] font-semibold text-status-warning hover:bg-amber-500/20"
                            >
                              <RotateCcw className="h-3 w-3" />
                              Hoàn tiền
                            </button>
                          )}
                        <button
                          type="button"
                          onClick={() => void handleOpenReceiptModal(rec)}
                          className="inline-flex h-7 items-center gap-1 rounded-lg border border-line-tint/[0.08] bg-muted px-2.5 text-[13px] text-secondary-foreground hover:border-line-tint/20 hover:text-foreground"
                        >
                          <Eye className="h-3 w-3" />
                          Biên lai
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <TablePagination
          totalItems={receiptTotal}
          pageSize={PAGE_SIZE}
          currentPage={safePage}
          onPageChange={setCurrentPage}
          itemLabel="biên lai"
        />
      </div>

      {/* Modal 1: New Subscription Receipt */}
      {posModalOpen && (
        <ModalFrame
          onClose={() => setPosModalOpen(false)}
          labelledBy="app-dashboard-staff-pos-page-heading-0"
          maxWidthClassName="max-w-md"
        >
          <div className="flex h-[min(680px,90dvh)] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-line-tint/[0.08] bg-surface p-6 shadow-2xl">
            <div className="flex shrink-0 items-center justify-between border-b border-line-tint/[0.06] pb-4">
              <div>
                <h2
                  className="text-base font-bold text-foreground"
                  id="app-dashboard-staff-pos-page-heading-0"
                >
                  Bán gói tập &amp; Xuất biên lai
                </h2>
                <p className="text-[13px] text-muted-foreground">
                  Đăng ký gói mới hoặc gia hạn nối tiếp trực tiếp tại quầy
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPosModalOpen(false)}
                className="rounded-lg p-1 text-muted-foreground hover:text-foreground"
                aria-label="Đóng"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 min-h-0 flex-1 space-y-3.5 overflow-y-auto">
              {catalogError && (
                <p role="alert" className="text-sm text-status-warning">
                  {catalogError}{' '}
                  <button
                    type="button"
                    className="underline"
                    onClick={() => setCatalogRetry((value) => value + 1)}
                  >
                    Thử lại
                  </button>
                </p>
              )}

              <MemberCombobox
                value={
                  memberOptions.find((member) => member.id === posMemberId)
                    ? {
                        id: posMemberId,
                        fullName: memberOptions.find(
                          (member) => member.id === posMemberId,
                        )!.name,
                        phone:
                          memberOptions.find(
                            (member) => member.id === posMemberId,
                          )!.phone ?? null,
                      }
                    : null
                }
                disabled={posSubmitting}
                onChange={(member) => {
                  setPosPlanSelection(null);
                  setPosMemberId(member?.id ?? '');
                  setMemberOptions(
                    member
                      ? [
                          {
                            id: member.id,
                            name: member.fullName,
                            code: '',
                            phone: member.phone,
                          },
                        ]
                      : [],
                  );
                }}
              />
              <div>
                <label className="block text-[13px] font-medium text-muted-foreground">
                  Gói tập đăng ký
                </label>
                <div
                  className="relative mt-1 h-10"
                  aria-busy={catalogLoading || posHistoryLoading}
                >
                  <div
                    className={
                      catalogLoading || posHistoryLoading ? 'invisible' : ''
                    }
                  >
                    <select
                      value={posPlanId}
                      onChange={(e) =>
                        setPosPlanSelection({
                          memberId: posMemberId,
                          planId: e.target.value,
                        })
                      }
                      disabled={
                        !posMemberId ||
                        catalogLoading ||
                        posHistoryLoading ||
                        posHistoryError ||
                        posSubmitting
                      }
                      aria-busy={catalogLoading || posHistoryLoading}
                      aria-label="Gói tập đăng ký"
                      className="h-10 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3 text-[13px] text-foreground focus:border-primary focus:outline-none"
                    >
                      <option value="" disabled>
                        {posHistoryLoading
                          ? 'Đang tải gói đã đăng ký…'
                          : 'Chọn gói tập'}
                      </option>
                      {planOptions.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} — {formatVnd(p.price)}
                        </option>
                      ))}
                    </select>
                  </div>
                  {(catalogLoading || posHistoryLoading) && (
                    <div className="absolute inset-0">
                      <LoadingSkeleton variant="field" />
                    </div>
                  )}
                </div>
                {posHistoryError && (
                  <p role="alert" className="mt-2 text-xs text-status-danger">
                    Không thể tải gói trước của hội viên.{' '}
                    <button
                      type="button"
                      onClick={() => void posMemberHistory.refetch()}
                      className="underline"
                    >
                      Thử lại
                    </button>
                  </p>
                )}
                {!catalogLoading &&
                  !posHistoryLoading &&
                  !posHistoryError &&
                  previousSubscription &&
                  !previousPlanAvailable &&
                  !manuallySelectedPlan && (
                    <p className="mt-2 text-xs text-muted-foreground">
                      Gói trước đã ngừng bán. Vui lòng chọn gói khác.
                    </p>
                  )}
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-[13px] font-medium text-muted-foreground">
                    Chế độ kích hoạt gói
                  </label>
                  <select
                    value={posActivationMode}
                    onChange={(e) =>
                      setPosActivationMode(
                        e.target.value as 'TODAY' | 'SCHEDULED',
                      )
                    }
                    aria-label="Chế độ kích hoạt gói"
                    className="mt-1 h-9 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3 text-[13px] text-foreground focus:border-primary focus:outline-none"
                  >
                    <option value="TODAY">Tập ngay hôm nay</option>
                    <option value="SCHEDULED">Hẹn ngày bắt đầu</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[13px] font-medium text-muted-foreground">
                    Hình thức thanh toán
                  </label>
                  <select
                    value={posMethod}
                    onChange={(e) =>
                      setPosMethod(e.target.value as 'CASH' | 'TRANSFER')
                    }
                    aria-label="Hình thức thanh toán"
                    className="mt-1 h-9 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3 text-[13px] text-foreground focus:border-primary focus:outline-none"
                  >
                    <option value="TRANSFER">Chuyển khoản ngân hàng</option>
                    <option value="CASH">Tiền mặt tại quầy</option>
                  </select>
                </div>
              </div>

              {posActivationMode === 'SCHEDULED' && (
                <div>
                  <label className="block text-[13px] font-medium text-muted-foreground">
                    Ngày bắt đầu gói tập
                  </label>
                  <DateField
                    value={posStartDate}
                    onChange={(e) => setPosStartDate(e.target.value)}
                    aria-label="Ngày bắt đầu gói tập"
                    className="mt-1 h-9 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3 text-[13px] tabular-nums text-foreground focus:border-primary focus:outline-none"
                  />
                </div>
              )}

              <div>
                <label className="block text-[13px] font-medium text-muted-foreground">
                  Ghi chú thu ngân
                </label>
                <input
                  type="text"
                  value={posNote}
                  onChange={(e) => setPosNote(e.target.value)}
                  placeholder="Ghi chú biên lai (không bắt buộc)..."
                  className="mt-1 h-9 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3 text-[13px] text-foreground focus:border-primary focus:outline-none"
                />
              </div>

              {(() => {
                const selPlan = rawActivePlans.find((p) => p.id === posPlanId);
                if (!selPlan)
                  return (
                    <div className="flex min-h-24 items-center rounded-xl border border-line-tint/[0.08] bg-muted p-3.5 text-[13px] text-muted-foreground">
                      Chọn gói để xem thời hạn và số tiền thu.
                    </div>
                  );
                const startIso =
                  posActivationMode === 'SCHEDULED' && posStartDate
                    ? posStartDate
                    : staffDate();
                const startObj = new Date(`${startIso}T00:00:00+07:00`);
                const endObj = new Date(
                  startObj.getTime() + selPlan.durationDays * 86400000,
                );
                const startStr = formatDateVi(startObj);
                const endStr = formatDateVi(endObj);

                return (
                  <div className="rounded-xl border border-line-tint/[0.08] bg-muted p-3.5 text-[13px]">
                    <div className="flex items-center justify-between text-muted-foreground">
                      <span>
                        Thời hạn dự kiến (
                        {formatDurationVi(selPlan.durationDays)})
                      </span>
                      <span className="font-mono text-[13px] tabular-nums text-secondary-foreground">
                        {startStr} – {endStr}
                      </span>
                    </div>
                    <div className="mt-2.5 flex items-center justify-between border-t border-line-tint/[0.06] pt-2.5">
                      <span className="font-semibold text-secondary-foreground">
                        Tổng tiền thu tại quầy
                      </span>
                      <span className="font-display text-lg font-bold tabular-nums text-primary">
                        {formatVnd(selPlan.price)}
                      </span>
                    </div>
                  </div>
                );
              })()}
            </div>

            <div className="mt-4 flex shrink-0 items-center justify-end gap-2 border-t border-border pt-4">
              <button
                type="button"
                onClick={() => setPosModalOpen(false)}
                className="h-9 rounded-xl border border-line-tint/[0.08] bg-muted px-4 text-[13px] font-medium text-secondary-foreground"
              >
                Huỷ
              </button>
              <button
                type="button"
                disabled={
                  posSubmitting ||
                  !posMemberId ||
                  !posPlanId ||
                  catalogLoading ||
                  Boolean(catalogError) ||
                  posHistoryLoading ||
                  posHistoryError
                }
                onClick={() => void handleCreatePosSubscription()}
                className="h-9 rounded-xl bg-primary px-4 text-[13px] font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
              >
                {posSubmitting
                  ? 'Đang xuất biên lai...'
                  : 'Xác nhận & Xuất biên lai'}
              </button>
            </div>
          </div>
        </ModalFrame>
      )}

      {/* Modal 2: Digital Receipt Snapshot */}
      {viewingReceipt && (
        <ModalFrame
          onClose={() => setViewingReceipt(null)}
          labelledBy="app-dashboard-staff-pos-page-heading-3"
          maxWidthClassName="max-w-md"
        >
          <div className="w-full max-w-md rounded-2xl border border-line-tint/[0.08] bg-surface p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-line-tint/[0.06] pb-4">
              <div>
                <span className="font-mono text-[13px] font-bold text-primary">
                  {viewingReceipt.receiptNumber}
                </span>
                <h2
                  className="text-base font-bold text-foreground"
                  id="app-dashboard-staff-pos-page-heading-3"
                >
                  Biên lai thu tiền chính thức
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setViewingReceipt(null)}
                className="rounded-lg p-1 text-muted-foreground hover:text-foreground"
                aria-label="Đóng"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-2.5 rounded-xl border border-line-tint/[0.06] bg-muted p-4 text-[13px]">
              <div className="flex justify-between">
                <span className="text-muted-foreground">Hội viên</span>
                <span className="font-semibold text-foreground">
                  {viewingReceipt.member.fullName} (
                  <span className="font-mono">
                    {viewingReceipt.member.memberCode}
                  </span>
                  )
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Gói tập đăng ký</span>
                <span className="font-semibold text-foreground">
                  {viewingReceipt.ptPurchase?.packageName ??
                    viewingReceipt.subscription.planName}
                </span>
              </div>
              {viewingReceipt.ptPurchase && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Buổi PT</span>
                  <span className="text-secondary-foreground">
                    {viewingReceipt.ptPurchase.sessionCount} buổi ·{' '}
                    {viewingReceipt.ptPurchase.sessionMinutes} phút/buổi
                  </span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-muted-foreground">Thời điểm thu</span>
                <span className="text-secondary-foreground">
                  {formatDateTimeVi(viewingReceipt.confirmedAt)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">
                  Hình thức thanh toán
                </span>
                <span className="text-secondary-foreground">
                  {mapMethodLabel(viewingReceipt.method)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Thu ngân xác nhận</span>
                <span className="text-secondary-foreground">
                  {viewingReceipt.cashier.fullName}
                </span>
              </div>
              <div className="flex justify-between border-t border-line-tint/[0.06] pt-2.5">
                <span className="font-semibold text-secondary-foreground">
                  Tổng thanh toán
                </span>
                <span className="font-display text-base font-bold tabular-nums text-primary">
                  {formatVnd(viewingReceipt.amount)}
                </span>
              </div>
            </div>

            {viewingReceipt.status === PaymentStatus.REFUNDED && (
              <div className="mt-4 border-t border-line-tint/10 pt-4 text-sm text-secondary-foreground">
                <p className="font-semibold text-status-warning">
                  Đã hoàn tiền
                </p>
                {viewingReceipt.refund ? (
                  <dl className="mt-2 space-y-1">
                    <div>
                      <dt className="inline text-muted-foreground">
                        Tổng hoàn cho gói:{' '}
                      </dt>
                      <dd className="inline">
                        {formatVnd(viewingReceipt.refund.amount)}
                      </dd>
                    </div>
                    <div>
                      <dt className="inline text-muted-foreground">
                        Trả qua:{' '}
                      </dt>
                      <dd className="inline">
                        {mapMethodLabel(viewingReceipt.refund.method)}
                      </dd>
                    </div>
                    {viewingReceipt.refund.reference && (
                      <div>
                        <dt className="inline text-muted-foreground">
                          Mã giao dịch:{' '}
                        </dt>
                        <dd className="inline break-all">
                          {viewingReceipt.refund.reference}
                        </dd>
                      </div>
                    )}
                    <div>
                      <dt className="inline text-muted-foreground">
                        Thời điểm:{' '}
                      </dt>
                      <dd className="inline">
                        {formatDateTimeVi(viewingReceipt.refund.refundedAt)}
                      </dd>
                    </div>
                    <div>
                      <dt className="inline text-muted-foreground">Lý do: </dt>
                      <dd className="inline break-words">
                        {viewingReceipt.refund.reason}
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <p className="mt-1 text-muted-foreground">
                    Giao dịch cũ chưa có thông tin xác nhận chi hoàn.
                  </p>
                )}
              </div>
            )}

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-line-tint/[0.08] bg-muted px-4 text-[13px] font-medium text-secondary-foreground hover:border-line-tint/20"
              >
                <Printer className="h-3.5 w-3.5 text-primary" />
                In Bill / Biên lai
              </button>
              <button
                type="button"
                onClick={() => setViewingReceipt(null)}
                className="h-9 rounded-xl bg-primary px-4 text-[13px] font-semibold text-primary-foreground"
              >
                Đóng
              </button>
            </div>
          </div>
        </ModalFrame>
      )}

      {refundTarget && (
        <RefundPaymentModal
          key={refundTarget.id}
          paymentId={refundTarget.id}
          memberName={refundTarget.memberName}
          memberCode={refundTarget.memberCode}
          onClose={() => setRefundTarget(null)}
          onRefunded={() => {
            setRefundTarget(null);
            void loadPosData();
            setFeedbackMsg(
              'Đã ghi nhận hoàn tiền và hủy gói tập của ' +
                refundTarget.memberName +
                '.',
            );
          }}
        />
      )}

      {quickViewMemberId && (
        <MemberQuickView
          key={quickViewMemberId}
          memberId={quickViewMemberId}
          onClose={() => setQuickViewMemberId(null)}
        />
      )}

      <MemberOnboardingModal
        isOpen={onboardingModalOpen}
        onClose={() => setOnboardingModalOpen(false)}
        availablePlans={rawActivePlans}
        plansLoading={catalogLoading}
        plansError={catalogError}
        onRetryPlans={() => setCatalogRetry((value) => value + 1)}
        onSuccess={(_result, summaryMessage) => {
          setFeedbackMsg(summaryMessage);
          void loadPosData();
        }}
        onIncompleteMemberDismissed={() => {
          void loadPosData();
        }}
      />
    </div>
  );
}
