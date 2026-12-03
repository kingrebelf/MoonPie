import type { MusicEditRequest } from '@moonpie/shared';
import { num } from './util';
import type { Job } from './util';

/* Pure helpers of the song editor (music-edit.tsx), kept apart so they are testable without React. */

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A song's lyrics as sung (an LM-written song keeps them in its result), else as asked for. */
export function lyricsOf(job: Job): string {
  const sung = str(job.metadata['lyrics']);
  return sung && sung !== '[Instrumental]' ? sung : str(job.params['lyrics']);
}

/** The edit request an edit job was made with (to run a failed one again), or null for an ordinary song. */
export function editRequestOf(job: Job): MusicEditRequest | null {
  const p = job.params;
  const mode = p['edit'];
  if ((mode !== 'repaint' && mode !== 'cover' && mode !== 'extend') || typeof p['source_job_id'] !== 'string') return null;
  const body: Record<string, unknown> = { job_id: p['source_job_id'], mode };
  const fields = ['prompt', 'lyrics', 'instrumental', 'vocal', 'strength', 'bpm', 'key', 'time_signature', 'quality', 'style_strength', 'seed', 'normalize'];
  if (mode === 'repaint') fields.push('start', 'end');
  if (mode === 'extend') fields.push('extend_seconds', 'extend_side');
  for (const k of fields) if (p[k] !== undefined && p[k] !== null) body[k] = p[k];
  if (job.name) body['name'] = job.name;
  return body as unknown as MusicEditRequest;
}

/** Peaks folded to `bars` bars (each the loudest point it covers), scaled to the loudest bar; flat when unknown. */
export function foldPeaks(raw: number[] | undefined, bars = 160): number[] {
  if (!raw?.length) return Array.from({ length: bars }, () => 0.12);
  const out: number[] = [];
  for (let i = 0; i < bars; i += 1) {
    const from = Math.floor((i * raw.length) / bars);
    const to = Math.max(from + 1, Math.floor(((i + 1) * raw.length) / bars));
    let top = 0;
    for (let j = from; j < to && j < raw.length; j += 1) top = Math.max(top, Math.abs(raw[j] ?? 0));
    out.push(top);
  }
  const max = Math.max(...out);
  return max > 0 ? out.map((v) => Math.max(0.06, v / max)) : out.map(() => 0.12);
}

/** The source song's bpm and key as a short line (empty when unknown). */
export function songFacts(job: Job): string {
  const bpm = num(job.metadata['bpm']) ?? num(job.params['bpm']);
  const key = str(job.metadata['key']) || str(job.params['key']);
  return [bpm !== null ? `${bpm} BPM` : '', key].filter(Boolean).join(' · ');
}
