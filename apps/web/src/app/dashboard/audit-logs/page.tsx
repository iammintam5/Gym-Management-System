'use client';
import { DateField } from '@/components/shared/date-field';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Eye,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import {
  AUDIT_ACTION_LABELS,
  AUDIT_ENTITY_LABELS,
  AuditAction,
  type AuditLogDetail,
  type PaginatedAuditLogsResponse,
} from '@gym/contracts';
import { DataState } from '@/components/shared/data-state';
import { ModalFrame } from '@/components/ui/modal-frame';
import { formatDateTimeVi, formatVnd } from '@/lib/formatters';
import { cn } from '@/lib/utils';
import { apiClient } from '@/services/api-client';

const ACTION_FILTER_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'ALL', label: 'Tất cả hành động' },
  { value: AuditAction.CREATE_MEMBER, label: 'Tạo hồ sơ hội viên' },
  {
    value: AuditAction.UPDATE_MEMBER_PROFILE,
    label: 'Cập nhật hồ sơ hội viên',
  },
  {
    value: AuditAction.UPDATE_MEMBER_SELF_PROFILE,
    label: 'Hội viên tự sửa liên hệ',
  },
  { value: AuditAction.CREATE_EMPLOYEE, label: 'Tạo hồ sơ nhân sự' },
  { value: AuditAction.UPDATE_EMPLOYEE, label: 'Cập nhật hồ sơ nhân sự' },
  {
    value: AuditAction.UPDATE_EMPLOYEE_QUALIFICATIONS,
    label: 'Cập nhật bộ môn phụ trách',
  },
  { value: AuditAction.CREATE_CLASS_SCHEDULE, label: 'Tạo ca học nhóm' },
  { value: AuditAction.UPDATE_CLASS_SCHEDULE, label: 'Cập nhật ca học' },
  {
    value: AuditAction.REASSIGN_CLASS_SCHEDULE_TRAINER,
    label: 'Đổi HLV phụ trách ca',
  },
  { value: AuditAction.CANCEL_CLASS_SCHEDULE, label: 'Hủy ca học nhóm' },
  { value: AuditAction.CREATE_CLASS_BOOKING, label: 'Đặt chỗ lớp nhóm' },
  {
    value: AuditAction.DESK_WALK_IN_ATTENDANCE,
    label: 'Điểm danh khách trực tiếp',
  },
  { value: AuditAction.CANCEL_CLASS_BOOKING, label: 'Hủy đặt chỗ lớp' },
  { value: AuditAction.MARK_CLASS_ATTENDANCE, label: 'Điểm danh có mặt' },
  { value: AuditAction.MARK_CLASS_NO_SHOW, label: 'Đánh dấu vắng mặt' },
  { value: AuditAction.CREATE_SUBSCRIPTION, label: 'Đăng ký gói tập' },
  { value: AuditAction.RENEW_SUBSCRIPTION, label: 'Gia hạn gói tập' },
  { value: AuditAction.ACTIVATE_SUBSCRIPTION, label: 'Kích hoạt gói tập' },
  { value: AuditAction.CANCEL_SUBSCRIPTION, label: 'Hủy gói tập' },
  { value: AuditAction.CONFIRM_PAYMENT, label: 'Xác nhận thu tiền' },
  { value: AuditAction.REFUND_PAYMENT, label: 'Hoàn tiền biên lai' },
  { value: AuditAction.REQUEST_FREEZE, label: 'Gửi yêu cầu bảo lưu' },
  { value: AuditAction.CREATE_FREEZE, label: 'Tạo lệnh bảo lưu' },
  { value: AuditAction.APPROVE_FREEZE, label: 'Duyệt bảo lưu' },
  { value: AuditAction.REJECT_FREEZE, label: 'Từ chối bảo lưu' },
  { value: AuditAction.START_FREEZE, label: 'Bắt đầu bảo lưu' },
  { value: AuditAction.RESTORE_FREEZE, label: 'Mở lại gói bảo lưu' },
];

