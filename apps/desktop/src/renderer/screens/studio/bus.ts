/**
 * Small hand-offs between the Studio and the Sessions screen: text waiting to be put into a session's composer
 * ("Send to session", a gallery item dropped on the composer) and the media capabilities of the servers, polled
 * once a minute and shared by every component that shows them.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { MediaCapsView } from '../../../shared/media';
import { MEDIA_DRAG_TYPE, referenceText } from '../../../shared/media';
import { call, errorMessage } from '../../lib/ipc';
import { useApp } from '../../lib/store';

/* ------------------------------------------------- composer inserts */

const pending = new Map<string, string[]>();
const listeners = new Set<() => void>();

/** Queue text for the composer of a session (it is inserted when that composer is on screen). */
export function queueComposerText(sessionId: string, text: string): void {
  pending.set(sessionId, [...(pending.get(sessionId) ?? []), text]);
  for (const l of listeners) l();
}

/** Composer side: calls `insert` with each queued text for `sessionKey`, now and whenever more arrives. */
export function useComposerInserts(sessionKey: string, insert: (text: string) => void): void {
  useEffect(() => {
    const drain = () => {
      const list = pending.get(sessionKey);
      if (!list?.length) return;
      pending.delete(sessionKey);
      for (const t of list) insert(t);
    };
    drain();
    listeners.add(drain);
    return () => {
      listeners.delete(drain);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `insert` is a state setter wrapper
  }, [sessionKey]);
}

/** Copy a Studio job into a session's workspace and put a reference to it into that session's composer. */
export async function sendJobToSession(jobId: string, sessionId: string, kind: string, open = true): Promise<string | null> {
  const app = useApp.getState();
  try {
    const res = await call('studio.sendToSession', { jobId, sessionId });
    queueComposerText(sessionId, referenceText(res.path, kind));
    if (open) await app.openSession(sessionId);
    app.toast('ok', 'Saved into the session', res.path);
    return res.path;
  } catch (err) {
    app.toast('danger', 'Could not send it to the session', errorMessage(err));
    return null;
  }
}

/**
 * A Studio gallery item dropped on a composer: returns true when the drop was one (and handles it). The kind is
 * carried after the job id (`<id>|<kind>`).
 */
export function handleMediaDrop(e: { dataTransfer: DataTransfer | null; preventDefault(): void }, sessionKey: string): boolean {
  const raw = e.dataTransfer?.getData(MEDIA_DRAG_TYPE);
  if (!raw) return false;
  e.preventDefault();
  const [jobId, kind = 'image'] = raw.split('|');
  if (!jobId) return true;
  if (!useApp.getState().sessions[sessionKey]) {
    useApp.getState().toast('warn', 'Start the session first', 'Send a first message, then drop the picture again: it is saved into the session\'s folder.');
    return true;
  }
  void sendJobToSession(jobId, sessionKey, kind, false);
  return true;
}

/* -------------------------------------------------- capabilities */

interface CapsState {
  views: Record<string, MediaCapsView>;
}
const capsState: CapsState = { views: {} };
const capsListeners = new Set<() => void>();
const inflight = new Map<string, Promise<void>>();
let snapshot = capsState.views;

function publish(key: string, view: MediaCapsView): void {
  capsState.views = { ...capsState.views, [key]: view };
  snapshot = capsState.views;
  for (const l of capsListeners) l();
}

/** Ask main (which caches for a minute) and share the answer. */
export function refreshCaps(serverId: string | null, force = false): Promise<void> {
  const key = serverId ?? '';
  const running = inflight.get(key);
  if (running && !force) return running;
  const p = call('media.capabilities', { serverId, refresh: force })
    .then((view) => publish(key, view))
    .catch(() => publish(key, { connected: false, serverId, caps: null, error: 'Could not ask the server.', reason: 'unreachable', fetchedAt: Date.now() }))
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** The media capabilities of a server (default: the active one), refreshed every minute while shown. */
export function useMediaCaps(serverId: string | null | undefined): { view: MediaCapsView | null; refresh: () => Promise<void> } {
  const active = useApp((s) => s.settings?.activeServerId ?? null);
  const id = serverId ?? active;
  const views = useSyncExternalStore(
    (l) => {
      capsListeners.add(l);
      return () => capsListeners.delete(l);
    },
    () => snapshot,
  );
  const [, setTick] = useState(0);
  useEffect(() => {
    void refreshCaps(id);
    const timer = setInterval(() => {
      void refreshCaps(id);
      setTick((n) => n + 1);
    }, 60_000);
    return () => clearInterval(timer);
  }, [id]);
  return { view: views[id ?? ''] ?? null, refresh: () => refreshCaps(id, true) };
}
