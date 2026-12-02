import { Suspense } from 'react';
import { PhoneFaceEnrollmentStation } from '@/features/checkins/phone-face-enrollment-station';

export default function PhoneCameraEnrollPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-[100dvh] items-center justify-center bg-[#09090B] p-6 text-sm text-zinc-400">
          Đang mở trạm chụp đăng ký khuôn mặt…
        </div>
      }
    >
      <PhoneFaceEnrollmentStation />
    </Suspense>
  );
}
