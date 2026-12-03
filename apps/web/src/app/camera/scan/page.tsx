import { Suspense } from 'react';
import { PhoneFaceScanStation } from '@/features/checkins/phone-face-scan-station';

export default function PhoneCameraScanPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-[100dvh] items-center justify-center bg-background p-6 text-sm text-muted-foreground">
          Đang mở trạm quét khuôn mặt…
        </div>
      }
    >
      <PhoneFaceScanStation />
    </Suspense>
  );
}
