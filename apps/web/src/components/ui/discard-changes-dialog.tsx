'use client';

import { ModalFrame } from '@/components/ui/modal-frame';

export function DiscardChangesDialog({
  onKeepEditing,
  onDiscard,
  message = 'Các thay đổi đang nhập sẽ được bỏ khi đóng biểu mẫu.',
}: {
  onKeepEditing: () => void;
  onDiscard: () => void;
  message?: string;
}) {
  return (
    <ModalFrame
      onClose={onKeepEditing}
      labelledBy="discard-changes-title"
      maxWidthClassName="max-w-sm"
    >
      <div className="rounded-2xl border border-line-tint/10 bg-surface p-5">
        <h2
          id="discard-changes-title"
          className="text-lg font-semibold text-foreground"
        >
          Bỏ thay đổi?
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          {message}
        </p>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={onKeepEditing}
            className="min-h-10 rounded-xl border border-line-tint/10 px-4 text-sm text-secondary-foreground"
          >
            Tiếp tục sửa
          </button>
          <button
            type="button"
            onClick={onDiscard}
            className="min-h-10 rounded-xl bg-red-700 px-4 text-sm font-medium text-white hover:bg-red-800"
          >
            Bỏ thay đổi
          </button>
        </div>
      </div>
    </ModalFrame>
  );
}
