/**
 * `POST /v1/music/stems`: split a finished song (or sound) of yours, or an uploaded recording, into its vocals and its
 * backing track. Send exactly one of `job_id` and `audio`. The answer is a new `music` job (params.engine `stems`)
 * whose files are `audio.wav` (the song), `vocals.wav` and `instrumental.wav`.
 */
export interface MusicStemsRequest {
  /** A finished song or sound of yours. */
  job_id?: string;
  /** An uploaded recording: base64 or a data: URL (WAV, FLAC, MP3, OGG or M4A; up to 96 MB, 10 minutes). */
  audio?: string;
  /** The uploaded file's name, used to name the result. */
  filename?: string;
  /** `fast` (one pass) or `high` (default: two passes averaged, cleaner, twice as long). */
  quality?: 'fast' | 'high';
  /** Peak-normalise to -1 dBFS (default false: the song keeps its level). */
  normalize?: boolean;
  /** Name of the result (default: "<song> (vocals + backing)"). */
  name?: string;
}

/** `params.engine` of a vocals / backing split job. */
export const STEMS_ENGINE = 'stems';

/** File names of the two stems (also made by LeVo with `stems: true` and by a voice swap). */
export const STEM_FILES = { vocals: 'vocals.wav', instrumental: 'instrumental.wav' } as const;
