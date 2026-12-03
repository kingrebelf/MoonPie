/**
 * The Avatar studio (`/v1/avatars/profiles*`, `/v1/avatars/videos*`, scope `avatar`, docs/AVATAR-STUDIO.md): profiles
 * made from a person's footage, quality checks, lip-sync training, talking videos.
 */
import type { OwnerView, TranslateOptions, TranslatePreview, TranslateRequest } from '@moonpie/shared';
import type { AvatarLiveLook, AvatarProfileCreate, AvatarProfileView, AvatarRecordingStep, AvatarRenderSettings, AvatarVideoRequest, AvatarVideoView, JobCreated } from '@moonpie/shared';
import { uploadWithProgress } from '../http';
import type { UploadProgress } from '../http';
import { del, get, patch, post, sig } from './core';
import type { CallOptions } from './core';

const P = '/v1/avatars/profiles';
const V = '/v1/avatars/videos';
const enc = encodeURIComponent;

export interface AvatarProfilePatch {
  name?: string;
  framing?: 'head' | 'half_body';
  voice?: string | null;
  settings?: Partial<AvatarRenderSettings>;
  active_training?: string | null;
}

export const avatarStudio = {
  profiles: {
    list: async (o?: CallOptions) => (await get<{ profiles: AvatarProfileView[] }>(P, o)).profiles,
    get: (id: string, o?: CallOptions) => get<AvatarProfileView>(`${P}/${enc(id)}`, o),
    create: (body: AvatarProfileCreate) => post<AvatarProfileView>(P, body),
    update: (id: string, body: AvatarProfilePatch) => patch<AvatarProfileView>(`${P}/${enc(id)}`, body),
    remove: async (id: string): Promise<void> => {
      await del<unknown>(`${P}/${enc(id)}`);
    },
    /** The clip as the raw request body (no base64, no multipart): it may be hundreds of MB. `onProgress` follows the bytes sent. */
    uploadClip: async (id: string, file: Blob, opts: { name?: string; step?: AvatarRecordingStep | null; filename?: string; onProgress?: (p: UploadProgress) => void } = {}, o?: CallOptions) => {
      const query = new URLSearchParams();
      if (opts.name) query.set('name', opts.name);
      if (opts.step) query.set('step', opts.step);
      if (opts.filename) query.set('filename', opts.filename);
      return uploadWithProgress<unknown>('POST', `${P}/${enc(id)}/clips?${query.toString()}`, file, {
        ...sig(o),
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
      });
    },
    removeClip: async (id: string, clip: string): Promise<void> => {
      await del<unknown>(`${P}/${enc(id)}/clips/${enc(clip)}`);
    },
    prepare: (id: string, force = false) => post<{ job_id: string; profile: AvatarProfileView }>(`${P}/${enc(id)}/prepare`, { force }),
    train: (id: string, body: { steps: number; lr?: number; pixel_loss?: boolean }) => post<JobCreated>(`${P}/${enc(id)}/train`, body),
    liveLook: (id: string, source: 'idle' | 'portrait') => post<AvatarLiveLook>(`${P}/${enc(id)}/live-look`, { source }),
  },
  videos: {
    /** `owner`: whose videos (docs/API.md); the server's default for a session is `me`. */
    list: async (profile?: string, o?: CallOptions, owner?: OwnerView) => (await get<{ total: number; videos: AvatarVideoView[] }>(V, o, profile || owner ? { ...(profile ? { profile } : {}), ...(owner ? { owner } : {}) } : undefined)).videos,
    create: (body: AvatarVideoRequest) => post<AvatarVideoView>(V, body),
    cancel: async (id: string): Promise<void> => {
      await post<unknown>(`/v1/jobs/${enc(id)}/cancel`, {});
    },
    remove: async (id: string): Promise<void> => {
      await del<unknown>(`/v1/jobs/${enc(id)}`);
    },
    translateOptions: (id: string, o?: CallOptions) => get<TranslateOptions>(`${V}/${enc(id)}/translate`, o),
    translatePreview: (id: string, body: Pick<TranslateRequest, 'language' | 'engine'>) => post<TranslatePreview>(`${V}/${enc(id)}/translate/preview`, body),
    translate: (id: string, body: Omit<TranslateRequest, 'mode'> & { mode: 'relipsync' | 'rerender' }) => post<{ jobs: { id: string; name?: string | null }[] }>(`${V}/${enc(id)}/translate`, body),
  },
};
