import { z } from 'zod';

/**
 * Voices and images in the Training studio (docs/TRAINING.md "Image LoRAs", docs/VOICE-PROFILES.md "Speech voice
 * models"). Kept apart from `training.ts` (the language-model trainer) on purpose: these runs are not LLM runs, they
 * train on the image worker (FLUX.2 Klein) and the voice worker (Chatterbox), and they share only the idea of a
 * teacher: the chat model writes and checks captions, preview prompts and reading scripts.
 */

export const MEDIA_TRAINING_ROUTES = {
  /** GET: image LoRAs (train runs and finished adapters); POST ImageLoraRequest: start one (202). */
  imageLoras: '/v1/training/image-loras',
  /** POST ImageLoraEstimateRequest: minutes and steps for a draft, nothing started. */
  imageLoraEstimate: '/v1/training/image-loras/estimate',
  imageLora: '/v1/training/image-loras/:id',
  imageLoraCancel: '/v1/training/image-loras/:id/cancel',
  /** GET: a file of the run: lora.safetensors, checkpoints/step-N.safetensors, samples/step-N-i.png. */
  imageLoraFile: '/v1/training/image-loras/:id/files/*',
  /** GET (scope images): finished image LoRAs the caller may use in `POST /v1/images/generations` `loras`. */
  imageLorasUsable: '/v1/images/loras',
  /** POST VoiceScriptRequest (scope voice): the chat model writes lines to read for a voice profile. */
  voiceScripts: '/v1/audio/voices/scripts',
} as const;

// ---- image LoRAs ---------------------------------------------------------------------------------------------------

export const IMAGE_LORA_KINDS = ['character', 'style', 'product'] as const;
export type ImageLoraKind = (typeof IMAGE_LORA_KINDS)[number];

export const IMAGE_LORA_KIND_INFO: Record<ImageLoraKind, { label: string; pictures: string; hint: string }> = {
  character: { label: 'Character or person', pictures: '20 to 40', hint: 'One person or character in different poses, outfits, places and light. Faces sharp; mostly one subject per picture.' },
  style: { label: 'Style', pictures: '15 to 40', hint: 'Many different subjects that share one look (a painter, a film stock, an illustration style).' },
  product: { label: 'Product or object', pictures: '15 to 30', hint: 'One object from many angles, sizes and backgrounds.' },
};

export const IMAGE_LORA_RESOLUTIONS = [512, 768, 1024] as const;

export const ImageLoraTeacherSchema = z.object({
  /** A chat model of the LLM library (default: the server's default model). */
  model: z.string().min(1).max(200).optional(),
  /** Rewrite each caption the way this kind of LoRA learns best (text only: it reads the caption, not the picture). */
  captions: z.boolean().default(true),
  /** Write preview prompts when none are given. */
  prompts: z.boolean().default(true),
});
export type ImageLoraTeacher = z.infer<typeof ImageLoraTeacherSchema>;

export const ImageLoraRequestSchema = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.enum(IMAGE_LORA_KINDS),
  /** An image dataset (`ds_...`, modality image) of the Dataset Library. */
  dataset: z.string().min(1).max(64),
  /** A made-up word that calls the LoRA up in a prompt; default the dataset's trigger, else one made from the name. */
  trigger: z.string().trim().max(40).regex(/^[\p{L}\p{N}_-]*$/u, 'one word: letters, digits, _ or -').optional(),
  /** "auto": about 50 steps per picture, 500 to 2,000. */
  steps: z.union([z.literal('auto'), z.number().int().min(100).max(6000)]).default('auto'),
  rank: z.number().int().min(4).max(64).default(16),
  learning_rate: z.number().gt(0).max(0.001).default(1e-4),
  resolution: z.union([z.literal(512), z.literal(768), z.literal(1024)]).default(768),
  /** Also train on mirrored pictures (default on for styles only). */
  flip: z.boolean().optional(),
  /** Up to 4 prompts for preview pictures at every checkpoint (empty + teacher.prompts: the teacher writes 3). */
  sample_prompts: z.array(z.string().trim().min(1).max(500)).max(4).default([]),
  /** Checkpoints (with previews) during the run, besides the last. */
  checkpoints: z.number().int().min(0).max(8).default(3),
  /** null: no teacher (the dataset's captions are used as they are, with the trigger in front). */
  teacher: ImageLoraTeacherSchema.nullable().default({ captions: true, prompts: true }),
  seed: z.number().int().min(0).max(2_147_483_647).default(0),
});
export type ImageLoraRequest = z.input<typeof ImageLoraRequestSchema>;
export type ImageLoraRequestParsed = z.infer<typeof ImageLoraRequestSchema>;

export type ImageLoraState = 'queued' | 'preparing' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface ImageLoraSample {
  step: number;
  prompt: string;
  /** Served by `imageLoraFile`. */
  url: string;
}

export interface ImageLora {
  id: string;
  name: string;
  kind: ImageLoraKind;
  trigger: string;
  dataset_id: string;
  dataset_name: string | null;
  state: ImageLoraState;
  /** What it is doing now (the teacher, encoding, training, previews). */
  message: string | null;
  progress: number;
  step: number | null;
  steps: number;
  loss: number | null;
  eta_s: number | null;
  pictures: number;
  request: ImageLoraRequestParsed;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
  samples: ImageLoraSample[];
  /** Steps with a saved adapter (the last one is the finished LoRA). */
  checkpoints: number[];
  /** `lora.safetensors` once finished. */
  file_url: string | null;
  bytes: number | null;
  /** `base` (FLUX.2 Klein base 4B) or `distilled`. */
  trained_on: string | null;
  /** The prompts the previews use (given or written by the teacher). */
  sample_prompts: string[];
  /** Things the person should know (pictures without captions, the teacher skipped after a restart...). */
  notes: string[];
}

