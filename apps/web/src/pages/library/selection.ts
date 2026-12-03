/**
 * Picking many results at once, shared by every Studio gallery and the Library page: a selection mode with
 * click-to-toggle, shift-click to select a run, and quick picks (all shown, the failed ones, the ones older than a
 * few days). The rules are plain functions so they can be tested without a browser.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

export interface Pickable {
  id: string;
  state: string;
  created_at: number;
  favorite?: boolean;
}

/**
 * Toggle `id`, or with `extend` (shift-click) set every id between the last one clicked (`anchor`) and `id` to the
 * state `id` is getting, in the order shown. Without an anchor, or when it is no longer shown, it is a plain toggle.
 */
export function toggleRange(order: readonly string[], selected: ReadonlySet<string>, anchor: string | null, id: string, extend: boolean): Set<string> {
  const next = new Set(selected);
  const on = !selected.has(id);
  const from = anchor === null ? -1 : order.indexOf(anchor);
  const to = order.indexOf(id);
  if (extend && from >= 0 && to >= 0) {
    const [a, b] = from < to ? [from, to] : [to, from];
    for (let i = a; i <= b; i += 1) {
      const each = order[i] as string;
      if (on) next.add(each);
      else next.delete(each);
    }
    return next;
  }
  if (on) next.add(id);
  else next.delete(id);
  return next;
}

/** Results that did not finish (failed or cancelled). */
export const failedOf = (items: readonly Pickable[]): string[] => items.filter((j) => j.state === 'failed' || j.state === 'cancelled').map((j) => j.id);

/** Results made more than `days` days before `nowMs`. Favourites are left out unless `withFavorites`. */
export function olderThan(items: readonly Pickable[], days: number, nowMs = Date.now(), withFavorites = false): string[] {
  const cut = nowMs / 1000 - days * 86_400;
  return items.filter((j) => j.created_at < cut && (withFavorites || !j.favorite)).map((j) => j.id);
}

/** Everything shown that is not selected, and nothing that is. */
export const invert = (order: readonly string[], selected: ReadonlySet<string>): Set<string> => new Set(order.filter((id) => !selected.has(id)));

export const OLDER_THAN_CHOICES = [
  { days: 1, label: 'Older than a day' },
  { days: 7, label: 'Older than a week' },
  { days: 30, label: 'Older than 30 days' },
  { days: 90, label: 'Older than 90 days' },
  { days: 365, label: 'Older than a year' },
] as const;

export interface Selection {
  /** Selection mode is on: tiles show a checkbox and a click picks instead of opening. */
  on: boolean;
  setOn(on: boolean): void;
  selected: ReadonlySet<string>;
  /** Pick or unpick one; `extend` (shift-click) picks the whole run from the last one clicked. */
  toggle(id: string, extend?: boolean): void;
  /** Replace the selection. */
  set(ids: Iterable<string>): void;
  /** Add to it. */
  add(ids: Iterable<string>): void;
  clear(): void;
}

/**
 * Selection state over the ids shown, in the order shown. Ids that leave the list (deleted, filtered away) drop out of
 * the selection, so a bulk action only ever acts on what can be seen.
 */
export function useSelection(order: readonly string[]): Selection {
  const [on, setOnState] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const anchor = useRef<string | null>(null);
  const orderRef = useRef(order);
  orderRef.current = order;

  const orderKey = order.join(',');
  useEffect(() => {
    setSelected((s) => {
      if (s.size === 0) return s;
      const shown = new Set(orderRef.current);
      const kept = [...s].filter((id) => shown.has(id));
      return kept.length === s.size ? s : new Set(kept);
    });
  }, [orderKey]);

  const setOn = useCallback((value: boolean) => {
    setOnState(value);
    if (!value) {
      setSelected(new Set());
      anchor.current = null;
    }
  }, []);
  const toggle = useCallback((id: string, extend = false) => {
    setSelected((s) => toggleRange(orderRef.current, s, anchor.current, id, extend));
    anchor.current = id;
    setOnState(true);
  }, []);
  const set = useCallback((ids: Iterable<string>) => {
    setSelected(new Set(ids));
    setOnState(true);
  }, []);
  const add = useCallback((ids: Iterable<string>) => {
    setSelected((s) => new Set([...s, ...ids]));
    setOnState(true);
  }, []);
  const clear = useCallback(() => {
    setSelected(new Set());
    anchor.current = null;
  }, []);

  // Escape leaves selection mode; Ctrl/Cmd+A picks everything shown while it is on.
  useEffect(() => {
    if (!on) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.closest('input, textarea, select, [contenteditable="true"]') || target.closest('[role="dialog"]'))) return;
      if (e.key === 'Escape') setOn(false);
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setSelected(new Set(orderRef.current));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [on, setOn]);

  return useMemo(() => ({ on, setOn, selected, toggle, set, add, clear }), [on, setOn, selected, toggle, set, add, clear]);
}

export const SelectionContext = createContext<Selection | null>(null);
export const useSelectionContext = (): Selection | null => useContext(SelectionContext);
