import { MemberLoading } from '@/features/member-portal/member-loading';
import { Suspense } from 'react';
import { MemberNotifications } from '@/features/member-portal/member-notifications';
export default function Page() {
  return (
    <Suspense fallback={<MemberLoading />}>
      <MemberNotifications />
    </Suspense>
  );
}
