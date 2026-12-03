import { MemberLoading } from '@/features/member-portal/member-loading';
import { Suspense } from 'react';
import { MemberBilling } from '@/features/member-portal/member-billing';
export default function Page() {
  return (
    <Suspense fallback={<MemberLoading />}>
      <MemberBilling history />
    </Suspense>
  );
}
