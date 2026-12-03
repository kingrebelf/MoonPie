import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Copy `text` to the clipboard. Uses the async Clipboard API when the page has it (secure origins: https,
 * localhost) and falls back to a hidden `<textarea>` + `execCommand('copy')`, which still works on a plain-HTTP
 * LAN address where `navigator.clipboard` is undefined. Resolves false when neither worked, so the caller can tell
 * the person to copy by hand. The only place in the apps that touches `navigator.clipboard` (a lint test checks).
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the textarea path (insecure origin, denied permission, unfocused document) */
  }
  if (typeof document === 'undefined') return false;
  const active = document.activeElement as HTMLElement | null;
  let ta: HTMLTextAreaElement | null = null;
  try {
    ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;left:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    return typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
  } catch {
    return false;
  } finally {
    ta?.remove();
    // Selecting the textarea moved focus; give it back (a dialog's focus trap would otherwise lose its place).
    if (active?.isConnected) active.focus?.();
  }
}

export interface CopyState {
  /** True for `resetMs` after a copy worked. */
  copied: boolean;
  /** True for `resetMs` after a copy failed: show "select it and press Ctrl+C" next to the value. */
  failed: boolean;
  copy: (text: string) => Promise<boolean>;
}

/** `copyText` with a "Copied" / "Could not copy" state that resets after `resetMs` (0 keeps it). */
export function useCopy(resetMs = 1500): CopyState {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const copy = useCallback(
    async (text: string) => {
      const ok = await copyText(text);
      setState(ok ? 'copied' : 'failed');
      if (timer.current) clearTimeout(timer.current);
      // A failure stays until the next try: the hint to copy by hand must not vanish while it is being read.
      if (ok && resetMs > 0) timer.current = setTimeout(() => setState('idle'), resetMs);
      return ok;
    },
    [resetMs],
  );
  return { copied: state === 'copied', failed: state === 'failed', copy };
}

/** What to show next to a value whose copy failed. */
export const COPY_FAILED_HINT = 'Could not copy: select it and press Ctrl+C.';
