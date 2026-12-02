import { Suspense } from 'react';
import { DeskScanStationControl } from '@/features/checkins/desk-scan-station-control';
import { ReceptionMonitor } from '@/features/checkins/reception-monitor';

export default function StaffCheckinPage() {
  return (
    <Suspense
      fallback={
        <p className="p-6 text-sm text-zinc-400">Đang tải màn hình lễ tân…</p>
      }
    >
      <DeskScanStationControl />
      <ReceptionMonitor />
    </Suspense>
  );
}
