import { MemberLoading } from '@/features/member-portal/member-loading';
import { Suspense } from 'react';
import { MemberScheduleHistory } from '@/features/member-portal/member-schedule';
export default function Page() {
  return (
    <Suspense fallback={<MemberLoading />}>
      <MemberScheduleHistory />
    </Suspense>
  );
}
