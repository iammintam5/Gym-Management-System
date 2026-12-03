'use client';
import type { ReactNode } from 'react';
import dynamic from 'next/dynamic';
import { Suspense } from 'react';
import { usePathname } from 'next/navigation';
import { MemberLoading } from '@/features/member-portal/member-loading';
const MemberPortalShell = dynamic(() =>
  import('@/features/member-portal/member-shell').then(
    (m) => m.MemberPortalShell,
  ),
);
const AdministrativeDashboardShell = dynamic(() =>
  import('./administrative-dashboard-shell').then((m) => m.DashboardShell),
);
export function DashboardShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  return (
    <Suspense fallback={<MemberLoading />}>
      {pathname.startsWith('/dashboard/member') ? (
        <MemberPortalShell>{children}</MemberPortalShell>
      ) : (
        <AdministrativeDashboardShell>{children}</AdministrativeDashboardShell>
      )}
    </Suspense>
  );
}
