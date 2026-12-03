import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { announce } from '@moonpie/ui';
import { flashAttention } from '../../app/attention';
import { api, isAbortError, shareStructure, useQuery } from '../../api';
import type { JobKind, OwnerView } from '../../api';

/** Job streams followed at once by one studio tab (the server allows 32 open streams per credential). */
const MAX_STREAMS = 6;
import { isActive } from './util';
import type { Job } from './util';

/** The newest jobs a tab loads (the server's page limit). */
export const PAGE = 200;

export interface StudioJobs {
  jobs: Job[];
  /** How many jobs of these kinds the server has; more than `jobs.length` when the list is longer than one page. */
  total: number;
  loading: boolean;
  error: Error | null;
  /** Ids created in this visit (they get a "new" entrance). */
  fresh: ReadonlySet<string>;
  /** Show freshly created jobs at once and follow them. */
  track(jobs: Job[]): void;
  /** Replace one job (after cancel or rename) or drop it (after delete). */
  patch(job: Job): void;
  forget(id: string): void;
  refetch(): Promise<void>;
  /** What the server said: may this caller ask for everyone's jobs (`can_see_all`). */
  canSeeAll: boolean;
}

const KIND_WORD: Partial<Record<JobKind, string>> = { image: 'Image', cutout: 'Cutout', '3d': '3D model', sound: 'Sound', video: 'Video', avatar: 'Avatar clip', voice: 'Speech' };

/** What the live region says when a job ends. */
export function jobAnnouncement(job: Pick<Job, 'kind' | 'state'> & { name?: string | null; error?: unknown }): string {
  const what = `${KIND_WORD[job.kind] ?? 'Job'}${job.name ? ` "${job.name}"` : ''}`;
  if (job.state === 'succeeded') return `${what} finished`;
  if (job.state === 'cancelled') return `${what} cancelled`;
  return `${what} failed`;
}

/**
 * Jobs of one studio tab. One polled list (`GET /v1/jobs?kind=…`) carries everything, including queue position and
 * the scheduler's waiting reason; on top of it each ACTIVE job has one event stream so its progress moves between
 * polls. A stream ends at `done`; finished jobs never have one, however long the gallery is.
 */
