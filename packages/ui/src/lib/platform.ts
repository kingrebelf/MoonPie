/** The platform's key names: ⌘ and ⇧ on a Mac, Ctrl and Shift elsewhere (UI-38). */

/** Is this a Mac (or an iPhone/iPad, which use ⌘ with a keyboard)? `nav` defaults to the browser's navigator. */
export function isMac(nav: Pick<Navigator, 'platform' | 'userAgent'> | undefined = typeof navigator === 'undefined' ? undefined : navigator): boolean {
  return !!nav && /Mac|iPhone|iPad/.test(nav.platform || nav.userAgent);
}

/** A key as this platform writes it: `Mod` is ⌘ on a Mac, Ctrl elsewhere; Shift is ⇧ on a Mac. */
export function keyLabel(key: string, mac: boolean): string {
  if (key === 'Mod') return mac ? '⌘' : 'Ctrl';
  if (key === 'Shift' && mac) return '⇧';
  return key;
}
