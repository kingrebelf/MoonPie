/**
 * Zod mirrors of the generator shapes in `@moonpie/shared` (`generators.ts`, plus `Job` of `contracts.ts`). Strict
 * and tied to the shared interfaces with `mirror`, so a mock answer with an extra or missing field fails, and the
 * same schemas check a real server (`MOONPIE_LIVE_URL`).
 */
import { z } from 'zod';
import type {
  AssetEngine, AvatarPower, AvatarPreset, AvatarState, AvatarVoices, EngineList, ImageLibrary, JobCallbackRedeliver, JobCallbackView, JobCreated, JobDeleted, JobFile, JobList,
  JobStreamEvent, JobView, SoundPeaks, StudioInfo,
} from '@moonpie/shared';
import { mirror } from '../harness';

const JobKindSchema = z.enum(['image', 'cutout', '3d', 'sound', 'music', 'video', 'avatar', 'voice', 'train', 'render']);
const JobStateSchema = z.enum(['queued', 'loading', 'running', 'succeeded', 'failed', 'cancelled']);
const url = z.string().regex(/^\/v1\//);

export const JobFileSchema = mirror<JobFile>()(z.strictObject({ name: z.string().min(1), kind: z.string(), bytes: z.number().int().nonnegative(), mime: z.string().min(1) }));

/** `callback` of a job submitted with `callback_url` (packages/shared/src/job-callbacks.ts). */
export const JobCallbackViewSchema = mirror<JobCallbackView>()(
  z.strictObject({
    url: z.string().regex(/^https?:\/\//),
    has_secret: z.boolean(),
    status: z.enum(['pending', 'delivering', 'retrying', 'delivered', 'failed']),
    attempts: z.number().int().nonnegative(),
    max_attempts: z.number().int().min(1),
    last_attempt_at: z.number().nullable(),
    last_status: z.number().int().nullable(),
    last_error: z.string().nullable(),
    next_attempt_at: z.number().nullable(),
    delivered_at: z.number().nullable(),
  }),
);
export const JobCallbackRedeliverSchema = mirror<JobCallbackRedeliver>()(z.strictObject({ id: z.string(), callback: JobCallbackViewSchema }));

export const JobViewSchema = mirror<JobView>()(
  z.strictObject({
    id: z.string().regex(/^(img|a3d|snd|mus|vid|avt|tts|tr|rnd)_[A-Za-z0-9]{8,40}$/),
    kind: JobKindSchema,
    model: z.string().min(1),
    op: z.string().min(1),
    state: JobStateSchema,
    class: z.enum(['interactive', 'standard', 'batch']),
    key_id: z.string().nullable(),
    progress: z.number().min(0).max(1),
    message: z.string().nullable(),
    params: z.record(z.string(), z.unknown()),
    outputs: z.array(z.string()),
    files: z.array(JobFileSchema),
    metadata: z.record(z.string(), z.unknown()),
    error: z.strictObject({ code: z.string(), message: z.string() }).nullable(),
    name: z.string().nullable(),
    favorite: z.boolean(),
    has_thumb: z.boolean(),
    parent_id: z.string().nullable(),
    gpu: z.number().int().nullable(),
    replica: z.string().nullable(),
    attempts: z.number().int().nonnegative(),
    queue_position: z.number().int().nonnegative().nullable(),
    waiting_reason: z.string().nullable(),
    created_at: z.number(),
    started_at: z.number().nullable(),
    finished_at: z.number().nullable(),
    status_url: url,
    events_url: url,
    result_url: url.optional(),
    thumb_url: url.optional(),
    glb_url: url.optional(),
    geometry_url: url.optional(),
    audio_url: url.optional(),
    peaks_url: url.optional(),
    video_url: url.optional(),
    poster_url: url.optional(),
    last_frame_url: url.optional(),
    // Not in `JobView` itself (job-callbacks.ts): present only on jobs submitted with `callback_url`.
    callback: JobCallbackViewSchema.optional(),
  }),
);

export const JobCreatedSchema = mirror<JobCreated>()(JobViewSchema.extend({ ids: z.array(z.string()).min(1), jobs: z.array(JobViewSchema).min(1) }));
/** `owner=me|all` (docs/API.md): what the list answers say about the filter they used. */
const ownerView = { owner: z.enum(['me', 'all']).optional(), can_see_all: z.boolean().optional() };
export const JobListSchema = mirror<JobList>()(z.strictObject({ total: z.number().int().nonnegative(), jobs: z.array(JobViewSchema), ...ownerView }));
export const ImageLibrarySchema = mirror<ImageLibrary>()(z.strictObject({ total: z.number().int().nonnegative(), images: z.array(JobViewSchema), ...ownerView }));
export const JobDeletedSchema = mirror<JobDeleted>()(z.strictObject({ deleted: z.string() }));

export const JobStreamEventSchema = mirror<JobStreamEvent>()(
  z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('state'), state: JobStateSchema, time: z.number() }),
    z.strictObject({ type: z.literal('progress'), progress: z.number().min(0).max(1), message: z.string().optional(), time: z.number() }),
    z.strictObject({ type: z.literal('done'), job: JobViewSchema }),
  ]),
);

