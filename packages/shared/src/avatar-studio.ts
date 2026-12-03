/**
 * The Avatar studio (docs/AVATAR-STUDIO.md): talking videos of a person, made from their own footage.
 *
 * A profile is a person: the clips they recorded or uploaded (each checked for quality), a prepared form of that
 * footage (25 fps, scored 3 s segments, an idle loop, a portrait) and, optionally, lip-sync weights trained on them.
 * A video is a script (spoken in a voice of the library) or an audio file, made into a talking video by one of two
 * engines: `lipsync` (instant: the mouth is generated onto the person's own footage, so their real gestures and head
 * motion carry through) or `talk` (generative: head, face and body move, from the portrait or from the footage).
 *
 * Routes (scope `avatar`): `/v1/avatars/profiles*` and `/v1/avatars/videos*`. Types here are shared by the server,
 * the web Studio and the desktop app.
 */
import type { JobView } from './generators.js';

/** Guided recording steps: what to do, for how long, and what the quality check looks for. */
export const AVATAR_RECORDING_STEPS = [
  { id: 'talk', label: 'Talk to the camera', seconds: 120, hint: 'Look into the lens and talk naturally for about two minutes: introduce yourself, explain something you know well. Keep your face and shoulders in view.' },
  { id: 'gestures', label: 'Talk with your hands', seconds: 60, hint: 'Explain something while using your hands the way you usually do. Keep your hands inside the frame.' },
  { id: 'turns', label: 'Turn your head', seconds: 20, hint: 'Slowly turn your head left, back to the middle, right, then tilt up and down a little.' },
  { id: 'expressions', label: 'Expressions', seconds: 30, hint: 'Smile, laugh, look serious, look surprised: a few seconds each, talking as you do.' },
  { id: 'idle', label: 'Listen quietly', seconds: 20, hint: 'Look at the camera and listen, as if someone else were talking. Blink and breathe normally.' },
] as const;
export type AvatarRecordingStep = (typeof AVATAR_RECORDING_STEPS)[number]['id'];
export const AVATAR_STEP_IDS: readonly AvatarRecordingStep[] = AVATAR_RECORDING_STEPS.map((step) => step.id);

export const AVATAR_ENGINES = [
  { id: 'lipsync', label: 'Instant (your footage)', summary: 'LatentSync 1.6 lip-syncs the speech onto your own recorded footage: your real look, gestures and head motion. Fast. Gets better after training.' },
  { id: 'talk', label: 'Generative (experimental)', summary: 'InfiniteTalk on Wan 2.1 14B moves head, face and body with the speech, from your portrait or your footage. Experimental on this server: the moving parts still come out soft, and it is slow on a V100 (about 4 minutes of GPU time per second of video at Fast). Use Instant for real videos.' },
] as const;
export type AvatarEngine = (typeof AVATAR_ENGINES)[number]['id'];

export const AVATAR_FRAMINGS = ['auto', 'head', 'half_body'] as const;
export type AvatarFraming = (typeof AVATAR_FRAMINGS)[number];
export const AVATAR_ASPECTS = ['source', '16:9', '9:16', '1:1', '4:5'] as const;
export type AvatarAspect = (typeof AVATAR_ASPECTS)[number];
export const AVATAR_RESOLUTIONS = [480, 720, 1080, 1440, 2160] as const;
export const AVATAR_FPS = [24, 25, 30, 50, 60] as const;
export const AVATAR_BACKGROUNDS = ['keep', 'replace', 'blur', 'green'] as const;
export type AvatarBackground = (typeof AVATAR_BACKGROUNDS)[number];
export const AVATAR_EMOTIONS = ['neutral', 'happy', 'excited', 'serious', 'calm', 'confident', 'sad', 'surprised'] as const;
export type AvatarEmotion = (typeof AVATAR_EMOTIONS)[number];
export const AVATAR_QUALITIES = ['fast', 'standard', 'high'] as const;
export type AvatarQuality = (typeof AVATAR_QUALITIES)[number];

