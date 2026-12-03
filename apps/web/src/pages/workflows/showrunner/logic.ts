/** Words and small sums of the Showrunner page, apart from the components so they can be tested without a DOM. */
import { FILM_LEAD_S, filmShotCount } from '@moonpie/shared';
import type { Film, FilmShotInput, FilmShotView, FilmStatus } from '@moonpie/shared';

export const STATUS_WORDS: Record<FilmStatus, { label: string; tone: 'neutral' | 'ok' | 'warn' | 'danger' | 'info' | 'accent' | 'gold' }> = {
  writing: { label: 'Writing the storyboard', tone: 'info' },
  storyboard: { label: 'Storyboard', tone: 'neutral' },
  scheduled: { label: 'Rolls tonight', tone: 'gold' },
  filming: { label: 'Filming', tone: 'accent' },
  assembling: { label: 'Assembling', tone: 'accent' },
  done: { label: 'Finished', tone: 'ok' },
  failed: { label: 'Stopped: needs a look', tone: 'danger' },
  cancelled: { label: 'Stopped', tone: 'warn' },
};

/** Is the server working on the film (so the page reads it again every moment)? */
export function isBusy(film: Pick<Film, 'status' | 'shots'>): boolean {
  if (film.status === 'writing' || film.status === 'filming' || film.status === 'assembling') return true;
  return film.shots.some((shot) => shot.keyframe.state === 'waiting' || shot.keyframe.state === 'working');
}

/** What the badge on a shot's card says, as in the proposal's mockup: keyframe, filming 40%, filmed. */
export function shotBadge(film: Pick<Film, 'mode' | 'status'>, shot: FilmShotView): { label: string; tone: 'neutral' | 'ok' | 'warn' | 'danger' | 'accent' | 'gold' } {
  const take = shot.takes[shot.takes.length - 1];
  if (take && (take.state === 'waiting' || take.state === 'working')) return { label: take.state === 'working' ? `filming ${Math.round(take.progress * 100)}%` : 'in the queue', tone: 'accent' };
  if (shot.takes.some((entry) => entry.state === 'ready')) return { label: shot.takes.length > 1 ? `filmed · ${shot.takes.filter((entry) => entry.state === 'ready').length} takes` : 'filmed', tone: 'ok' };
  if (take?.state === 'failed') return { label: 'pan (clip failed)', tone: 'warn' };
  if (shot.keyframe.state === 'failed') return { label: 'picture failed', tone: 'danger' };
  if (shot.keyframe.state === 'waiting' || shot.keyframe.state === 'working') return { label: 'drawing', tone: 'gold' };
  if (shot.keyframe.state === 'ready') return shot.keyframe_stale ? { label: 'picture is out of date', tone: 'warn' } : { label: film.mode === 'animatic' && film.status === 'done' ? 'in the film' : 'keyframe', tone: 'neutral' };
  return { label: 'no picture yet', tone: 'neutral' };
}

/** "60 s · 12 shots · 480p", the line under a film's title. */
export function filmFacts(film: Pick<Film, 'seconds' | 'shots' | 'resolution' | 'mode' | 'aspect'>): string {
  return [`${Math.round(film.seconds)} s`, `${film.shots.length} shot${film.shots.length === 1 ? '' : 's'}`, film.resolution, film.aspect, film.mode === 'animatic' ? 'animatic' : null].filter(Boolean).join(' · ');
}

/** "5 of 12 filmed · 38 min left". */
export function progressLine(film: Pick<Film, 'progress' | 'mode' | 'status'>): string {
  const p = film.progress;
  const parts: string[] = [];
  if (film.mode === 'film') parts.push(`${p.filmed} of ${p.shots} filmed`);
  else parts.push(`${p.pictures} of ${p.shots} pictures`);
  if (film.status === 'filming' && p.spoken < p.shots) parts.push(`${p.spoken} lines spoken`);
  if (p.eta_s) parts.push(p.eta_s >= 5400 ? `about ${(p.eta_s / 3600).toFixed(1)} h left` : `about ${Math.max(1, Math.round(p.eta_s / 60))} min left`);
  return parts.join(' · ');
}

/** The storyboard as the PATCH body: every shot with its text; ids keep what was made for them. */
export function shotsBody(shots: readonly FilmShotView[]): FilmShotInput[] {
  return shots.map((shot) => ({ id: shot.id, narration: shot.narration, picture: shot.picture, motion: shot.motion, sound: shot.sound, cast: shot.cast, seconds: shot.seconds, hold: shot.hold, offset: shot.offset, take: shot.take }));
}

/** A timeline nudge as the PATCH body: only ids, plus the one shot's changed numbers (so the storyboard stays as it is). */
export function nudgeBody(shots: readonly FilmShotView[], shotId: string, change: Pick<FilmShotInput, 'hold' | 'offset' | 'take'>): FilmShotInput[] {
  return shots.map((shot) => (shot.id === shotId ? { id: shot.id, ...change } : { id: shot.id }));
}

/** Move a shot one place earlier (-1) or later (+1). */
export function moveShot<T>(shots: readonly T[], index: number, by: -1 | 1): T[] {
  const to = index + by;
  if (to < 0 || to >= shots.length) return [...shots];
  const next = [...shots];
  const [shot] = next.splice(index, 1);
  next.splice(to, 0, shot as T);
  return next;
}

/** The next "tonight": today at `hour`:00 local time, or tomorrow when that has passed. Seconds since 1970. */
export function tonight(hour = 23, now = new Date()): number {
  const at = new Date(now);
  at.setHours(hour, 0, 0, 0);
  if (at.getTime() <= now.getTime() + 60_000) at.setDate(at.getDate() + 1);
  return Math.floor(at.getTime() / 1000);
}

export function clockTime(epochS: number): string {
  return new Date(epochS * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** Where a shot's blocks sit on the timeline, as fractions of the film (for the tracks' CSS). */
export function trackBlocks(film: Pick<Film, 'shots' | 'seconds'>): { id: string; left: number; width: number; voiceLeft: number; voiceWidth: number }[] {
  const total = Math.max(0.1, film.seconds);
  return film.shots.map((shot) => {
    const said = shot.voice.seconds ?? (shot.narration.trim() ? Math.max(0.4, shot.length - FILM_LEAD_S - 0.5) : 0);
    return { id: shot.id, left: shot.start / total, width: shot.length / total, voiceLeft: (shot.start + FILM_LEAD_S) / total, voiceWidth: said / total };
  });
}

/** How long filming will take, said before it starts: clips times minutes per clip. */
export function rollEstimate(lengthS: number, mode: 'film' | 'animatic', clipMinutes = 8): string {
  if (mode === 'animatic') return 'A few minutes: pictures, narration and score, no video model.';
  const minutes = filmShotCount(lengthS) * clipMinutes;
  return `About ${minutes >= 90 ? `${(minutes / 60).toFixed(1)} hours` : `${minutes} minutes`} of GPU time for ${filmShotCount(lengthS)} moving shots. It runs in the background at batch priority.`;
}
