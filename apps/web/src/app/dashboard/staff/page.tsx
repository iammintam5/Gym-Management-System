import { LoadingSkeleton } from '@/components/shared/loading-skeleton';
import { Suspense } from 'react';
import { ReceptionMonitor } from '@/features/checkins/reception-monitor';

export default function StaffCheckinPage() {
  return (
    <Suspense
      fallback={
        <div className="p-6">
          <LoadingSkeleton variant="table" />
        </div>
      }
    >
      <ReceptionMonitor />
    </Suspense>
  );
}
