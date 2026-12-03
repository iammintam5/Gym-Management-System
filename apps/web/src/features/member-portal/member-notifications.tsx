'use client';
import { useState, useRef } from 'react';
import Link from 'next/link';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams, useRouter } from 'next/navigation';
import { type UserNotificationsResponse } from '@gym/contracts';
import { useAuthStore } from '@/stores/auth-store';
import { apiClient } from '@/services/api-client';
import { formatDateVi, formatDateTimeVi } from '@/lib/formatters';
import { DataState } from '@/components/shared/data-state';
import { MemberHeading, MemberMore, MemberEmpty } from './member-ui';
import { useMemberPortal } from './member-shell';
import { memberNotificationTarget } from './member-notification-target';
export function MemberNotifications() {
  const userId = useAuthStore((s) => s.user?.id);
  const params = useSearchParams(),
    router = useRouter();
  const unreadOnly = params.get('filter') === 'unread';
  const { refreshNotifications, unread } = useMemberPortal();
  const client = useQueryClient();
  const [error, setError] = useState(''),
    [busy, setBusy] = useState<string | null>(null);
  const mutation = useRef(false);
  const key = ['member-notifications', userId, unreadOnly];
  const list = useInfiniteQuery({
    queryKey: key,
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) =>
      apiClient<UserNotificationsResponse>(
        '/notifications/my?limit=15&page=' +
          pageParam +
          (unreadOnly ? '&unreadOnly=true' : ''),
        { signal, skipCache: true },
      ),
    getNextPageParam: (last) =>
      last.meta?.hasMore ? last.meta.page + 1 : undefined,
  });
  const rows = Array.from(
    new Map(
      (list.data?.pages.flatMap((p) => p.data) ?? []).map((item) => [
        item.id,
        item,
      ]),
    ).values(),
  );
  const mark = async (id: string) => {
    if (mutation.current) return;
    mutation.current = true;
    setBusy(id);
    setError('');
    try {
      await apiClient.patch(
        id === 'all'
          ? '/notifications/read-all'
          : '/notifications/' + id + '/read',
        {},
      );
      await client.cancelQueries({ queryKey: ['member-notifications'] });
      client.setQueriesData<{
        pages: UserNotificationsResponse[];
        pageParams: unknown[];
      }>({ queryKey: ['member-notifications'] }, (old) =>
        old
          ? {
              ...old,
              pages: old.pages.map((page) => ({
                ...page,
                data: page.data.map((row) =>
                  id === 'all' || row.id === id
                    ? { ...row, isRead: true, readAt: new Date().toISOString() }
                    : row,
                ),
              })),
            }
          : old,
      );
      await refreshNotifications();
    } catch {
      setError('Không thể cập nhật trạng thái đã đọc. Vui lòng thử lại.');
    } finally {
      mutation.current = false;
      setBusy(null);
    }
  };
  return (
    <section>
      <MemberHeading
        title="Thông báo"
        back="/dashboard/member"
        action={
          unread > 0 ? (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void mark('all')}
              className="min-h-11 px-2 text-sm text-primary disabled:opacity-40"
            >
              Đọc tất cả
            </button>
          ) : undefined
        }
      />
      <div className="mb-5 flex items-center gap-3">
        <div
          role="tablist"
          aria-label="Lọc thông báo"
          className="flex flex-1 rounded-xl bg-foreground/5 p-1"
        >
          {[
            ['all', 'Tất cả'],
            ['unread', 'Chưa đọc'],
          ].map(([value, label]) => (
            <button
              type="button"
              role="tab"
              aria-selected={unreadOnly === (value === 'unread')}
              key={value}
              onClick={() =>
                router.replace(
                  '/dashboard/member/notifications?filter=' + value,
                  { scroll: false },
                )
              }
              className="min-h-11 flex-1 rounded-lg px-2 text-sm text-muted-foreground transition-colors aria-selected:selection-active"
            >
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => void list.refetch()}
          className="min-h-11 px-2 text-sm text-muted-foreground"
        >
          Làm mới
        </button>
      </div>
      <DataState
        variant="list"
        loading={list.isPending}
        refreshing={list.isFetching && !list.isPending}
        error={
          list.isError ? 'Không thể tải thông báo. Vui lòng thử lại.' : error
        }
        onRetry={() => {
          setError('');
          void list.refetch();
        }}
      />
      {!list.isPending && !list.isError && !rows.length && (
        <MemberEmpty>
          {unreadOnly ? 'Bạn đã đọc tất cả thông báo.' : 'Chưa có thông báo.'}
        </MemberEmpty>
      )}
      <div className="space-y-2">
        {rows.map((item, index) => {
          const day = formatDateVi(item.createdAt),
            previous =
              index > 0 ? formatDateVi(rows[index - 1]?.createdAt) : null;
          const target = memberNotificationTarget(item);
          return (
            <div key={item.id}>
              {day !== previous && (
                <h2 className="mb-2 mt-6 text-sm font-medium text-muted-foreground">
                  {day}
                </h2>
              )}
              <details
                onToggle={(event) => {
                  if (event.currentTarget.open && !item.isRead)
                    void mark(item.id);
                }}
                className="rounded-xl border border-line-tint/[0.08] bg-surface px-4"
              >
                <summary className="cursor-pointer list-none py-4">
                  <div className="flex items-start gap-3">
                    {!item.isRead && (
                      <span
                        aria-label="Chưa đọc"
                        className="mt-2 size-2 shrink-0 rounded-full bg-primary"
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <h3
                        className={
                          'text-base leading-6 ' +
                          (!item.isRead
                            ? 'font-semibold'
                            : 'text-secondary-foreground')
                        }
                      >
                        {item.title}
                      </h3>
                      <p className="mt-1 line-clamp-2 text-sm leading-5 text-muted-foreground">
                        {item.body}
                      </p>
                      <p className="mt-2 text-xs text-subtle-foreground">
                        {formatDateTimeVi(item.createdAt)}
                        {busy === item.id ? ' — Đang cập nhật…' : ''}
                      </p>
                    </div>
                  </div>
                </summary>
                <div className="space-y-3 border-t border-line-tint/5 py-4">
                  <p className="whitespace-pre-wrap break-words text-base leading-6 text-secondary-foreground">
                    {item.body}
                  </p>
                  {target && (
                    <Link
                      href={target.href}
                      className="inline-flex min-h-11 items-center text-sm font-medium text-primary"
                    >
                      {target.label} →
                    </Link>
                  )}
                  {!item.isRead && (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void mark(item.id)}
                      className="min-h-11 text-sm text-muted-foreground"
                    >
                      Đánh dấu đã đọc
                    </button>
                  )}
                </div>
              </details>
            </div>
          );
        })}
      </div>
      <div className="mt-5">
        <MemberMore
          hasMore={!!list.hasNextPage}
          busy={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
        />
      </div>
    </section>
  );
}
