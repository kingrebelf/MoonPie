/**
 * The session screen's side of edit, regenerate, versions, delete and fork-from-here (MessageActions.tsx). Each change
 * rewrites the session's files in the main process, so the transcript on screen is rebuilt from the new replay log;
 * events that arrive meanwhile (the new answer starting) are held back by the store and applied after it.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionVersions } from '../../../shared/branches';
import type { SessionInfo } from '../../../shared/types';
import { call } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import type { MessageActions } from './MessageActions';

export function useSessionVersions(session: SessionInfo | null): MessageActions | null {
  const id = session?.id ?? null;
  const running = session?.running ?? false;
  const messageCount = session?.messageCount ?? 0;
  const [versions, setVersions] = useState<SessionVersions | null>(null);
  const [changing, setChanging] = useState(false);
  const idRef = useRef(id);
  idRef.current = id;

  const refresh = useCallback(async (sessionId: string) => {
    try {
      const v = await call('sessions.versions', { sessionId });
      if (idRef.current === sessionId) setVersions(v);
    } catch {
      if (idRef.current === sessionId) setVersions(null);
    }
  }, []);

  // A finished run adds messages that can now be edited; a switch or an edit changes the switchers.
  useEffect(() => {
    if (!id) return setVersions(null);
    if (!running) void refresh(id);
  }, [id, running, messageCount, refresh]);

  /** Run a change that rewrites the session, then rebuild its transcript from the new log. */
  const change = useCallback(async (sessionId: string, op: () => Promise<SessionVersions>, okText?: string) => {
    const st = useApp.getState();
    setChanging(true);
    // Hold incoming events back (the store keeps them while a session is opening) and drop the old transcript.
    useApp.setState((s) => {
      const transcripts = { ...s.transcripts };
      delete transcripts[sessionId];
      return { transcripts, opening: { ...s.opening, [sessionId]: true } };
    });
    try {
      const v = await op();
      if (idRef.current === sessionId) setVersions(v);
      if (okText) st.toast('ok', okText);
    } catch (err) {
      st.fail(err);
    } finally {
      useApp.setState((s) => {
        const opening = { ...s.opening };
        delete opening[sessionId];
        return { opening };
      });
      setChanging(false);
      // Rebuilt now when it is on screen, otherwise when it is opened again.
      if (useApp.getState().activeSessionId === sessionId) await useApp.getState().openSession(sessionId);
    }
  }, []);

  return useMemo<MessageActions | null>(() => {
    if (!id) return null;
    return {
      versions,
      busy: running || changing,
      onEdit: (messageId, text) => void change(id, () => call('sessions.editMessage', { sessionId: id, messageId, text })),
      onRegenerate: (messageId) => void change(id, () => call('sessions.regenerate', { sessionId: id, messageId })),
      onSwitch: (key, index) => void change(id, () => call('sessions.switchVersion', { sessionId: id, key, index })),
      onDelete: (messageId) => void change(id, () => call('sessions.deleteExchange', { sessionId: id, messageId }), 'Exchange deleted'),
      onFork: (messageId) =>
        void (async () => {
          const st = useApp.getState();
          try {
            const fork = await call('sessions.fork', { sessionId: id, atMessage: messageId });
            st.upsertSession(fork);
            await st.openSession(fork.id);
            st.toast('ok', 'Forked into a new session', 'It holds the conversation up to that answer.');
          } catch (err) {
            st.fail(err);
          }
        })(),
    };
  }, [id, versions, running, changing, change]);
}
