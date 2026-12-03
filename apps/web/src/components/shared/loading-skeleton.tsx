import type { ReactNode } from 'react';

export type SkeletonVariant =
  | 'field'
  | 'dashboard'
  | 'table'
  | 'schedule'
  | 'cards'
  | 'inline'
  | 'list'
  | 'detail'
  | 'profile';

function Bar({ className = '' }: { className?: string }) {
  return <div className={'h-3 rounded bg-foreground/[0.08] ' + className} />;
}
function Panel({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={
        'min-w-0 rounded-2xl border border-border/60 bg-surface p-5 ' +
        className
      }
    >
      {children}
    </div>
  );
}
function ListRows({ compact = false }: { compact?: boolean }) {
  return (
    <div className="space-y-3">
      {[0, 1, 2].map((index) => (
        <Panel key={index} className={compact ? 'p-4' : ''}>
          <div className="flex items-center gap-3">
            <Bar className="size-10 shrink-0 rounded-xl" />
            <div className="min-w-0 flex-1 space-y-3">
              <Bar className="w-1/2" />
              <Bar className="h-2.5 w-3/4" />
            </div>
          </div>
          {!compact && <Bar className="mt-5 h-2.5 w-1/3" />}
        </Panel>
      ))}
    </div>
  );
}
export function LoadingSkeleton({
  variant = 'inline',
}: {
  variant?: SkeletonVariant;
}) {
  let content: ReactNode;
  if (variant === 'field') content = <Bar className="h-10 w-full rounded-xl" />;
  else if (variant === 'inline' || variant === 'list')
    content = <ListRows compact={variant === 'inline'} />;
  else if (variant === 'profile')
    content = (
      <Panel>
        <div className="space-y-6">
          {[0, 1, 2, 3].map((index) => (
            <div key={index} className="space-y-3">
              <Bar className="w-24" />
              <Bar className="h-11 w-full rounded-xl" />
            </div>
          ))}
        </div>
        <Bar className="mt-7 h-11 w-full rounded-xl" />
      </Panel>
    );
  else if (variant === 'detail')
    content = (
      <Panel>
        <Bar className="h-6 w-2/3" />
        <Bar className="mt-3 w-1/2" />
        <Bar className="mt-7 h-9 w-1/3" />
        <div className="mt-7 space-y-5 border-t border-border pt-5">
          {[0, 1, 2].map((index) => (
            <div key={index} className="space-y-3">
              <Bar className="h-2.5 w-1/4" />
              <Bar className="w-3/4" />
            </div>
          ))}
        </div>
        <Bar className="mt-7 h-11 w-full rounded-xl" />
      </Panel>
    );
  else if (variant === 'cards')
    content = (
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {[0, 1, 2].map((index) => (
          <Panel key={index}>
            <Bar className="w-24" />
            <Bar className="mt-4 h-8 w-1/2" />
            <Bar className="mt-6 w-full" />
            <Bar className="mt-3 w-4/5" />
            <Bar className="mt-6 h-11 w-full rounded-xl" />
          </Panel>
        ))}
      </div>
    );
  else if (variant === 'schedule')
    content = (
      <>
        <div className="flex flex-wrap gap-3">
          <Bar className="h-10 w-32 rounded-xl" />
          <Bar className="h-10 w-40 rounded-xl" />
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-7">
          {[0, 1, 2, 3, 4, 5, 6].map((index) => (
            <Panel
              key={index}
              className={
                index > 2 ? 'hidden min-h-64 lg:block' : 'min-h-48 lg:min-h-64'
              }
            >
              <Bar className="w-2/3" />
              <Bar className="mt-6 h-20 w-full rounded-xl" />
              <Bar className="mt-3 h-16 w-full rounded-xl" />
            </Panel>
          ))}
        </div>
      </>
    );
  else
    content = (
      <>
        {variant === 'dashboard' && (
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            {[0, 1, 2, 3].map((index) => (
              <Panel key={index}>
                <Bar className="w-2/3" />
                <Bar className="mt-5 h-8 w-1/2" />
                <Bar className="mt-4 h-2.5 w-3/4" />
              </Panel>
            ))}
          </div>
        )}
        {variant === 'dashboard' && (
          <Panel>
            <Bar className="w-1/2" />
            <div className="mt-8 flex h-40 items-end justify-around gap-3 border-b border-border">
              {['h-1/3', 'h-3/4', 'h-1/2', 'h-full', 'h-2/3'].map(
                (height, index) => (
                  <Bar key={index} className={'w-9 rounded-b-none ' + height} />
                ),
              )}
            </div>
          </Panel>
        )}
        <Panel>
          <div className="mb-5 flex flex-wrap gap-3">
            <Bar className="h-10 w-48 max-w-full rounded-xl" />
            <Bar className="h-10 w-24 rounded-xl" />
          </div>
          <div className="divide-y divide-border">
            {[0, 1, 2, 3, 4].map((index) => (
              <div key={index} className="flex items-center gap-4 py-4">
                <Bar className="size-9 shrink-0 rounded-full" />
                <div className="min-w-0 flex-1 space-y-2">
                  <Bar className="w-3/5" />
                  <Bar className="h-2.5 w-2/5" />
                </div>
                <Bar className="hidden w-24 sm:block" />
                <Bar className="h-7 w-16 rounded-lg" />
              </div>
            ))}
          </div>
        </Panel>
      </>
    );
  return (
    <div
      role="status"
      aria-label="Đang tải dữ liệu"
      className="w-full min-w-0 space-y-4"
    >
      <div aria-hidden="true" className="space-y-4 motion-safe:animate-pulse">
        {content}
      </div>
      <span className="sr-only">Đang tải dữ liệu…</span>
    </div>
  );
}
