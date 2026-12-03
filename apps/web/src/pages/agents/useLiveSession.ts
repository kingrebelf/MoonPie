/**
 * One live session: the transcript as a seed, then the event stream folded in by `lib/reduce.ts`.
 *
 * The first subscription asks for everything (`?after=0`): the server replays its event log, which carries what the
 * transcript does not (diffs, durations, summaries, approvals) and the deltas of a message still being written.
 * After a dropped connection it resumes with `?after=<last seq applied>`. Events are applied at most once per frame.
 * The server may have dropped the oldest part of a long log (`replay_truncated_through` on the snapshot): the seeded
 * conversation is still whole, only the extras of those old cards are missing.
 */
import { useEffect, useRef, useState } from 'react';
import { ApiError, api, isAbortError, retryDelayMs } from '../../api';
import type { AgentStreamEvent } from '../../api';
import { applyEvent, emptyTranscript, seedTranscript, type Transcript } from './lib/reduce';
import { applyTeamEvent, emptyTeam, type TeamState } from './lib/team';

export interface LiveSession {
  transcript: Transcript;
  /** `loading`: nothing to show yet. `live`: subscribed. `reconnecting`: the stream dropped and is being reopened. */
  status: 'loading' | 'live' | 'reconnecting' | 'error';
  error: Error | null;
  /**
   * Set when the server no longer has the oldest part of this session's event log (`replay_truncated_through`): the
   * conversation is whole (it comes from the transcript), but diffs, timings and approvals of steps up to that event
   * are gone. Null when the whole log was replayed.
   */
  truncatedThrough: number | null;
  /** Swarm and orchestrator sessions: the workers around the conversation (empty for a plain session). */
  team: TeamState;
  /** Open the session again from the start (after `error`). */
  reload: () => void;
}

/**
 * A stream error that will not go away by retrying: the session was deleted, or this sign-in may no longer see it.
 * After it the page must stop looking live.
 */
export const isFatalStreamError = (e: unknown): boolean => e instanceof ApiError && (e.status === 404 || e.status === 403 || e.status === 401);

export function useLiveSession(id: string): LiveSession {
  const [state, setState] = useState<Omit<LiveSession, 'truncatedThrough' | 'team' | 'reload'>>(() => ({ transcript: emptyTranscript(), status: 'loading', error: null }));
  const [truncatedThrough, setTruncatedThrough] = useState<number | null>(null);
  const folded = useRef<Transcript>(emptyTranscript());
  const [team, setTeam] = useState<TeamState>(emptyTeam);
  const teamRef = useRef<TeamState>(emptyTeam());
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    const queue: AgentStreamEvent[] = [];
    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    let reseeds = 0;
    // Set by a fatal error: events still queued may be applied, but the status stays `error`.
    let dead = false;
    folded.current = emptyTranscript();
    teamRef.current = emptyTeam();
    setTeam(teamRef.current);
    setState({ transcript: folded.current, status: 'loading', error: null });
    setTruncatedThrough(null);

    const flush = (): void => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      if (timer) clearTimeout(timer);
      timer = null;
      if (controller.signal.aborted || queue.length === 0) return;
      let next = folded.current;
      let nextTeam = teamRef.current;
      for (const ev of queue.splice(0)) {
        next = applyEvent(next, ev);
        nextTeam = applyTeamEvent(nextTeam, ev);
      }
      folded.current = next;
      if (nextTeam !== teamRef.current) {
        teamRef.current = nextTeam;
        setTeam(nextTeam);
      }
      setState((s) => (dead ? { ...s, transcript: next } : { transcript: next, status: 'live', error: null }));
    };
    const schedule = (): void => {
      if (frame || timer) return;
      frame = requestAnimationFrame(flush);
      // Background tabs do not run animation frames; never hold events for long.
      timer = setTimeout(flush, 250);
    };

    const fail = (error: Error): void => {
      dead = true;
      setState((s) => ({ ...s, status: 'error', error }));
    };
    const fatal = isFatalStreamError;

    const subscribe = async (): Promise<void> => {
      try {
        for await (const ev of api.sessions.events(id, { signal: controller.signal, after: folded.current.cursor })) {
          attempts = 0;
          // The server no longer has the start of the event log, and there is no transcript to stand on (it failed
          // to load earlier): the events alone would show half a conversation. Start over from the transcript.
          const truncated = ev.kind === 'session' && ev.snapshot ? (ev as { replay_truncated_through?: number }).replay_truncated_through : undefined;
          // Only a replay from the very start says something about the whole log (a resume after a drop asks for less).
          if (typeof truncated === 'number' && truncated > 0) setTruncatedThrough((cur) => Math.max(cur ?? 0, truncated));
          if (typeof truncated === 'number' && truncated > folded.current.cursor && folded.current.seedSeq === 0 && reseeds < 2) {
            reseeds++;
            queue.length = 0;
            retry = setTimeout(() => void start(), 400);
            return;
          }
          queue.push(ev);
          schedule();
        }
        if (controller.signal.aborted) return;
        // The server closed the stream (a restart, an unloaded session): pick it up where it stopped.
        flush();
        setState((s) => ({ ...s, status: 'reconnecting' }));
        retry = setTimeout(() => void subscribe(), 1500);
      } catch (e) {
        if (controller.signal.aborted || isAbortError(e)) return;
        const error = e instanceof Error ? e : new Error(String(e));
        attempts++;
        if (fatal(e) || (!folded.current.session && attempts >= 3)) return fail(error);
        setState((s) => ({ ...s, status: 'reconnecting', error }));
        retry = setTimeout(() => void subscribe(), retryDelayMs(e, Math.min(10_000, 500 * 2 ** attempts)));
      }
    };

    async function start(): Promise<void> {
      try {
        const transcript = await api.sessions.transcript(id, { signal: controller.signal });
        if (controller.signal.aborted) return;
        folded.current = seedTranscript(transcript);
        setState({ transcript: folded.current, status: 'live', error: null });
      } catch (e) {
        if (controller.signal.aborted || isAbortError(e)) return;
        if (fatal(e)) return fail(e as Error);
        // No transcript (a hiccup): the event log alone can rebuild the conversation.
      }
      void subscribe();
    }
    void start();

    return () => {
      controller.abort();
      if (frame) cancelAnimationFrame(frame);
      if (timer) clearTimeout(timer);
      if (retry) clearTimeout(retry);
    };
  }, [id, attempt]);

  return { ...state, truncatedThrough, team, reload: () => setAttempt((n) => n + 1) };
}
