'use client';
import { useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import {
  CheckinStatus,
  CheckinVerificationSource,
  type PaginatedCheckinsResponse,
  type TodayCheckinStats,
} from '@gym/contracts';
import { LoadingSkeleton } from '@/components/shared/loading-skeleton';
import { Button } from '@/components/ui/button';
import { apiClient } from '@/services/api-client';
import { cn, formatDateTimeVi } from '@/lib/utils';
import { resolveStationId } from './station';
import { DeskScanStationControl } from './desk-scan-station-control';
import { ManualCheckin } from './manual-checkin';

export function ReceptionMonitor() {
  const stationId = resolveStationId(useSearchParams().get('station'));
  const [filter, setFilter] = useState<'all' | 'accepted' | 'rejected'>('all');
  const history = useQuery({
    queryKey: ['reception-checkins'],
    queryFn: ({ signal }) =>
      apiClient.get<PaginatedCheckinsResponse>('/checkins?limit=25', {
        signal,
        skipCache: true,
      }),
    refetchInterval: 10000,
    retry: 1,
  });
  const stats = useQuery({
    queryKey: ['reception-checkin-stats'],
    queryFn: ({ signal }) =>
      apiClient.get<TodayCheckinStats>('/checkins/today-stats', {
        signal,
        skipCache: true,
      }),
    refetchInterval: 10000,
    retry: 1,
  });
  const rows = (history.data?.data ?? []).filter(
    (entry) =>
      filter === 'all' ||
      (filter === 'accepted'
        ? entry.status === CheckinStatus.ACCEPTED
        : entry.status === CheckinStatus.REJECTED),
  );
  const refresh = () => {
    void history.refetch();
    void stats.refetch();
  };
  return (
    <div className="space-y-5 pb-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold tracking-tight text-foreground">
          Check-in
        </h1>
        <p
          className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground"
          aria-label="Lượt check-in hôm nay"
        >
          <span>
            Hôm nay{' '}
            <strong className="ml-1 tabular-nums text-foreground">
              {stats.isError ? '—' : (stats.data?.total ?? '—')}
            </strong>
          </span>
          <span>
            Thành công{' '}
            <strong className="ml-1 tabular-nums text-status-success">
              {stats.isError ? '—' : (stats.data?.accepted ?? '—')}
            </strong>
          </span>
          <span>
            Từ chối{' '}
            <strong className="ml-1 tabular-nums text-status-danger">
              {stats.isError ? '—' : (stats.data?.rejected ?? '—')}
            </strong>
          </span>
        </p>
      </header>
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <DeskScanStationControl />
        <div className="min-w-0 xl:col-start-2 xl:row-span-2 xl:row-start-1">
          <ManualCheckin key={stationId} stationId={stationId} />
        </div>
        <section className="min-w-0 overflow-hidden rounded-2xl border border-border bg-surface xl:col-start-1 xl:row-start-2">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border p-5">
            <div>
              <h2 className="font-semibold text-foreground">
                Lịch sử check-in
              </h2>
              <p className="mt-1 text-xs text-muted-foreground">
                25 lượt gần nhất · Camera và lễ tân
              </p>
            </div>
            <div className="flex items-center gap-2">
              <div
                role="group"
                aria-label="Lọc kết quả"
                className="flex rounded-lg border border-border p-1"
              >
                {(
                  [
                    { value: 'all', label: 'Tất cả' },
                    { value: 'accepted', label: 'Thành công' },
                    { value: 'rejected', label: 'Từ chối' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={filter === item.value}
                    onClick={() => setFilter(item.value)}
                    className={cn(
                      'rounded px-3 py-2 text-xs',
                      filter === item.value
                        ? 'selection-active'
                        : 'text-muted-foreground',
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <Button
                variant="ghost"
                aria-label="Làm mới dữ liệu"
                onClick={refresh}
              >
                <RefreshCw
                  className={history.isFetching ? 'animate-spin' : ''}
                />
              </Button>
            </div>
          </div>
          {history.isError && (
            <p role="alert" className="px-5 py-3 text-sm text-status-warning">
              Chưa tải được lịch sử mới nhất. Bấm làm mới để thử lại.
            </p>
          )}

          <div className="divide-y divide-border md:hidden">
            {history.isPending ? (
              <div className="p-4">
                <LoadingSkeleton variant="list" />
              </div>
            ) : !rows.length ? (
              <p className="p-5 text-sm text-muted-foreground">
                Chưa có lượt phù hợp.
              </p>
            ) : (
              rows.map((entry) => (
                <article key={entry.id} className="space-y-2 p-4">
                  <div className="flex items-start justify-between gap-3">
                    <p className="min-w-0 font-medium text-foreground">
                      {entry.memberFullName}
                    </p>
                    <span
                      className={cn(
                        'shrink-0 text-xs font-medium',
                        entry.status === CheckinStatus.ACCEPTED
                          ? 'text-status-success'
                          : 'text-status-danger',
                      )}
                    >
                      {entry.status === CheckinStatus.ACCEPTED
                        ? 'Thành công'
                        : 'Từ chối'}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {formatDateTimeVi(entry.checkedInAt)} ·{' '}
                    {entry.planName ?? 'Chưa có gói'}
                  </p>
                  <p className="text-xs leading-5 text-muted-foreground">
                    {entry.rejectionReason ??
                      (entry.verificationSource ===
                      CheckinVerificationSource.MANUAL
                        ? 'Lễ tân ghi nhận'
                        : entry.verificationSource ===
                            CheckinVerificationSource.FACE_SERVER_VERIFIED
                          ? 'Camera nhận diện'
                          : 'Lịch sử cũ')}
                  </p>
                </article>
              ))
            )}
          </div>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full min-w-[800px] table-fixed text-left text-sm">
              <caption className="sr-only">
                Lịch sử check-in tại phòng tập
              </caption>
              <colgroup>
                <col className="w-[20%]" />
                <col className="w-[23%]" />
                <col className="w-[17%]" />
                <col className="w-[12%]" />
                <col className="w-[28%]" />
              </colgroup>
              <thead className="border-b border-border text-xs text-muted-foreground">
                <tr>
                  {[
                    'Thời gian',
                    'Hội viên',
                    'Gói tập',
                    'Kết quả',
                    'Chi tiết',
                  ].map((label) => (
                    <th
                      key={label}
                      scope="col"
                      className="px-5 py-3 font-medium"
                    >
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-line-tint/5">
                {!rows.length ? (
                  <tr>
                    <td
                      colSpan={5}
                      className="px-5 py-10 text-center text-muted-foreground"
                    >
                      {history.isPending ? (
                        <LoadingSkeleton variant="inline" />
                      ) : history.isError ? (
                        'Chưa có dữ liệu để hiển thị.'
                      ) : (
                        'Không có lượt phù hợp trong danh sách gần nhất.'
                      )}
                    </td>
                  </tr>
                ) : (
                  rows.map((entry) => (
                    <tr key={entry.id} className="align-top">
                      <td className="whitespace-nowrap px-5 py-4 font-mono text-xs text-secondary-foreground">
                        {formatDateTimeVi(entry.checkedInAt)}
                      </td>
                      <td className="break-words px-5 py-4">
                        <p className="font-medium text-foreground">
                          {entry.memberFullName}
                        </p>
                        <p className="mt-1 font-mono text-xs text-subtle-foreground">
                          {entry.memberCode}
                        </p>
                      </td>
                      <td className="break-words px-5 py-4 text-secondary-foreground">
                        {entry.planName ?? '—'}
                      </td>
                      <td
                        className={cn(
                          'whitespace-nowrap px-5 py-4 text-xs',
                          entry.status === CheckinStatus.ACCEPTED
                            ? 'text-status-success'
                            : 'text-status-danger',
                        )}
                      >
                        {entry.status === CheckinStatus.ACCEPTED
                          ? 'Thành công'
                          : 'Từ chối'}
                      </td>
                      <td className="break-words px-5 py-4 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
                        {entry.rejectionReason ??
                          (entry.verificationSource ===
                          CheckinVerificationSource.FACE_SERVER_VERIFIED
                            ? 'Camera nhận diện'
                            : entry.verificationSource ===
                                CheckinVerificationSource.MANUAL
                              ? 'Lễ tân ghi nhận'
                              : 'Lịch sử cũ')}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
