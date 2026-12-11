// Auto-scroll while text streams in (thinking and answers), shared by the web chat, web agent sessions and the
// desktop app. Each kind has one remembered on/off choice, kept in this browser (or desktop profile) and shared by
// every open view, so unticking the box in one thinking block stops all of them.
import { useCallback, useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from 'react';
import clsx from 'clsx';
import { Checkbox } from '../components/core';

export type FollowKind = 'thinking' | 'answer';

const KEY: Record<FollowKind, string> = { thinking: 'moonpie.follow.thinking', answer: 'moonpie.follow.answer' };
const listeners = new Set<() => void>();
const memo: Partial<Record<FollowKind, boolean>> = {};

/** The stored choice; on (follow) unless the person turned it off. Safe when storage is blocked. */
export function readFollow(kind: FollowKind): boolean {
  const known = memo[kind];
  if (known !== undefined) return known;
  let v = true;
  try {
    v = globalThis.localStorage?.getItem(KEY[kind]) !== '0';
  } catch {
    /* storage blocked: follow */
  }
  memo[kind] = v;
  return v;
}

export function writeFollow(kind: FollowKind, on: boolean): void {
  memo[kind] = on;
  try {
    globalThis.localStorage?.setItem(KEY[kind], on ? '1' : '0');
  } catch {
    /* storage blocked: remembered until reload */
  }
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY.thinking || e.key === KEY.answer) {
      delete memo.thinking;
      delete memo.answer;
      l();
    }
  };
  globalThis.addEventListener?.('storage', onStorage);
  return () => {
    listeners.delete(l);
    globalThis.removeEventListener?.('storage', onStorage);
  };
}

/** Whether streaming text of this kind keeps the view at its newest line, and a setter that remembers the choice. */
export function useFollow(kind: FollowKind): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, () => readFollow(kind), () => readFollow(kind));
  const set = useCallback((v: boolean) => writeFollow(kind, v), [kind]);
  return [on, set];
}

/**
 * Keeps a scroll box (a thinking block) at its bottom while `live` and following is on. Scrolling up inside the box
 * pauses it until the reader scrolls back to the bottom; the checkbox turns it off for good.
 */
export function useFollowBox<T extends HTMLElement>(ref: RefObject<T | null>, content: unknown, live: boolean, on: boolean): { onScroll: () => void } {
  const held = useRef(false);
  const lastTop = useRef(0);
  // Turning it back on (or a new stream) lets go of a pause.
  useLayoutEffect(() => {
    held.current = false;
  }, [on, live]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !live || !on || held.current) return;
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
  }, [ref, content, live, on]);
  const onScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (gap < 24) held.current = false;
    else if (el.scrollTop < lastTop.current - 2) held.current = true;
    lastTop.current = el.scrollTop;
  }, [ref]);
  return { onScroll };
}

const TIP: Record<FollowKind, string> = {
  thinking: 'Keep the newest thinking in view as it streams. Untick to scroll through it freely.',
  answer: 'Keep the newest part of the answer in view as it streams. Untick to scroll up and down freely.',
};

/** The small "Auto-scroll" checkbox. */
export function FollowToggle({ kind, className, label = 'Auto-scroll' }: { kind: FollowKind; className?: string; label?: string }) {
  const [on, set] = useFollow(kind);
  return (
    <span
      className={clsx('mp-follow', className)} title={TIP[kind]} data-testid={`follow-${kind}`} data-on={on || undefined}
      // Inside a clickable header (the thinking block's) the box must not also fold the block.
      onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}
    >
      <Checkbox checked={on} onChange={set} label={label} aria-label={kind === 'thinking' ? 'Auto-scroll thinking' : 'Auto-scroll answer'} />
    </span>
  );
}
