'use client';
import { useState, useRef, useEffect } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  useQuery,
  useInfiniteQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  SubscriptionStatus,
  PaymentStatus,
  FreezeStatus,
  type SubscriptionDetail,
  type PaginatedPaymentsResponse,
  type PaymentReceipt,
  type SubscriptionFreezeDetail,
} from '@gym/contracts';
import {
  SubscriptionStatusBadge,
  PaymentStatusBadge,
  FreezeStatusBadge,
} from '@/components/shared/domain-status-badge';
import { DataState } from '@/components/shared/data-state';
import { DateField } from '@/components/shared/date-field';
import { useToast } from '@/components/ui/toast';
import { apiClient } from '@/services/api-client';
import { formatDateVi, formatDateTimeVi, formatVnd } from '@/lib/formatters';
import {
  useMemberFormGuard,
  MemberHeading,
  MemberRow,
  MemberEmpty,
  MemberMore,
  memberButton,
  memberInput,
  memberPanel,
} from './member-ui';
import {
  memberToday,
  shiftMemberDay,
  isMemberDate,
  isMemberId,
} from './member-dates';
function useSubscriptions() {
  return useQuery({
    queryKey: ['member-subscriptions'],
    queryFn: ({ signal }) =>
      apiClient<SubscriptionDetail[]>('/subscriptions/me', {
        signal,
        skipCache: true,
      }),
  });
}
export function currentMemberSubscription(subs: SubscriptionDetail[]) {
  return (
    subs.find((sub) => sub.effectiveStatus === SubscriptionStatus.ACTIVE) ??
    subs.find((sub) => sub.effectiveStatus === SubscriptionStatus.SUSPENDED)
  );
}
function PackageCard({
  sub,
  detail = false,
}: {
  sub: SubscriptionDetail;
  detail?: boolean;
}) {
  return (
    <article className={memberPanel + ' overflow-hidden'}>
      <div className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h2 className="min-w-0 text-xl font-semibold">{sub.plan.name}</h2>
          <SubscriptionStatusBadge status={sub.effectiveStatus} />
        </div>
        <p className="mt-3 text-sm text-muted-foreground">
          {formatDateVi(sub.startDate)} – {formatDateVi(sub.endDate)}
        </p>
        {sub.paymentStatus !== PaymentStatus.PAID && (
          <p className="mt-4 text-sm leading-6 text-status-warning">
            Gói chưa được thanh toán đủ. Liên hệ lễ tân trước khi vào tập hoặc
            đặt lớp.
          </p>
        )}
        <div className="mt-5 divide-y divide-line-tint/5 border-t border-line-tint/10">
          {sub.quotas
            .filter((q) => q.service !== 'PT')
            .map((q) => (
              <div
                key={q.id}
                className="flex flex-wrap items-center justify-between gap-3 py-4"
              >
                <div className="min-w-0">
                  <p className="text-base">
                    {q.service === 'GYM_ACCESS' ? 'Tập Gym' : q.serviceName}
                  </p>
                  {q.service === 'CLASS' && (
                    <p className="mt-1 text-sm text-muted-foreground">
                      Đã dùng {q.used} · Đang giữ {q.reserved}
                    </p>
                  )}
                </div>
                <p className="text-base font-semibold">
                  {q.allocated === null
                    ? 'Không giới hạn'
                    : Math.max(0, q.allocated - q.used - q.reserved) +
                      ' lượt còn'}
                </p>
              </div>
            ))}
        </div>
        {sub.effectiveStatus === SubscriptionStatus.SUSPENDED && (
          <p className="border-t border-line-tint/5 pt-4 text-sm text-status-warning">
            Gói đang bảo lưu. Quyền vào tập tạm dừng trong thời gian nghỉ.
          </p>
        )}
        {!detail && (
          <Link
            href={'/dashboard/member/billing/packages/' + sub.id}
            className="flex min-h-11 items-center text-sm font-medium text-primary"
          >
            Chi tiết gói →
          </Link>
        )}
        {detail && (
          <div className="space-y-3 border-t border-line-tint/10 pt-4">
            <div className="flex flex-wrap justify-between gap-2">
              <span className="text-sm text-muted-foreground">
                Giá đã đăng ký
              </span>
              <span className="text-base font-semibold">
                {formatVnd(sub.agreedPrice)}
              </span>
            </div>
            <PaymentStatusBadge status={sub.paymentStatus} />
            {sub.cancelReason && (
              <p className="text-sm leading-6 text-secondary-foreground">
                Lý do hủy: {sub.cancelReason}
              </p>
            )}
          </div>
        )}
      </div>
    </article>
  );
}
export function MemberBilling({ history = false }: { history?: boolean }) {
  const query = useSubscriptions();
  const data = query.data ?? [];
  const current = currentMemberSubscription(data);
  const next = data
    .filter((s) => s.effectiveStatus === SubscriptionStatus.UPCOMING)
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
  const old = data
    .filter(
      (s) =>
        s.id !== current?.id &&
        s.effectiveStatus !== SubscriptionStatus.UPCOMING,
    )
    .sort((a, b) => b.endDate.localeCompare(a.endDate));
  return (
    <section className="mx-auto max-w-2xl">
      <MemberHeading
        title={history ? 'Gói trước đây' : 'Gói tập của tôi'}
        back={history ? '/dashboard/member/billing' : undefined}
      />
      <DataState
        variant={history ? 'list' : 'detail'}
        loading={query.isPending}
        refreshing={query.isFetching && !query.isPending}
        error={query.isError ? 'Không thể tải gói tập.' : ''}
        onRetry={() => void query.refetch()}
      />
      {!query.isPending &&
        !query.isError &&
        (history ? (
          <div className="space-y-3">
            {!old.length && <MemberEmpty>Chưa có gói trước đây.</MemberEmpty>}
            {old.map((sub) => (
              <MemberRow
                key={sub.id}
                href={'/dashboard/member/billing/packages/' + sub.id}
                title={sub.plan.name}
                detail={
                  formatDateVi(sub.startDate) +
                  ' – ' +
                  formatDateVi(sub.endDate)
                }
                trailing={
                  <SubscriptionStatusBadge status={sub.effectiveStatus} />
                }
              />
            ))}
          </div>
        ) : (
          <>
            <div className="mb-6">
              {current ? (
                <PackageCard sub={current} />
              ) : (
                <MemberEmpty>
                  Chưa có gói đang sử dụng. Liên hệ lễ tân để đăng ký.
                </MemberEmpty>
              )}
            </div>
            {next.length > 0 && (
              <section className="mb-6">
                <h2 className="mb-2 text-sm font-medium text-muted-foreground">
                  Gói kế tiếp
                </h2>
                <div
                  className={memberPanel + ' divide-y divide-line-tint/5 px-4'}
                >
                  {next.map((sub) => (
                    <MemberRow
                      key={sub.id}
                      href={'/dashboard/member/billing/packages/' + sub.id}
                      title={sub.plan.name}
                      detail={'Bắt đầu ' + formatDateVi(sub.startDate)}
                    />
                  ))}
                </div>
              </section>
            )}
            <div className={memberPanel + ' divide-y divide-line-tint/5 px-4'}>
              <MemberRow
                href="/dashboard/member/billing/receipts"
                title="Biên lai"
                detail="Thanh toán và các biên lai đã xác nhận"
              />
              <MemberRow
                href="/dashboard/member/billing/freezes"
                title="Bảo lưu"
                detail="Yêu cầu tạm nghỉ và lịch sử phiếu"
              />
              <MemberRow
                href="/dashboard/member/billing/history"
                title="Gói trước đây"
              />
            </div>
          </>
        ))}
    </section>
  );
}
export function MemberPackageDetail({ id }: { id: string }) {
  const query = useSubscriptions();
  const item = query.data?.find((s) => s.id === id);
  return (
    <section className="mx-auto max-w-xl">
      <MemberHeading title="Chi tiết gói" back="/dashboard/member/billing" />
      <DataState
        variant="detail"
        loading={query.isPending}
        refreshing={query.isFetching && !query.isPending}
        error={query.isError ? 'Không thể tải gói tập.' : ''}
        onRetry={() => void query.refetch()}
      />
      {item ? (
        <PackageCard sub={item} detail />
      ) : (
        !query.isPending &&
        !query.isError && (
          <MemberEmpty>Không tìm thấy gói trong hồ sơ của bạn.</MemberEmpty>
        )
      )}
    </section>
  );
}
const methodLabel = (value: string | null) =>
  value === 'CASH' ? 'Tiền mặt' : value === 'CARD' ? 'Thẻ' : 'Chuyển khoản';
