/**
 * Timed lyrics of a song (`lyrics.lrc`, written by ACE-Step for songs up to 3 minutes): whether a job has them, and
 * their text from the bytes main sends back. Pure, so it is tested without Electron.
 */
import type { JobView, MediaBytes } from '../../../shared/media';

export const LRC_NAME = 'lyrics.lrc';

export function songHasLrc(job: Pick<JobView, 'kind' | 'state' | 'files'>): boolean {
  return job.kind === 'music' && job.state === 'succeeded' && (job.files ?? []).some((f) => f.name === LRC_NAME);
}

/** The LRC text of the bytes (UTF-8; a BOM is dropped by the parser). */
export function lrcText(bytes: Pick<MediaBytes, 'data'>): string {
  return new TextDecoder('utf-8').decode(bytes.data);
}
