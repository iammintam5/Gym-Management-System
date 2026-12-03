'use client';
import { ThemeSelect } from '@/components/shared/theme-select';
import Link from 'next/link';
import { useAuthStore } from '@/stores/auth-store';
import {
  MemberHeading,
  MemberRow,
  memberPanel,
} from '@/features/member-portal/member-ui';
import { useMemberPortal } from '@/features/member-portal/member-shell';
export default function MemberAccountPage() {
  const user = useAuthStore((s) => s.user);
  const { unread } = useMemberPortal();
  return (
    <section className="mx-auto max-w-xl">
      <MemberHeading title="Tài khoản" />
      <div className="mb-7 flex items-center gap-4 py-2">
        <span className="flex size-14 shrink-0 items-center justify-center rounded-full bg-foreground/5 text-xl text-primary">
          {user?.fullName?.trim().split(' ').at(-1)?.[0]}
        </span>
        <div className="min-w-0">
          <p className="break-words text-lg font-semibold">{user?.fullName}</p>
          <p className="mt-1 break-all text-sm text-muted-foreground">
            {user?.email}
          </p>
        </div>
      </div>
      <div className={memberPanel + ' divide-y divide-line-tint/5 px-4'}>
        <MemberRow
          href="/dashboard/member/account/profile"
          title="Hồ sơ cá nhân"
        />
        <MemberRow
          href="/dashboard/member/account/password"
          title="Đổi mật khẩu"
        />
        <MemberRow
          href="/dashboard/member/notifications?from=%2Fdashboard%2Fmember%2Faccount"
          title="Thông báo"
          trailing={
            unread > 0 ? (
              <span className="text-sm text-primary">{unread} chưa đọc</span>
            ) : undefined
          }
        />
        <ThemeSelect />
        <MemberRow href="/" title="Trang chủ Aura Gym" />
      </div>
      <p className="my-5 text-sm leading-6 text-muted-foreground">
        Thông tin định danh và ảnh nhận diện được cập nhật tại quầy lễ tân.
      </p>
      <button
        type="button"
        onClick={() => window.dispatchEvent(new Event('aura:logout'))}
        className="mt-5 min-h-12 w-full rounded-xl border border-rose-500/20 text-base font-medium text-status-danger"
      >
        Đăng xuất
      </button>
      <Link href="/dashboard/member" className="sr-only">
        Trang chính
      </Link>
    </section>
  );
}