export function MemberReceipts() {
  const query = useInfiniteQuery({
    queryKey: ['member-receipts'],
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) =>
      apiClient<PaginatedPaymentsResponse>(
        '/payments/me?limit=10&page=' + pageParam,
        { signal, skipCache: true },
      ),
    getNextPageParam: (last) =>
      last.meta.page < last.meta.totalPages ? last.meta.page + 1 : undefined,
  });
  const rows = query.data?.pages.flatMap((p) => p.data) ?? [];
  return (
    <section>
      <MemberHeading title="Biên lai" back="/dashboard/member/billing" />
      <DataState
        variant="list"
        loading={query.isPending}
        refreshing={query.isFetching && !query.isPending}
        error={query.isError ? 'Không thể tải biên lai.' : ''}
        onRetry={() => void query.refetch()}
      />
      {!query.isPending && !query.isError && !rows.length && (
        <MemberEmpty>Chưa có thanh toán.</MemberEmpty>
      )}
      <div className="divide-y divide-line-tint/10">
        {rows.map((item) => (
          <div key={item.id} className="py-4">
            {item.status === PaymentStatus.PAID ? (
              <MemberRow
                href={'/dashboard/member/billing/receipts/' + item.id}
                title={
                  item.subscription?.planName ??
                  item.ptPurchase?.packageName ??
                  'Biên lai thanh toán'
                }
                detail={
                  formatDateVi(item.confirmedAt ?? item.createdAt) +
                  ' · ' +
                  methodLabel(item.method)
                }
                trailing={
                  <span className="text-base font-semibold">
                    {formatVnd(item.amount)}
                  </span>
                }
              />
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="text-base font-medium">
                    {item.subscription?.planName ?? 'Thanh toán gói tập'}
                  </p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {formatDateVi(item.confirmedAt ?? item.createdAt)}
                  </p>
                </div>
                <div className="space-y-2 text-right">
                  <p>{formatVnd(item.amount)}</p>
                  <PaymentStatusBadge status={item.status} />
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
      <MemberMore
        hasMore={!!query.hasNextPage}
        busy={query.isFetchingNextPage}
        onClick={() => void query.fetchNextPage()}
      />
    </section>
  );
}
export function MemberReceiptDetail({ id }: { id: string }) {
  const query = useQuery({
    queryKey: ['member-receipt', id],
    enabled: isMemberId(id),
    queryFn: ({ signal }) =>
      apiClient<PaymentReceipt>('/payments/' + id + '/receipt', {
        signal,
        skipCache: true,
      }),
  });
  const receipt = query.data;
  return (
    <section className="mx-auto max-w-xl">
      <MemberHeading
        title="Biên lai thanh toán"
        back="/dashboard/member/billing/receipts"
      />
      <DataState
        variant="detail"
        loading={isMemberId(id) && query.isPending}
        error={
          !isMemberId(id)
            ? 'Không tìm thấy biên lai.'
            : query.isError
              ? 'Không thể xem biên lai này. Vui lòng kiểm tra trạng thái thanh toán hoặc liên hệ lễ tân.'
              : ''
        }
        onRetry={() => void query.refetch()}
      />
      {receipt && (
        <article data-print-receipt className={memberPanel + ' p-5'}>
          <p className="break-all text-sm text-muted-foreground">
            {receipt.receiptNumber}
          </p>
          <h2 className="mt-4 text-2xl font-semibold">
            {receipt.subscription.planName}
          </h2>
          <p className="mt-2 text-3xl font-semibold tabular-nums">
            {formatVnd(receipt.amount)}
          </p>
          <div className="mt-6 space-y-5 border-t border-line-tint/10 pt-5">
            {[
              ['Hội viên', receipt.member.fullName],
              ['Thời điểm xác nhận', formatDateTimeVi(receipt.confirmedAt)],
              [
                receipt.ptPurchase ? 'Buổi PT' : 'Thời hạn gói',
                receipt.ptPurchase
                  ? receipt.ptPurchase.sessionCount +
                    ' buổi · ' +
                    receipt.ptPurchase.sessionMinutes +
                    ' phút/buổi'
                  : formatDateVi(receipt.subscription.startDate) +
                    ' – ' +
                    formatDateVi(receipt.subscription.endDate),
              ],
              ['Hình thức', methodLabel(receipt.method)],
              ['Thu ngân', receipt.cashier.fullName],
              ['Ghi chú', receipt.note ?? '—'],
            ].map(([label, value]) => (
              <div key={label}>
                <p className="text-sm text-muted-foreground">{label}</p>
                <p className="mt-1 whitespace-pre-wrap break-words text-base">
                  {value}
                </p>
              </div>
            ))}
          </div>
        </article>
      )}
      {receipt && (
        <button
          type="button"
          onClick={() => window.print()}
          className="mt-5 min-h-11 w-full text-sm text-muted-foreground"
        >
          In biên lai
        </button>
      )}
    </section>
  );
}
function useFreezes(subId: string | undefined) {
  return useQuery({
    queryKey: ['member-freezes', subId],
    enabled: !!subId,
    queryFn: ({ signal }) =>
      apiClient<SubscriptionFreezeDetail[]>(
        '/subscriptions/' + subId + '/freezes',
        { signal, skipCache: true },
      ),
  });
}
export function MemberFreezes() {
  const router = useRouter();
  const subscriptions = useSubscriptions();
  const params = useSearchParams();
  const requested = params.get('subscription');
  const current = currentMemberSubscription(subscriptions.data ?? []);
  const chosen =
    subscriptions.data?.find((s) => s.id === requested) ??
    current ??
    subscriptions.data?.[0];
  const query = useFreezes(chosen?.id);
  const rows = query.data ?? [];
  return (
    <section>
      <MemberHeading title="Bảo lưu" back="/dashboard/member/billing" />
      <DataState
        variant="list"
        loading={subscriptions.isPending || (!!chosen?.id && query.isPending)}
        error={
          subscriptions.isError || query.isError
            ? 'Không thể tải phiếu bảo lưu.'
            : ''
        }
        onRetry={() => {
          void subscriptions.refetch();
          void query.refetch();
        }}
      />
      {!subscriptions.isPending && (
        <>
          <div className={memberPanel + ' mb-6 p-4'}>
            <p className="text-base font-medium">Tạm nghỉ tập</p>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">
              Mỗi lần 7–60 ngày, tối đa 2 lần/gói. Yêu cầu được lễ tân xem xét
              trước khi bảo lưu.
            </p>
            {current ? (
              <Link
                href="/dashboard/member/billing/freezes/new"
                className={memberButton + ' mt-4'}
              >
                Yêu cầu bảo lưu
              </Link>
            ) : (
              <p className="mt-4 text-sm text-muted-foreground">
                Chưa có gói đang dùng để yêu cầu bảo lưu.
              </p>
            )}
          </div>
          {(subscriptions.data?.length ?? 0) > 1 && (
            <label className="mb-5 block space-y-2">
              <span className="text-sm text-muted-foreground">
                Phiếu theo gói
              </span>
              <select
                className={memberInput}
                value={chosen?.id ?? ''}
                onChange={(e) =>
                  router.replace(
                    '/dashboard/member/billing/freezes?subscription=' +
                      e.target.value,
                    { scroll: false },
                  )
                }
              >
                {subscriptions.data?.map((sub) => (
                  <option key={sub.id} value={sub.id}>
                    {sub.plan.name} — {formatDateVi(sub.startDate)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {!query.isPending && !query.isError && !rows.length && (
            <MemberEmpty>Gói này chưa có yêu cầu bảo lưu.</MemberEmpty>
          )}
          <div className="space-y-3">
            {rows.map((item) => (
              <details key={item.id} className={memberPanel + ' p-4'}>
                <summary className="cursor-pointer">
                  <span className="block text-base font-medium">
                    {formatDateVi(item.startsAt)} – {formatDateVi(item.endsAt)}
                  </span>
                  <span className="mt-2 inline-block">
                    <FreezeStatusBadge
                      status={
                        item.restoredAt && item.status === FreezeStatus.APPROVED
                          ? FreezeStatus.COMPLETED
                          : item.status
                      }
                    />
                  </span>
                </summary>
                <div className="mt-4 space-y-2 border-t border-line-tint/10 pt-4 text-sm leading-6 text-secondary-foreground">
                  <p>{item.freezeDays} ngày</p>
                  <p>{item.reason ?? 'Không có lý do bổ sung.'}</p>
                  {item.approverName && <p>Xử lý bởi: {item.approverName}</p>}
                  {item.restoredAt && (
                    <p>Đã mở lại: {formatDateTimeVi(item.restoredAt)}</p>
                  )}
                </div>
              </details>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
export function MemberFreezeForm() {
  const subscriptions = useSubscriptions();
  const current = currentMemberSubscription(subscriptions.data ?? []);
  const history = useFreezes(current?.id);
  const router = useRouter(),
    client = useQueryClient();
  const { showToast } = useToast();
  const [initialStart] = useState(() => shiftMemberDay(memberToday(), 1));
  const [start, setStart] = useState(initialStart),
    [days, setDays] = useState('14'),
    [reason, setReason] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const lock = useRef(false);
  const dirty = start !== initialStart || days !== '14' || !!reason.trim();
  const allowLeave = useMemberFormGuard(dirty);
  const used =
    history.data?.filter(
      (f) =>
        f.status === FreezeStatus.APPROVED ||
        f.status === FreezeStatus.COMPLETED,
    ).length ?? 0;
  const pending = history.data?.some(
    (f) =>
      f.status === FreezeStatus.REQUESTED ||
      (f.status === FreezeStatus.APPROVED && !f.restoredAt),
  );
  const n = Number(days),
    valid = isMemberDate(start) && Number.isInteger(n) && n >= 7 && n <= 60;
  const end = valid ? shiftMemberDay(start, n) : '';
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (dirty) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (lock.current || !current || !valid || !reason.trim()) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await apiClient.post('/subscriptions/' + current.id + '/freezes', {
        startsAt: new Date(start + 'T00:00:00+07:00').toISOString(),
        endsAt: new Date(end + 'T00:00:00+07:00').toISOString(),
        reason: reason.trim(),
      });
      await Promise.all([
        client.invalidateQueries({ queryKey: ['member-freezes'] }),
        client.invalidateQueries({ queryKey: ['member-subscriptions'] }),
      ]);
      showToast('Đã gửi yêu cầu bảo lưu, chờ lễ tân duyệt.');
      setReason('');
      allowLeave();
      router.push('/dashboard/member/billing/freezes');
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Không thể gửi yêu cầu. Vui lòng thử lại.',
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return (
    <section className="mx-auto max-w-xl">
      <MemberHeading
        title="Yêu cầu bảo lưu"
        back="/dashboard/member/billing/freezes"
      />
      <DataState
        variant="profile"
        loading={subscriptions.isPending || (!!current && history.isPending)}
        error={
          subscriptions.isError || history.isError
            ? 'Không thể tải điều kiện bảo lưu.'
            : ''
        }
        onRetry={() => {
          void subscriptions.refetch();
          void history.refetch();
        }}
      />
      {!subscriptions.isPending && !current && (
        <MemberEmpty>Chưa có gói đang dùng.</MemberEmpty>
      )}
      {current && !history.isPending && !history.isError && (
        <form onSubmit={(event) => void submit(event)} className="space-y-5">
          <div className={memberPanel + ' p-4'}>
            <p className="font-medium">{current.plan.name}</p>
            <p className="mt-2 text-sm text-muted-foreground">
              Đã bảo lưu {used}/2 lần.
            </p>
          </div>
          {(used >= 2 || pending) && (
            <p className="text-sm leading-6 text-status-warning">
              {used >= 2
                ? 'Gói đã dùng đủ số lần bảo lưu.'
                : 'Gói đang có phiếu chờ duyệt hoặc thời gian bảo lưu chưa kết thúc.'}
            </p>
          )}
          <label className="block space-y-2">
            <span>Ngày bắt đầu</span>
            <DateField
              required
              min={memberToday()}
              value={start}
              onChange={(e) => setStart(e.target.value)}
              className={memberInput}
              aria-label="Ngày bắt đầu nghỉ"
            />
          </label>
          <label className="block space-y-2">
            <span>Số ngày nghỉ</span>
            <input
              required
              min={7}
              max={60}
              type="number"
              inputMode="numeric"
              value={days}
              onChange={(e) => setDays(e.target.value)}
              className={memberInput}
            />
          </label>
          <label className="block space-y-2">
            <span>Lý do</span>
            <textarea
              required
              maxLength={1000}
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className={memberInput + ' py-3'}
            />
          </label>
          {valid && (
            <p className="text-sm leading-6 text-muted-foreground">
              Thời gian đề nghị: {formatDateVi(start)} – {formatDateVi(end)} (
              {n} ngày). Ngày hết hạn gói được cộng bù khi mở lại theo quy định.
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm leading-6 text-status-danger">
              {error}
            </p>
          )}
          <button
            type="submit"
            disabled={busy || used >= 2 || !!pending || !valid}
            className={memberButton + ' w-full'}
          >
            {busy ? 'Đang gửi…' : 'Gửi yêu cầu'}
          </button>
        </form>
      )}
    </section>
  );
}
