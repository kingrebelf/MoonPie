import type { TranslateOptions, TranslatePreview, TranslateRequest } from '@moonpie/shared';
import type { AvatarLiveLook, AvatarProfileCreate, AvatarProfileView, AvatarRecordingStep, AvatarRenderSettings, AvatarVideoRequest, AvatarVideoView } from '@moonpie/shared';

/**
 * Everything the Avatar studio needs from its host (the web client, or the desktop app's IPC). Errors are thrown as
 * `Error`s whose message a person can read.
 */
export interface AvatarStudioHost {
  profiles: {
    list(): Promise<AvatarProfileView[]>;
    get(id: string): Promise<AvatarProfileView>;
    create(body: AvatarProfileCreate): Promise<AvatarProfileView>;
    update(id: string, patch: { name?: string; framing?: 'head' | 'half_body'; voice?: string | null; settings?: Partial<AvatarRenderSettings>; active_training?: string | null }): Promise<AvatarProfileView>;
    remove(id: string): Promise<void>;
    /** `onProgress` (bytes sent of the total) and `signal` (Cancel) are optional: a host that cannot report progress ignores them. */
    uploadClip(id: string, file: Blob, opts: { name?: string; step?: AvatarRecordingStep | null; filename?: string; onProgress?: (p: { loaded: number; total: number }) => void; signal?: AbortSignal }): Promise<unknown>;
    removeClip(id: string, clip: string): Promise<void>;
    prepare(id: string, force?: boolean): Promise<unknown>;
    train(id: string, body: { steps: number; lr?: number; pixel_loss?: boolean }): Promise<unknown>;
    /** The profile as a look of the live avatar (from its idle loop or its portrait), with matching voice settings. */
    liveLook(id: string, source: 'idle' | 'portrait'): Promise<AvatarLiveLook>;
  };
  videos: {
    list(profile?: string): Promise<AvatarVideoView[]>;
    create(body: AvatarVideoRequest): Promise<AvatarVideoView>;
    cancel(id: string): Promise<void>;
    remove(id: string): Promise<void>;
  };
  /**
   * Translate a finished video (`/v1/avatars/videos/{id}/translate*`): `relipsync` lip-syncs the same video to the
   * translated speech, `rerender` makes the profile's video again. Absent: no Translate button.
   */
  translate?: {
    options(id: string): Promise<TranslateOptions>;
    preview(id: string, request: Pick<TranslateRequest, 'language' | 'engine'>): Promise<TranslatePreview>;
    translate(id: string, request: Omit<TranslateRequest, 'mode'> & { mode: 'relipsync' | 'rerender' }): Promise<{ jobs: { id: string; name?: string | null }[] }>;
  };
  /** Voices a script can be spoken in. */
  voices(): Promise<{ id: string; name: string; group?: string }[]>;
  /** A URL the page can load for a server path (`/v1/avatars/...`): the path itself on the web, a blob URL on the desktop. */
  mediaUrl(path: string): Promise<string>;
  /** Whether the guided recording (camera + microphone) can work here. */
  canRecord?: boolean;
}

/** Words per second of natural speech, for the length estimate of a script. */
export const SPEECH_WPS = 2.5;

export function estimateSeconds(script: string): number {
  const words = script.trim().split(/\s+/).filter(Boolean).length;
  return Math.round((words / SPEECH_WPS) * 10) / 10;
}

export function formatSeconds(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '–';
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return `${m} min ${s.toString().padStart(2, '0')} s`;
}

/**
 * Rough minutes a video will take on one V100, from measurements (docs/AVATAR-STUDIO.md "Speed and memory"): seconds of
 * work per second of video for each engine and quality, plus finishing (face restoration about 7, AI upscaling about
 * 7 when it runs, background matting about 4.5), plus model loading on a cold start.
 */
export function estimateRenderMinutes(seconds: number, settings: Pick<AvatarRenderSettings, 'engine' | 'quality' | 'face_restore' | 'upscale' | 'background'>): number {
  const per = settings.engine === 'talk' ? { fast: 180, standard: 350, high: 520 }[settings.quality] : { fast: 13, standard: 25, high: 40 }[settings.quality];
  let finish = 1;
  if (settings.face_restore) finish += 7;
  if (settings.upscale && settings.engine === 'talk') finish += 7;
  if (settings.background !== 'keep') finish += 4.5;
  return Math.max(1, Math.round(((per + finish) * seconds + 90) / 60));
}

export function isActiveState(state: string | undefined): boolean {
  return state === 'queued' || state === 'loading' || state === 'running';
}

export function profileBusy(profile: AvatarProfileView): boolean {
  return profile.clips.some((clip) => clip.analysis.state === 'queued' || clip.analysis.state === 'running')
    || profile.prepare.state === 'queued' || profile.prepare.state === 'running'
    || profile.trainings.some((t) => isActiveState(t.state));
}

// ---- uploading footage ---------------------------------------------------------------------------------------------

/** A clip the studio takes: a video or a still image (the server checks the rest). */
export const isFootageType = (f: { type: string; name: string }): boolean =>
  /^(video|image)\//.test(f.type) || (!f.type && /\.(mp4|mov|webm|mkv|m4v|avi|jpe?g|png|webp)$/i.test(f.name));

/** Why these files cannot be uploaded (checked for every file before the first byte is sent), or null. */
export function clipUploadProblem(files: readonly { name: string; size: number; type: string }[], limitMb: number): string | null {
  const big = files.filter((f) => f.size > limitMb * 1024 * 1024);
  if (big.length) return `${big.map((f) => f.name).join(', ')} ${big.length === 1 ? 'is' : 'are'} larger than ${limitMb} MB. Nothing was uploaded.`;
  const odd = files.filter((f) => !isFootageType(f));
  if (odd.length) return `${odd.map((f) => f.name).join(', ')} ${odd.length === 1 ? 'is not a video or an image' : 'are not videos or images'}. Nothing was uploaded.`;
  return null;
}

export interface ClipUploadState {
  /** 1-based number of the file being sent. */
  index: number;
  total: number;
  /** 0..1 of the current file. */
  fraction: number;
}

/** "2 of 5 · 43 %" (or "43 %" for one file). */
export function clipUploadLabel(s: ClipUploadState): string {
  const pct = `${Math.round(s.fraction * 100)} %`;
  return s.total > 1 ? `${s.index} of ${s.total} · ${pct}` : pct;
}

/** Send the files one after another, reporting progress; stops at the first failure or when `signal` aborts. */
export async function uploadClips(host: Pick<AvatarStudioHost, 'profiles'>, profileId: string, files: readonly File[], opts: { onState?: (s: ClipUploadState) => void; signal?: AbortSignal } = {}): Promise<void> {
  for (let i = 0; i < files.length; i += 1) {
    if (opts.signal?.aborted) return;
    const file = files[i]!;
    opts.onState?.({ index: i + 1, total: files.length, fraction: 0 });
    await host.profiles.uploadClip(profileId, file, {
      name: file.name,
      filename: file.name,
      onProgress: (p) => opts.onState?.({ index: i + 1, total: files.length, fraction: p.total > 0 ? Math.min(1, p.loaded / p.total) : 0 }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }
}
