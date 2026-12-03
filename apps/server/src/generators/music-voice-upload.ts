import { ApiError } from '../http/errors.js';
import type { JobRecord } from './jobs.js';
import { voiceSwapOptions, type Caller, type Generators, type VoiceSwapVoice } from './kinds.js';
import { checkSongUpload } from './song-upload.js';

const bad = (message: string): ApiError => new ApiError(422, 'invalid_request', message);

/**
 * `POST /v1/music/voice` with an uploaded `song` (multipart file part, base64 or a data: URL). Optional fields:
 * `filename` (shown in the gallery), `name` (the new song's title), `commercial_use` (true only when the caller has
 * the rights to use the recording commercially; default false). The voice is already resolved, so the
 * clone-ownership rule is the same as for a song of yours.
 */
export function musicVoiceFromUpload(gen: Generators, caller: Caller, input: Record<string, unknown>, song: unknown, voice: VoiceSwapVoice): JobRecord {
  const opts = voiceSwapOptions(input, '');
  // Multipart text fields that look like JSON arrive parsed (a song named "1999" comes as a number): take them back as text.
  const asText = (v: unknown): unknown => (typeof v === 'number' || typeof v === 'boolean' ? String(v) : v);
  const name = asText(input.name);
  if (name !== undefined && name !== null && (typeof name !== 'string' || name.length > 80)) throw bad('name must be a string of at most 80 characters');
  const filename = asText(input.filename);
  if (filename !== undefined && filename !== null && (typeof filename !== 'string' || filename.length > 200)) throw bad('filename must be a string of at most 200 characters');
  const commercial = input.commercial_use;
  if (commercial !== undefined && commercial !== null && typeof commercial !== 'boolean') throw bad('commercial_use must be true or false');
  const upload = checkSongUpload(song);
  // Only the base name, without control characters: it is shown, never used as a path.
  const shown = typeof filename === 'string' ? filename.replace(/^.*[\\/]/, '').replace(/[\u0000-\u001f\u007f]/g, '').trim() || null : null;
  return gen.musicVoiceUpload(caller, upload, voice, opts, { name: typeof name === 'string' && name.trim() ? name.trim() : null, filename: shown, commercialUse: commercial === true });
}
