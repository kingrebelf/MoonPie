/**
 * Stepping through the Library's results from the details drawer (UI-F05): ←/→ and the buttons move over the loaded
 * results in list order; past the last loaded one the next page is loaded first. No wrap-around: the ends are ends.
 */
export type Step =
  | { to: string }
  /** At the last loaded result while the server has more: load the next page, then move on. */
  | { more: true }
  /** At an end (or nothing open): stay. */
  | { stay: true };

export function stepIn(ids: readonly string[], current: string | null, delta: -1 | 1, total: number): Step {
  if (!current) return { stay: true };
  const i = ids.indexOf(current);
  if (i < 0) return { stay: true };
  const next = ids[i + delta];
  if (next !== undefined) return { to: next };
  if (delta === 1 && ids.length < total) return { more: true };
  return { stay: true };
}

/** Where the open result stands: "3 of 120" (the total is the server's, not just the loaded page). */
export function positionLabel(ids: readonly string[], current: string | null, total: number): string | null {
  const i = current ? ids.indexOf(current) : -1;
  return i < 0 ? null : `${i + 1} of ${Math.max(total, ids.length)}`;
}

/** Results the full-screen viewer can show: finished pictures. */
export const isPicture = (job: { kind: string; state: string }): boolean => job.state === 'succeeded' && (job.kind === 'image' || job.kind === 'cutout');

/** True when the key belongs to a field (typing ← in a tag box must move the caret, not the drawer). */
export function typingIn(target: EventTarget | null): boolean {
  const t = target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
}
