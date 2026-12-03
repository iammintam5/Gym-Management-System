import { MemberLoading } from '@/features/member-portal/member-loading';
import { Suspense } from 'react';
import { MemberAccountForm } from '@/features/member-portal/member-account-form';
export default function Page() {
  return (
    <Suspense fallback={<MemberLoading />}>
      <MemberAccountForm password />
    </Suspense>
  );
}
