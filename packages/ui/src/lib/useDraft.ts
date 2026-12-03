import { useCallback, useEffect, useRef, useState } from 'react';

/** Drafts above this many characters of JSON are not stored (they stay in memory only). */
export const DRAFT_MAX_CHARS = 200_000;
const PREFIX = 'mp-draft:';

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultStorage(): DraftStorage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null; // blocked site data throws on access
  }
}

export function readDraft<T>(key: string, storage: DraftStorage | null = defaultStorage()): T | undefined {
  if (!storage) return undefined;
  try {
    const raw = storage.getItem(PREFIX + key);
    return raw == null ? undefined : (JSON.parse(raw) as T);
  } catch {
    return undefined;
  }
}

export function writeDraft(key: string, value: unknown, storage: DraftStorage | null = defaultStorage()): void {
  if (!storage) return;
  try {
    const raw = JSON.stringify(value);
    if (raw.length > DRAFT_MAX_CHARS) storage.removeItem(PREFIX + key);
    else storage.setItem(PREFIX + key, raw);
  } catch {
    /* quota exceeded or storage blocked: the draft stays in memory */
  }
}

export function clearDraft(key: string, storage: DraftStorage | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(PREFIX + key);
  } catch {
    /* ignore */
  }
}

export interface UseDraftOptions {
  /** Defaults to sessionStorage (the draft survives a reload of this tab, not a new tab). */
  storage?: DraftStorage | null;
  /** ms to wait after the last change before writing; default 300. */
  debounceMs?: number;
}

/**
 * State that survives a reload or the component being unmounted (switching tab, conversation, route), kept in
 * sessionStorage under `key`. A null key keeps it in memory only (incognito chats, nothing to key it by). Store
 * text only: attachments and other big payloads do not belong here (anything above ~200 KB is not written).
 * Changing `key` loads that key's draft. Returns `[value, set, clear]`; `clear` also forgets the stored copy.
 */
export function useDraft<T>(key: string | null, initial: T, opts: UseDraftOptions = {}): [T, (v: T | ((prev: T) => T)) => void, () => void] {
  const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
  const debounceMs = opts.debounceMs ?? 300;
  const load = (k: string | null): T => (k == null ? initial : (readDraft<T>(k, storage) ?? initial));
  const [state, setState] = useState<{ key: string | null; value: T }>(() => ({ key, value: load(key) }));
  const initialRef = useRef(initial);
  initialRef.current = initial;
  const pending = useRef<{ key: string; value: T } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const p = pending.current;
    pending.current = null;
    if (p) writeDraft(p.key, p.value, storage);
  }, [storage]);

  // A new key: write what is pending for the old one, then show the new key's draft.
  let current = state;
  if (state.key !== key) {
    current = { key, value: load(key) };
    setState(current);
  }
  useEffect(() => flush, [key, flush]);

  const latest = useRef(current);
  latest.current = current;

  const set = useCallback(
    (v: T | ((prev: T) => T)) => {
      const s = latest.current;
      const value = typeof v === 'function' ? (v as (prev: T) => T)(s.value) : v;
      latest.current = { key: s.key, value };
      if (s.key != null) {
        pending.current = { key: s.key, value };
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(flush, debounceMs);
      }
      setState(latest.current);
    },
    [flush, debounceMs],
  );

  const clear = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    pending.current = null;
    const k = latest.current.key;
    if (k != null) clearDraft(k, storage);
    latest.current = { key: k, value: initialRef.current };
    setState(latest.current);
  }, [storage]);

  return [current.value, set, clear];
}
