/**
 * Which opened session transcripts the store keeps (UI-21). Every opened session's transcript stayed in memory for the
 * life of the window; now only the most recently opened few are kept. A session that is on screen or still running
 * is never dropped. A dropped transcript is read again from the session log the next time it is opened.
 */

/** How many opened transcripts stay in memory besides the protected ones. */
export const KEEP_TRANSCRIPTS = 8;

/** Move `id` to the front of the recency list (most recent first). */
export function touchRecent(recent: readonly string[], id: string): string[] {
  return [id, ...recent.filter((r) => r !== id)];
}

/** The ids to drop: beyond the `keep` most recent, minus the protected ones (on screen, running). */
export function transcriptsToEvict(recent: readonly string[], loaded: readonly string[], protect: ReadonlySet<string>, keep = KEEP_TRANSCRIPTS): string[] {
  const order = [...recent.filter((id) => loaded.includes(id)), ...loaded.filter((id) => !recent.includes(id))];
  return order.slice(keep).filter((id) => !protect.has(id));
}
