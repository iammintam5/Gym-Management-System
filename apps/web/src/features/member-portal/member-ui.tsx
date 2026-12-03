'use client';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ArrowLeft, Bell, ChevronRight } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { useMemberPortal } from './member-shell';
export const memberPanel =
  'rounded-2xl border border-line-tint/[0.08] bg-surface';
export const memberButton =
  'flex min-h-11 items-center justify-center gap-2 rounded-xl bg-primary px-4 text-base font-semibold text-primary-foreground disabled:opacity-40';
export const memberInput =
  'min-h-12 w-full rounded-xl border border-line-tint/10 bg-muted px-3 text-base text-foreground outline-none focus:border-primary';
export function useMemberFormGuard(dirty: boolean) {
  const { registerDirty } = useMemberPortal();
  useEffect(() => {
    registerDirty(dirty);
    return () => registerDirty(false);
  }, [dirty, registerDirty]);
  return () => registerDirty(false);
}
export function MemberHeading({
  title,
  action,
  back,
}: {
  title: string;
  action?: ReactNode;
  back?: string;
}) {
  return (
    <div className="mb-6 flex min-h-11 items-center gap-2">
      {back && <MemberBack fallback={back} />}
      <h1 className="min-w-0 flex-1 text-2xl font-semibold leading-tight">
        {title}
      </h1>
      {action}
    </div>
  );
}
export function MemberBack({ fallback }: { fallback: string }) {
  const router = useRouter();
  const params = useSearchParams();
  const from = params.get('from');
  const { previousPath, requestNavigation } = useMemberPortal();
  const target =
    from &&
    /^\/dashboard\/member(?:[/?][A-Za-z0-9_./?=&%+-]*)?$/.test(from) &&
    !from.includes('..')
      ? from
      : fallback;
  return (
    <button
      type="button"
      aria-label="Quay lại"
      className="-ml-2 flex size-11 shrink-0 items-center justify-center rounded-xl hover:bg-foreground/5"
      onClick={() =>
        requestNavigation(() =>
          previousPath ? router.back() : router.push(target),
        )
      }
    >
      <ArrowLeft className="size-5" />
    </button>
  );
}
export function MemberBell() {
  const { unread } = useMemberPortal();
  return (
    <Link
      href="/dashboard/member/notifications"
      aria-label={unread ? 'Thông báo, ' + unread + ' chưa đọc' : 'Thông báo'}
      className="relative flex size-11 shrink-0 items-center justify-center rounded-full border border-line-tint/10"
    >
      <Bell className="size-5" />
      {unread > 0 && (
        <span className="absolute -right-1 -top-1 flex min-w-5 items-center justify-center rounded-full bg-primary px-1 text-xs font-semibold">
          {unread > 99 ? '99+' : unread}
        </span>
      )}
    </Link>
  );
}
export function MemberRow({
  href,
  title,
  detail,
  trailing,
}: {
  href: string;
  title: string;
  detail?: string;
  trailing?: ReactNode;
}) {
  return (
    <Link href={href} className="flex min-h-14 items-center gap-3 py-4">
      <div className="min-w-0 flex-1">
        <p className="text-base font-medium">{title}</p>
        {detail && (
          <p className="mt-1 break-words text-sm leading-5 text-muted-foreground">
            {detail}
          </p>
        )}
      </div>
      {trailing}
      <ChevronRight
        aria-hidden="true"
        className="size-4 shrink-0 text-subtle-foreground"
      />
    </Link>
  );
}
export function MemberEmpty({ children }: { children: ReactNode }) {
  return (
    <p className="py-10 text-center text-base leading-6 text-muted-foreground">
      {children}
    </p>
  );
}
export function MemberMore({
  hasMore,
  busy,
  onClick,
}: {
  hasMore: boolean;
  busy: boolean;
  onClick: () => void;
}) {
  return hasMore ? (
    <button
      type="button"
      disabled={busy}
      onClick={onClick}
      className="min-h-12 w-full rounded-xl border border-line-tint/10 text-base disabled:opacity-40"
    >
      {busy ? 'Đang tải…' : 'Tải thêm'}
    </button>
  ) : null;
}
