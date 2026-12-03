'use client';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import {
  PaymentStatus,
  type MemberDetail,
  type SubscriptionDetail,
  type PaginatedClassBookingsResponse,
} from '@gym/contracts';
import { apiClient } from '@/services/api-client';
import { DataState } from '@/components/shared/data-state';
import { formatDateVi, formatTimeVi } from '@/lib/formatters';
import { SubscriptionStatusBadge } from '@/components/shared/domain-status-badge';
import {
  MemberHeading,
  MemberBell,
  memberPanel,
  memberButton,
} from '@/features/member-portal/member-ui';
import { currentMemberSubscription } from '@/features/member-portal/member-billing';
export default function MemberOverviewPage() {
  const query = useQuery({
    queryKey: ['member-overview'],
    queryFn: async ({ signal }) => {
      const [member, subscriptions, bookings] = await Promise.all([
        apiClient<MemberDetail>('/members/me', { signal, skipCache: true }),
        apiClient<SubscriptionDetail[]>('/subscriptions/me', {
          signal,
          skipCache: true,
        }),
        apiClient<PaginatedClassBookingsResponse>(
          '/class-bookings/my?view=UPCOMING&limit=1',
          { signal, skipCache: true },
        ),
      ]);
      return { member, subscriptions, bookings };
    },
  });
  const data = query.data;
  const active = currentMemberSubscription(data?.subscriptions ?? []);
  const quota = active?.quotas.find((q) => q.service === 'CLASS');
  const next = data?.bookings.data[0];
  return (
    <section>
      <MemberHeading
        title={data?.member.fullName ?? 'Trang chính'}
        action={<MemberBell />}
      />
      <DataState
        variant="inline"
        loading={query.isPending}
        error={query.isError ? 'Không thể tải thông tin hội viên.' : ''}
        onRetry={() => void query.refetch()}
      />
      {data && (
        <>
          <section className="mb-7">
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2 className="text-base font-medium text-zinc-400">
                Buổi tập sắp tới
              </h2>
              <Link
                href="/dashboard/member/schedule?tab=booked"
                className="flex min-h-11 items-center text-sm text-[#FF5500]"
              >
                Xem lịch →
              </Link>
            </div>
            {next ? (
              <Link
                href={'/dashboard/member/schedule/' + next.scheduleId}
                className={memberPanel + ' block p-5'}
              >
                <p className="text-sm text-zinc-400">
                  {formatDateVi(next.startsAt)}
                </p>
                <p className="mt-2 text-2xl font-semibold tabular-nums">
                  {formatTimeVi(next.startsAt)} – {formatTimeVi(next.endsAt)}
                </p>
                <h3 className="mt-4 text-lg font-semibold">{next.className}</h3>
                <p className="mt-1 text-sm text-zinc-400">{next.trainerName}</p>
              </Link>
            ) : (
              <div className="border-y border-white/10 py-6">
                <p className="mb-4 text-base text-zinc-300">
                  Chưa có lớp sắp tới.
                </p>
                <Link
                  href="/dashboard/member/schedule"
                  className={memberButton}
                >
                  Tìm lớp để tập
                </Link>
              </div>
            )}
          </section>
          <section>
            <h2 className="mb-3 text-base font-medium text-zinc-400">
              Gói đang sử dụng
            </h2>
            {active ? (
              <div className={memberPanel + ' p-5'}>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="text-lg font-semibold">{active.plan.name}</p>
                  <SubscriptionStatusBadge status={active.effectiveStatus} />
                </div>
                <p className="mt-3 text-sm text-zinc-400">
                  Hết hạn {formatDateVi(active.endDate)}
                </p>
                {active.paymentStatus !== PaymentStatus.PAID && (
                  <p className="mt-3 text-sm leading-6 text-amber-200">
                    Gói chưa thanh toán đủ. Liên hệ lễ tân trước khi vào tập
                    hoặc đặt lớp.
                  </p>
                )}
                {quota && (
                  <div className="mt-5 flex flex-wrap items-end justify-between gap-3 border-t border-white/10 pt-4">
                    <div>
                      <p className="text-sm text-zinc-400">Lượt lớp khả dụng</p>
                      <p className="mt-1 text-2xl font-semibold">
                        {quota.allocated === null
                          ? 'Không giới hạn'
                          : Math.max(
                              0,
                              quota.allocated - quota.used - quota.reserved,
                            )}
                      </p>
                      <p className="mt-1 text-sm text-zinc-400">
                        Đang giữ {quota.reserved} lượt
                      </p>
                    </div>
                    <Link
                      href="/dashboard/member/billing"
                      className="flex min-h-11 items-center text-sm text-[#FF5500]"
                    >
                      Chi tiết gói →
                    </Link>
                  </div>
                )}
              </div>
            ) : (
              <p className="border-y border-white/10 py-6 text-base leading-6 text-zinc-400">
                Chưa có gói đang hoạt động. Liên hệ lễ tân để đăng ký hoặc gia
                hạn.
              </p>
            )}
          </section>
        </>
      )}
    </section>
  );
}
