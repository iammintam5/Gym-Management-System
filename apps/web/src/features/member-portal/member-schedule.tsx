'use client';
import { useState, useRef, useEffect } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  BookingStatus,
  ScheduleStatus,
  type ClassScheduleDetail,
  type PaginatedClassesResponse,
  type PaginatedClassSchedulesResponse,
  type PaginatedClassBookingsResponse,
  type SubscriptionQuotaDetail,
} from '@gym/contracts';
import { apiClient, ApiClientError } from '@/services/api-client';
import { useToast } from '@/components/ui/toast';
import { ConfirmDialog } from '@/components/ui/dialog';
import { DataState } from '@/components/shared/data-state';
import { DateField } from '@/components/shared/date-field';
import { formatDateVi, formatTimeVi } from '@/lib/formatters';
import {
  MemberHeading,
  MemberEmpty,
  MemberMore,
  memberButton,
  memberPanel,
} from './member-ui';
import { memberHistoryRows, eventTimestamp } from './member-history';
import {
  memberToday,
  memberDayRange,
  shiftMemberDay,
  isMemberDate,
  isMemberId,
} from './member-dates';
const labelSlot = (start: string, end: string) =>
  formatDateVi(start) + ' · ' + formatTimeVi(start) + '–' + formatTimeVi(end);
