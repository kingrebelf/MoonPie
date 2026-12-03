/**
 * "Sing my upload in a library voice": `POST /v1/music/voice` with the song file itself (multipart field `song`),
 * so a large song is not base64'd in the browser.
 */
import type { MusicVoiceUploadRequest } from '@moonpie/shared';
import { MUSIC_UPLOAD_LIMITS } from '@moonpie/shared';

export interface MusicVoiceUpload extends MusicVoiceUploadRequest {
  file: Blob;
}

export function musicVoiceUploadForm(input: MusicVoiceUpload): FormData {
  const form = new FormData();
  const filename = input.filename ?? ((input.file as { name?: string }).name || 'song');
  form.append('song', input.file, filename);
  form.append('filename', filename);
  form.append('voice', input.voice);
  if (input.name) form.append('name', input.name);
  form.append('commercial_use', input.commercial_use ? 'true' : 'false');
  if (input.similarity !== undefined) form.append('similarity', String(input.similarity));
  if (input.pitch !== undefined) form.append('pitch', String(input.pitch));
  if (input.quality) form.append('quality', input.quality);
  if (input.key_match) form.append('key_match', input.key_match);
  return form;
}

/** Why a picked file cannot be sent (null when it can): type by extension or MIME type, then size. */
export function songUploadProblem(file: { name: string; type: string; size: number }): string | null {
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  const byType = /^audio\/(wav|x-wav|wave|vnd\.wave|flac|x-flac|mpeg|mp3|ogg|opus)$/i.test(file.type);
  if (!(MUSIC_UPLOAD_LIMITS.types as readonly string[]).includes(ext) && !byType) return 'Use a WAV, FLAC, MP3 or OGG file.';
  if (file.size > MUSIC_UPLOAD_LIMITS.maxBytes) return `The file is larger than ${MUSIC_UPLOAD_LIMITS.maxBytes / (1024 * 1024)} MB.`;
  if (file.size === 0) return 'The file is empty.';
  return null;
}

/** "Split vocals / backing" of an uploaded file: `POST /v1/music/stems` as multipart (field `audio`), not base64 in JSON. */
export function musicStemsUploadForm(input: { file: Blob; filename?: string; quality?: 'fast' | 'high' }): FormData {
  const form = new FormData();
  const filename = input.filename ?? ((input.file as { name?: string }).name || 'audio');
  form.append('audio', input.file, filename);
  form.append('filename', filename);
  if (input.quality) form.append('quality', input.quality);
  return form;
}
