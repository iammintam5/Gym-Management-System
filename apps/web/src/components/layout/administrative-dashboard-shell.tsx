'use client';
import { LoadingSkeleton } from '@/components/shared/loading-skeleton';
import { ThemeSelect } from '@/components/shared/theme-select';
import { DateField } from '@/components/shared/date-field';

import { ModalFrame } from '@/components/ui/modal-frame';

import {
  useEffect,
  useRef,
  useState,
  useCallback,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  Flame,
  LayoutGrid,
  Users,
  CreditCard,
  Calendar,
  FileBarChart,
  QrCode,
  Receipt,
  Globe,
  LogOut,
  Bell,
  ChevronDown,
  Menu,
  X,
  CheckCheck,
  UserCog,
  KeyRound,
  Lock,
  Snowflake,
  ShieldCheck,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
} from 'lucide-react';
import {
  NOTIFICATION_POLICY,
  normalizePersistedUserRoles,
  UserRole,
  Gender,
  type AuthUserProfile,
  type EmployeeDetail,
  type MemberDetail,
  type UserNotificationsResponse,
} from '@gym/contracts';
import { useAuthStore } from '@/stores/auth-store';
import { clearTokens } from '@/lib/auth-tokens';
import { ApiError, apiClient } from '@/services/api-client';
import { cn } from '@/lib/utils';

interface NavItem {
  href: string;
  label: string;
  icon: typeof LayoutGrid;
  exact?: boolean;
  allowedRoles: UserRole[];
}

const NAV_ITEMS: ReadonlyArray<NavItem> = [
  // ADMIN Views (5 Core IronGym Screens)
  {
    href: '/dashboard',
    label: 'Tổng quan',
    icon: LayoutGrid,
    exact: true,
    allowedRoles: [UserRole.ADMIN],
  },
  {
    href: '/dashboard/trainer',
    label: 'Nhân sự',
    icon: Users,
    allowedRoles: [UserRole.ADMIN],
  },
  {
    href: '/dashboard/admin',
    label: 'Gói tập',
    icon: CreditCard,
    allowedRoles: [UserRole.ADMIN],
  },
  {
    href: '/dashboard/schedule',
    label: 'Lịch lớp',
    icon: Calendar,
    allowedRoles: [UserRole.ADMIN, UserRole.STAFF, UserRole.TRAINER],
  },
  {
    href: '/dashboard/reports',
    label: 'Báo cáo',
    icon: FileBarChart,
    allowedRoles: [UserRole.ADMIN],
  },
  {
    href: '/dashboard/audit-logs',
    label: 'Nhật ký',
    icon: ShieldCheck,
    allowedRoles: [UserRole.ADMIN],
  },

  // STAFF Views (4 Dedicated Front Desk & Cashier Modules)
  {
    href: '/dashboard/staff',
    label: 'Check-in',
    icon: QrCode,
    exact: true,
    allowedRoles: [UserRole.STAFF],
  },
  {
    href: '/dashboard/staff/pos',
    label: 'Thu ngân',
    icon: Receipt,
    allowedRoles: [UserRole.STAFF, UserRole.ADMIN],
  },
  {
    href: '/dashboard/staff/members',
    label: 'Hội viên',
    icon: Users,
    allowedRoles: [UserRole.STAFF, UserRole.ADMIN],
  },
  {
    href: '/dashboard/staff/freezes',
    label: 'Bảo lưu',
    icon: Snowflake,
    allowedRoles: [UserRole.STAFF, UserRole.ADMIN],
  },

  {
    href: '/dashboard/member/account',
    label: 'Tài khoản',
    icon: UserCog,
    allowedRoles: [UserRole.MEMBER],
  },
  // MEMBER Views (Member Self-Service Portal)
  {
    href: '/dashboard/member',
    label: 'Tổng quan',
    icon: QrCode,
    exact: true,
    allowedRoles: [UserRole.MEMBER],
  },
  {
    href: '/dashboard/member/schedule',
    label: 'Lịch lớp',
    icon: Calendar,
    allowedRoles: [UserRole.MEMBER],
  },
  {
    href: '/dashboard/member/billing',
    label: 'Gói tập',
    icon: Receipt,
    allowedRoles: [UserRole.MEMBER],
  },
];

interface ShellNotificationItem {
  id: string;
  title: string;
  body: string;
  time: string;
  unread: boolean;
  href?: string | null;
}

function formatRelativeTime(isoDate: string): string {
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return isoDate;
  const diffMin = Math.max(
    1,
    Math.round((Date.now() - date.getTime()) / 60000),
  );
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHours = Math.round(diffMin / 60);
  if (diffHours < 24) return `${diffHours} giờ trước`;
  return date.toLocaleDateString('vi-VN');
}

