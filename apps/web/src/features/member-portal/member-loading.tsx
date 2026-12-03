export function MemberLoading() {
  return (
    <div
      role="status"
      aria-label="Đang tải"
      className="mx-auto max-w-4xl px-4 py-6"
    >
      <div className="h-7 w-36 animate-pulse rounded bg-white/10" />
      <div className="mt-6 h-36 animate-pulse rounded-2xl bg-white/5" />
      <span className="sr-only">Đang tải…</span>
    </div>
  );
}