export function useStudioJobs(tabId: string, kinds: readonly JobKind[], enabled = true, incognito: string | null = null, owner: OwnerView = 'me'): StudioJobs {
  const [live, setLive] = useState<Record<string, Job>>({});
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const streams = useRef(new Map<string, AbortController>());
  /** When each job made in this visit was created (ms), so a poll that started before it cannot drop it. */
  const createdHere = useRef(new Map<string, number>());
  const lastOpen = useRef(new Map<string, number>());

  // With incognito on the server lists only this incognito session's jobs (never the library), and without it only the
  // library: the session is part of the key so the two lists never mix.
  // `owner`: "Only mine" or "Everyone" (owner and admins); it is part of the key too, so a switch shows the other list.
  const list = useQuery(['studio-jobs', tabId, incognito ?? 'library', owner], (signal) => api.jobs.list({ kind: kinds.join(','), limit: PAGE, owner }, { signal, incognito }), { refreshMs: busy ? 2000 : 10_000, enabled });
  const refetch = list.refetch;

  const follow = useCallback((id: string) => {
    if (streams.current.has(id)) return;
    // Each open stream counts against the server's cap per credential: follow a handful, the poll covers the rest.
    if (streams.current.size >= MAX_STREAMS) return;
    // A stream that failed or ended early (a busy server, a dropped connection) is not reopened at once: the poll
    // keeps the job current meanwhile, and a retry storm would only make a rate limit worse.
    if (Date.now() - (lastOpen.current.get(id) ?? 0) < 8000) return;
    lastOpen.current.set(id, Date.now());
    const ac = new AbortController();
    streams.current.set(id, ac);
    void (async () => {
      try {
        for await (const ev of api.jobs.events(id, { signal: ac.signal, incognito })) {
          if (ac.signal.aborted) return;
          if (ev.type === 'done') {
            setLive((l) => ({ ...l, [id]: ev.job }));
            void refetch();
            return;
          }
          setLive((l) => {
            const job = l[id];
            if (!job) return l;
            if (ev.type === 'state') return { ...l, [id]: { ...job, state: ev.state } };
            return { ...l, [id]: { ...job, progress: ev.progress, message: ev.message ?? job.message } };
          });
        }
      } catch (e) {
        if (!isAbortError(e)) lastOpen.current.set(id, Date.now());
      } finally {
        streams.current.delete(id);
      }
    })();
  }, [refetch, incognito]);

  // Incognito switched on or off: what was shown belongs to the other list.
  useEffect(() => {
    const map = streams.current;
    return () => {
      for (const ac of map.values()) ac.abort();
      map.clear();
      setLive({});
      setGone(new Set());
      setFresh(new Set());
      createdHere.current.clear();
    };
  }, [incognito]);

  // Every poll is the truth for what the stream does not carry; active jobs it lists get a stream.
  useEffect(() => {
    const polled = list.data?.jobs;
    if (!polled) return;
    setLive((l) => {
      const next: Record<string, Job> = {};
      for (const job of polled) {
        const mine = l[job.id];
        // Between polls the stream may already be ahead: keep its state and progress, take the rest from the poll.
        if (mine && isActive(job) && isActive(mine) && mine.progress > job.progress) next[job.id] = { ...job, state: mine.state, progress: mine.progress, message: mine.message };
        else if (mine && !isActive(mine) && isActive(job)) next[job.id] = mine;
        // Unchanged jobs keep the object they had, so the gallery's memoised tiles skip them (UI-12).
        else next[job.id] = mine ? shareStructure(mine, job) : job;
      }
      // Jobs created here that this poll has not seen yet (it may have been on its way before they existed).
      const now = Date.now();
      for (const [id, job] of Object.entries(l)) if (!next[id] && isActive(job) && now - (createdHere.current.get(id) ?? 0) < 15_000) next[id] = job;
      return next;
    });
    for (const job of polled) if (isActive(job)) follow(job.id);
  }, [list.data, follow]);

  const track = useCallback((created: Job[]) => {
    setLive((l) => {
      const next = { ...l };
      for (const j of created) next[j.id] = j;
      return next;
    });
    for (const j of created) createdHere.current.set(j.id, Date.now());
    setFresh((f) => new Set([...created.map((j) => j.id), ...f]));
    for (const j of created) if (isActive(j)) follow(j.id);
    void refetch();
  }, [follow, refetch]);

  const patch = useCallback((job: Job) => setLive((l) => ({ ...l, [job.id]: job })), []);
  const forget = useCallback((id: string) => {
    streams.current.get(id)?.abort();
    setGone((g) => new Set([...g, id]));
  }, []);

  const jobs = useMemo(
    () => Object.values(live).filter((j) => !gone.has(j.id) && kinds.includes(j.kind)).sort((a, b) => b.created_at - a.created_at),
    [live, gone, kinds],
  );

  // Tell assistive technology when a job that was active in this visit ends (progress itself is a progressbar).
  const wasActive = useRef(new Set<string>());
  useEffect(() => {
    for (const job of jobs) {
      if (isActive(job)) wasActive.current.add(job.id);
      else if (wasActive.current.delete(job.id)) {
        announce(jobAnnouncement(job), job.state === 'failed' ? 'assertive' : 'polite');
        // In a background tab: a count in the title, a dot on the favicon, a notification if opted in (UI-F01).
        // An incognito job's name stays out of it; a cancel was the person's own doing.
        if (job.state !== 'cancelled') {
          const text = jobAnnouncement(incognito ? { kind: job.kind, state: job.state } : job);
          flashAttention(job.state === 'failed' ? 'A studio job failed' : 'A studio job is ready', { id: `job:${job.id}`, text }, typeof window !== 'undefined' ? window.location.pathname : undefined);
        }
      }
    }
  }, [jobs, incognito]);

  const anyActive = jobs.some(isActive);
  useEffect(() => setBusy(anyActive), [anyActive]);

  return { jobs, total: Math.max(list.data?.total ?? 0, jobs.length), loading: list.loading && !list.data, error: list.error, fresh, track, patch, forget, refetch, canSeeAll: list.data?.can_see_all === true };
}
