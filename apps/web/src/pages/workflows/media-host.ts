/**
 * How the Studio's cards open the Foley and Lyric Video dialogs. Like `studio/translate.tsx`: any card, menu or
 * drawer asks with `askFoley(job)` / `askLyricVideo(job)`, and `WorkflowDialogs` (mounted once by the Studio view,
 * media-dialogs.tsx) shows the dialog. The Studio tells this module whether the workflows exist where it runs (they
 * do in the app, not on a focused single-studio page) and which scopes the user has, so cards only offer what works.
 */
import { foleyInfoOf, lyricVideoInfoOf, type Scope } from '@moonpie/shared';
import type { JobView } from '@moonpie/shared';

export interface WorkflowTarget {
  id: string;
  name: string;
}

type Which = 'foley' | 'lyric';
type JobLike = Pick<JobView, 'kind' | 'state' | 'params'> & { incognito?: unknown };

interface Host {
  enabled: boolean;
  has: (scope: Scope) => boolean;
}

let host: Host = { enabled: false, has: () => false };
const asked: Record<Which, WorkflowTarget | null> = { foley: null, lyric: null };
const listeners = new Set<() => void>();
const emit = (): void => {
  for (const fn of listeners) fn();
};

/** Called by the Studio view while it renders (before its cards do), and by the workflow pages. */
export function setWorkflowHost(next: Host): void {
  host = next;
}

/** A finished video of the library (not an incognito one), for someone who may use both the video and sound studios. */
export function canFoley(job: JobLike): boolean {
  return host.enabled && job.kind === 'video' && job.state === 'succeeded' && job.incognito !== true && host.has('video') && host.has('sound');
}

/** True when the clip already is a sounded one (the action then reads "Change sound"). */
export function isSounded(job: Pick<JobView, 'params'>): boolean {
  return foleyInfoOf(job.params) !== null;
}

/** A finished song (not a stems split, not incognito). */
export function canLyricVideo(job: JobLike): boolean {
  return host.enabled && job.kind === 'music' && job.state === 'succeeded' && job.incognito !== true && job.params['engine'] !== 'stems' && host.has('sound');
}

export function isLyricVideo(job: Pick<JobView, 'params'>): boolean {
  return lyricVideoInfoOf(job.params) !== null;
}

export function askFoley(job: WorkflowTarget): void {
  asked.foley = { id: job.id, name: job.name };
  emit();
}

export function askLyricVideo(job: WorkflowTarget): void {
  asked.lyric = { id: job.id, name: job.name };
  emit();
}

export function closeAsked(which: Which): void {
  asked[which] = null;
  emit();
}

export const workflowAsk = {
  subscribe: (fn: () => void): (() => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  foley: (): WorkflowTarget | null => asked.foley,
  lyric: (): WorkflowTarget | null => asked.lyric,
};

/** For tests. */
export function resetWorkflowHost(): void {
  host = { enabled: false, has: () => false };
  asked.foley = null;
  asked.lyric = null;
  listeners.clear();
}
