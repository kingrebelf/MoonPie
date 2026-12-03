/**
 * The desktop song editor's request (`POST /v1/music/edit` through `studio.create` kind `music-edit`): pure, so it
 * is testable without React. The web Studio's editor is apps/web/src/pages/studio/music-edit.tsx.
 */
import { MUSIC_EDIT_MIN_REGION, maxExtendSeconds, type MusicEditMode } from '@moonpie/shared';
import type { JobView } from '../../../shared/media';

export interface SongEditState {
  mode: MusicEditMode;
  start: number;
  end: number;
  extendSeconds: number;
  side: 'end' | 'start';
  style: string;
  lyrics: string;
  instrumental: boolean;
  strength: number;
  quality: 'fast' | 'high';
  variations: number;
  seed: string;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The song's length in seconds (what the worker measured, else what was asked for), 0 when unknown. */
export function songSeconds(job: JobView): number {
  const meta = job.metadata ?? {};
  return numOrNull(meta.duration) ?? numOrNull(job.params?.seconds) ?? 0;
}

/** The editor's first state for a song: its own style and lyrics (as sung), the middle fifth picked to repaint. */
export function initialEdit(job: JobView, mode: MusicEditMode = 'repaint'): SongEditState {
  const meta = job.metadata ?? {};
  const sung = str(meta.lyrics);
  const d = songSeconds(job);
  return {
    mode,
    start: Math.round(d * 0.4 * 10) / 10,
    end: Math.round(d * 0.6 * 10) / 10,
    extendSeconds: Math.min(30, Math.max(5, maxExtendSeconds(d || null))),
    side: 'end',
    style: str(job.params?.prompt),
    lyrics: sung && sung !== '[Instrumental]' ? sung : str(job.params?.lyrics),
    instrumental: job.params?.instrumental === true,
    strength: 0.5,
    quality: 'high',
    variations: 1,
    seed: '',
  };
}

/** Why the editor cannot send yet (one sentence), or null. */
export function editProblem(s: SongEditState, duration: number): string | null {
  if (s.mode === 'repaint' && (duration <= 0 || s.end - s.start < MUSIC_EDIT_MIN_REGION)) return `Pick a part at least ${MUSIC_EDIT_MIN_REGION} s long.`;
  if (s.mode === 'extend' && maxExtendSeconds(duration || null) < 5) return 'This song is already at the 10 minute limit.';
  if (s.mode === 'cover' && s.style.trim().length < 2 && (s.instrumental || s.lyrics.trim().length < 2)) return 'Describe the new style, or give the cover new words.';
  if (s.lyrics.length > 8000) return 'Keep the lyrics under 8000 characters.';
  if (s.style.length > 1000) return 'Keep the style under 1000 characters.';
  return null;
}

/** The request body for a song and the editor's state. */
export function songEditBody(job: JobView, s: SongEditState): Record<string, unknown> {
  return {
    job_id: job.id, mode: s.mode, prompt: s.style.trim(), instrumental: s.instrumental, strength: s.strength, quality: s.quality, variations: s.variations,
    ...(s.instrumental ? {} : { lyrics: s.lyrics }),
    ...(s.mode === 'repaint' ? { start: s.start, end: s.end } : {}),
    ...(s.mode === 'extend' ? { extend_seconds: s.extendSeconds, extend_side: s.side } : {}),
    ...(/^\d+$/.test(s.seed) ? { seed: Number(s.seed) } : {}),
  };
}
