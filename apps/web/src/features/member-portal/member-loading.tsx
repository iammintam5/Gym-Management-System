import { LoadingSkeleton } from '@/components/shared/loading-skeleton';
export function MemberLoading() {
  return (
    <div className="mx-auto max-w-4xl px-4 py-6">
      <div
        aria-hidden="true"
        className="mb-6 h-7 w-36 rounded bg-foreground/[0.08] motion-safe:animate-pulse"
      />
      <LoadingSkeleton variant="list" />
    </div>
  );
}
