import { useEffect, useRef } from 'react';

type Guard = () => boolean;
const guards = new Set<Guard>();
let installed = false;

function onBeforeUnload(e: BeforeUnloadEvent): void {
  if (![...guards].some((g) => g())) return;
  e.preventDefault();
  // Older browsers show the prompt only when `returnValue` is set.
  e.returnValue = '';
}

/**
 * Ask the browser to confirm closing or reloading the tab while `guard()` is true (unsaved edits, uploads that a
 * reload would stop). For stores that live outside React; components use `useUnsavedGuard`. Returns the remover.
 */
export function addUnloadGuard(guard: Guard): () => void {
  guards.add(guard);
  if (!installed && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    installed = true;
    window.addEventListener('beforeunload', onBeforeUnload);
  }
  return () => { guards.delete(guard); };
}

/** True when any registered guard would stop the page from closing now (for tests and in-app leave checks). */
export const hasUnsavedWork = (): boolean => [...guards].some((g) => g());

/** While `dirty`, closing or reloading the tab asks first. */
export function useUnsavedGuard(dirty: boolean): void {
  const ref = useRef(dirty);
  ref.current = dirty;
  useEffect(() => addUnloadGuard(() => ref.current), []);
}