export const AssetEngineSchema = mirror<AssetEngine>()(
  z.strictObject({
    id: z.string(),
    name: z.string(),
    features: z.strictObject({ multiview: z.boolean(), gaussian: z.boolean(), pbr: z.boolean(), resolution: z.boolean() }),
    resolutions: z.array(z.string()).min(1),
    default_resolution: z.string(),
    presets: z.record(z.string(), z.string()),
    params: z.record(z.string(), z.strictObject({ label: z.string(), min: z.number(), max: z.number(), default: z.number(), step: z.number() })),
    available: z.boolean(),
    queued: z.number().int().nonnegative(),
    reason: z.string().nullable(),
    eligible_gpus: z.array(z.number().int()),
  }),
);
export const EngineListSchema = mirror<EngineList>()(z.strictObject({ engines: z.array(AssetEngineSchema).min(1), formats: z.array(z.string()).min(1) }));
export const SoundPeaksSchema = mirror<SoundPeaks>()(z.strictObject({ duration: z.number().nonnegative(), peaks: z.array(z.number().min(0).max(1)) }));
export const StudioInfoSchema = mirror<StudioInfo>()(z.strictObject({ kind: z.enum(['images', '3d', 'sound', 'video']), title: z.string().min(1), version: z.string().min(1) }));

export const AvatarPowerSchema = mirror<AvatarPower>()(
  z.strictObject({ state: z.string(), message: z.string(), gpu: z.number().nullable(), since: z.number(), idle_off_in: z.number().nullable(), workers: z.strictObject({ face: z.unknown(), voice: z.unknown() }) }),
);
export const AvatarStateSchema = mirror<AvatarState>()(
  z.strictObject({
    power: AvatarPowerSchema,
    looks: z.array(z.looseObject({ id: z.string(), name: z.string().optional() })),
    preparing: z.strictObject({ look: z.string().nullable(), variant: z.string().nullable(), error: z.string().nullable(), error_look: z.string().nullable() }),
    llm: z.strictObject({ name: z.string().nullable(), label: z.string(), healthy: z.boolean(), loaded: z.boolean() }),
    rate: z.number(),
  }),
);
export const AvatarPresetSchema = mirror<AvatarPreset>()(z.strictObject({ id: z.string(), name: z.string(), settings: z.record(z.string(), z.unknown()), builtin: z.boolean().optional() }));
export const AvatarVoicesSchema = mirror<AvatarVoices>()(
  z.strictObject({
    kokoro: z.array(z.strictObject({ id: z.string(), name: z.string(), language: z.string(), gender: z.string() })),
    samples: z.array(z.looseObject({ id: z.string(), name: z.string().optional() })),
  }),
);

/** The Moon-Pie error body of the unified generator routes. */
export const ErrorSchema = z.strictObject({ error: z.strictObject({ code: z.string(), message: z.string() }) });
