'use client';
import { ThemeSelect } from '@/components/shared/theme-select';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { ArrowRight, Smartphone } from 'lucide-react';
import { cameraStationPath, resolveStationId } from './station';

/**
 * Legacy `/camera` entry retired in P5:
 * Never downloads member rosters/photos or runs browser face-api matching.
 * Guides staff directly to the paired mobile scan station (`/camera/scan`) or enrollment (`/camera/enroll`).
 */
export function CameraStation() {
  const stationId = resolveStationId(useSearchParams().get('station'));
  const scanHref = cameraStationPath(stationId);
  const enrollHref = `/camera/enroll?station=${encodeURIComponent(stationId)}`;

  return (
    <main
      className="flex min-h-[100dvh] flex-col items-center justify-center bg-background px-5 text-foreground"
      style={{
        paddingTop: 'max(1.25rem, env(safe-area-inset-top))',
        paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))',
      }}
    >
      <div className="mb-4">
        <ThemeSelect compact />
      </div>
      <div className="w-full max-w-md space-y-4 rounded-xl border border-line-tint/10 bg-card p-5">
        <div className="flex items-center gap-2.5">
          <Smartphone className="h-5 w-5 text-primary" />
          <h1 className="font-display text-xl font-bold uppercase tracking-tight text-foreground">
            Trạm camera đã chuyển sang ghép nối điện thoại
          </h1>
        </div>

        <p className="text-sm leading-relaxed text-secondary-foreground">
          Trạm camera trình duyệt cũ đã ngừng sử dụng để bảo vệ dữ liệu ảnh hội
          viên. Vui lòng mở trạm quét tự động và nhập mã ghép nối từ màn hình lễ
          tân.
        </p>

        <p className="font-mono text-xs text-muted-foreground tabular-nums">
          Mã trạm: {stationId}
        </p>

        <div className="flex flex-col gap-2.5 pt-1 sm:flex-row">
          <Link
            href={scanHref}
            className="inline-flex h-11 flex-1 items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-hover"
          >
            Mở trạm quét ra vào
            <ArrowRight className="h-4 w-4" />
          </Link>
          <Link
            href={enrollHref}
            className="inline-flex h-11 items-center justify-center rounded-lg border border-line-tint/15 bg-muted px-4 text-sm font-medium text-secondary-foreground hover:text-foreground"
          >
            Chụp mẫu đăng ký
          </Link>
        </div>
      </div>
    </main>
  );
}
