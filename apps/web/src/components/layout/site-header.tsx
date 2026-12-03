'use client';

import Link from 'next/link';
import { ThemeSelect } from '@/components/shared/theme-select';
import { useRouter } from 'next/navigation';
import { UserRole } from '@gym/contracts';
import { Flame, LogOut, UserRound } from 'lucide-react';
import { useAuthStore } from '@/stores/auth-store';
import { clearTokens } from '@/lib/auth-tokens';
import { apiClient } from '@/services/api-client';

export function SiteHeader() {
  const router = useRouter();
  const { isAuthenticated, user, logout } = useAuthStore();

  const destination = user?.roles.includes(UserRole.ADMIN)
    ? ['/dashboard', 'Quản trị']
    : user?.roles.includes(UserRole.STAFF)
      ? ['/dashboard/staff', 'Quầy lễ tân']
      : user?.roles.includes(UserRole.TRAINER)
        ? ['/dashboard/schedule', 'Lịch giảng dạy']
        : ['/dashboard/member', 'Khu vực hội viên'];
  async function handleLogout() {
    try {
      await apiClient('/auth/logout', { method: 'POST' });
    } catch {
      // Ignore expired session error
    } finally {
      clearTokens();
      logout();
      router.push('/login');
      router.refresh();
    }
  }

  return (
    <header className="sticky top-0 z-50 border-b border-border bg-background/90 backdrop-blur-md">
      <nav
        aria-label="Điều hướng chính"
        className="mx-auto flex max-w-7xl items-center justify-between px-4 py-4 sm:px-6"
      >
        <Link href="/" className="flex items-center gap-2">
          <Flame className="h-5 w-5 fill-brand text-brand" />
          <span className="font-heading text-xl font-bold tracking-wider uppercase text-foreground">
            AURA<span className="text-brand">GYM</span>
          </span>
        </Link>

        <div className="hidden items-center gap-8 text-sm text-secondary-foreground md:flex">
          <Link href="/" className="transition-colors hover:text-foreground">
            Trang chủ
          </Link>
          <Link
            href="/#programs"
            className="transition-colors hover:text-foreground"
          >
            Chương trình
          </Link>
          <Link
            href="/#schedule"
            className="transition-colors hover:text-foreground"
          >
            Lịch tập
          </Link>
          <Link
            href="/#packages"
            className="transition-colors hover:text-foreground"
          >
            Bảng giá
          </Link>
          <Link
            href="/#trainers"
            className="transition-colors hover:text-foreground"
          >
            Huấn luyện viên
          </Link>
        </div>

        <div className="flex items-center gap-2 sm:gap-3">
          <ThemeSelect compact />
          {isAuthenticated && user ? (
            <>
              <Link
                href={destination[0]!}
                aria-label={destination[1]!}
                className="rounded-[10px] bg-primary px-5 py-2 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary-hover"
              >
                <UserRound className="size-4 sm:hidden" />
                <span className="hidden sm:inline">{destination[1]}</span>
              </Link>
              <button
                type="button"
                onClick={handleLogout}
                title="Đăng xuất"
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[10px] border border-border px-3.5 py-2 text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Đăng xuất</span>
              </button>
            </>
          ) : (
            <Link
              href="/login"
              className="rounded-[10px] bg-primary px-5 py-2 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary-hover"
            >
              Đăng nhập
            </Link>
          )}
        </div>
      </nav>
    </header>
  );
}
