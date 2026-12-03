export type ThemePreference = 'light' | 'dark';
export const THEME_STORAGE_KEY = 'aura-theme';
export const THEME_CHANGE_EVENT = 'aura:theme-change';
let memoryPreference: ThemePreference | null = null;
export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'light' || value === 'dark';
}
export function readThemePreference(): ThemePreference {
  if (memoryPreference) return memoryPreference;
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(value) ? value : 'dark';
  } catch {
    return 'dark';
  }
}
export function applyThemePreference(preference: ThemePreference) {
  const root = document.documentElement;
  root.classList.toggle('dark', preference === 'dark');
  root.dataset.themePreference = preference;
  root.dataset.theme = preference;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', preference === 'dark' ? '#09090b' : '#f7f7f8');
}
export function setThemePreference(preference: ThemePreference) {
  memoryPreference = preference;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    /* This tab can still change appearance when storage is unavailable. */
  }
  applyThemePreference(preference);
  window.dispatchEvent(new Event(THEME_CHANGE_EVENT));
}
export function synchronizeStoredTheme() {
  memoryPreference = null;
  applyThemePreference(readThemePreference());
}
// Self-contained so the saved choice is applied before the first paint.
// Previous system preferences now fall back to dark, independently of the device.
export function initializeTheme() {
  let preference = 'dark';
  try {
    const saved = localStorage.getItem('aura-theme');
    if (saved === 'light' || saved === 'dark') preference = saved;
  } catch {
    /* Default to dark without requiring storage. */
  }
  document.documentElement.classList.toggle('dark', preference === 'dark');
  document.documentElement.dataset.themePreference = preference;
  document.documentElement.dataset.theme = preference;
}
export const THEME_BOOTSTRAP_SCRIPT = '(' + initializeTheme.toString() + ')();';
