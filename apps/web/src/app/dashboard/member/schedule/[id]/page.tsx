import { MemberLoading } from '@/features/member-portal/member-loading';
import { Suspense } from 'react';
import { MemberScheduleDetail } from '@/features/member-portal/member-schedule';
export default async function Page({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return (
    <Suspense fallback={<MemberLoading />}>
      <MemberScheduleDetail id={id} />
    </Suspense>
  );
}
