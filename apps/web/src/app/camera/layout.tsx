import type { ReactNode } from 'react';

export default function CameraLayout({ children }: { children: ReactNode }) {
  return (
    <div className="dashboard-light min-h-[100dvh] bg-[#F8F7F4] text-zinc-900">
      {children}
    </div>
  );
}