function formatActionBadge(action: string): {
  label: string;
  tone: 'orange' | 'emerald' | 'amber' | 'rose' | 'zinc';
} {
  const mapped = AUDIT_ACTION_LABELS[action];
  if (mapped) return mapped;

  const upper = action.toUpperCase();
  if (upper.includes('REFUND')) {
    return { label: action.replace(/_/g, ' '), tone: 'orange' };
  }
  if (
    upper.includes('CANCEL') ||
    upper.includes('DELETE') ||
    upper.includes('REJECT') ||
    upper.includes('DEACTIVATE')
  ) {
    return { label: action.replace(/_/g, ' '), tone: 'rose' };
  }
  if (
    upper.includes('ADJUST') ||
    upper.includes('UPDATE') ||
    upper.includes('FREEZE') ||
    upper.includes('REASSIGN')
  ) {
    return { label: action.replace(/_/g, ' '), tone: 'amber' };
  }
  if (
    upper.includes('CREATE') ||
    upper.includes('ACTIVATE') ||
    upper.includes('CONFIRM') ||
    upper.includes('ATTENDANCE')
  ) {
    return { label: action.replace(/_/g, ' '), tone: 'emerald' };
  }
  return { label: action.replace(/_/g, ' '), tone: 'zinc' };
}

function formatEntityLabel(
  entityType: string,
  entityId: string | null,
): string {
  const viLabel = AUDIT_ENTITY_LABELS[entityType] ?? entityType;
  if (!entityId) return viLabel;
  return `${viLabel} (#${entityId.slice(0, 8).toUpperCase()})`;
}

function summarizeAuditMetadata(
  metadata?: Record<string, unknown> | null,
): string {
  if (!metadata || Object.keys(metadata).length === 0) {
    return 'Thao tác được ghi nhận trên hệ thống';
  }
  const parts: string[] = [];
  if (typeof metadata.className === 'string' && metadata.className.trim()) {
    parts.push(`Lớp: ${metadata.className.trim()}`);
  }
  if (typeof metadata.planName === 'string' && metadata.planName.trim()) {
    parts.push(`Gói: ${metadata.planName.trim()}`);
  }
  if (typeof metadata.fullName === 'string' && metadata.fullName.trim()) {
    parts.push(`Họ tên: ${metadata.fullName.trim()}`);
  }
  if (typeof metadata.reason === 'string' && metadata.reason.trim()) {
    parts.push(`Lý do: ${metadata.reason.trim()}`);
  }
  if (typeof metadata.amount === 'number') {
    parts.push(`Số tiền: ${formatVnd(metadata.amount)}`);
  }
  if (typeof metadata.agreedPrice === 'number') {
    parts.push(`Giá gói: ${formatVnd(metadata.agreedPrice)}`);
  }
  if (typeof metadata.allocatedDelta === 'number') {
    const sign = metadata.allocatedDelta > 0 ? '+' : '';
    parts.push(`Biến động: ${sign}${metadata.allocatedDelta} buổi`);
  }
  if (typeof metadata.affectedBookingCount === 'number') {
    parts.push(`Ảnh hưởng: ${metadata.affectedBookingCount} chỗ đặt`);
  }
  if (typeof metadata.status === 'string') {
    parts.push(`Trạng thái: ${metadata.status}`);
  }
  if (parts.length > 0) {
    return parts.join(' • ');
  }
  return Object.entries(metadata)
    .slice(0, 3)
    .map(
      ([k, v]) =>
        `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`,
    )
    .join(' • ');
}

