/** The parts of the saved theme the main process needs: which mode, and which colour the window starts in. */
import type { AppearanceSettings } from './types.js';

/** Page colours of the default (Moon-Pie) palette. */
export const DEFAULT_BG = { dark: '#0a0920', light: '#f7efe0' } as const;

export function themeMode(theme: Record<string, unknown> | null): 'dark' | 'light' | 'system' {
  const mode = theme?.mode;
  return mode === 'light' || mode === 'system' ? mode : 'dark';
}

/** `systemDark` is what the OS wants (`nativeTheme.shouldUseDarkColors`); it only matters when the mode is `system`. */
export function windowBackground(appearance: AppearanceSettings, systemDark: boolean): string {
  const mode = themeMode(appearance.theme);
  const dark = mode === 'system' ? systemDark : mode === 'dark';
  const bg = appearance.bg ?? DEFAULT_BG;
  const color = dark ? bg.dark : bg.light;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? color : dark ? DEFAULT_BG.dark : DEFAULT_BG.light;
}
