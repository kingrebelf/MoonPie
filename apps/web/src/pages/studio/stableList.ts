import { useRef } from 'react';

/** `next`, or `prev` when both hold the same items (by identity) in the same order. */
export function stableList<T>(prev: readonly T[] | null, next: readonly T[]): readonly T[] {
  if (!prev || prev.length !== next.length) return next;
  for (let i = 0; i < next.length; i++) if (prev[i] !== next[i]) return next;
  return prev;
}

/**
 * The same array as last render while its items did not change (UI-12): a progress event of an active job makes a
 * new job list, but the finished jobs in it are the same objects, so the gallery (and everything memoised on this
 * list) is left alone.
 */
export function useStableList<T>(next: readonly T[]): readonly T[] {
  const last = useRef<readonly T[] | null>(null);
  const out = stableList(last.current, next);
  last.current = out;
  return out;
}
