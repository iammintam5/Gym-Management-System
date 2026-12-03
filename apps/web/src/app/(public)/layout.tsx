import type { ReactNode } from 'react';
import { SiteHeader } from '@/components/layout/site-header';

export default function PublicLayout({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen bg-background text-foreground selection:bg-primary/25 selection:text-foreground">
      <SiteHeader />
      <main>{children}</main>
    </div>
  );
}
