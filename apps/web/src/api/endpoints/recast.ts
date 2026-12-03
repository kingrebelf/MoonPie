/**
 * Recast (server: `generators/recast.ts`, docs/RECAST.md): a video made again with another character who moves the
 * same way. The upload goes as multipart (the video can be hundreds of MB; no base64 in the browser). Paths start
 * with `/v1/`, so the focused studio entry moves them under `/api/studio` like the rest of the studio routes.
 */
import { RECAST_LIMITS } from '@moonpie/shared';
import type { JobCreated, RecastInfo, RecastRequest } from '@moonpie/shared';
import { get, post } from './core';
import type { CallOptions } from './core';

export const RECAST_ROUTE = '/v1/videos/recast';

export interface RecastUpload extends Omit<RecastRequest, 'video' | 'references' | 'consent'> {
  video: Blob;
  filename?: string;
  references: Blob[];
  consent: boolean;
}

/** The multipart body: `video` and `references[]` as files, everything else as text fields. */
export function recastForm(input: RecastUpload): FormData {
  const form = new FormData();
  form.append('video', input.video, input.filename ?? ((input.video as { name?: string }).name || 'video.mp4'));
  input.references.forEach((picture, n) => form.append('references[]', picture, `reference-${n}.png`));
  const text = (name: string, value: unknown): void => {
    if (value !== undefined && value !== null && value !== '') form.append(name, String(value));
  };
  text('avatar_profile', input.avatar_profile);
  text('prompt', input.prompt?.trim());
  text('negative_prompt', input.negative_prompt?.trim());
  text('background', input.background);
  text('resolution', input.resolution);
  text('quality', input.quality);
  text('seed', input.seed);
  text('mask_grow', input.mask_grow);
  text('audio', input.audio);
  text('voice', input.voice);
  text('voice_similarity', input.voice_similarity);
  text('voice_pitch', input.voice_pitch);
  text('name', input.name?.trim());
  form.append('consent', input.consent ? 'true' : 'false');
  return form;
}

/** Why a picked file cannot be the source (null when it can). */
export function recastVideoProblem(file: { name: string; type: string; size: number }): string | null {
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  if (!file.type.startsWith('video/') && !['mp4', 'mov', 'm4v', 'webm', 'mkv'].includes(ext)) return 'Use a video file (MP4, MOV, WebM or MKV).';
  if (file.size === 0) return 'The file is empty.';
  if (file.size > RECAST_LIMITS.upload_mb * 1024 * 1024) return `The file is larger than ${RECAST_LIMITS.upload_mb} MB.`;
  return null;
}

/** What is missing before the form can be sent (null when it is complete). */
export function recastProblem(input: { video: unknown; references: number; avatar_profile?: string | null; consent: boolean }): string | null {
  if (!input.video) return 'Add the video to recast.';
  const pictures = input.references + (input.avatar_profile ? 1 : 0);
  if (pictures < 1) return 'Add at least one picture of the new character.';
  if (pictures > RECAST_LIMITS.references) return `At most ${RECAST_LIMITS.references} pictures of the new character.`;
  if (!input.consent) return 'Confirm that the people shown agreed.';
  return null;
}

export const recast = {
  /** Whether Recast can be used here, its limits and whether the voice can be changed. */
  info: (o?: CallOptions) => get<RecastInfo>(RECAST_ROUTE, o),
  /** Start a recast (202, one `video` job whose `recast` field says where it is). */
  create: (input: RecastUpload, o?: CallOptions) => post<JobCreated>(RECAST_ROUTE, recastForm(input), o),
};
