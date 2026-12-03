/**
 * IPC channels of the Studio's Avatar studio (spread into the contract in ./api.ts): `/v1/avatars/profiles*` and
 * `/v1/avatars/videos*` on the active server, called from main with the key (main/avatar-studio.ts). Ids are checked
 * against their patterns; bodies are validated here, and again by the server.
 */
import { z } from 'zod';
import {
  AVATAR_ASPECTS, AVATAR_BACKGROUNDS, AVATAR_EMOTIONS, AVATAR_FPS, AVATAR_FRAMINGS, AVATAR_QUALITIES, AVATAR_RESOLUTIONS, AVATAR_STEP_IDS,
  AVATAR_TRAIN_LIMITS, AVATAR_VIDEO_LIMITS,
  type AvatarLiveLook, type AvatarProfileView, type TranslateOptions, type TranslatePreview, type AvatarVideoView, type JobCreated,
} from '@moonpie/shared';

interface ChannelDef<S extends z.ZodType, R> {
  schema: S;
  readonly __res?: R;
}
function ch<R>() {
  return <S extends z.ZodType>(schema: S): ChannelDef<S, R> => ({ schema });
}

const none = z.undefined().or(z.null()).optional();
const profileId = z.string().regex(/^p[0-9a-z]{10}$/, 'not a profile id');
const clipId = z.string().regex(/^c[0-9a-z]{10}$/, 'not a clip id');
const jobId = z.string().regex(/^[a-z0-9]{2,8}_[A-Za-z0-9]{8,40}$/, 'not a job id');
const voiceId = z.string().max(100).regex(/^[\w.:-]+$/, 'not a voice id');
/** Bytes of an upload (a clip, a picture, speech); the server's own limit is the real one. */
const bytes = (max: number) => z.custom<Uint8Array>((v) => v instanceof Uint8Array, 'the file must be bytes').refine((d) => d.byteLength > 0, 'the file is empty').refine((d) => d.byteLength <= max, 'the file is too large');
const MIB = 1024 * 1024;

export const AvatarSettingsSchema = z.object({
  engine: z.enum(['lipsync', 'talk']).optional(),
  source: z.enum(['footage', 'portrait']).optional(),
  framing: z.enum(AVATAR_FRAMINGS).optional(),
  aspect: z.enum(AVATAR_ASPECTS).optional(),
  resolution: z.union(AVATAR_RESOLUTIONS.map((r) => z.literal(r)) as unknown as [z.ZodLiteral<number>, z.ZodLiteral<number>, ...z.ZodLiteral<number>[]]).optional(),
  fps: z.union(AVATAR_FPS.map((r) => z.literal(r)) as unknown as [z.ZodLiteral<number>, z.ZodLiteral<number>, ...z.ZodLiteral<number>[]]).optional(),
  gesture: z.number().min(0).max(1).optional(),
  head_motion: z.number().min(0).max(1).optional(),
  eye_contact: z.boolean().optional(),
  emotion: z.enum(AVATAR_EMOTIONS).optional(),
  background: z.enum(AVATAR_BACKGROUNDS).optional(),
  background_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
  face_restore: z.boolean().optional(),
  face_strength: z.number().min(0).max(1).optional(),
  upscale: z.boolean().optional(),
  quality: z.enum(AVATAR_QUALITIES).optional(),
  lip_sync_strength: z.number().min(1).max(3).optional(),
  prompt: z.string().max(600).optional(),
  use_trained: z.boolean().optional(),
  seed: z.number().int().min(0).max(4294967295).nullable().optional(),
});

export const AvatarVideoIpcSchema = AvatarSettingsSchema.extend({
  profile: profileId.optional(),
  script: z.string().min(1).max(AVATAR_VIDEO_LIMITS.script_chars).optional(),
  /** data: URLs as the web sends them (speech, portrait, background picture). */
  audio: z.string().max(280 * MIB).optional(),
  audio_job: jobId.optional(),
  voice: voiceId.optional(),
  portrait: z.string().max(40 * MIB).optional(),
  background_image: z.string().max(40 * MIB).optional(),
  name: z.string().max(80).optional(),
}).strict();

