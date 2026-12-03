/**
 * The Avatar studio in the desktop Studio's Avatar tab: the shared component (`@moonpie/ui/avatar-studio`, the same as
 * the web Studio's), with every call through main (`avatarStudio.*`, shared/avatar-studio-api.ts) so the key stays
 * there. Media come back as bytes and are shown through blob URLs.
 */
import { useMemo } from 'react';
import { AVATAR_TIERS } from '@moonpie/shared';
import { AvatarStudio, type AvatarStudioHost } from '@moonpie/ui/avatar-studio';
import { call, errorMessage } from '../../lib/ipc';

const wrap = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
  try {
    return await fn(...a);
  } catch (e) {
    throw new Error(errorMessage(e));
  }
};

export function desktopAvatarStudioHost(): AvatarStudioHost {
  return {
    profiles: {
      list: wrap(() => call('avatarStudio.profiles')),
      get: wrap((id) => call('avatarStudio.profile', { id })),
      create: wrap((body) => call('avatarStudio.profileCreate', body)),
      update: wrap((id, patch) => call('avatarStudio.profileUpdate', { id, patch })),
      remove: wrap((id) => call('avatarStudio.profileRemove', { id })),
      uploadClip: wrap(async (id, file, opts) => call('avatarStudio.clipUpload', {
        id, data: new Uint8Array(await file.arrayBuffer()), mime: file.type,
        ...(opts.name ? { name: opts.name.slice(0, 80) } : {}), ...(opts.step ? { step: opts.step } : {}), ...(opts.filename ? { filename: opts.filename.replace(/[/\\]/g, '_').slice(0, 200) } : {}),
      })),
      removeClip: wrap((id, clip) => call('avatarStudio.clipRemove', { id, clip })),
      prepare: wrap((id, force) => call('avatarStudio.prepare', { id, ...(force ? { force } : {}) })),
      train: wrap((id, body) => call('avatarStudio.train', { id, ...body })),
      liveLook: wrap((id, source) => call('avatarStudio.liveLook', { id, source })),
    },
    videos: {
      list: wrap((profile) => call('avatarStudio.videos', profile ? { profile } : undefined)),
      create: wrap((body) => call('avatarStudio.videoCreate', body as Parameters<typeof call<'avatarStudio.videoCreate'>>[1])),
      cancel: wrap((id) => call('avatarStudio.videoCancel', { id })),
      remove: wrap((id) => call('avatarStudio.videoRemove', { id })),
    },
    translate: {
      options: wrap((id) => call('avatarStudio.translateOptions', { id })),
      preview: wrap((id, req) => call('avatarStudio.translatePreview', { id, language: req.language, ...(req.engine ? { engine: req.engine } : {}) })),
      translate: wrap((id, req) => call('avatarStudio.translate', {
        id, language: req.language, mode: req.mode, ...(req.engine ? { engine: req.engine } : {}), ...(req.text ? { text: req.text } : {}), ...(req.name ? { name: req.name } : {}),
      })),
    },
    voices: wrap(async () => {
      const list = await call('studio.voices');
      return [
        ...list.library.map((v) => ({ id: v.id, name: `${v.name} (${v.type === 'blend' ? 'blend' : 'your voice'})`, group: 'library' })),
        ...list.builtins.map((v) => ({ id: v.id, name: v.name ?? v.id, group: 'built-in' })),
      ];
    }),
    mediaUrl: wrap(async (path) => {
      const { data, mime } = await call('avatarStudio.media', { path });
      return URL.createObjectURL(new Blob([data as BlobPart], { type: mime }));
    }),
    canRecord: typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined',
  };
}

export function AvatarVideoStudio() {
  const host = useMemo(() => desktopAvatarStudioHost(), []);
  return (
    <div className="studio__avatar-studio" data-testid="studio-avatar-studio">
      <h3 className="sd-tier">{AVATAR_TIERS.prerecorded.title}</h3>
      <AvatarStudio host={host} />
    </div>
  );
}
