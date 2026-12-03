'use client';

import { useSyncExternalStore } from 'react';
import { Moon, Sun } from 'lucide-react';

const STORAGE_KEY = 'aura-theme';
const CHANGE_EVENT = 'aura-theme-change';
type Theme = 'light' | 'dark';

function currentTheme(): Theme {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function subscribe(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY) return;
    const dark = event.newValue === 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.documentElement.classList.toggle('dark', dark);
    listener();
  };
  window.addEventListener(CHANGE_EVENT, listener);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribe, currentTheme, () => 'light');

  function chooseTheme(value: Theme) {
    const dark = value === 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.documentElement.classList.toggle('dark', dark);
    try {
      localStorage.setItem(STORAGE_KEY, value);
    } catch {
      // Keep the choice for this page when browser storage is unavailable.
    }
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }

  return (
    <div className="theme-switch" role="group" aria-label="Chế độ giao diện">
      <button
        type="button"
        className="theme-switch__option theme-switch__light"
        aria-pressed={theme === 'light'}
        onClick={() => chooseTheme('light')}
      >
        <Sun aria-hidden="true" className="size-3.5" />
        <span>Sáng</span>
      </button>
      <button
        type="button"
        className="theme-switch__option theme-switch__dark"
        aria-pressed={theme === 'dark'}
        onClick={() => chooseTheme('dark')}
      >
        <Moon aria-hidden="true" className="size-3.5" />
        <span>Tối</span>
      </button>
    </div>
  );
}