/** One entry of `GET /v1/images/loras`. */
export interface UsableImageLora {
  id: string;
  name: string;
  kind: ImageLoraKind;
  trigger: string;
  checkpoints: number[];
  created_at: number;
}

/** `POST /v1/images/generations` `loras[]`. */
export const ImageLoraUseSchema = z.object({
  id: z.string().min(1).max(64),
  /** -2 to 2, default 1. */
  scale: z.number().min(-2).max(2).default(1),
  /** A checkpoint step instead of the finished adapter. */
  step: z.number().int().min(1).optional(),
});
export type ImageLoraUse = z.input<typeof ImageLoraUseSchema>;
export const IMAGE_LORAS_PER_IMAGE = 3;

export const ImageLoraEstimateRequestSchema = z.object({
  pictures: z.number().int().min(1).max(50_000),
  steps: z.union([z.literal('auto'), z.number().int().min(100).max(6000)]).default('auto'),
  resolution: z.union([z.literal(512), z.literal(768), z.literal(1024)]).default(768),
  checkpoints: z.number().int().min(0).max(8).default(3),
  prompts: z.number().int().min(0).max(4).default(3),
  flip: z.boolean().default(false),
});

export interface ImageLoraEstimate {
  steps: number;
  minutes: number;
  /** Seconds per training step assumed (V100, fp16, gradient checkpointing). */
  seconds_per_step: number;
  advice: string[];
}

/** Steps for "auto": about 50 per picture, rounded to 50, 500 to 2,000 (BFL: styles peak around 750 to 1,500). */
export function autoImageLoraSteps(pictures: number): number {
  return Math.max(500, Math.min(2000, Math.round((pictures * 50) / 50) * 50));
}

/** Rough V100 seconds per step by training resolution (base 4B, rank 16, gradient checkpointing). */
export const IMAGE_LORA_SECONDS_PER_STEP: Record<number, number> = { 512: 0.9, 768: 1.8, 1024: 3.2 };

export function estimateImageLora(input: z.input<typeof ImageLoraEstimateRequestSchema>): ImageLoraEstimate {
  const request = ImageLoraEstimateRequestSchema.parse(input);
  const steps = request.steps === 'auto' ? autoImageLoraSteps(request.pictures) : request.steps;
  const perStep = IMAGE_LORA_SECONDS_PER_STEP[request.resolution] ?? 1.8;
  const encode = request.pictures * (request.flip ? 2 : 1) * 1.5;
  const previews = (request.checkpoints + 1) * request.prompts * 4 + (request.checkpoints + 1) * 10;
  const minutes = Math.ceil((90 + encode + steps * perStep + previews) / 60);
  const advice: string[] = [];
  if (request.pictures < 10) advice.push('Fewer than 10 pictures: the LoRA will copy them closely. 15 to 40 varied pictures work best.');
  if (request.pictures > 200) advice.push('More than 200 pictures: fine for a style; for one character, the best 40 teach as much and train faster.');
  if (request.resolution === 1024) advice.push('1024 px is the sharpest but the slowest on a V100; 768 px is a good middle.');
  return { steps, minutes, seconds_per_step: perStep, advice };
}

/** A trigger word from a name ("Grandma Rose" -> "grndmrs_lora" style): lower case, no vowels after the first letter. */
export function triggerFromName(name: string): string {
  const letters = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');
  const squeezed = letters.slice(0, 1) + letters.slice(1).replace(/[aeiou]/g, '');
  return `${(squeezed || 'subj').slice(0, 10)}_lora`;
}

// ---- voices --------------------------------------------------------------------------------------------------------

export const VOICE_SCRIPT_STYLES = ['mixed', 'conversation', 'narration', 'expressive'] as const;
export type VoiceScriptStyle = (typeof VOICE_SCRIPT_STYLES)[number];

export const VoiceScriptRequestSchema = z.object({
  /** About this many minutes of reading (about 12 lines a minute). */
  minutes: z.number().min(1).max(20).default(5),
  style: z.enum(VOICE_SCRIPT_STYLES).default('mixed'),
  /** What the voice will mostly say (an audiobook, a game character, support calls...): the lines lean that way. */
  topic: z.string().trim().max(300).optional(),
  language: z.string().trim().min(2).max(40).default('English'),
  /** A chat model of the LLM library (default: the server's default model). */
  model: z.string().min(1).max(200).optional(),
});
export type VoiceScriptRequest = z.input<typeof VoiceScriptRequestSchema>;

export interface VoiceScript {
  lines: { text: string; note: string | null }[];
  /** Estimated seconds of reading. */
  seconds: number;
  model: string;
}

/** About 2.5 words a second, read aloud. */
export function readingSeconds(text: string): number {
  return Math.round(text.split(/\s+/).filter(Boolean).length / 2.5);
}

/** `POST /v1/audio/voices/{id}/train` `target`: the singing model (Seed-VC) or the speech model (Chatterbox LoRA). */
export const VOICE_TRAIN_TARGETS = ['singing', 'speech'] as const;
export type VoiceTrainTarget = (typeof VOICE_TRAIN_TARGETS)[number];
/** Kept speech a speech model needs (seconds). Two to five minutes is where it starts to sound like the person. */
export const SPEECH_TRAIN_MIN_SECONDS = 60;