function useMemberQuota() {
  return useQuery({
    queryKey: ['member-quota'],
    queryFn: async ({ signal }) => {
      try {
        return await apiClient<SubscriptionQuotaDetail[]>(
          '/subscriptions/me/current/quotas',
          { signal, skipCache: true },
        );
      } catch (cause) {
        if (cause instanceof ApiClientError && cause.status === 404) return [];
        throw cause;
      }
    },
  });
}
export function MemberSchedule() {
  const [now] = useState(() => Date.now());
  const params = useSearchParams(),
    router = useRouter();
  const tab = params.get('tab') === 'booked' ? 'booked' : 'browse';
  const rawDate = params.get('date');
  const date = rawDate && isMemberDate(rawDate) ? rawDate : memberToday();
  const classId = params.get('subject') ?? '';
  const quota = useMemberQuota();
  const q = quota.data?.find((q) => q.service === 'CLASS');
  const catalog = useInfiniteQuery({
    queryKey: ['member-subjects'],
    initialPageParam: 1,
    queryFn: ({ signal, pageParam }) =>
      apiClient<PaginatedClassesResponse>(
        '/classes?isActive=true&limit=100&page=' + pageParam,
        { signal },
      ),
    getNextPageParam: (last) =>
      last.meta.page < last.meta.totalPages ? last.meta.page + 1 : undefined,
  });
  const range = memberDayRange(date);
  const schedules = useInfiniteQuery({
    queryKey: ['member-schedules', date, classId],
    initialPageParam: 1,
    enabled: tab === 'browse',
    queryFn: ({ pageParam, signal }) =>
      apiClient<PaginatedClassSchedulesResponse>(
        '/class-schedules?limit=15&page=' +
          pageParam +
          '&status=SCHEDULED&from=' +
          encodeURIComponent(range.from) +
          '&to=' +
          encodeURIComponent(range.to) +
          (isMemberId(classId) ? '&classId=' + classId : ''),
        { signal, skipCache: true },
      ),
    getNextPageParam: (last) =>
      last.meta.page < last.meta.totalPages ? last.meta.page + 1 : undefined,
  });
  const booked = useInfiniteQuery({
    queryKey: ['member-bookings', 'upcoming'],
    initialPageParam: 1,
    enabled: tab === 'booked',
    queryFn: ({ pageParam, signal }) =>
      apiClient<PaginatedClassBookingsResponse>(
        '/class-bookings/my?view=UPCOMING&limit=15&page=' + pageParam,
        { signal, skipCache: true },
      ),
    getNextPageParam: (last) =>
      last.meta.page < last.meta.totalPages ? last.meta.page + 1 : undefined,
  });
  const update = (values: Record<string, string>) => {
    const next = new URLSearchParams(params.toString());
    Object.entries(values).forEach(([k, v]) =>
      v ? next.set(k, v) : next.delete(k),
    );
    router.replace('/dashboard/member/schedule?' + next.toString(), {
      scroll: false,
    });
  };
  const rows = schedules.data?.pages.flatMap((p) => p.data) ?? [];
  const mine = booked.data?.pages.flatMap((p) => p.data) ?? [];
  const current = tab === 'browse' ? schedules : booked;
  return (
    <section>
      <MemberHeading
        title="Lịch lớp"
        action={
          <Link
            href="/dashboard/member/schedule/history"
            className="flex min-h-11 items-center text-sm text-muted-foreground"
          >
            Lịch sử
          </Link>
        }
      />
      <div
        role="tablist"
        aria-label="Lịch lớp của tôi"
        className="mb-5 grid grid-cols-2 rounded-xl bg-foreground/5 p-1"
      >
        {[
          ['browse', 'Tìm lớp'],
          ['booked', 'Lịch của tôi'],
        ].map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => update({ tab: key ?? 'browse' })}
            className="min-h-11 rounded-lg text-base font-medium text-muted-foreground transition-colors aria-selected:selection-active"
          >
            {label}
          </button>
        ))}
      </div>
      {quota.isError ? (
        <p className="mb-4 text-sm text-status-warning">
          Chưa tải được lượt lớp. Quyền đăng ký sẽ được kiểm tra lại khi mở lớp.
        </p>
      ) : (
        <p className="mb-4 text-sm text-muted-foreground">
          {!q
            ? 'Chưa có lượt lớp khả dụng'
            : q.unlimited || q.allocated === null
              ? 'Lượt lớp không giới hạn'
              : 'Còn ' + q.remaining + ' lượt lớp · Đang giữ ' + q.reserved}
        </p>
      )}
      {tab === 'browse' && (
        <>
          <div
            className="mb-4 flex gap-2 overflow-x-auto pb-1"
            aria-label="Chọn ngày học"
          >
            {[-1, 0, 1, 2, 3].map((offset) => {
              const day = shiftMemberDay(date, offset);
              return (
                <button
                  key={day}
                  type="button"
                  aria-pressed={day === date}
                  onClick={() => update({ date: day })}
                  className="min-h-12 shrink-0 rounded-xl border border-line-tint/10 px-3 text-sm aria-pressed:border-primary aria-pressed:text-primary"
                >
                  {day === memberToday() ? 'Hôm nay' : formatDateVi(day)}
                </button>
              );
            })}
          </div>
          <div className="mb-5 grid grid-cols-1 gap-3 min-[360px]:grid-cols-2">
            <label className="space-y-2 text-sm text-muted-foreground">
              <span>Ngày khác</span>
              <DateField
                value={date}
                onChange={(e) => {
                  if (e.target.value) update({ date: e.target.value });
                }}
                aria-label="Ngày học"
                className="min-h-12 w-full rounded-xl border border-line-tint/10 bg-muted px-3 text-base text-foreground"
              />
            </label>
            <label className="space-y-2 text-sm text-muted-foreground">
              <span>Bộ môn</span>
              <select
                value={classId}
                onChange={(e) => update({ subject: e.target.value })}
                className="min-h-12 w-full rounded-xl border border-line-tint/10 bg-muted px-3 text-base text-foreground"
              >
                <option value="">Tất cả bộ môn</option>
                {catalog.data?.pages
                  .flatMap((page) => page.data)
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
              </select>
            </label>
          </div>
          {catalog.hasNextPage && (
            <button
              type="button"
              className="min-h-11 text-sm text-secondary-foreground"
              disabled={catalog.isFetchingNextPage}
              onClick={() => void catalog.fetchNextPage()}
            >
              Tải thêm bộ môn
            </button>
          )}
          {catalog.isError && (
            <p role="alert" className="mb-4 text-sm text-status-warning">
              Chưa tải được bộ môn.{' '}
              <button
                type="button"
                className="min-h-11 underline"
                onClick={() => void catalog.refetch()}
              >
                Thử lại
              </button>
            </p>
          )}
        </>
      )}
      <DataState
        variant="list"
        loading={current.isPending}
        refreshing={current.isFetching && !current.isPending}
        error={
          current.isError ? 'Không thể tải lịch lớp. Vui lòng thử lại.' : ''
        }
        onRetry={() => void current.refetch()}
      />
      {!current.isPending &&
        !current.isError &&
        !(tab === 'browse' ? rows : mine).length && (
          <MemberEmpty>
            {tab === 'browse'
              ? 'Chưa có lớp trong ngày đã chọn.'
              : 'Bạn chưa có lớp sắp tới.'}
          </MemberEmpty>
        )}
      <div className="space-y-3">
        {tab === 'browse'
          ? rows.map((item) => (
              <Link
                key={item.id}
                href={
                  '/dashboard/member/schedule/' +
                  item.id +
                  '?from=' +
                  encodeURIComponent(
                    '/dashboard/member/schedule?' + params.toString(),
                  )
                }
                className={memberPanel + ' block p-4'}
              >
                <div className="flex gap-4">
                  <p className="w-14 shrink-0 text-base font-semibold tabular-nums">
                    {formatTimeVi(item.startsAt)}
                  </p>
                  <div className="min-w-0 flex-1">
                    <h2 className="text-base font-semibold">
                      {item.className}
                    </h2>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {item.trainerName}
                    </p>
                    <p className="mt-1 text-sm text-muted-foreground">
                      Đến {formatTimeVi(item.endsAt)}
                    </p>
                    <div className="mt-3 flex items-center justify-between gap-2">
                      <span className="text-sm text-muted-foreground">
                        {new Date(item.startsAt).getTime() <= now
                          ? 'Đã bắt đầu'
                          : item.remainingSlots > 0
                            ? 'Còn ' + item.remainingSlots + ' chỗ'
                            : 'Đã đủ chỗ'}
                      </span>
                      <span className="text-sm font-medium text-primary">
                        Xem lớp →
                      </span>
                    </div>
                  </div>
                </div>
              </Link>
            ))
          : mine.map((item) => (
              <Link
                key={item.id}
                href={
                  '/dashboard/member/schedule/' +
                  item.scheduleId +
                  '?from=' +
                  encodeURIComponent('/dashboard/member/schedule?tab=booked')
                }
                className={memberPanel + ' block p-4'}
              >
                <h2 className="text-base font-semibold">{item.className}</h2>
                <p className="mt-2 text-sm text-secondary-foreground">
                  {labelSlot(item.startsAt, item.endsAt)}
                </p>
                <p className="mt-1 text-sm text-muted-foreground">
                  {item.trainerName}
                </p>
                <p className="mt-3 text-sm text-primary">Xem đặt chỗ →</p>
              </Link>
            ))}
      </div>
      <div className="mt-5">
        <MemberMore
          hasMore={!!current.hasNextPage}
          busy={current.isFetchingNextPage}
          onClick={() => void current.fetchNextPage()}
        />
      </div>
    </section>
  );
}
export function MemberScheduleDetail({ id }: { id: string }) {
  const client = useQueryClient();
  const { showToast } = useToast();
  const [confirm, setConfirm] = useState<'book' | 'cancel' | null>(null),
    [busy, setBusy] = useState(false),
    [actionError, setActionError] = useState(''),
    [now, setNow] = useState(() => Date.now());
  const lock = useRef(false);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const schedule = useQuery({
    queryKey: ['member-schedule', id],
    enabled: isMemberId(id),
    queryFn: ({ signal }) =>
      apiClient<ClassScheduleDetail>('/class-schedules/' + id, {
        signal,
        skipCache: true,
      }),
  });
  const own = useQuery({
    queryKey: ['member-bookings', 'schedule', id],
    enabled: isMemberId(id),
    queryFn: ({ signal }) =>
      apiClient<PaginatedClassBookingsResponse>(
        '/class-bookings/my?scheduleId=' + id + '&limit=10',
        { signal, skipCache: true },
      ),
  });
  const quota = useMemberQuota();
  const item = schedule.data;
  const booking = own.data?.data.find((b) => b.status === BookingStatus.BOOKED);
  const q = quota.data?.find((q) => q.service === 'CLASS');
  const canCancel =
    booking && new Date(booking.startsAt).getTime() - now >= 7200000;
  const reason = !item
    ? ''
    : item.status === ScheduleStatus.CANCELLED
      ? 'Phòng tập đã hủy ca học này.'
      : new Date(item.startsAt).getTime() <= now
        ? 'Ca học đã bắt đầu. Vui lòng liên hệ lễ tân.'
        : item.remainingSlots < 1
          ? 'Lớp đã đủ chỗ.'
          : !q
            ? 'Gói hiện tại chưa có lượt lớp khả dụng.'
            : q.remaining === 0 && q.allocated !== null && !q.unlimited
              ? 'Bạn đã hết lượt lớp khả dụng.'
              : '';
  const act = async () => {
    if (lock.current || !confirm) return;
    lock.current = true;
    setBusy(true);
    setActionError('');
    try {
      await apiClient.post(
        confirm === 'cancel'
          ? '/class-bookings/' + booking?.id + '/cancel'
          : '/class-bookings',
        confirm === 'cancel' ? {} : { scheduleId: id },
      );
      showToast(
        confirm === 'cancel'
          ? q?.unlimited || q?.allocated === null
            ? 'Đã hủy chỗ. Gói lớp không giới hạn lượt.'
            : 'Đã hủy chỗ và trả lại lượt giữ.'
          : 'Đã đăng ký lớp thành công.',
      );
      setConfirm(null);
      await Promise.all(
        [
          'member-bookings',
          'member-schedules',
          'member-schedule',
          'member-quota',
          'member-overview',
          'member-subscriptions',
        ].map((key) => client.invalidateQueries({ queryKey: [key] })),
      );
    } catch (cause) {
      setActionError(
        cause instanceof Error
          ? cause.message
          : 'Không thể cập nhật. Vui lòng thử lại.',
      );
      await Promise.all([schedule.refetch(), own.refetch(), quota.refetch()]);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return (
    <section className="mx-auto max-w-xl">
      <MemberHeading title="Chi tiết lớp" back="/dashboard/member/schedule" />
      <DataState
        variant="detail"
        loading={
          isMemberId(id) &&
          (schedule.isPending || own.isPending || quota.isPending)
        }
        error={
          !isMemberId(id)
            ? 'Không tìm thấy ca học.'
            : schedule.isError || own.isError || quota.isError
              ? 'Không thể tải đầy đủ thông tin lớp.'
              : ''
        }
        onRetry={() => {
          void schedule.refetch();
          void own.refetch();
          void quota.refetch();
        }}
      />
      {item && !own.isError && !quota.isError && (
        <>
          <article className={memberPanel + ' p-5'}>
            <h2 className="text-2xl font-semibold">{item.className}</h2>
            <p className="mt-4 text-base">{formatDateVi(item.startsAt)}</p>
            <p className="mt-1 text-xl font-semibold tabular-nums">
              {formatTimeVi(item.startsAt)} – {formatTimeVi(item.endsAt)}
            </p>
            <dl className="mt-5 space-y-4 border-t border-line-tint/10 pt-5">
              <div>
                <dt className="text-sm text-muted-foreground">
                  Huấn luyện viên
                </dt>
                <dd className="mt-1">{item.trainerName}</dd>
              </div>
              <div>
                <dt className="text-sm text-muted-foreground">Chỗ còn</dt>
                <dd className="mt-1">
                  {item.remainingSlots} / {item.capacity}
                </dd>
              </div>
            </dl>
            {item.classDescription && (
              <p className="mt-5 whitespace-pre-wrap text-base leading-6 text-secondary-foreground">
                {item.classDescription}
              </p>
            )}
          </article>
          {item.cancelReason && (
            <p className="mt-4 rounded-xl border border-amber-400/20 p-4 text-sm leading-6 text-status-warning">
              Lý do hủy: {item.cancelReason}
            </p>
          )}
          <p className="my-5 text-sm leading-6 text-muted-foreground">
            Đặt lớp sẽ giữ một lượt của gói có hạn mức. Bạn có thể hủy trước giờ
            học ít nhất 2 tiếng.
          </p>
          {booking ? (
            <>
              <p className="mb-4 text-base text-status-success">
                Bạn đã đăng ký ca học này.
              </p>
              <button
                type="button"
                disabled={!canCancel || busy}
                onClick={() => {
                  setActionError('');
                  setConfirm('cancel');
                }}
                className="min-h-12 w-full rounded-xl border border-line-tint/15 text-base disabled:opacity-40"
              >
                Hủy chỗ
              </button>
              {!canCancel && (
                <p className="mt-3 text-sm text-muted-foreground">
                  Đã qua thời hạn tự hủy. Liên hệ lễ tân nếu cần hỗ trợ.
                </p>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={!!reason || busy || own.isPending || quota.isPending}
                onClick={() => {
                  setActionError('');
                  setConfirm('book');
                }}
                className={memberButton + ' w-full'}
              >
                Đăng ký lớp
              </button>
              {reason && (
                <p className="mt-3 text-sm text-status-warning">{reason}</p>
              )}
            </>
          )}
          {actionError && !confirm && (
            <p role="alert" className="mt-4 text-sm text-status-danger">
              {actionError}
            </p>
          )}
        </>
      )}
      {confirm && item && (
        <ConfirmDialog
          open
          destructive={confirm === 'cancel'}
          title={confirm === 'cancel' ? 'Hủy chỗ lớp học?' : 'Xác nhận đăng ký'}
          description={
            item.className +
            ' — ' +
            labelSlot(item.startsAt, item.endsAt) +
            (confirm === 'cancel'
              ? q?.unlimited || q?.allocated === null
                ? '. Gói lớp không giới hạn; hủy chỗ không cộng thêm lượt.'
                : '. Lượt đang giữ sẽ được trả lại.'
              : q?.unlimited || q?.allocated === null
                ? '. Gói lớp không giới hạn lượt.'
                : '. Một lượt lớp sẽ được giữ.')
          }
          confirmLabel={
            busy ? 'Đang xử lý…' : confirm === 'cancel' ? 'Hủy chỗ' : 'Đăng ký'
          }
          cancelLabel="Quay lại"
          onConfirm={() => void act()}
          onClose={() => {
            if (!busy) {
              setConfirm(null);
              setActionError('');
            }
          }}
          isSubmitting={busy}
        >
          {actionError && (
            <p role="alert" className="mt-3 text-sm text-status-danger">
              {actionError}
            </p>
          )}
        </ConfirmDialog>
      )}
    </section>
  );
}
export function MemberScheduleHistory() {
  const params = useSearchParams();
  const bookingId = params.get('booking');
  const filter = isMemberId(bookingId ?? '') ? bookingId : null;
  const list = useInfiniteQuery({
    queryKey: ['member-bookings', 'history', filter],
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) =>
      apiClient<PaginatedClassBookingsResponse>(
        '/class-bookings/my?limit=10&page=' +
          pageParam +
          (filter ? '&bookingId=' + filter : '&view=PAST'),
        { signal, skipCache: true },
      ),
    getNextPageParam: (last) =>
      last.meta.page < last.meta.totalPages ? last.meta.page + 1 : undefined,
  });
  const bookings = list.data?.pages.flatMap((p) => p.data) ?? [];
  const rows = memberHistoryRows(bookings);
  return (
    <section>
      <MemberHeading
        title="Lịch sử lớp"
        back="/dashboard/member/schedule?tab=booked"
      />
      <DataState
        variant="list"
        loading={list.isPending}
        refreshing={list.isFetching && !list.isPending}
        error={list.isError ? 'Không thể tải lịch sử lớp.' : ''}
        onRetry={() => void list.refetch()}
      />
      {!list.isPending && !list.isError && !rows.length && (
        <MemberEmpty>Chưa có lịch sử lớp phù hợp.</MemberEmpty>
      )}
      <div className="space-y-3">
        {rows.map((entry) => (
          <details key={entry.key} className={memberPanel + ' p-4'}>
            <summary className="cursor-pointer text-base font-medium">
              {entry.className}
              <span className="mt-2 block text-sm font-normal text-muted-foreground">
                {entry.summaryText.split(' — ')[0]} ·{' '}
                {eventTimestamp.format(new Date(entry.occurredAtIso))}
              </span>
            </summary>
            <div className="mt-4 space-y-2 border-t border-line-tint/5 pt-4 text-sm leading-6 text-secondary-foreground">
              <p>{entry.slotLabel}</p>
              <p>{entry.summaryText}</p>
              {entry.actorDetail && <p>{entry.actorDetail}</p>}
            </div>
          </details>
        ))}
      </div>
      <div className="mt-5">
        <MemberMore
          hasMore={!!list.hasNextPage}
          busy={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
        />
      </div>
      {filter && (
        <Link
          href="/dashboard/member/schedule/history"
          className="mt-4 flex min-h-11 items-center text-primary"
        >
          Xem toàn bộ lịch sử →
        </Link>
      )}
      <p className="mt-5 text-sm text-muted-foreground">
        {bookings.length > 0
          ? 'Lịch sử giữ nguyên các lần hủy và đặt lại.'
          : ''}
      </p>
    </section>
  );
}
