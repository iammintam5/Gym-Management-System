import { Suspense } from 'react';
import { PhoneFaceEnrollmentStation } from '@/features/checkins/phone-face-enrollment-station';

export default function PhoneCameraEnrollPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-[100dvh] items-center justify-center bg-background p-6 text-sm text-muted-foreground">
          Đang mở trạm chụp đăng ký khuôn mặt…
        </div>
      }
    >
      <PhoneFaceEnrollmentStation />
    </Suspense>
  );
}
