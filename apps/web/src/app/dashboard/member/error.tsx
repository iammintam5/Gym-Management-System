'use client';
export default function MemberError({ reset }: { reset: () => void }) {
  return (
    <section className="mx-auto max-w-xl py-6">
      <h1 className="text-xl font-semibold">Chưa thể mở trang này</h1>
      <p className="mt-3 text-muted-foreground">
        Vui lòng thử lại. Các thông tin đã lưu vẫn được giữ nguyên.
      </p>
      <button
        onClick={reset}
        className="mt-5 min-h-11 rounded-xl bg-primary px-5 font-semibold"
      >
        Thử lại
      </button>
    </section>
  );
}