/** The style and output settings of a video. Every field is optional; a profile keeps its own defaults. */
export interface AvatarRenderSettings {
  engine: AvatarEngine;
  /** talk engine: start from the profile's `portrait` (a picture) or its `footage` (video-to-video). */
  source: 'footage' | 'portrait';
  framing: AvatarFraming;
  aspect: AvatarAspect;
  /** Short side of the output in pixels. */
  resolution: (typeof AVATAR_RESOLUTIONS)[number];
  fps: (typeof AVATAR_FPS)[number];
  /** 0 calm hands .. 1 expressive gestures. */
  gesture: number;
  /** 0 steady head .. 1 lively head movement. */
  head_motion: number;
  eye_contact: boolean;
  emotion: AvatarEmotion;
  background: AvatarBackground;
  /** `#RRGGBB` for `replace` without a picture. */
  background_color: string | null;
  face_restore: boolean;
  /** How much of the restored face is used, 0..1 (lower keeps more of the original skin texture). */
  face_strength: number;
  /** Real-ESRGAN when the output is larger than what the engine made. */
  upscale: boolean;
  quality: AvatarQuality;
  /** How strongly the mouth follows the audio, 1..3. */
  lip_sync_strength: number;
  /** Extra description for the generative engine (lighting, clothing, setting). */
  prompt: string;
  /** Use this profile's trained lip-sync weights (instant engine). */
  use_trained: boolean;
  seed: number | null;
}

export const AVATAR_RENDER_DEFAULTS: AvatarRenderSettings = {
  engine: 'lipsync', source: 'footage', framing: 'auto', aspect: 'source', resolution: 1080, fps: 25, gesture: 0.4, head_motion: 0.4,
  eye_contact: true, emotion: 'neutral', background: 'keep', background_color: null, face_restore: false, face_strength: 0.6,
  upscale: true, quality: 'standard', lip_sync_strength: 1.5, prompt: '', use_trained: true, seed: null,
};

/** Number settings: limits for forms and for the server's checks. */
export const AVATAR_RANGES = {
  gesture: { min: 0, max: 1, step: 0.05 },
  head_motion: { min: 0, max: 1, step: 0.05 },
  face_strength: { min: 0, max: 1, step: 0.05 },
  lip_sync_strength: { min: 1, max: 3, step: 0.1 },
} as const;

/** Training (per-person lip-sync fine-tune of LatentSync). */
export const AVATAR_TRAIN_LIMITS = { steps: { min: 50, max: 20000, default: 800 }, lr: { min: 1e-7, max: 1e-3, default: 1e-5 } } as const;
/** Measured on a V100: about 9 s per step (one 16-frame, 512 px sample, LPIPS on 4 frames), plus about 1.2 s per second of footage to align it. */
export const AVATAR_TRAIN_PRESETS = [
  { id: 'quick', label: 'Quick', steps: 300, summary: 'About 45 minutes. Closer to your mouth and teeth.' },
  { id: 'standard', label: 'Standard', steps: 800, summary: 'About 2 hours. The recommended run.' },
  { id: 'thorough', label: 'Thorough', steps: 2000, summary: 'About 5 hours, best overnight. For 10+ minutes of footage.' },
] as const;

/** Longest script and audio a video may have. */
export const AVATAR_VIDEO_LIMITS = { script_chars: 20000, seconds: 600, upload_mb: 1024, clips_per_profile: 40, profiles_per_owner: 20 } as const;

export interface AvatarCheck {
  id: string;
  label: string;
  status: 'good' | 'ok' | 'bad';
  value: number | null;
  unit: string;
  tip: string;
}

export interface AvatarClipView {
  id: string;
  name: string;
  step: AvatarRecordingStep | null;
  still: boolean;
  bytes: number;
  mime: string;
  uploaded_at: number;
  /** Seconds of video (after the check ran). */
  seconds: number | null;
  analysis: {
    state: 'queued' | 'running' | 'done' | 'failed';
    job_id: string | null;
    verdict: 'good' | 'ok' | 'bad' | null;
    checks: AvatarCheck[];
    error: string | null;
  };
  file_url: string;
}