export default function AdminAuditLogsPage() {
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [auditLogs, setAuditLogs] = useState<ReadonlyArray<AuditLogDetail>>([]);
  const [auditPage, setAuditPage] = useState(1);
  const [auditTotalPages, setAuditTotalPages] = useState(1);
  const [auditTotalCount, setAuditTotalCount] = useState(0);
  const [searchDraft, setSearchDraft] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [entityFilter, setEntityFilter] = useState<string>('ALL');
  const [actionFilter, setActionFilter] = useState<string>('ALL');
  const [fromDate, setFromDate] = useState<string>('');
  const [toDate, setToDate] = useState<string>('');
  const [selectedLog, setSelectedLog] = useState<AuditLogDetail | null>(null);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);

  const hasLoadedOnceRef = useRef(false);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    if (searchDraft === appliedSearch) return;
    const timer = window.setTimeout(() => {
      setAppliedSearch(searchDraft.trim());
      setAuditPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchDraft, appliedSearch]);

  const fetchAuditLogs = useCallback(
    async (opts?: { silent?: boolean }) => {
      const seq = ++requestSeqRef.current;
      const silent = Boolean(opts?.silent && hasLoadedOnceRef.current);
      if (silent) {
        setRefreshing(true);
      } else if (!hasLoadedOnceRef.current) {
        setLoading(true);
      } else {
        setRefreshing(true);
      }
      setLoadError('');

      try {
        const params = new URLSearchParams();
        params.set('page', String(auditPage));
        params.set('limit', '20');
        if (appliedSearch) params.set('search', appliedSearch);
        if (entityFilter !== 'ALL') params.set('entityType', entityFilter);
        if (actionFilter !== 'ALL') params.set('action', actionFilter);
        if (fromDate) {
          params.set('from', `${fromDate}T00:00:00.000+07:00`);
        }
        if (toDate) {
          params.set('to', `${toDate}T23:59:59.999+07:00`);
        }

        const res = await apiClient.get<PaginatedAuditLogsResponse>(
          `/audit-logs?${params.toString()}`,
          { skipCache: true },
        );
        if (seq !== requestSeqRef.current) return;
        setAuditLogs(res.data ?? []);
        setAuditTotalCount(res.meta?.total ?? res.data?.length ?? 0);
        setAuditTotalPages(res.meta?.totalPages ?? 1);
        hasLoadedOnceRef.current = true;
        setHasLoadedOnce(true);
      } catch {
        if (seq !== requestSeqRef.current) return;
        setLoadError('Không thể tải dữ liệu nhật ký. Vui lòng thử lại.');
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [auditPage, appliedSearch, entityFilter, actionFilter, fromDate, toDate],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fetchAuditLogs();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [fetchAuditLogs]);

  // Refresh automatically when Admin returns focus or brings the tab back to the foreground.
  useEffect(() => {
    const onFocus = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden'
      ) {
        return;
      }
      void fetchAuditLogs({ silent: true });
    };
    const onVisibility = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState !== 'hidden'
      ) {
        void fetchAuditLogs({ silent: true });
      }
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [fetchAuditLogs]);

  if (loading && !hasLoadedOnce) {
    return (
      <DataState
        loading={loading}
        error={loadError}
        onRetry={() => void fetchAuditLogs()}
      />
    );
  }

  if (loadError && !hasLoadedOnce) {
    return (
      <DataState
        loading={false}
        error={loadError}
        onRetry={() => void fetchAuditLogs()}
      />
    );
  }

  const hasActiveFilters =
    entityFilter !== 'ALL' ||
    actionFilter !== 'ALL' ||
    Boolean(fromDate) ||
    Boolean(toDate) ||
    Boolean(searchDraft.trim()) ||
    Boolean(appliedSearch);

  return (
    <div className="space-y-5 pb-8">
      {/* Minimal Header + Server-backed Total & Refresh */}
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-foreground sm:text-[28px]">
            Nhật ký hoạt động
          </h1>
          <p className="mt-1 text-[13px] text-muted-foreground">
            Tổng cộng{' '}
            <strong className="font-semibold tabular-nums text-foreground">
              {auditTotalCount.toLocaleString('vi-VN')}
            </strong>{' '}
            bản ghi khớp bộ lọc hiện tại
          </p>
        </div>

        <button
          type="button"
          onClick={() => void fetchAuditLogs({ silent: false })}
          disabled={loading || refreshing}
          className="inline-flex h-10 items-center gap-2 self-start rounded-xl border border-border bg-surface px-4 text-[13px] font-semibold text-secondary-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:opacity-50 sm:self-auto"
        >
          <RefreshCw
            className={cn(
              'h-3.5 w-3.5',
              (loading || refreshing) && 'animate-spin',
            )}
          />
          <span>Làm mới nhật ký</span>
        </button>
      </div>

      {loadError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-[13px] text-status-danger"
        >
          <span>{loadError}</span>
          <button
            type="button"
            onClick={() => void fetchAuditLogs()}
            className="shrink-0 rounded-lg border border-line-tint/10 bg-surface px-3 py-1.5 text-[12px] font-semibold text-primary hover:text-foreground"
          >
            Thử lại
          </button>
        </div>
      )}

      {/* Server-side Filter Toolbar & Audit Table */}
      <section className="rounded-[24px] border border-border bg-surface p-6">
        <div className="mb-5 grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-6">
          <div className="relative xl:col-span-2">
            <label htmlFor="audit-search-input" className="sr-only">
              Tìm kiếm nhật ký
            </label>
            <Search className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-subtle-foreground" />
            <input
              id="audit-search-input"
              type="text"
              value={searchDraft}
              onChange={(e) => setSearchDraft(e.target.value)}
              placeholder="Tìm theo tên người thực hiện, email, mã đối tượng, lý do..."
              className="w-full rounded-[12px] border border-border bg-input-surface py-2 pr-3.5 pl-9 text-[12px] text-foreground placeholder:text-subtle-foreground focus:border-primary focus:outline-none"
            />
          </div>

          <div>
            <select
              value={entityFilter}
              onChange={(e) => {
                setEntityFilter(e.target.value);
                setAuditPage(1);
              }}
              aria-label="Lọc theo phân hệ"
              className="w-full rounded-[12px] border border-border bg-input-surface px-3 py-2 text-[12px] text-foreground focus:border-primary focus:outline-none"
            >
              <option value="ALL">Tất cả phân hệ</option>
              <option value="MemberProfile">Hồ sơ hội viên</option>
              <option value="EmployeeProfile">Hồ sơ nhân sự</option>
              <option value="GymClass">Bộ môn lớp nhóm</option>
              <option value="ClassSchedule">Lịch lớp nhóm</option>
              <option value="ClassBooking">Đặt chỗ lớp nhóm</option>
              <option value="MembershipPlan">Gói dịch vụ</option>
              <option value="Subscription">Gói tập hội viên</option>
              <option value="SubscriptionQuota">Hạn mức buổi tập</option>
              <option value="PaymentRecord">Giao dịch thanh toán</option>
              <option value="SubscriptionFreeze">Bảo lưu gói tập</option>
              <option value="User">Tài khoản người dùng</option>
            </select>
          </div>

          <div>
            <select
              value={actionFilter}
              onChange={(e) => {
                setActionFilter(e.target.value);
                setAuditPage(1);
              }}
              aria-label="Lọc theo hành động"
              className="w-full rounded-[12px] border border-border bg-input-surface px-3 py-2 text-[12px] text-foreground focus:border-primary focus:outline-none"
            >
              {ACTION_FILTER_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <DateField
              value={fromDate}
              onChange={(e) => {
                setFromDate(e.target.value);
                setAuditPage(1);
              }}
              aria-label="Từ ngày"
              className="w-full rounded-[12px] border border-border bg-input-surface px-3 py-2 text-[12px] text-foreground focus:border-primary focus:outline-none"
            />
          </div>

          <div className="flex items-center gap-2">
            <DateField
              value={toDate}
              onChange={(e) => {
                setToDate(e.target.value);
                setAuditPage(1);
              }}
              aria-label="Đến ngày"
              className="w-full rounded-[12px] border border-border bg-input-surface px-3 py-2 text-[12px] text-foreground focus:border-primary focus:outline-none"
            />
            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setEntityFilter('ALL');
                  setActionFilter('ALL');
                  setFromDate('');
                  setToDate('');
                  setSearchDraft('');
                  setAppliedSearch('');
                  setAuditPage(1);
                }}
                className="shrink-0 rounded-[10px] border border-border bg-muted px-2.5 py-2 text-[12px] text-muted-foreground hover:text-foreground"
              >
                Xoá lọc
              </button>
            )}
          </div>
        </div>

        {/* Audit Table */}
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] border-collapse text-left">
            <thead>
              <tr className="border-b border-border">
                <th className="pb-3 text-[13px] font-medium text-subtle-foreground">
                  Thời gian
                </th>
                <th className="pb-3 text-[13px] font-medium text-subtle-foreground">
                  Người thực hiện
                </th>
                <th className="pb-3 text-[13px] font-medium text-subtle-foreground">
                  Hành động
                </th>
                <th className="pb-3 text-[13px] font-medium text-subtle-foreground">
                  Đối tượng tác động
                </th>
                <th className="pb-3 text-[13px] font-medium text-subtle-foreground">
                  Chi tiết thay đổi
                </th>
                <th className="pb-3 text-right text-[13px] font-medium text-subtle-foreground">
                  Xem
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {auditLogs.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="py-12 text-center text-[13px] text-subtle-foreground"
                  >
                    Chưa có bản ghi nhật ký hoạt động nào khớp với bộ lọc hiện
                    tại.
                  </td>
                </tr>
              ) : (
                auditLogs.map((log) => {
                  const badge = formatActionBadge(log.action);
                  const actorLabel =
                    log.actorName ??
                    (log.actorType === 'SYSTEM' || !log.actorId
                      ? 'Tác vụ tự động hệ thống'
                      : 'Người dùng hệ thống');
                  return (
                    <tr
                      key={log.id}
                      className="transition-colors hover:bg-muted/60"
                    >
                      <td className="py-3.5 font-mono text-[12px] text-muted-foreground">
                        {formatDateTimeVi(log.createdAt)}
                      </td>
                      <td className="py-3.5">
                        <p className="text-[12px] font-semibold text-foreground">
                          {actorLabel}
                        </p>
                        {log.actorEmail && (
                          <p className="text-[12px] text-subtle-foreground">
                            {log.actorEmail}
                          </p>
                        )}
                      </td>
                      <td className="py-3.5">
                        <span
                          className={cn(
                            'inline-flex rounded-full px-2.5 py-0.5 text-[12px] font-semibold',
                            badge.tone === 'orange' &&
                              'bg-primary/15 text-primary',
                            badge.tone === 'emerald' &&
                              'bg-emerald-500/15 text-status-success',
                            badge.tone === 'amber' &&
                              'bg-amber-500/15 text-status-warning',
                            badge.tone === 'rose' &&
                              'bg-rose-500/15 text-status-danger',
                            badge.tone === 'zinc' &&
                              'bg-subtle-foreground/15 text-secondary-foreground',
                          )}
                        >
                          {badge.label}
                        </span>
                      </td>
                      <td className="py-3.5 text-[12px] text-secondary-foreground">
                        {formatEntityLabel(log.entityType, log.entityId)}
                      </td>
                      <td className="max-w-[320px] truncate py-3.5 text-[12px] text-muted-foreground">
                        {summarizeAuditMetadata(log.metadata)}
                      </td>
                      <td className="py-3.5 text-right">
                        <button
                          type="button"
                          onClick={() => setSelectedLog(log)}
                          className="inline-flex items-center gap-1 rounded-[8px] border border-border bg-input-surface px-2.5 py-1 text-[12px] font-medium text-secondary-foreground hover:border-primary/50 hover:text-foreground"
                        >
                          <Eye className="h-3.5 w-3.5" />
                          <span>Chi tiết</span>
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div className="mt-5 flex items-center justify-between border-t border-border pt-4">
          <span className="text-[12px] text-muted-foreground">
            Trang <strong className="text-foreground">{auditPage}</strong> /{' '}
            <strong className="text-foreground">{auditTotalPages}</strong> (Tổng{' '}
            {auditTotalCount.toLocaleString('vi-VN')} bản ghi)
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={auditPage <= 1 || refreshing}
              onClick={() => setAuditPage((p) => Math.max(1, p - 1))}
              className="inline-flex items-center gap-1 rounded-[10px] border border-border bg-input-surface px-3 py-1.5 text-[12px] text-secondary-foreground hover:border-primary/50 disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              <span>Trước</span>
            </button>
            <button
              type="button"
              disabled={auditPage >= auditTotalPages || refreshing}
              onClick={() =>
                setAuditPage((p) => Math.min(auditTotalPages, p + 1))
              }
              className="inline-flex items-center gap-1 rounded-[10px] border border-border bg-input-surface px-3 py-1.5 text-[12px] text-secondary-foreground hover:border-primary/50 disabled:opacity-40"
            >
              <span>Sau</span>
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </section>

      {/* MODAL: AUDIT LOG DETAIL */}
      {selectedLog && (
        <ModalFrame
          onClose={() => setSelectedLog(null)}
          labelledBy="app-dashboard-audit-logs-page-heading-0"
          maxWidthClassName="max-w-lg"
        >
          <div className="w-full max-w-lg rounded-[24px] border border-border bg-surface p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-border pb-4">
              <div>
                <h3
                  className="text-[16px] font-bold text-foreground"
                  id="app-dashboard-audit-logs-page-heading-0"
                >
                  Chi tiết bản ghi nhật ký
                </h3>
                <p className="mt-0.5 font-mono text-[13px] text-muted-foreground">
                  {formatDateTimeVi(selectedLog.createdAt)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedLog(null)}
                className="rounded-lg p-1.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                aria-label="Đóng"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-3 text-[12px]">
              <div className="flex justify-between rounded-[12px] bg-input-surface px-3.5 py-2.5">
                <span className="text-muted-foreground">Người thực hiện</span>
                <span className="font-semibold text-foreground">
                  {selectedLog.actorName ??
                    (selectedLog.actorType === 'SYSTEM' || !selectedLog.actorId
                      ? 'Tác vụ tự động hệ thống'
                      : 'Người dùng hệ thống')}{' '}
                  {selectedLog.actorEmail ? `(${selectedLog.actorEmail})` : ''}
                </span>
              </div>
              <div className="flex justify-between rounded-[12px] bg-input-surface px-3.5 py-2.5">
                <span className="text-muted-foreground">Hành động</span>
                <span className="font-semibold text-primary">
                  {formatActionBadge(selectedLog.action).label}
                </span>
              </div>
              <div className="flex justify-between rounded-[12px] bg-input-surface px-3.5 py-2.5">
                <span className="text-muted-foreground">
                  Đối tượng tác động
                </span>
                <span className="font-semibold text-foreground">
                  {formatEntityLabel(
                    selectedLog.entityType,
                    selectedLog.entityId,
                  )}
                </span>
              </div>
              <div className="rounded-[12px] bg-input-surface p-3.5">
                <span className="mb-2 block text-muted-foreground">
                  Dữ liệu chi tiết đính kèm
                </span>
                <pre className="max-h-56 overflow-auto font-mono text-[13px] leading-relaxed text-secondary-foreground">
                  {JSON.stringify(selectedLog.metadata ?? {}, null, 2)}
                </pre>
              </div>
            </div>

            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={() => setSelectedLog(null)}
                className="rounded-[12px] bg-surface-hover px-4 py-2 text-[12px] font-semibold text-foreground hover:bg-surface-hover"
              >
                Đóng
              </button>
            </div>
          </div>
        </ModalFrame>
      )}
    </div>
  );
}
