import { MemberLoading } from '@/features/member-portal/member-loading';
import { Suspense } from 'react';
import { MemberSchedule } from '@/features/member-portal/member-schedule';
export default function Page() {
  return (
    <Suspense fallback={<MemberLoading />}>
      <MemberSchedule />
    </Suspense>
  );
}
