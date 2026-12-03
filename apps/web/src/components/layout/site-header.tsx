'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Flame, LogOut } from 'lucide-react';
import { useAuthStore } from '@/stores/auth-store';
import { clearTokens } from '@/lib/auth-tokens';
import { apiClient } from '@/services/api-client';
import { ThemeToggle } from '@/components/ui/theme-toggle';

export function SiteHeader() {
  const router = useRouter();
  const { isAuthenticated, user, logout } = useAuthStore();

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
    <header className="sticky top-0 z-50 border-b border-zinc-200 bg-[#F8F7F4]/95 backdrop-blur-md">
      <nav
        aria-label="Điều hướng chính"
        className="mx-auto flex max-w-7xl items-center justify-between px-6 py-4"
      >
        <Link href="/" className="flex items-center gap-2">
          <Flame className="h-5 w-5 fill-[#FF5500] text-[#FF5500]" />
          <span className="font-heading text-xl font-bold tracking-wider uppercase text-zinc-950">
            AURA<span className="text-[#FF5500]">GYM</span>
          </span>
        </Link>

        <div className="hidden items-center gap-8 text-sm font-medium text-zinc-600 md:flex">
          <Link href="/" className="transition-colors hover:text-[#DB4900]">
            Trang chủ
          </Link>
          <Link
            href="/#programs"
            className="transition-colors hover:text-[#DB4900]"
          >
            Chương trình
          </Link>
          <Link
            href="/#schedule"
            className="transition-colors hover:text-[#DB4900]"
          >
            Lịch tập
          </Link>
          <Link
            href="/#packages"
            className="transition-colors hover:text-[#DB4900]"
          >
            Bảng giá
          </Link>
          <Link
            href="/#trainers"
            className="transition-colors hover:text-[#DB4900]"
          >
            Huấn luyện viên
          </Link>
        </div>

        <div className="flex items-center gap-3">
          <ThemeToggle />
          {isAuthenticated && user ? (
            <>
              <Link
                href="/dashboard"
                className="rounded-[10px] bg-[#FF5500] px-5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#e04b00]"
              >
                Vào bảng điều khiển
              </Link>
              <button
                type="button"
                onClick={handleLogout}
                title="Đăng xuất"
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[10px] border border-zinc-300 px-3.5 py-2 text-xs text-zinc-600 transition-colors hover:border-[#FF5500] hover:text-zinc-950"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Đăng xuất</span>
              </button>
            </>
          ) : (
            <Link
              href="/login"
              className="rounded-[10px] bg-[#FF5500] px-5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#e04b00]"
            >
              Đăng nhập
            </Link>
          )}
        </div>
      </nav>
    </header>
  );
}