export interface AvatarTrainingView {
  job_id: string;
  state: JobView['state'];
  created_at: number;
  steps: number;
  progress: number;
  message: string | null;
  result: { train_seconds?: number; prepare_seconds?: number; pieces?: number; footage_seconds?: number; final_loss?: number; peak_vram_mb?: number } | null;
  error: string | null;
  active: boolean;
}

export interface AvatarReadiness {
  usable_seconds: number;
  by_step: Record<string, number>;
  instant_ready: boolean;
  train_ready: boolean;
  train_recommended: boolean;
  missing_steps: string[];
}

export interface AvatarProfileView {
  id: string;
  name: string;
  owner: 'you' | 'other';
  created_at: number;
  updated_at: number;
  framing: 'head' | 'half_body';
  /** Default voice of the profile's videos (a library voice id or a built-in voice). */
  voice: string | null;
  settings: Partial<AvatarRenderSettings>;
  clips: AvatarClipView[];
  readiness: AvatarReadiness;
  prepare: { state: 'none' | 'queued' | 'running' | 'done' | 'failed' | 'stale'; job_id: string | null; error: string | null; segments: number | null; kinds: Record<string, number> | null };
  trainings: AvatarTrainingView[];
  /** The training job whose weights the instant engine uses, or null for the base model. */
  active_training: string | null;
  poster_url: string | null;
  idle_url: string | null;
  portrait_url: string | null;
  /** Looks of the live avatar made from this profile (`idle`, `portrait` -> look id). */
  live_looks: Record<string, string>;
}

/** `POST /v1/avatars/profiles/{id}/live-look`: the look made (or reused) and the live avatar settings to apply. */
export interface AvatarLiveLook {
  look: string;
  source: 'idle' | 'portrait';
  /** Merge into the live avatar's settings: `look`, and `engine` + `sample` / `voice` for the profile's voice. */
  settings: Record<string, unknown>;
}

/**
 * The two tiers of the Avatar tab. Live: the conversation, real time, cheap (MuseTalk on a prepared look, streamed).
 * Prerecorded: talking videos made as queued jobs, quality first. Measured on a V100 (docs/AVATAR-STUDIO.md).
 */
export const AVATAR_TIERS = {
  live: {
    label: 'Live',
    title: 'Live avatar',
    summary: 'Talk to a face in real time. The first frame comes about 0.2 s after a sentence is spoken, at about 35 fps, on 5 GB of one GPU. Built-in voices answer in under half a second; a cloned voice takes a few seconds per sentence.',
  },
  prerecorded: {
    label: 'Prerecorded',
    title: 'Prerecorded avatar',
    summary: 'Script, your cloned voice, your own look and gestures: talking videos made as jobs, quality first. About 13 to 26 s of GPU time per second of video.',
  },
} as const;
export type AvatarTier = keyof typeof AVATAR_TIERS;

export interface AvatarProfileCreate {
  name: string;
  framing?: 'head' | 'half_body';
  voice?: string | null;
  /** "This is me, or I have the person's permission to make videos of them." Required. */
  consent: true;
}

export interface AvatarVideoRequest extends Partial<AvatarRenderSettings> {
  /** A profile id. Required for the instant engine; the generative engine can use `portrait` instead. */
  profile?: string;
  /** What to say. Spoken first with `voice` (a narration job), then animated. */
  script?: string;
  /** Or: speech to use as it is (base64 or a data: URL of WAV, MP3, M4A, OGG, FLAC). */
  audio?: string;
  /** Or: a finished speech / narration job of the caller. */
  audio_job?: string;
  /** Voice of the script: a library voice id (`v…`, `b…`, a voice profile once the Voice studio has them) or a built-in voice. Default: the profile's voice. */
  voice?: string;
  /** Extra fields for the speech request (speed, emotion, engine settings): see POST /v1/audio/speech. */
  speech?: Record<string, unknown>;
  /** The generative engine without a profile: a picture (base64 / data URL). */
  portrait?: string;
  /** Background picture for `background: "replace"` (base64 / data URL). */
  background_image?: string;
  name?: string;
}

/** The job object of a video, with the avatar studio's fields. */
export type AvatarVideoView = JobView & { profile_id?: string | null; speech_job?: string | null; video_url?: string; poster_url?: string };
