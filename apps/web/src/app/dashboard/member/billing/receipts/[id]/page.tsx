import { MemberLoading } from '@/features/member-portal/member-loading';
import { Suspense } from 'react';
import { MemberReceiptDetail } from '@/features/member-portal/member-billing';
export default async function Page({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return (
    <Suspense fallback={<MemberLoading />}>
      <MemberReceiptDetail id={id} />
    </Suspense>
  );
}