export const avatarStudioChannels = {
  'avatarStudio.profiles': ch<AvatarProfileView[]>()(none),
  'avatarStudio.profile': ch<AvatarProfileView>()(z.object({ id: profileId })),
  'avatarStudio.profileCreate': ch<AvatarProfileView>()(z.object({ name: z.string().trim().min(1).max(60), framing: z.enum(['head', 'half_body']).optional(), voice: voiceId.nullable().optional(), consent: z.literal(true) })),
  'avatarStudio.profileUpdate': ch<AvatarProfileView>()(z.object({
    id: profileId,
    patch: z.object({ name: z.string().trim().min(1).max(60).optional(), framing: z.enum(['head', 'half_body']).optional(), voice: voiceId.nullable().optional(), settings: AvatarSettingsSchema.optional(), active_training: jobId.nullable().optional() }).strict(),
  })),
  'avatarStudio.profileRemove': ch<void>()(z.object({ id: profileId })),
  'avatarStudio.clipUpload': ch<unknown>()(z.object({
    id: profileId, data: bytes(AVATAR_VIDEO_LIMITS.upload_mb * MIB), mime: z.string().max(120).regex(/^[\w.+-]+\/[\w.+-]+(;.*)?$|^$/),
    name: z.string().max(80).optional(), step: z.enum(AVATAR_STEP_IDS as [string, ...string[]]).nullable().optional(), filename: z.string().max(200).regex(/^[^/\\\0]*$/).optional(),
  })),
  'avatarStudio.clipRemove': ch<void>()(z.object({ id: profileId, clip: clipId })),
  'avatarStudio.prepare': ch<unknown>()(z.object({ id: profileId, force: z.boolean().optional() })),
  'avatarStudio.train': ch<JobCreated>()(z.object({ id: profileId, steps: z.number().int().min(AVATAR_TRAIN_LIMITS.steps.min).max(AVATAR_TRAIN_LIMITS.steps.max), lr: z.number().min(AVATAR_TRAIN_LIMITS.lr.min).max(AVATAR_TRAIN_LIMITS.lr.max).optional(), pixel_loss: z.boolean().optional() })),
  'avatarStudio.liveLook': ch<AvatarLiveLook>()(z.object({ id: profileId, source: z.enum(['idle', 'portrait']) })),
  'avatarStudio.videos': ch<AvatarVideoView[]>()(z.object({ profile: profileId.optional() }).optional()),
  'avatarStudio.videoCreate': ch<AvatarVideoView>()(AvatarVideoIpcSchema),
  'avatarStudio.videoCancel': ch<void>()(z.object({ id: jobId })),
  'avatarStudio.videoRemove': ch<void>()(z.object({ id: jobId })),
  'avatarStudio.translateOptions': ch<TranslateOptions>()(z.object({ id: jobId })),
  'avatarStudio.translatePreview': ch<TranslatePreview>()(z.object({ id: jobId, language: z.string().regex(/^[a-z]{2,3}$/), engine: z.string().max(40).optional() })),
  'avatarStudio.translate': ch<{ jobs: { id: string; name?: string | null }[] }>()(z.object({
    id: jobId, language: z.string().regex(/^[a-z]{2,3}$/), mode: z.enum(['relipsync', 'rerender']), engine: z.string().max(40).optional(),
    text: z.string().max(20000).optional(), name: z.string().max(80).optional(),
  })),
  /** A file of the Avatar studio (poster, idle loop, portrait, clip, finished video): only `/v1/avatars/...` paths. */
  'avatarStudio.media': ch<{ data: Uint8Array; mime: string }>()(z.object({ path: z.string().max(300).regex(/^\/v1\/avatars\/(profiles|videos)\/[A-Za-z0-9_/-]+(\?download=1)?$/, 'not an avatar studio file') })),
} as const;

export type AvatarStudioChannel = keyof typeof avatarStudioChannels;
