import type { ReactNode } from 'react';
import { SiteHeader } from '@/components/layout/site-header';

export default function PublicLayout({ children }: { children: ReactNode }) {
  return (
    <div className="public-shell min-h-screen bg-[#F8F7F4] text-zinc-900 selection:bg-[#FF5500]/25 selection:text-zinc-950">
      <SiteHeader />
      <main>{children}</main>
    </div>
  );
}