export function DashboardShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { user, setUser, logout } = useAuthStore();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [notifications, setNotifications] = useState<
    ReadonlyArray<ShellNotificationItem>
  >([]);
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [accountTab, setAccountTab] = useState<'profile' | 'password'>(
    'profile',
  );
  const [profileFullName, setProfileFullName] = useState('');
  const [profilePhone, setProfilePhone] = useState('');
  const [profileDob, setProfileDob] = useState('');
  const [profileGender, setProfileGender] = useState<Gender | null>(null);
  const [profileSpecialization, setProfileSpecialization] = useState('');
  const [profileCanTeachClasses, setProfileCanTeachClasses] = useState(false);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [profileSavedMsg, setProfileSavedMsg] = useState('');
  const [profileErrorMsg, setProfileErrorMsg] = useState('');
  const [savingAccount, setSavingAccount] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileNotificationsOpen, setMobileNotificationsOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [profileReady, setProfileReady] = useState(false);
  const [profileLoadError, setProfileLoadError] = useState('');
  const [profileRetry, setProfileRetry] = useState(0);
  const [notifLoading, setNotifLoading] = useState(false);
  const [notifLoadingMore, setNotifLoadingMore] = useState(false);
  const [notifError, setNotifError] = useState('');
  const [notifUnreadCount, setNotifUnreadCount] = useState(0);
  const [notifPage, setNotifPage] = useState(1);
  const [notifHasMore, setNotifHasMore] = useState(false);
  const profileUserRef = useRef(user);
  const notifRequestGenRef = useRef(0);
  const notifLoadedOnceRef = useRef(false);
  const loadNotificationsRef = useRef<
    (
      targetPage?: number,
      opts?: { silent?: boolean; append?: boolean },
    ) => Promise<void>
  >(async () => {});
  const profileUserId = user?.id ?? '';
  const profileRolesKey = normalizePersistedUserRoles(user?.roles)
    .sort()
    .join(',');
  useEffect(() => {
    profileUserRef.current = user;
  }, [user]);
  const accountMenuRef = useRef<HTMLDivElement>(null);
  const accountTriggerRef = useRef<HTMLButtonElement>(null);
  const menuInitialFocus = useRef(0);
  const loadedUserIdRef = useRef<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        setSidebarCollapsed(
          window.localStorage.getItem('aura-sidebar-collapsed') === '1',
        );
      } catch {
        /* Storage can be unavailable in private browser contexts. */
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!accountMenuOpen) return;
    const items = accountMenuRef.current?.querySelectorAll<HTMLButtonElement>(
      '[role="menuitem"], [role="menuitemradio"]',
    );
    const index = menuInitialFocus.current < 0 ? (items?.length ?? 1) - 1 : 0;
    items?.[index]?.focus();
    const dismissOutside = (event: PointerEvent) => {
      if (!accountMenuRef.current?.contains(event.target as Node))
        setAccountMenuOpen(false);
    };
    document.addEventListener('pointerdown', dismissOutside);
    return () => document.removeEventListener('pointerdown', dismissOutside);
  }, [accountMenuOpen]);

  const toggleSidebar = () => {
    const collapsed = !sidebarCollapsed;
    setSidebarCollapsed(collapsed);
    try {
      window.localStorage.setItem(
        'aura-sidebar-collapsed',
        collapsed ? '1' : '0',
      );
    } catch {
      /* Sidebar still works without persisted storage. */
    }
  };

  const openAccountSettings = (tab: 'profile' | 'password') => {
    setAccountMenuOpen(false);
    setNotifOpen(false);
    setProfileErrorMsg('');
    setProfileSavedMsg('');
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setAccountTab(tab);
    setAccountModalOpen(true);
  };

  const handleAccountMenuKeyDown = (
    event: import('react').KeyboardEvent<HTMLDivElement>,
  ) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setAccountMenuOpen(false);
      accountTriggerRef.current?.focus();
      return;
    }
    if (event.key === 'Tab') {
      if (event.shiftKey) {
        event.preventDefault();
        setAccountMenuOpen(false);
        accountTriggerRef.current?.focus();
      }
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"], [role="menuitemradio"]',
      ),
    );
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) %
            items.length;
    items[next]?.focus();
  };

  const loadNotifications = async (
    targetPage = 1,
    opts?: { silent?: boolean; append?: boolean },
  ) => {
    const activeUser = profileUserRef.current;
    if (!activeUser?.id) return;
    const append = Boolean(opts?.append);
    const silent = Boolean(opts?.silent);
    const reqGen = ++notifRequestGenRef.current;

    if (append) {
      setNotifLoadingMore(true);
      setNotifError('');
    } else if (!silent) {
      setNotifLoading(true);
      setNotifError('');
    }

    const endpoint =
      targetPage <= 1
        ? '/notifications/my'
        : `/notifications/my?page=${targetPage}&limit=${NOTIFICATION_POLICY.defaultLimit}`;

    try {
      const notifRes = await apiClient<UserNotificationsResponse>(endpoint, {
        skipCache: true,
      });
      if (
        reqGen !== notifRequestGenRef.current ||
        profileUserRef.current?.id !== activeUser.id
      ) {
        return;
      }
      const mapped: ShellNotificationItem[] = (notifRes.data ?? []).map(
        (n) => ({
          id: n.id,
          title: n.title,
          body: n.body,
          time: formatRelativeTime(n.createdAt),
          unread: !n.isRead,
          href: n.data && typeof n.data.href === 'string' ? n.data.href : null,
        }),
      );
      const computedUnread =
        typeof notifRes.unreadCount === 'number'
          ? notifRes.unreadCount
          : mapped.filter((n) => n.unread).length;

      setNotifUnreadCount(computedUnread);
      setNotifPage(notifRes.meta?.page ?? targetPage);
      setNotifHasMore(Boolean(notifRes.meta?.hasMore));
      setNotifError('');
      notifLoadedOnceRef.current = true;

      if (append) {
        setNotifications((prev) => {
          const existingIds = new Set(prev.map((item) => item.id));
          const additions = mapped.filter((item) => !existingIds.has(item.id));
          return [...prev, ...additions];
        });
      } else {
        setNotifications(mapped);
      }
    } catch {
      if (reqGen !== notifRequestGenRef.current) return;
      setNotifError('Không thể tải thông báo. Vui lòng thử lại.');
    } finally {
      if (reqGen === notifRequestGenRef.current) {
        setNotifLoading(false);
        setNotifLoadingMore(false);
      }
    }
  };

  useEffect(() => {
    loadNotificationsRef.current = loadNotifications;
  });

  useEffect(() => {
    // Refreshing /auth/me changes the store object, not the identity being loaded.
    const user = profileUserRef.current;
    let active = true;
    if (!user) {
      loadedUserIdRef.current = null;
      notifLoadedOnceRef.current = false;
    }

    async function fetchProfileAndNotifs() {
      // Begin the async load after effect setup, so Strict Mode cleanup can fence it.
      await Promise.resolve();
      if (!active) return;
      setProfileReady(false);
      setProfileLoadError('');
      const hasUsableRoles =
        !!user && normalizePersistedUserRoles(user.roles).length > 0;
      let currentUser = hasUsableRoles ? user : null;
      if (!currentUser) {
        try {
          const profile = await apiClient<AuthUserProfile>('/auth/me', {
            skipCache: true,
          });
          if (active && profile) {
            setUser(profile);
            profileUserRef.current = profile;
            currentUser = profile;
          }
        } catch {
          if (active) {
            clearTokens();
            logout();
            router.replace('/login');
          }
          return;
        }
      }

      if (!currentUser || !active) return;

      const loadKey =
        currentUser.id +
        ':' +
        normalizePersistedUserRoles(currentUser.roles).sort().join(',');
      if (loadedUserIdRef.current === loadKey) {
        setProfileReady(true);
        return;
      }

      if (hasUsableRoles) {
        try {
          const freshProfile = await apiClient<AuthUserProfile>('/auth/me', {
            skipCache: true,
          });
          if (!active) return;
          if (freshProfile) {
            setUser(freshProfile);
            profileUserRef.current = freshProfile;
            currentUser = freshProfile;
          }
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            if (active) {
              clearTokens();
              logout();
              router.replace('/login');
            }
            return;
          }
        }
      }

      setProfileFullName(currentUser.fullName ?? '');
      setProfilePhone(currentUser.phone ?? '');

      const notifPromise = loadNotificationsRef.current(1, { silent: false });

      const roleProfilePromise = (async () => {
        try {
          const currentRoles = normalizePersistedUserRoles(currentUser.roles);
          if (currentRoles.includes(UserRole.MEMBER)) {
            const memberMe = await apiClient<MemberDetail>('/members/me');
            if (active) {
              setProfileGender(memberMe.gender ?? null);
              setProfileFullName(memberMe.fullName);
              setProfilePhone(memberMe.phone ?? '');
              setProfileDob(
                memberMe.dateOfBirth
                  ? String(memberMe.dateOfBirth).slice(0, 10)
                  : '',
              );
            }
          } else if (
            currentRoles.includes(UserRole.TRAINER) ||
            currentRoles.includes(UserRole.STAFF)
          ) {
            const empMe = await apiClient<EmployeeDetail>('/employees/me');
            if (active) {
              setProfileFullName(empMe.fullName);
              setProfilePhone(empMe.phone ?? '');
              setProfileSpecialization(
                empMe.qualifiedClasses?.length
                  ? empMe.qualifiedClasses.map((c) => c.name).join(', ')
                  : (empMe.specialization ?? ''),
              );
              setProfileCanTeachClasses(Boolean(empMe.canTeachClasses));
            }
          }
          if (active) setProfileReady(true);
        } catch {
          if (active)
            setProfileLoadError(
              'Chưa tải được hồ sơ. Vui lòng thử lại trước khi lưu.',
            );
        }
      })();

      await Promise.allSettled([notifPromise, roleProfilePromise]);
      if (active) loadedUserIdRef.current = loadKey;
    }

    void fetchProfileAndNotifs();

    return () => {
      active = false;
    };
  }, [profileUserId, profileRolesKey, profileRetry, setUser, logout, router]);

  // Foreground-only ~30s notification polling and focus/visibility refresh; stops cleanly on hide, logout, or unmount.
  useEffect(() => {
    if (!profileUserId) {
      notifRequestGenRef.current += 1;
      notifLoadedOnceRef.current = false;
      const resetTimer = window.setTimeout(() => {
        setNotifications([]);
        setNotifUnreadCount(0);
        setNotifError('');
        setNotifHasMore(false);
        setNotifPage(1);
        setNotifLoading(false);
        setNotifLoadingMore(false);
      }, 0);
      return () => window.clearTimeout(resetTimer);
    }

    let disposed = false;
    let pollTimer: number | null = null;

    const clearPollTimer = () => {
      if (pollTimer !== null) {
        window.clearTimeout(pollTimer);
        pollTimer = null;
      }
    };

    const isDocumentHidden = () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden';

    const scheduleNextForegroundPoll = () => {
      clearPollTimer();
      if (disposed || isDocumentHidden()) return;
      pollTimer = window.setTimeout(() => {
        pollTimer = null;
        if (disposed || isDocumentHidden()) return;
        void loadNotificationsRef
          .current(1, { silent: notifLoadedOnceRef.current })
          .finally(() => {
            if (!disposed && !isDocumentHidden()) {
              scheduleNextForegroundPoll();
            }
          });
      }, NOTIFICATION_POLICY.foregroundPollIntervalMs);
    };

    const handleVisibilityChange = () => {
      if (disposed) return;
      if (isDocumentHidden()) {
        clearPollTimer();
        notifRequestGenRef.current += 1;
      } else {
        void loadNotificationsRef
          .current(1, { silent: notifLoadedOnceRef.current })
          .finally(() => {
            if (!disposed && !isDocumentHidden()) {
              scheduleNextForegroundPoll();
            }
          });
      }
    };

    const handleWindowFocus = () => {
      if (disposed || isDocumentHidden()) return;
      void loadNotificationsRef
        .current(1, { silent: notifLoadedOnceRef.current })
        .finally(() => {
          if (!disposed && !isDocumentHidden()) {
            scheduleNextForegroundPoll();
          }
        });
    };

    scheduleNextForegroundPoll();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleWindowFocus);

    return () => {
      disposed = true;
      clearPollTimer();
      notifRequestGenRef.current += 1;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleWindowFocus);
    };
  }, [profileUserId]);

  const handleLogout = useCallback(async () => {
    setMobileNotificationsOpen(false);
    setAccountMenuOpen(false);
    setNotifOpen(false);
    notifRequestGenRef.current += 1;
    notifLoadedOnceRef.current = false;
    setNotifications([]);
    setNotifUnreadCount(0);
    setNotifError('');
    setNotifHasMore(false);
    setNotifPage(1);
    try {
      await apiClient('/auth/logout', { method: 'POST' });
    } catch {
      // Ignore logout network error and clear local tokens
    } finally {
      loadedUserIdRef.current = null;
      clearTokens();
      logout();
      router.replace('/login');
    }
  }, [logout, router]);

  const userRoles = normalizePersistedUserRoles(user?.roles);
  const isAdmin = userRoles.includes(UserRole.ADMIN);
  const isMember = userRoles.includes(UserRole.MEMBER);
  useEffect(() => {
    const open = () => openAccountSettings('profile');
    window.addEventListener('aura:open-account', open);
    return () => window.removeEventListener('aura:open-account', open);
  }, []);
  const isStaffOnly = userRoles.includes(UserRole.STAFF) && !isAdmin;
  const isPtOnly =
    userRoles.includes(UserRole.TRAINER) &&
    !isAdmin &&
    !userRoles.includes(UserRole.STAFF);
  const isMemberPortal = isMember && !isAdmin && !isStaffOnly && !isPtOnly;
  useEffect(() => {
    const open = () => {
      setMobileNotificationsOpen(true);
      void loadNotificationsRef.current?.(1, { silent: false });
    };
    const signOut = () => {
      void handleLogout();
    };
    window.addEventListener('aura:open-notifications', open);
    window.addEventListener('aura:logout', signOut);
    return () => {
      window.removeEventListener('aura:open-notifications', open);
      window.removeEventListener('aura:logout', signOut);
    };
  }, [handleLogout]);
  const isTrainerOrStaff =
    userRoles.includes(UserRole.TRAINER) || userRoles.includes(UserRole.STAFF);

  const rawVisibleNavItems = NAV_ITEMS.filter((item) => {
    if (userRoles.length === 0) return false;
    return item.allowedRoles.some((r) => userRoles.includes(r));
  });

  const visibleNavItems = isStaffOnly
    ? [...rawVisibleNavItems].sort((a, b) => {
        const staffPriority: Record<string, number> = {
          '/dashboard/staff': 1,
          '/dashboard/staff/pos': 2,
          '/dashboard/staff/members': 3,
          '/dashboard/staff/freezes': 4,
          '/dashboard/schedule': 5,
        };
        return (staffPriority[a.href] ?? 99) - (staffPriority[b.href] ?? 99);
      })
    : isPtOnly
      ? [...rawVisibleNavItems].sort((a, b) => {
          const ptPriority: Record<string, number> = {
            '/dashboard/schedule': 2,
          };
          return (ptPriority[a.href] ?? 99) - (ptPriority[b.href] ?? 99);
        })
      : rawVisibleNavItems;

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAccountModalOpen(false);
        setNotifOpen(false);
        setAccountMenuOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const displayName =
    user?.fullName ||
    (user?.email ? (user.email.split('@')[0] ?? 'Người dùng') : 'Người dùng');

  const unreadCount = notifUnreadCount;

  const handleMarkAllRead = async () => {
    try {
      await apiClient('/notifications/read-all', { method: 'PATCH' });
      setNotifUnreadCount(0);
      setNotifications((prev) => prev.map((n) => ({ ...n, unread: false })));
    } catch {
      setNotifError('Không thể cập nhật trạng thái thông báo.');
    }
  };

  const handleMarkOneRead = async (item: ShellNotificationItem) => {
    try {
      if (item.unread) {
        await apiClient(`/notifications/${item.id}/read`, { method: 'PATCH' });
        setNotifUnreadCount((prev) => Math.max(0, prev - 1));
        setNotifications((prev) =>
          prev.map((n) => (n.id === item.id ? { ...n, unread: false } : n)),
        );
      }
      if (item.href) {
        setNotifOpen(false);
        router.push?.(item.href);
      }
    } catch {
      setNotifError('Không thể đánh dấu thông báo đã đọc.');
    }
  };

  const handleSaveAccountForm = async () => {
    if (accountTab === 'profile' && !profileReady) return;
    setProfileSavedMsg('');
    setProfileErrorMsg('');
    setSavingAccount(true);

    try {
      if (accountTab === 'profile') {
        if (isMember) {
          await apiClient('/members/me', {
            method: 'PATCH',
            body: JSON.stringify({
              gender: profileGender,
            }),
          });
        } else if (isTrainerOrStaff) {
          await apiClient('/employees/me', {
            method: 'PATCH',
            body: JSON.stringify({
              phone: profilePhone,
            }),
          });
        } else if (user?.id) {
          await apiClient(`/users/${user.id}`, {
            method: 'PATCH',
            body: JSON.stringify({
              fullName: profileFullName,
              phone: profilePhone,
            }),
          });
        }

        if (user) {
          setUser({
            ...user,
            fullName: profileFullName,
            phone: profilePhone,
          });
        }
        setProfileSavedMsg('Đã cập nhật hồ sơ cá nhân thành công.');
      } else {
        if (!currentPassword || !newPassword) {
          setProfileErrorMsg(
            'Vui lòng nhập đầy đủ mật khẩu hiện tại và mật khẩu mới.',
          );
          setSavingAccount(false);
          return;
        }
        if (newPassword.length < 8) {
          setProfileErrorMsg('Mật khẩu mới phải có tối thiểu 8 ký tự.');
          setSavingAccount(false);
          return;
        }
        if (newPassword !== confirmPassword) {
          setProfileErrorMsg('Mật khẩu xác nhận không khớp với mật khẩu mới.');
          setSavingAccount(false);
          return;
        }
        if (user?.id) {
          await apiClient(`/users/${user.id}/change-password`, {
            method: 'POST',
            body: JSON.stringify({
              currentPassword,
              newPassword,
            }),
          });
        }
        setCurrentPassword('');
        setNewPassword('');
        setConfirmPassword('');
        setProfileSavedMsg('Đã đổi mật khẩu thành công.');
      }

      setTimeout(() => {
        setProfileSavedMsg('');
        setAccountModalOpen(false);
      }, 1100);
    } catch (err) {
      setProfileErrorMsg(
        err instanceof Error ? err.message : 'Không thể lưu thay đổi lúc này.',
      );
    } finally {
      setSavingAccount(false);
    }
  };

  return (
    <div className="min-h-screen bg-input-surface text-foreground flex">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded-lg focus:bg-foreground focus:p-3 focus:text-background"
      >
        Đến nội dung chính
      </a>
      {/* Desktop Sidebar (IronGym Style) */}
      <aside
        id="desktop-sidebar"
        className={cn(
          'hidden lg:flex lg:flex-col lg:fixed lg:inset-y-0 border-r border-line-tint/[0.06] bg-sidebar z-30 transition-[width] duration-200',
          sidebarCollapsed ? 'lg:w-20' : 'lg:w-[240px]',
        )}
      >
        {/* Top Centered Brand Block */}
        <div
          className={cn(
            'flex flex-col items-center justify-center py-7',
            sidebarCollapsed ? 'px-3' : 'px-6',
          )}
        >
          <Link href="/" className="group flex flex-col items-center gap-2.5">
            <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-brand text-white dark:shadow-[0_8px_24px_rgba(255,85,0,0.35)] transition-transform group-hover:scale-105">
              <Flame className="h-6 w-6 fill-current" />
            </span>
            <span
              className={cn(
                'font-display text-lg font-bold uppercase tracking-[0.14em] text-foreground',
                sidebarCollapsed && 'sr-only',
              )}
            >
              AURA GYM
            </span>
          </Link>
        </div>

        <button
          type="button"
          onClick={toggleSidebar}
          aria-label={
            sidebarCollapsed
              ? 'Mở rộng thanh điều hướng'
              : 'Thu gọn thanh điều hướng'
          }
          aria-expanded={!sidebarCollapsed}
          aria-controls="desktop-sidebar"
          title={
            sidebarCollapsed
              ? 'Mở rộng thanh điều hướng'
              : 'Thu gọn thanh điều hướng'
          }
          className="group absolute -right-5 top-8 z-10 hidden size-10 items-center justify-center rounded-full lg:inline-flex"
        >
          <span className="flex size-6 items-center justify-center rounded-full border border-border bg-sidebar text-muted-foreground shadow-sm transition-colors group-hover:border-primary/40 group-hover:text-primary">
            {sidebarCollapsed ? (
              <ChevronRight aria-hidden="true" className="size-3.5" />
            ) : (
              <ChevronLeft aria-hidden="true" className="size-3.5" />
            )}
          </span>
        </button>
        {/* Navigation Links */}
        <nav className="flex-1 px-4 space-y-1.5 overflow-y-auto">
          {visibleNavItems.map((item) => {
            const Icon = item.icon;
            const isActive = item.exact
              ? pathname === item.href
              : pathname === item.href || pathname.startsWith(`${item.href}/`);

            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={isActive ? 'page' : undefined}
                title={sidebarCollapsed ? item.label : undefined}
                className={cn(
                  'flex h-11 items-center rounded-xl text-sm font-medium transition-colors',
                  sidebarCollapsed ? 'justify-center' : 'gap-3.5 px-4',
                  isActive
                    ? 'sidebar-active'
                    : 'text-muted-foreground hover:bg-foreground/[0.04] hover:text-secondary-foreground',
                )}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className={sidebarCollapsed ? 'sr-only' : undefined}>
                  {item.label}
                </span>
              </Link>
            );
          })}
        </nav>

        {/* Bottom Utility Links */}
        <div className="p-4 space-y-1 border-t border-line-tint/[0.06]">
          <Link
            href="/"
            title={sidebarCollapsed ? 'Trang chủ' : undefined}
            className={cn(
              'flex h-10 items-center rounded-xl text-sm font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.04] hover:text-secondary-foreground',
              sidebarCollapsed ? 'justify-center' : 'gap-3.5 px-4',
            )}
          >
            <Globe className="h-4 w-4 shrink-0" />
            <span className={sidebarCollapsed ? 'sr-only' : undefined}>
              Trang chủ
            </span>
          </Link>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <ModalFrame
          onClose={() => setMobileMenuOpen(false)}
          label="Menu điều hướng"
          className="m-0 h-dvh max-h-none w-screen max-w-none lg:hidden"
        >
          <div
            className="fixed inset-0 bg-black/75 backdrop-blur-sm"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="fixed inset-y-0 left-0 w-[240px] bg-sidebar border-r border-line-tint/[0.06] flex flex-col z-10">
            <div className="flex items-center justify-between px-5 pt-6 pb-5">
              <div className="flex items-center gap-2.5">
                <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand text-white">
                  <Flame className="h-5 w-5 fill-current" />
                </span>
                <span className="font-display text-base font-bold uppercase tracking-wider text-foreground">
                  AURA GYM
                </span>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Đóng menu điều hướng"
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <nav className="flex-1 px-3 space-y-1">
              {visibleNavItems.map((item) => {
                const Icon = item.icon;
                const isActive = item.exact
                  ? pathname === item.href
                  : pathname === item.href ||
                    pathname.startsWith(`${item.href}/`);

                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-current={isActive ? 'page' : undefined}
                    onClick={() => setMobileMenuOpen(false)}
                    className={cn(
                      'flex items-center gap-3 rounded-xl px-4 py-3 text-sm font-medium transition-all',
                      isActive
                        ? 'sidebar-active'
                        : 'text-muted-foreground hover:bg-foreground/[0.04] hover:text-secondary-foreground',
                    )}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span>{item.label}</span>
                  </Link>
                );
              })}
            </nav>
            <div className="p-3 border-t border-line-tint/[0.06] space-y-1">
              <Link
                href="/"
                className="flex items-center gap-3 rounded-xl px-4 py-2.5 text-sm font-medium text-muted-foreground hover:text-foreground"
              >
                <Globe className="h-4 w-4" />
                <span>Trang chủ</span>
              </Link>
            </div>
          </aside>
        </ModalFrame>
      )}

      {/* Main Content Area */}
      <div
        className={cn(
          'flex-1 flex flex-col min-w-0 transition-[padding] duration-200',
          sidebarCollapsed ? 'lg:pl-20' : 'lg:pl-[240px]',
        )}
      >
        {/* Seamless IronGym Top Utility Header */}
        <header
          className={cn(
            'sticky top-0 z-20 flex h-16 items-center justify-between border-b border-line-tint/[0.05] px-6 lg:px-8 bg-input-surface/90 backdrop-blur-md',
            isMemberPortal && 'hidden lg:flex',
          )}
        >
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Mở menu điều hướng"
              aria-expanded={mobileMenuOpen}
              className="lg:hidden rounded-xl border border-line-tint/10 bg-surface p-2.5 text-secondary-foreground hover:text-foreground"
            >
              <Menu className="h-5 w-5" />
            </button>

            {isStaffOnly && pathname !== '/dashboard/staff' && (
              <Link
                href="/dashboard/staff"
                className="hidden sm:inline-flex h-8 items-center gap-1.5 rounded-lg border border-line-tint/[0.08] bg-surface px-3 text-xs font-medium text-secondary-foreground transition-colors hover:border-primary/50 hover:text-foreground"
              >
                <QrCode className="h-3.5 w-3.5 text-primary" />
                <span>Mở cổng Check-in</span>
              </Link>
            )}
          </div>

          {/* Right Utility Controls */}
          <div className="relative flex items-center gap-3">
            {/* Notifications Bell & Popover */}
            <div className="relative">
              <button
                type="button"
                aria-label="Thông báo"
                aria-expanded={notifOpen}
                onClick={() => {
                  setAccountMenuOpen(false);
                  const nextOpen = !notifOpen;
                  setNotifOpen(nextOpen);
                  if (nextOpen) {
                    void loadNotifications(1, {
                      silent: notifications.length > 0,
                    });
                  }
                }}
                className="relative flex h-10 w-10 items-center justify-center rounded-full border border-line-tint/[0.07] bg-surface text-muted-foreground transition-colors hover:border-line-tint/15 hover:text-foreground"
              >
                <Bell className="h-4 w-4" />
                {unreadCount > 0 && (
                  <span className="absolute right-2.5 top-2.5 h-2 w-2 rounded-full bg-primary" />
                )}
              </button>

              {notifOpen && (
                <div className="fixed inset-x-4 top-16 max-h-[calc(100dvh-6rem)] overflow-y-auto sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2.5 sm:w-96 rounded-2xl border border-line-tint/[0.08] bg-surface p-4 shadow-2xl z-50">
                  <div className="flex items-center justify-between border-b border-line-tint/[0.06] pb-3">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-bold text-foreground">
                        Thông báo
                      </span>
                      {unreadCount > 0 && (
                        <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-semibold tabular-nums text-primary">
                          {unreadCount} mới
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        aria-label="Làm mới thông báo"
                        onClick={() =>
                          void loadNotifications(1, {
                            silent: false,
                          })
                        }
                        className="inline-flex items-center justify-center rounded-md p-1 text-muted-foreground hover:text-foreground"
                      >
                        <RefreshCw
                          className={cn(
                            'h-3.5 w-3.5',
                            notifLoading && 'animate-spin',
                          )}
                        />
                      </button>
                      {unreadCount > 0 && (
                        <button
                          type="button"
                          onClick={() => void handleMarkAllRead()}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                        >
                          <CheckCheck className="h-3.5 w-3.5 text-primary" />
                          Đánh dấu đã đọc
                        </button>
                      )}
                    </div>
                  </div>

                  {notifError && notifications.length > 0 && (
                    <div
                      role="alert"
                      className="mt-2.5 flex items-center justify-between gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-[11px] text-status-danger"
                    >
                      <span>{notifError}</span>
                      <button
                        type="button"
                        onClick={() =>
                          void loadNotifications(1, {
                            silent: false,
                          })
                        }
                        className="shrink-0 font-semibold text-primary hover:underline"
                      >
                        Thử lại
                      </button>
                    </div>
                  )}

                  <div className="mt-3 max-h-72 space-y-2 overflow-y-auto">
                    {notifLoading && notifications.length === 0 ? (
                      <LoadingSkeleton variant="inline" />
                    ) : notifError && notifications.length === 0 ? (
                      <div
                        role="alert"
                        className="space-y-2 py-5 text-center text-xs"
                      >
                        <p className="text-status-danger">{notifError}</p>
                        <button
                          type="button"
                          onClick={() =>
                            void loadNotifications(1, {
                              silent: false,
                            })
                          }
                          className="rounded-lg border border-line-tint/10 bg-muted px-3 py-1.5 text-[11px] font-semibold text-primary hover:text-foreground"
                        >
                          Thử lại
                        </button>
                      </div>
                    ) : notifications.length === 0 ? (
                      <p className="py-6 text-center text-xs text-subtle-foreground">
                        Chưa có thông báo mới.
                      </p>
                    ) : (
                      <>
                        {notifications.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => void handleMarkOneRead(item)}
                            className={cn(
                              'flex w-full flex-col rounded-xl border p-3 text-left transition-colors',
                              item.unread
                                ? 'border-primary/30 bg-muted'
                                : 'border-line-tint/[0.04] bg-muted/50 opacity-75',
                            )}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold text-foreground">
                                {item.title}
                              </span>
                              <span className="text-[10px] tabular-nums text-subtle-foreground">
                                {item.time}
                              </span>
                            </div>
                            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                              {item.body}
                            </p>
                          </button>
                        ))}
                        {notifHasMore && (
                          <button
                            type="button"
                            disabled={notifLoadingMore}
                            onClick={() =>
                              void loadNotifications(notifPage + 1, {
                                append: true,
                              })
                            }
                            className="w-full rounded-xl border border-line-tint/[0.08] bg-muted py-2 text-center text-[11px] font-semibold text-secondary-foreground hover:border-primary/40 hover:text-foreground disabled:opacity-50"
                          >
                            {notifLoadingMore
                              ? 'Đang tải thêm...'
                              : 'Tải thêm thông báo'}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div
              className="relative"
              ref={accountMenuRef}
              onBlurCapture={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget))
                  setAccountMenuOpen(false);
              }}
            >
              <button
                ref={accountTriggerRef}
                id="account-menu-trigger"
                type="button"
                aria-label="Menu tài khoản"
                aria-haspopup="menu"
                aria-expanded={accountMenuOpen}
                aria-controls={accountMenuOpen ? 'account-menu' : undefined}
                onClick={() => {
                  menuInitialFocus.current = 0;
                  setNotifOpen(false);
                  setAccountMenuOpen((prev) => !prev);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    menuInitialFocus.current = event.key === 'ArrowUp' ? -1 : 0;
                    setNotifOpen(false);
                    setAccountMenuOpen(true);
                  }
                }}
                className="flex items-center gap-2.5 rounded-full border border-line-tint/[0.07] bg-surface py-1.5 pl-1.5 pr-3.5 transition-colors hover:border-line-tint/20"
              >
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-bold uppercase text-primary-foreground">
                  {displayName.charAt(0)}
                </span>
                <span className="hidden max-w-[160px] truncate text-xs font-medium text-secondary-foreground sm:inline-block">
                  {displayName}
                </span>
                <ChevronDown
                  aria-hidden="true"
                  className={cn(
                    'size-3.5 shrink-0 text-subtle-foreground transition-transform',
                    accountMenuOpen && 'rotate-180',
                  )}
                />
              </button>
              {accountMenuOpen && (
                <div
                  id="account-menu"
                  role="menu"
                  aria-labelledby="account-menu-trigger"
                  onKeyDown={handleAccountMenuKeyDown}

                  className="absolute right-0 z-50 mt-2 w-64 max-w-[calc(100vw-2rem)] rounded-xl border border-line-tint/10 bg-muted p-1.5 shadow-xl"
                >
                  <div className="border-b border-line-tint/[0.07] px-3 py-2.5">
                    <p className="truncate text-sm font-medium text-foreground">
                      {displayName}
                    </p>
                    <p className="mt-0.5 break-all text-xs text-subtle-foreground">
                      {user?.email}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {isAdmin
                        ? 'Quản trị viên'
                        : isStaffOnly
                          ? 'Lễ tân'
                          : isPtOnly
                            ? 'Huấn luyện viên'
                            : 'Hội viên'}
                    </p>
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    onClick={() => openAccountSettings('profile')}
                    className="mt-1 flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-[13px] text-secondary-foreground hover:bg-foreground/5 focus-visible:bg-foreground/5"
                  >
                    <UserCog
                      aria-hidden="true"
                      className="size-4 text-subtle-foreground"
                    />
                    Hồ sơ cá nhân
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    onClick={() => openAccountSettings('password')}
                    className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-[13px] text-secondary-foreground hover:bg-foreground/5 focus-visible:bg-foreground/5"
                  >
                    <KeyRound
                      aria-hidden="true"
                      className="size-4 text-subtle-foreground"
                    />
                    Đổi mật khẩu
                  </button>
                  <ThemeSelect menu />
                  <div className="my-1 border-t border-line-tint/[0.07]" />
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    onClick={() => void handleLogout()}
                    className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-[13px] text-secondary-foreground hover:bg-red-500/10 hover:text-status-danger focus-visible:bg-red-500/10"
                  >
                    <LogOut aria-hidden="true" className="size-4" />
                    Đăng xuất
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Self-Service Profile & Change Password Modal */}
        {accountModalOpen && (
          <ModalFrame
            onClose={() => setAccountModalOpen(false)}
            labelledBy="components-layout-dashboard-shell-heading-0"
            maxWidthClassName="max-w-md"
          >
            <div className="w-full max-w-md rounded-2xl border border-line-tint/[0.08] bg-surface p-6 shadow-2xl">
              <div className="flex items-center justify-between border-b border-line-tint/[0.06] pb-4">
                <div>
                  <h2
                    className="text-base font-bold text-foreground"
                    id="components-layout-dashboard-shell-heading-0"
                  >
                    Tài khoản &amp; Bảo mật
                  </h2>
                  <p className="text-xs text-muted-foreground">
                    {user?.email ?? 'Quản lý thông tin cá nhân và mật khẩu'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setAccountModalOpen(false)}
                  className="rounded-lg p-1 text-muted-foreground hover:text-foreground"
                  aria-label="Đóng"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {/* Modal Tabs */}
              <div className="mt-4 grid grid-cols-2 gap-2 rounded-xl border border-line-tint/[0.06] bg-muted p-1">
                <button
                  type="button"
                  onClick={() => {
                    setAccountTab('profile');
                    setProfileErrorMsg('');
                    setProfileSavedMsg('');
                  }}
                  className={cn(
                    'inline-flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold transition-all',
                    accountTab === 'profile'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <UserCog className="h-3.5 w-3.5" />
                  Hồ sơ cá nhân
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAccountTab('password');
                    setProfileErrorMsg('');
                    setProfileSavedMsg('');
                  }}
                  className={cn(
                    'inline-flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold transition-all',
                    accountTab === 'password'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  Đổi mật khẩu
                </button>
              </div>

              {accountTab === 'profile' ? (
                <div className="mt-4 space-y-3.5">
                  {!profileReady && (
                    <p role="status" className="text-xs text-muted-foreground">
                      {profileLoadError || 'Đang tải hồ sơ...'}
                    </p>
                  )}
                  {profileLoadError && (
                    <button
                      type="button"
                      onClick={() => {
                        loadedUserIdRef.current = null;
                        setProfileRetry((value) => value + 1);
                      }}
                      className="text-xs text-primary"
                    >
                      Thử lại
                    </button>
                  )}
                  <div>
                    <label className="block text-[11px] font-medium text-muted-foreground">
                      Họ và tên
                    </label>
                    <input
                      type="text"
                      readOnly={isMember || isTrainerOrStaff}
                      disabled={!profileReady}
                      aria-readonly={isMember || isTrainerOrStaff}
                      value={profileFullName}
                      onChange={(e) => setProfileFullName(e.target.value)}
                      className="mt-1 h-9 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3 text-xs text-foreground focus:border-primary focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-muted-foreground">
                      Số điện thoại
                    </label>
                    <input
                      type="text"
                      value={profilePhone}
                      readOnly={isMember}
                      disabled={!profileReady}
                      onChange={(e) => setProfilePhone(e.target.value)}
                      className="mt-1 h-9 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3 text-xs tabular-nums text-foreground focus:border-primary focus:outline-none"
                    />
                  </div>
                  {(isMember || isTrainerOrStaff) && (
                    <p className="text-xs text-muted-foreground">
                      Thông tin định danh do phòng tập quản lý. Vui lòng liên hệ
                      quầy khi cần thay đổi.
                    </p>
                  )}
                  {isMember && (
                    <>
                      <div>
                        <label className="block text-[11px] font-medium text-muted-foreground">
                          Ngày sinh
                        </label>
                        <DateField
                          readOnly
                          value={profileDob}
                          onChange={(e) => setProfileDob(e.target.value)}
                          className="mt-1 h-9 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3 text-xs tabular-nums text-foreground focus:border-primary focus:outline-none"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="account-gender"
                          className="block text-[11px] font-medium text-muted-foreground"
                        >
                          Giới tính
                        </label>
                        <select
                          id="account-gender"
                          disabled={!profileReady}
                          value={profileGender ?? ''}
                          onChange={(e) =>
                            setProfileGender(
                              (e.target.value || null) as Gender | null,
                            )
                          }
                          className="mt-1 h-9 w-full rounded-xl border border-line-tint/10 bg-muted px-3 text-xs text-foreground"
                        >
                          <option value="">Chưa cung cấp</option>
                          <option value={Gender.MALE}>Nam</option>
                          <option value={Gender.FEMALE}>Nữ</option>
                          <option value={Gender.OTHER}>Khác</option>
                        </select>
                      </div>
                      <div className="flex items-center gap-2 rounded-xl border border-line-tint/[0.06] bg-muted p-3 text-[11px] text-muted-foreground">
                        <Lock className="h-3.5 w-3.5 shrink-0 text-primary" />
                        <span>
                          Ảnh nhận diện do lễ tân quản lý. Vui lòng đến quầy khi
                          cần chụp lại.
                        </span>
                      </div>
                    </>
                  )}
                  {isTrainerOrStaff && (
                    <>
                      <div>
                        <label className="block text-[11px] font-medium text-muted-foreground">
                          {userRoles.includes(UserRole.TRAINER)
                            ? 'Chuyên môn huấn luyện'
                            : 'Ca trực / Phụ trách quầy'}
                        </label>
                        <input
                          type="text"
                          readOnly
                          value={profileSpecialization}
                          onChange={(e) =>
                            setProfileSpecialization(e.target.value)
                          }
                          placeholder={
                            userRoles.includes(UserRole.TRAINER)
                              ? 'VD: Strength & Conditioning, HIIT...'
                              : 'VD: Lễ tân ca sáng, Thu ngân POS...'
                          }
                          className="mt-1 h-9 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3 text-xs text-foreground placeholder-subtle-foreground focus:border-primary focus:outline-none"
                        />
                      </div>
                      {userRoles.includes(UserRole.TRAINER) && (
                        <div className="flex items-center gap-2 rounded-xl border border-line-tint/[0.06] bg-muted p-3 text-[11px] text-muted-foreground">
                          <Lock className="h-3.5 w-3.5 shrink-0 text-primary" />
                          <span>
                            Dịch vụ phụ trách:{' '}
                            <strong className="text-secondary-foreground">
                              {profileCanTeachClasses
                                ? 'Lớp nhóm'
                                : 'Chưa nhận lớp mới'}
                            </strong>
                            . Phạm vi phụ trách dịch vụ do Quản trị viên cấp.
                          </span>
                        </div>
                      )}
                    </>
                  )}
                </div>
              ) : (
                <div className="mt-4 space-y-3.5">
                  <div>
                    <label className="block text-[11px] font-medium text-muted-foreground">
                      Mật khẩu hiện tại
                    </label>
                    <input
                      type="password"
                      value={currentPassword}
                      onChange={(e) => setCurrentPassword(e.target.value)}
                      placeholder="••••••••"
                      className="mt-1 h-9 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3 text-xs text-foreground focus:border-primary focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-muted-foreground">
                      Mật khẩu mới
                    </label>
                    <input
                      type="password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="Tối thiểu 8 ký tự"
                      className="mt-1 h-9 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3 text-xs text-foreground focus:border-primary focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-muted-foreground">
                      Xác nhận mật khẩu mới
                    </label>
                    <input
                      type="password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="Nhập lại mật khẩu mới"
                      className="mt-1 h-9 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3 text-xs text-foreground focus:border-primary focus:outline-none"
                    />
                  </div>
                </div>
              )}

              {profileErrorMsg && (
                <p className="mt-3 text-xs font-medium text-status-danger">
                  {profileErrorMsg}
                </p>
              )}

              {profileSavedMsg && (
                <p className="mt-3 text-xs font-medium text-status-success">
                  {profileSavedMsg}
                </p>
              )}

              <div className="mt-6 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setAccountModalOpen(false)}
                  className="h-9 rounded-xl border border-line-tint/[0.08] bg-muted px-4 text-xs font-medium text-secondary-foreground hover:text-foreground"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={
                    savingAccount || (accountTab === 'profile' && !profileReady)
                  }
                  onClick={() => void handleSaveAccountForm()}
                  className="h-9 rounded-xl bg-primary px-4 text-xs font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
                >
                  {savingAccount ? 'Đang lưu...' : 'Lưu thay đổi'}
                </button>
              </div>
            </div>
          </ModalFrame>
        )}

        {isMemberPortal && mobileNotificationsOpen && (
          <ModalFrame
            label="Thông báo"
            onClose={() => setMobileNotificationsOpen(false)}
            maxWidthClassName="max-w-md"
          >
            <div className="rounded-2xl border border-line-tint/10 bg-surface p-5">
              <div className="mb-4 flex items-center justify-between">
                <h2 className="text-lg font-semibold">Thông báo</h2>
                <button
                  type="button"
                  aria-label="Đóng thông báo hội viên"
                  onClick={() => setMobileNotificationsOpen(false)}
                  className="p-2"
                >
                  <X className="size-4" />
                </button>
              </div>
              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={() => void handleMarkAllRead()}
                  className="mb-3 text-xs text-primary"
                >
                  Đánh dấu đã đọc
                </button>
              )}
              {notifError && (
                <p role="alert" className="mb-3 text-sm text-status-danger">
                  {notifError}
                </p>
              )}
              {!notifications.length && (
                <p className="py-8 text-center text-sm text-subtle-foreground">
                  {notifLoading ? 'Đang tải…' : 'Chưa có thông báo.'}
                </p>
              )}
              <div className="divide-y divide-line-tint/5">
                {notifications.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => void handleMarkOneRead(item)}
                    className="w-full py-3 text-left"
                  >
                    <p
                      className={
                        'text-sm ' +
                        (item.unread
                          ? 'font-semibold text-foreground'
                          : 'text-muted-foreground')
                      }
                    >
                      {item.title}
                    </p>
                    <p className="mt-1 text-xs leading-5 text-subtle-foreground">
                      {item.body}
                    </p>
                    <p className="mt-1 text-[10px] text-subtle-foreground">
                      {item.time}
                    </p>
                  </button>
                ))}
              </div>
              {notifHasMore && (
                <button
                  type="button"
                  disabled={notifLoadingMore}
                  onClick={() =>
                    void loadNotifications(notifPage + 1, { append: true })
                  }
                  className="mt-3 min-h-10 w-full text-sm text-muted-foreground"
                >
                  {notifLoadingMore ? 'Đang tải…' : 'Tải thêm thông báo'}
                </button>
              )}
            </div>
          </ModalFrame>
        )}
        {/* Page Content */}
        <main
          id="main-content"
          className={cn(
            'flex-1 px-4 pb-10 sm:px-6 lg:px-8',
            isMemberPortal &&
              'pt-[max(1.25rem,env(safe-area-inset-top))] pb-[calc(5.5rem+env(safe-area-inset-bottom))] lg:pt-0 lg:pb-10',
          )}
        >
          {children}
        </main>
        {isMember && !isAdmin && !isStaffOnly && !isPtOnly && (
          <nav
            aria-label="Điều hướng hội viên"
            className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-line-tint/10 bg-sidebar/95 px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur lg:hidden"
          >
            {[
              ['/dashboard/member', 'Tổng quan', LayoutGrid],
              ['/dashboard/member/schedule', 'Lịch lớp', Calendar],
              ['/dashboard/member/billing', 'Gói tập', CreditCard],
              ['/dashboard/member/account', 'Tài khoản', UserCog],
            ].map(([href, label, Icon]) => {
              const active = pathname === href;
              const NavIcon = Icon as typeof LayoutGrid;
              return (
                <Link
                  key={href as string}
                  href={href as string}
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'flex min-h-12 flex-col items-center justify-center gap-1 rounded-lg text-[11px]',
                    active ? 'text-primary' : 'text-muted-foreground',
                  )}
                >
                  <NavIcon className="size-5" />
                  <span>{label as string}</span>
                </Link>
              );
            })}
          </nav>
        )}
      </div>
    </div>
  );
}
