/** How shortcuts are shown: Ctrl, Alt and Shift on Linux and Windows; the ⌘ ⌥ ⇧ ⌃ symbols on a Mac. */

const MAC: Record<string, string> = { command: '⌘', cmd: '⌘', commandorcontrol: '⌘', cmdorctrl: '⌘', control: '⌃', ctrl: '⌃', alt: '⌥', option: '⌥', altgr: '⌥', shift: '⇧', super: '⌘', meta: '⌘' };
const PC: Record<string, string> = { command: 'Super', cmd: 'Super', commandorcontrol: 'Ctrl', cmdorctrl: 'Ctrl', control: 'Ctrl', ctrl: 'Ctrl', alt: 'Alt', option: 'Alt', altgr: 'AltGr', shift: 'Shift', super: 'Super', meta: 'Super' };
const KEYS: Record<string, string> = { escape: 'Esc', esc: 'Esc', return: 'Enter', enter: 'Enter', space: 'Space', plus: '+' };

export const isMacPlatform = (platform: string): boolean => platform === 'darwin';

/** An Electron accelerator (`Control+Alt+Escape`) as the keys to show, one per element. */
export function acceleratorParts(accel: string, platform: string): string[] {
  const names = isMacPlatform(platform) ? MAC : PC;
  return accel
    .split('+')
    .filter(Boolean)
    .map((part) => names[part.toLowerCase()] ?? KEYS[part.toLowerCase()] ?? part);
}

export function prettyAccelerator(accel: string, platform: string): string {
  return acceleratorParts(accel, platform).join(isMacPlatform(platform) ? '' : ' + ');
}

/** The key that goes with K, C, V... in shortcuts the app itself handles. */
export function primaryModifier(platform: string): string {
  return isMacPlatform(platform) ? '⌘' : 'Ctrl';
}
