'use client';
import { useEffect, type ReactNode } from 'react';
import {
  applyThemePreference,
  readThemePreference,
  synchronizeStoredTheme,
  THEME_CHANGE_EVENT,
  THEME_STORAGE_KEY,
} from '@/lib/theme';
export function ThemeProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    const synchronize = () => applyThemePreference(readThemePreference());
    const storage = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY || event.key === null) {
        synchronizeStoredTheme();
        window.dispatchEvent(new Event(THEME_CHANGE_EVENT));
      }
    };
    synchronize();
    window.addEventListener('storage', storage);
    window.addEventListener(THEME_CHANGE_EVENT, synchronize);
    return () => {
      window.removeEventListener('storage', storage);
      window.removeEventListener(THEME_CHANGE_EVENT, synchronize);
    };
  }, []);
  return children;
}
