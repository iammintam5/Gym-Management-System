'use client';
import { useSyncExternalStore } from 'react';
import { Sun, Moon } from 'lucide-react';
import {
  readThemePreference,
  setThemePreference,
  THEME_CHANGE_EVENT,
} from '@/lib/theme';
function subscribe(callback: () => void) {
  window.addEventListener(THEME_CHANGE_EVENT, callback);
  return () => window.removeEventListener(THEME_CHANGE_EVENT, callback);
}
const serverPreference = () => 'dark' as const;
export function ThemeSelect({
  compact = false,
  menu = false,
}: {
  compact?: boolean;
  menu?: boolean;
}) {
  const preference = useSyncExternalStore(
    subscribe,
    readThemePreference,
    serverPreference,
  );
  const isDark = preference === 'dark';
  const Icon = isDark ? Moon : Sun;
  const label = isDark
    ? 'Chuyển sang giao diện sáng'
    : 'Chuyển sang giao diện tối';
  return (
    <button
      type="button"
      role={menu ? 'menuitem' : undefined}
      tabIndex={menu ? -1 : undefined}
      aria-label={label}
      title={label}
      onClick={() => setThemePreference(isDark ? 'light' : 'dark')}
      className={
        compact
          ? 'inline-flex size-11 shrink-0 items-center justify-center rounded-xl border border-border bg-card text-foreground hover:bg-muted'
          : menu
            ? 'flex min-h-11 w-full items-center justify-between gap-2.5 rounded-lg px-3 py-2.5 text-left text-[13px] text-secondary-foreground hover:bg-muted focus-visible:bg-muted'
            : 'flex min-h-14 w-full items-center justify-between gap-3 py-3 text-sm text-foreground'
      }
    >
      {!compact && <span>Giao diện</span>}
      <span className="inline-flex items-center gap-2">
        <Icon aria-hidden="true" className="size-4" />
        {!compact && <span>{isDark ? 'Tối' : 'Sáng'}</span>}
      </span>
    </button>
  );
}
