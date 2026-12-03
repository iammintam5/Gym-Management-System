'use client';
import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { usePathname, useRouter } from 'next/navigation';
import Link from 'next/link';
import { House, CalendarDays, CreditCard, UserRound } from 'lucide-react';
import {
  normalizePersistedUserRoles,
  UserRole,
  NOTIFICATION_POLICY,
  type AuthUserProfile,
  type UserNotificationsResponse,
} from '@gym/contracts';
import { useAuthStore } from '@/stores/auth-store';
import {
  apiClient,
  ApiClientError,
  clearApiClientCache,
} from '@/services/api-client';
import { clearTokens } from '@/lib/auth-tokens';
import { DataState } from '@/components/shared/data-state';
import { useMemberNavigationGuard } from './use-member-navigation-guard';
const PortalContext = createContext<{
  unread: number;
  refreshNotifications: () => Promise<void>;
  previousPath: string | null;
  registerDirty: (value: boolean) => void;
  requestNavigation: (action: () => void) => void;
}>({
  unread: 0,
  refreshNotifications: async () => {},
  previousPath: null,
  registerDirty: () => {},
  requestNavigation: (action) => action(),
});
export const useMemberPortal = () => useContext(PortalContext);
const nav = [
  ['/dashboard/member', 'Trang chính', House],
  ['/dashboard/member/schedule', 'Lịch lớp', CalendarDays],
  ['/dashboard/member/billing', 'Gói tập', CreditCard],
  ['/dashboard/member/account', 'Tài khoản', UserRound],
] as const;
export function MemberPortalShell({ children }: { children: ReactNode }) {
  const { user, setUser, logout } = useAuthStore();
  const pathname = usePathname();
  const router = useRouter();
  const client = useQueryClient();
  const navigation = useMemberNavigationGuard();
  const [ready, setReady] = useState(false),
    [error, setError] = useState(''),
    [retry, setRetry] = useState(0);
  const [navigationHistory, setNavigationHistory] = useState<{
    current: string;
    previous: string | null;
  }>({ current: pathname, previous: null });
  if (navigationHistory.current !== pathname)
    setNavigationHistory({
      current: pathname,
      previous: navigationHistory.current,
    });
  useEffect(() => {
    const controller = new AbortController();
    apiClient<AuthUserProfile>('/auth/me', {
      signal: controller.signal,
      skipCache: true,
    })
      .then((profile) => {
        if (controller.signal.aborted) return;
        const roles = normalizePersistedUserRoles(profile.roles);
        if (!profile.isActive) {
          clearTokens();
          logout();
          router.replace('/login');
          return;
        }
        setUser(profile);
        const destination = roles.includes(UserRole.ADMIN)
          ? '/dashboard'
          : roles.includes(UserRole.STAFF)
            ? '/dashboard/staff'
            : roles.includes(UserRole.TRAINER)
              ? '/dashboard/schedule'
              : roles.includes(UserRole.MEMBER)
                ? null
                : '/login';
        if (destination) {
          router.replace(destination);
          return;
        }
        setReady(true);
        setError('');
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        if (
          cause instanceof ApiClientError &&
          (cause.status === 401 || cause.status === 403)
        ) {
          clearTokens();
          logout();
          router.replace('/login');
        } else
          setError('Không thể xác minh phiên đăng nhập. Vui lòng thử lại.');
      });
    return () => controller.abort();
  }, [setUser, logout, router, retry]);
  const badge = useQuery({
    queryKey: ['member-unread', user?.id],
    enabled: ready && !!user?.id,
    queryFn: ({ signal }) =>
      apiClient<UserNotificationsResponse>('/notifications/my?limit=1', {
        signal,
        skipCache: true,
      }),
    refetchInterval: NOTIFICATION_POLICY.foregroundPollIntervalMs,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
  const refreshNotifications = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['member-unread'] }),
      client.invalidateQueries({ queryKey: ['member-notifications'] }),
    ]);
  };
  useEffect(() => {
    const signOut = async () => {
      try {
        await apiClient.post('/auth/logout', {});
      } catch {
        /* Local sign-out remains available when offline. */
      } finally {
        clearTokens();
        clearApiClientCache();
        client.clear();
        logout();
        router.replace('/login');
      }
    };
    const listener = () => void signOut();
    window.addEventListener('aura:logout', listener);
    return () => window.removeEventListener('aura:logout', listener);
  }, [client, logout, router]);
  if (!ready || error)
    return (
      <div className="mx-auto max-w-xl p-6">
        <DataState
          variant="list"
          loading={!error}
          error={error}
          onRetry={() => setRetry((n) => n + 1)}
        />
      </div>
    );
  const formPage =
    pathname.endsWith('/password') ||
    pathname.endsWith('/profile') ||
    pathname.endsWith('/freezes/new');
  return (
    <PortalContext.Provider
      value={{
        unread: badge.data?.unreadCount ?? 0,
        refreshNotifications,
        previousPath: navigationHistory.previous,
        registerDirty: navigation.registerDirty,
        requestNavigation: navigation.requestNavigation,
      }}
    >
      <div
        onClickCapture={navigation.captureClick}
        className="min-h-dvh bg-background text-foreground"
      >
        <a href="#main-content" className="sr-only focus:not-sr-only">
          Đến nội dung chính
        </a>
        <aside className="fixed inset-y-0 left-0 hidden w-56 border-r border-line-tint/10 bg-sidebar px-5 py-8 lg:block">
          <Link
            href="/dashboard/member"
            className="font-display text-2xl tracking-widest"
          >
            AURA GYM
          </Link>
          <nav
            aria-label="Điều hướng hội viên desktop"
            className="mt-10 space-y-2"
          >
            {nav.map(([href, label, Icon]) => (
              <Link
                key={href}
                href={href}
                aria-current={
                  (
                    href === '/dashboard/member'
                      ? pathname === href
                      : pathname.startsWith(href)
                  )
                    ? 'page'
                    : undefined
                }
                className="flex min-h-12 items-center gap-3 rounded-xl px-3 text-base aria-[current=page]:sidebar-active"
              >
                <Icon className="size-5" />
                {label}
              </Link>
            ))}
          </nav>
          <Link href="/" className="mt-12 block py-3 text-muted-foreground">
            Trang chủ Aura Gym
          </Link>
        </aside>
        <div className="lg:ml-56">
          <main
            id="main-content"
            className="mx-auto max-w-4xl px-4 pt-[max(1.25rem,env(safe-area-inset-top))] pb-[calc(6rem+env(safe-area-inset-bottom))] sm:px-6 lg:py-8"
          >
            {children}
          </main>
        </div>
        {!formPage && (
          <nav
            aria-label="Điều hướng hội viên"
            className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-line-tint/10 bg-sidebar/95 px-1 pt-1 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur lg:hidden"
          >
            {nav.map(([href, label, Icon]) => {
              const active =
                href === '/dashboard/member'
                  ? pathname === href
                  : pathname.startsWith(href);
              return (
                <Link
                  key={href}
                  href={href}
                  aria-current={active ? 'page' : undefined}
                  className="flex min-h-14 min-w-0 flex-col items-center justify-center gap-1 rounded-xl text-[12px] text-muted-foreground aria-[current=page]:text-primary"
                >
                  <Icon className="size-5" />
                  <span>{label}</span>
                </Link>
              );
            })}
          </nav>
        )}
      </div>
      {navigation.dialog}
    </PortalContext.Provider>
  );
}
