/**
 * The app's theme store. The choice lives in two places: localStorage (read by theme-boot.js before the first
 * paint, so there is no flash) and the settings file in the app's data folder (the durable copy; it also tells the
 * main process which colour to create the window in). Whichever is newer wins when they differ.
 */
import { createThemeStore, localStorageAdapter, setThemeStore, THEME_STORAGE_KEY, type ThemeChoice } from '@moonpie/ui';
import { call } from './ipc';

function bootColours(): { dark: string; light: string } | null {
  try {
    const bg = (JSON.parse(localStorage.getItem(THEME_STORAGE_KEY) ?? '{}') as { boot?: { bg?: unknown } }).boot?.bg;
    if (Array.isArray(bg) && bg.every((c) => typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c))) return { dark: bg[0] as string, light: bg[1] as string };
  } catch {
    /* storage unavailable */
  }
  return null;
}

export const themeStore = createThemeStore({
  storage: localStorageAdapter(),
  remote: {
    load: async () => (await call('settings.get')).appearance.theme,
    save: async (theme: ThemeChoice) => {
      await call('settings.update', { appearance: { theme: theme as unknown as Record<string, unknown>, bg: bootColours() } });
    },
  },
});
setThemeStore(themeStore);
void themeStore.sync();
