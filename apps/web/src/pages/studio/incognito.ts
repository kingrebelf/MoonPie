/**
 * Incognito of the studio tabs. Each tab (Images, 3D, Sound, Voice, Video, Avatar) has its own switch and its own
 * incognito session while it is on. The sessions live in memory only, for this tab of the browser: leaving a studio
 * page keeps its session (coming back shows its results again), turning the switch off ends it, and closing or
 * reloading the browser tab ends all of them (`api/incognito.ts`).
 */
import { createContext, useContext, useSyncExternalStore } from 'react';
import { endIncognitoSession, guardUnload, isIncognitoOpen, onIncognitoChange, openIncognitoSession } from '../../api';

const sessions = new Map<string, string>();
/** Results each session has made (from the job list the tab shows), for the "leave the page?" question. */
const results = new Map<string, number>();
const listeners = new Set<() => void>();
let snapshot: ReadonlyMap<string, string> = new Map();
const emit = (): void => {
  snapshot = new Map(sessions);
  for (const fn of [...listeners]) fn();
};

let wired = false;
function wire(): void {
  if (wired) return;
  wired = true;
  // A session ended elsewhere (the tab is closing, or another view ended it): the switch goes off with it.
  onIncognitoChange(() => {
    let changed = false;
    for (const [tab, id] of sessions) if (!isIncognitoOpen(id)) { sessions.delete(tab); results.delete(id); changed = true; }
    if (changed) emit();
  });
  guardUnload(() => [...sessions.values()].some((id) => (results.get(id) ?? 0) > 0));
}

/** The incognito session of a studio tab, or null when its switch is off. */
export function studioIncognito(tab: string): string | null {
  return sessions.get(tab) ?? null;
}

export function useStudioIncognito(tab: string): string | null {
  const map = useSyncExternalStore((fn) => { listeners.add(fn); return () => listeners.delete(fn); }, () => snapshot, () => snapshot);
  return map.get(tab) ?? null;
}

/** Turn incognito on for a tab: a fresh session. */
export function startStudioIncognito(tab: string): string {
  wire();
  const id = openIncognitoSession();
  sessions.set(tab, id);
  emit();
  return id;
}

/** Turn incognito off for a tab: its session ends and the server deletes what it made. */
export async function leaveStudioIncognito(tab: string): Promise<void> {
  const id = sessions.get(tab);
  if (!id) return;
  sessions.delete(tab);
  results.delete(id);
  emit();
  await endIncognitoSession(id);
}

export function noteIncognitoResults(session: string, count: number): void {
  results.set(session, count);
}

/** The incognito session of the studio tab on screen, for the parts that must refuse what incognito cannot do. */
export const StudioIncognito = createContext<string | null>(null);
export const useIncognitoHere = (): string | null => useContext(StudioIncognito);

/** Why an action that stores something by design is not offered in incognito. */
export const INCOGNITO_LOCKED = 'Not in incognito: this is saved by design. Leave incognito to do it.';
