'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { MemberLookupItem, MemberLookupResponse } from '@gym/contracts';
import { apiClient } from '@/services/api-client';

export function MemberCombobox({
  value,
  onChange,
  disabled = false,
  label = 'Hội viên',
}: {
  value: MemberLookupItem | null;
  onChange: (member: MemberLookupItem | null) => void;
  disabled?: boolean;
  label?: string;
}) {
  const id = useId();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [composing, setComposing] = useState(false);
  const [items, setItems] = useState<MemberLookupItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [active, setActive] = useState(-1);
  const sequence = useRef(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open || value || composing || disabled) return;
    const version = ++sequence.current;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setBusy(true);
      setError('');
      setItems([]);
      setActive(-1);
      void apiClient<MemberLookupResponse>(
        `/members/lookup?search=${encodeURIComponent(query.trim())}`,
        { signal: controller.signal, skipCache: true },
      )
        .then((response) => {
          if (!controller.signal.aborted && sequence.current === version)
            setItems(response.data);
        })
        .catch(() => {
          if (!controller.signal.aborted && sequence.current === version)
            setError('Không thể tìm hội viên. Vui lòng thử lại.');
        })
        .finally(() => {
          if (!controller.signal.aborted && sequence.current === version)
            setBusy(false);
        });
    }, 250);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [open, value, query, composing, disabled, retry]);

  const choose = (member: MemberLookupItem) => {
    onChange(member);
    setQuery('');
    setOpen(false);
    setItems([]);
    setActive(-1);
  };
  return (
    <div
      className="relative min-w-0"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <label
        htmlFor={id}
        className="mb-1.5 block text-[13px] font-medium text-muted-foreground"
      >
        {label}
      </label>
      <input
        ref={input}
        id={id}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open && !value}
        aria-controls={`${id}-list`}
        aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined}
        autoComplete="off"
        disabled={disabled}
        value={
          value ? `${value.fullName} · ${value.phone || 'Chưa có SĐT'}` : query
        }
        placeholder="Tìm theo họ tên hoặc số điện thoại"
        onFocus={(event) => {
          setOpen(true);
          if (value) event.currentTarget.select();
          else setBusy(true);
        }}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onChange={(event) => {
          onChange(null);
          setQuery(event.target.value);
          setItems([]);
          setActive(-1);
          setOpen(true);
          setBusy(true);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') {
            setOpen(false);
            return;
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
            setActive((previous) =>
              Math.max(
                0,
                Math.min(
                  items.length - 1,
                  previous + (event.key === 'ArrowDown' ? 1 : -1),
                ),
              ),
            );
          }
          if (event.key === 'Enter' && open) {
            event.preventDefault();
            if (active >= 0 && items[active]) choose(items[active]);
          }
        }}
        className="h-10 w-full rounded-xl border border-line-tint/10 bg-muted px-3 text-sm text-foreground placeholder:text-subtle-foreground focus:border-primary focus:outline-none disabled:opacity-50"
      />
      {open && !value && (
        <div className="absolute inset-x-0 top-full z-50 mt-1 max-h-64 overflow-y-auto rounded-xl border border-line-tint/10 bg-muted shadow-xl">
          {busy && (
            <p
              role="status"
              className="px-3 py-3 text-xs text-muted-foreground"
            >
              Đang tìm hội viên…
            </p>
          )}
          {error && (
            <div role="alert" className="px-3 py-3 text-xs text-status-danger">
              {error}{' '}
              <button
                type="button"
                onClick={() => setRetry((n) => n + 1)}
                className="underline"
              >
                Thử lại
              </button>
            </div>
          )}
          {!busy && !error && items.length === 0 && (
            <p className="px-3 py-3 text-xs text-muted-foreground">
              Không tìm thấy hội viên
            </p>
          )}
          <ul
            id={`${id}-list`}
            role="listbox"
            aria-label="Kết quả tìm hội viên"
          >
            {items.map((member, index) => (
              <li
                role="option"
                aria-selected={index === active}
                id={`${id}-${index}`}
                key={member.id}
              >
                <button
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(member)}
                  className={`flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left text-sm hover:bg-foreground/5 ${index === active ? 'selection-active' : ''}`}
                >
                  <span className="min-w-0 break-words text-foreground">
                    {member.fullName}
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {member.phone || 'Chưa có SĐT'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {value && !disabled && (
        <button
          type="button"
          onClick={() => {
            onChange(null);
            setQuery('');
            setOpen(true);
            input.current?.focus();
          }}
          className="mt-1 text-xs text-muted-foreground hover:text-foreground"
        >
          Đổi hội viên
        </button>
      )}
    </div>
  );
}
