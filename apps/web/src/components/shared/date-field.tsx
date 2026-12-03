'use client';
import {
  useRef,
  useState,
  type ChangeEvent,
  type InputHTMLAttributes,
} from 'react';
export function parseDateField(text: string): string | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(text);
  if (!match) return null;
  const iso = match[3] + '-' + match[2] + '-' + match[1];
  const date = new Date(iso + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === iso
    ? iso
    : null;
}
function display(value: unknown) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? value.split('-').reverse().join('/')
    : '';
}
/** Numeric birthday entry: bounded 2/2/4 segments, with deletion kept editable. */
export function maskDateDigits(
  raw: string,
  previous = '',
  deleting = false,
): string {
  let digits = raw.replace(/\D/g, '').slice(0, 8);
  if (!digits) return '';
  if (digits.length === 1 && Number(digits) > 3) digits = '0' + digits;
  if (
    digits.length >= 2 &&
    (Number(digits.slice(0, 2)) < 1 || Number(digits.slice(0, 2)) > 31)
  )
    return previous;
  if (digits.length === 3 && Number(digits[2]) > 1)
    digits = digits.slice(0, 2) + '0' + digits[2];
  if (
    digits.length >= 4 &&
    (Number(digits.slice(2, 4)) < 1 || Number(digits.slice(2, 4)) > 12)
  )
    return previous;
  const day = digits.slice(0, 2),
    month = digits.slice(2, 4),
    year = digits.slice(4, 8);
  return (
    day +
    (digits.length > 2 || (digits.length === 2 && !deleting) ? '/' : '') +
    month +
    (digits.length > 4 || (digits.length === 4 && !deleting) ? '/' : '') +
    year
  );
}

export function DateField({
  value,
  onChange,
  min,
  max,
  numericMask = false,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & {
  numericMask?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  return (
    <input
      {...props}
      ref={input}
      type="text"
      inputMode="numeric"
      placeholder="DD/MM/YYYY"
      value={draft ?? display(value)}
      maxLength={10}
      onFocus={() =>
        setDraft((previous) =>
          numericMask && previous !== null ? previous : display(value),
        )
      }
      onBlur={() => {
        if (!input.current?.validationMessage) setDraft(null);
      }}
      onChange={(event) => {
        const deleting =
          (event.nativeEvent as InputEvent | undefined)?.inputType?.startsWith(
            'delete',
          ) ?? false;
        const text = numericMask
          ? maskDateDigits(
              event.target.value,
              draft ?? display(value),
              deleting,
            )
          : event.target.value;
        setDraft(text);
        const iso = parseDateField(text);
        const valid =
          iso && (!min || iso >= String(min)) && (!max || iso <= String(max));
        event.target.setCustomValidity(
          text && !valid ? 'Nhập ngày hợp lệ theo DD/MM/YYYY.' : '',
        );
        onChange?.({
          ...event,
          target: { ...event.target, value: valid ? iso : '' },
          currentTarget: { ...event.currentTarget, value: valid ? iso : '' },
        } as ChangeEvent<HTMLInputElement>);
      }}
    />
  );
}
