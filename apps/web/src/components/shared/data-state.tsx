import { AlertCircle, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { LoadingSkeleton, type SkeletonVariant } from './loading-skeleton';
export type DataStateVariant = SkeletonVariant;
export function DashboardSkeleton({
  variant = 'dashboard',
}: {
  variant?: DataStateVariant;
}) {
  return <LoadingSkeleton variant={variant} />;
}
export function DataState({
  loading,
  refreshing,
  hasData = false,
  error,
  onRetry,
  variant = 'dashboard',
}: {
  loading?: boolean;
  refreshing?: boolean;
  hasData?: boolean;
  error?: string;
  onRetry?: () => void;
  variant?: DataStateVariant;
}) {
  if (loading && !hasData) return <LoadingSkeleton variant={variant} />;
  if (error)
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center gap-3 rounded-2xl border border-rose-500/25 bg-surface p-4 text-sm text-secondary-foreground"
      >
        <AlertCircle
          aria-hidden="true"
          className="size-4 shrink-0 text-status-danger"
        />
        <span className="flex-1">{error}</span>
        {onRetry && (
          <Button variant="outline" onClick={onRetry}>
            <RefreshCw aria-hidden="true" />
            Thử lại
          </Button>
        )}
      </div>
    );
  if (refreshing || (loading && hasData))
    return (
      <div
        role="status"
        className="flex min-h-6 items-center gap-2 text-xs text-muted-foreground"
      >
        <RefreshCw
          aria-hidden="true"
          className="size-3 motion-safe:animate-spin"
        />
        <span>Đang cập nhật…</span>
      </div>
    );
  return null;
}

/** Reject partial responses rather than presenting missing figures as zero. */
export function assertDataLoaded(
  results: ReadonlyArray<PromiseSettledResult<unknown>>,
  allowNotFound = false,
): void {
  for (const result of results) {
    if (result.status === 'rejected') {
      const reason: unknown = result.reason;
      if (
        allowNotFound &&
        typeof reason === 'object' &&
        reason !== null &&
        'status' in reason &&
        reason.status === 404
      )
        continue;
      throw new Error('Không thể tải đầy đủ dữ liệu.');
    }
  }
}
