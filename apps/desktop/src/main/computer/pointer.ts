/**
 * Reading the pointer position on Linux. X11 has xdotool. Wayland has no common way: a compositor only tells its own
 * tools. Where one exists it is used:
 *
 *   Hyprland   `hyprctl cursorpos`        ("812, 441", global logical pixels)
 *   KDE Plasma `kdotool getmouselocation` ("x:812 y:441 screen:0 window:..."), when kdotool is installed
 *   others     the position Electron last saw (correct only while the pointer is over a Moon-Pie window), as a last
 *              resort, flagged as approximate
 *
 * Pure parts are exported for tests; detection only looks at the environment and the PATH.
 */
import type { Command } from './linux.js';

export type PointerBackend = 'xdotool' | 'hyprctl' | 'kdotool' | 'electron';

export function pointerCommand(backend: PointerBackend): Command | null {
  if (backend === 'hyprctl') return { file: 'hyprctl', args: ['cursorpos'] };
  if (backend === 'kdotool') return { file: 'kdotool', args: ['getmouselocation'] };
  if (backend === 'xdotool') return { file: 'xdotool', args: ['getmouselocation', '--shell'] };
  return null;
}

/** `812, 441` (hyprctl) or `x:812 y:441 ...` / `X=812\nY=441` (kdotool, xdotool --shell). */
export function parsePointer(output: string): { x: number; y: number } {
  const text = String(output ?? '');
  let m = /x[:=]\s*(-?\d+(?:\.\d+)?)\s*[\s,]+y[:=]\s*(-?\d+(?:\.\d+)?)/i.exec(text);
  if (!m) m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/m.exec(text);
  if (!m) throw new Error('The pointer position could not be read.');
  return { x: Math.round(Number(m[1])), y: Math.round(Number(m[2])) };
}

/** Which way of reading the pointer this desktop offers. */
export function choosePointerBackend(input: { session: string; env: Record<string, string | undefined>; hasXdotool: boolean; hasHyprctl: boolean; hasKdotool: boolean }): { backend: PointerBackend | null; ok: boolean; detail: string } {
  if (input.session === 'x11') {
    return input.hasXdotool ? { backend: 'xdotool', ok: true, detail: 'Read through xdotool.' } : { backend: null, ok: false, detail: 'Install xdotool to read the pointer position.' };
  }
  if (input.session !== 'wayland') return { backend: null, ok: false, detail: 'There is no pointer on this machine.' };
  const desktop = `${input.env.XDG_CURRENT_DESKTOP ?? ''}:${input.env.DESKTOP_SESSION ?? ''}`.toLowerCase();
  if (input.env.HYPRLAND_INSTANCE_SIGNATURE && input.hasHyprctl) return { backend: 'hyprctl', ok: true, detail: 'Read from Hyprland (hyprctl cursorpos).' };
  if (input.hasKdotool && (desktop.includes('kde') || desktop.includes('plasma'))) return { backend: 'kdotool', ok: true, detail: 'Read from KDE Plasma through kdotool.' };
  return {
    backend: 'electron',
    ok: false,
    detail: desktop.includes('kde') || desktop.includes('plasma')
      ? 'Approximate: Wayland only tells Moon-Pie where the pointer is while it is over a Moon-Pie window. Installing kdotool gives the real position on KDE Plasma.'
      : 'Approximate: Wayland only tells Moon-Pie where the pointer is while it is over a Moon-Pie window. On Hyprland it is read exactly.',
  };
}
